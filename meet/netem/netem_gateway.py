#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
弱网模拟网关（用户态，无需 root / tc）

浏览器 --UDP--> 127.0.0.1:19000 (本网关) --UDP--> 127.0.0.1:18000 (SRS RTC)
                       <-- 反向转发 + 延迟/抖动/丢包/限速 <--

设计要点：
1. 每条客户端 UDP 五元组流对应一个 upstream socket，实现 NAT 式透明转发；
2. 两个方向都可注入 delay / jitter / loss / bandwidth，便于观察 WebRTC 的
   GCC/TWCC 码率自适应、NACK、FEC、抖动缓冲和重连行为；
3. 通过 HTTP 控制面（19900）热切换弱网档位，供会议页面“弱网演练”面板和
   自动化测试脚本调用；
4. 测试报告 POST /api/report 落盘到 tests/results/，便于复盘对比。
"""
import asyncio
import json
import os
import random
import re
import signal
import sys
import time
from typing import Dict, Optional, Tuple

LISTEN = os.environ.get("NETEM_LISTEN", "0.0.0.0:19000")
UPSTREAM = os.environ.get("NETEM_UPSTREAM", "127.0.0.1:18000")
HTTP_LISTEN = os.environ.get("NETEM_HTTP", "0.0.0.0:19900")
RESULTS_DIR = os.environ.get(
    "NETEM_RESULTS",
    os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "tests", "results"),
)

BASELINE = {
    "name": "baseline",
    "delay_ms": 0,
    "jitter_ms": 0,
    "loss_pct": 0.0,
    "bandwidth_kbps": 0,
}

PROFILES = {
    "baseline": BASELINE,
    "mild": {"name": "mild", "delay_ms": 40, "jitter_ms": 10, "loss_pct": 1.0, "bandwidth_kbps": 0},
    "moderate": {"name": "moderate", "delay_ms": 100, "jitter_ms": 30, "loss_pct": 5.0, "bandwidth_kbps": 1200},
    "severe": {"name": "severe", "delay_ms": 200, "jitter_ms": 60, "loss_pct": 15.0, "bandwidth_kbps": 500},
    "extreme": {"name": "extreme", "delay_ms": 400, "jitter_ms": 120, "loss_pct": 30.0, "bandwidth_kbps": 250},
}


def parse_addr(s: str) -> Tuple[str, int]:
    host, _, port = s.rpartition(":")
    return host or "0.0.0.0", int(port)


class TokenBucket:
    """简单令牌桶：rate 为 bytes/s，burst 取 200ms 流量，保证至少能发一个 MTU。"""

    def __init__(self, kbps: int):
        self.rate = kbps * 1000.0 / 8.0
        self.burst = max(self.rate * 0.2, 1600.0)
        self.tokens = self.burst
        self.last = time.monotonic()

    def allow(self, size: int, now: float) -> bool:
        if self.rate <= 0:
            return True
        elapsed = max(0.0, now - self.last)
        self.last = now
        self.tokens = min(self.burst, self.tokens + elapsed * self.rate)
        if self.tokens >= size:
            self.tokens -= size
            return True
        return False


class Profile:
    def __init__(self):
        self.data = dict(BASELINE)

    def set(self, data: dict):
        merged = dict(BASELINE)
        for k in ("name",):
            if k in data:
                merged[k] = str(data[k])[:32]
        merged["delay_ms"] = max(0, min(5000, int(data.get("delay_ms", 0) or 0)))
        merged["jitter_ms"] = max(0, min(3000, int(data.get("jitter_ms", 0) or 0)))
        merged["loss_pct"] = max(0.0, min(100.0, float(data.get("loss_pct", 0) or 0)))
        merged["bandwidth_kbps"] = max(0, min(200000, int(data.get("bandwidth_kbps", 0) or 0)))
        self.data = merged

    def apply(self, size: int, now: float) -> Tuple[bool, float]:
        """返回 (是否放行, 延迟秒数)。"""
        d = self.data
        if d["loss_pct"] > 0 and random.random() * 100.0 < d["loss_pct"]:
            return False, 0.0
        delay = d["delay_ms"]
        if d["jitter_ms"] > 0:
            delay += random.uniform(-d["jitter_ms"], d["jitter_ms"])
        return True, max(0.0, delay / 1000.0)


class Counters:
    def __init__(self):
        self.in_packets = 0
        self.in_bytes = 0
        self.in_drops = 0
        self.out_packets = 0
        self.out_bytes = 0
        self.out_drops = 0

    def dump(self):
        return {
            "in_packets": self.in_packets,
            "in_bytes": self.in_bytes,
            "in_drops": self.in_drops,
            "out_packets": self.out_packets,
            "out_bytes": self.out_bytes,
            "out_drops": self.out_drops,
        }


class Flow:
    def __init__(self, gateway: "Gateway", client: Tuple[str, int]):
        self.gw = gateway
        self.client = client
        self.created = time.time()
        self.last_seen = time.time()
        self.up_transport: Optional[asyncio.DatagramTransport] = None
        self.pending = []
        self.counters = Counters()
        self.bucket_in = None  # client -> SRS
        self.bucket_out = None  # SRS -> client
        self.timers = set()
        self.closed = False

    def rebuild_buckets(self):
        kbps = self.gw.profile.data["bandwidth_kbps"]
        self.bucket_in = TokenBucket(kbps)
        self.bucket_out = TokenBucket(kbps)

    def schedule(self, delay: float, fn):
        if delay <= 0:
            fn()
            return
        handle = asyncio.get_event_loop().call_later(delay, fn)
        self.timers.add(handle)
        # 简单清理，避免 timer 集合无限增长
        if len(self.timers) > 4096:
            self.timers = {h for h in self.timers if not h.cancelled()}

    def client_to_upstream(self, data: bytes):
        now = time.monotonic()
        self.counters.in_packets += 1
        self.counters.in_bytes += len(data)
        self.last_seen = time.time()
        if self.up_transport is None:
            # upstream socket 尚未建立完成，先缓存少量握手包，避免首包丢失。
            if len(self.pending) < 256:
                self.pending.append(data)
            else:
                self.counters.in_drops += 1
            return
        self._forward_to_upstream(data, now)

    def _forward_to_upstream(self, data: bytes, now: float):
        ok, delay = self.gw.profile.apply(len(data), now)
        if not ok or (self.bucket_in and not self.bucket_in.allow(len(data), now)):
            self.counters.in_drops += 1
            return

        def send():
            if self.closed or self.up_transport is None or self.up_transport.is_closing():
                self.counters.in_drops += 1
                return
            self.up_transport.sendto(data)

        self.schedule(delay, send)

    def upstream_to_client(self, data: bytes):
        now = time.monotonic()
        self.counters.out_packets += 1
        self.counters.out_bytes += len(data)
        self.last_seen = time.time()
        ok, delay = self.gw.profile.apply(len(data), now)
        if not ok or (self.bucket_out and not self.bucket_out.allow(len(data), now)):
            self.counters.out_drops += 1
            return

        def send():
            if self.closed:
                return
            self.gw.main_transport.sendto(data, self.client)

        self.schedule(delay, send)

    def close(self):
        if self.closed:
            return
        self.closed = True
        for h in list(self.timers):
            h.cancel()
        self.timers.clear()
        if self.up_transport is not None:
            self.up_transport.close()


class UpstreamProtocol(asyncio.DatagramProtocol):
    def __init__(self, flow: Flow):
        self.flow = flow

    def connection_made(self, transport):
        self.flow.up_transport = transport
        pending, self.flow.pending = self.flow.pending, []
        now = time.monotonic()
        for data in pending:
            self.flow._forward_to_upstream(data, now)

    def datagram_received(self, data, addr):
        self.flow.upstream_to_client(data)

    def error_received(self, exc):
        pass

    def connection_lost(self, exc):
        self.flow.close()


class Gateway(asyncio.DatagramProtocol):
    def __init__(self):
        self.profile = Profile()
        self.flows: Dict[Tuple[str, int], Flow] = {}
        self.main_transport: Optional[asyncio.DatagramTransport] = None
        self.started = time.time()
        self.stats = Counters()
        self.reaper = None

    def connection_made(self, transport):
        self.main_transport = transport

    def datagram_received(self, data, addr):
        self.stats.in_packets += 1
        self.stats.in_bytes += len(data)
        flow = self.flows.get(addr)
        if flow is None:
            flow = Flow(self, addr)
            flow.rebuild_buckets()
            self.flows[addr] = flow
            flow.pending.append(data)

            async def create():
                try:
                    await asyncio.get_event_loop().create_datagram_endpoint(
                        lambda: UpstreamProtocol(flow), remote_addr=parse_addr(UPSTREAM)
                    )
                except Exception as e:  # 端口被占用等情况
                    print(f"[netem] create upstream failed: {e}", flush=True)
                    self.flows.pop(addr, None)
                    flow.close()

            asyncio.ensure_future(create())
            return
        flow.client_to_upstream(data)

    def set_profile(self, data):
        self.profile.set(data)
        for f in self.flows.values():
            f.rebuild_buckets()
        print(f"[netem] profile => {json.dumps(self.profile.data, ensure_ascii=False)}", flush=True)

    def state(self):
        now = time.time()
        flows = []
        for addr, f in list(self.flows.items()):
            flows.append(
                {
                    "client": f"{addr[0]}:{addr[1]}",
                    "age_s": round(now - f.created, 1),
                    "idle_s": round(now - f.last_seen, 1),
                    **f.counters.dump(),
                }
            )
        return {
            "ok": True,
            "listen": LISTEN,
            "upstream": UPSTREAM,
            "uptime_s": round(now - self.started, 1),
            "profile": self.profile.data,
            "profiles": PROFILES,
            "flows": flows,
            "totals": {
                "flows": len(flows),
                **self.stats.dump(),
            },
        }

    async def reap(self):
        while True:
            await asyncio.sleep(5)
            now = time.time()
            for addr, f in list(self.flows.items()):
                if now - f.last_seen > 60:
                    self.flows.pop(addr, None)
                    f.close()


GATEWAY: Optional[Gateway] = None


def http_response(status: int, body: bytes, ctype="application/json; charset=utf-8"):
    reason = {200: "OK", 204: "No Content", 400: "Bad Request", 404: "Not Found", 405: "Method Not Allowed", 413: "Payload Too Large", 500: "Internal Server Error"}.get(status, "OK")
    headers = [
        f"HTTP/1.1 {status} {reason}",
        f"Content-Type: {ctype}",
        f"Content-Length: {len(body)}",
        "Access-Control-Allow-Origin: *",
        "Access-Control-Allow-Methods: GET, POST, OPTIONS",
        "Access-Control-Allow-Headers: Content-Type",
        "Cache-Control: no-store",
        "Connection: close",
        "",
        "",
    ]
    return "\r\n".join(headers).encode("utf-8") + body


def safe_name(s: str) -> str:
    s = re.sub(r"[^A-Za-z0-9_.-]+", "-", s or "")
    return s[:80] or time.strftime("%Y%m%d-%H%M%S")


async def handle_http(reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
    try:
        head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=10)
    except Exception:
        writer.close()
        return

    try:
        lines = head.decode("utf-8", "replace").split("\r\n")
        method, path, _ = lines[0].split(" ", 2)
        headers = {}
        for line in lines[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                headers[k.strip().lower()] = v.strip()
        length = int(headers.get("content-length", "0") or 0)
        if length > 8 * 1024 * 1024:
            writer.write(http_response(413, b'{"ok":false,"error":"body too large"}'))
            await writer.drain()
            writer.close()
            return
        body = b""
        while len(body) < length:
            chunk = await asyncio.wait_for(reader.read(length - len(body)), timeout=10)
            if not chunk:
                break
            body += chunk
    except Exception:
        writer.write(http_response(400, b'{"ok":false,"error":"bad request"}'))
        await writer.drain()
        writer.close()
        return

    try:
        if method == "OPTIONS":
            resp = http_response(204, b"")
        elif method == "GET" and path.split("?")[0] in ("/api/state", "/api/health"):
            resp = http_response(200, json.dumps(GATEWAY.state(), ensure_ascii=False).encode("utf-8"))
        elif method == "POST" and path.split("?")[0] == "/api/profile":
            data = json.loads(body.decode("utf-8") or "{}")
            GATEWAY.set_profile(data)
            resp = http_response(200, json.dumps(GATEWAY.state(), ensure_ascii=False).encode("utf-8"))
        elif method == "POST" and path.split("?")[0] == "/api/reset":
            GATEWAY.set_profile(BASELINE)
            GATEWAY.stats = Counters()
            resp = http_response(200, json.dumps(GATEWAY.state(), ensure_ascii=False).encode("utf-8"))
        elif method == "POST" and path.split("?")[0] == "/api/report":
            report = json.loads(body.decode("utf-8") or "{}")
            os.makedirs(RESULTS_DIR, exist_ok=True)
            run_id = safe_name(str(report.get("run_id") or ""))
            fn = os.path.join(RESULTS_DIR, f"weaknet-{run_id}.json")
            report["saved_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
            report["netem_state"] = GATEWAY.state()
            raw = json.dumps(report, ensure_ascii=False, indent=2)
            with open(fn, "w", encoding="utf-8") as f:
                f.write(raw)
            latest = os.path.join(RESULTS_DIR, "latest.json")
            with open(latest, "w", encoding="utf-8") as f:
                f.write(raw)
            resp = http_response(200, json.dumps({"ok": True, "file": fn}, ensure_ascii=False).encode("utf-8"))
        elif method == "GET" and path.split("?")[0] == "/api/results/latest":
            latest = os.path.join(RESULTS_DIR, "latest.json")
            if os.path.exists(latest):
                with open(latest, "rb") as f:
                    resp = http_response(200, f.read())
            else:
                resp = http_response(404, b'{"ok":false,"error":"no report"}')
        else:
            resp = http_response(404, b'{"ok":false,"error":"not found"}')
    except Exception as e:
        resp = http_response(500, json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False).encode("utf-8"))

    try:
        writer.write(resp)
        await writer.drain()
    except Exception:
        pass
    finally:
        writer.close()


async def main():
    global GATEWAY
    GATEWAY = Gateway()
    loop = asyncio.get_event_loop()
    listen_host, listen_port = parse_addr(LISTEN)
    await loop.create_datagram_endpoint(lambda: GATEWAY, local_addr=(listen_host, listen_port))
    http_host, http_port = parse_addr(HTTP_LISTEN)
    server = await asyncio.start_server(handle_http, http_host, http_port)
    servers = [server]

    # HTTPS 页面不能调用 http:// 接口（混合内容会被浏览器拦截），
    # 所以开启 HTTPS 时再额外监听一个 TLS 端口，http 端口保持不变。
    tls_cert = os.environ.get("NETEM_TLS_CERT", "")
    tls_key = os.environ.get("NETEM_TLS_KEY", "")
    if tls_cert and tls_key and os.path.exists(tls_cert) and os.path.exists(tls_key):
        import ssl

        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(tls_cert, tls_key)
        tls_host, tls_port = parse_addr(os.environ.get("NETEM_HTTPS", "0.0.0.0:19901"))
        servers.append(await asyncio.start_server(handle_http, tls_host, tls_port, ssl=ctx))
        print(f"[netem] https control https://{tls_host}:{tls_port}", flush=True)

    asyncio.ensure_future(GATEWAY.reap())

    print(f"[netem] udp {LISTEN} -> {UPSTREAM}", flush=True)
    print(f"[netem] http control http://{HTTP_LISTEN}", flush=True)
    print(f"[netem] results {RESULTS_DIR}", flush=True)

    stop = asyncio.Event()

    def shutdown():
        stop.set()

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, shutdown)
        except NotImplementedError:
            pass

    await stop.wait()

    for s in servers:
        s.close()

    for f in list(GATEWAY.flows.values()):
        f.close()
    if GATEWAY.main_transport:
        GATEWAY.main_transport.close()
    print("[netem] bye", flush=True)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass

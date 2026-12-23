#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""弱网网关对照压测：同一套 UDP 回声场景分别跑 C++ 网关和 Python 网关。

用法：
  # C++ 网关
  ./tests/netgw_bench.py --bin ../media/build/bin/netgw --tag cpp

  # Python 参考实现
  ./tests/netgw_bench.py --py ../meet/netem/netem_gateway.py --tag python

输出：每个场景一行 JSON + 汇总表；--out 可把完整结果写到文件，供文档引用。
"""
import argparse
import json
import os
import select
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request

RTT_HEAD = struct.Struct("!QQ")  # seq, send_ns


class EchoServer(threading.Thread):
    def __init__(self, port):
        super().__init__(daemon=True)
        self.port = port
        self.stop = False
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 1 << 20)
        self.sock.bind(("127.0.0.1", port))

    def run(self):
        while not self.stop:
            try:
                data, addr = self.sock.recvfrom(65536)
            except OSError:
                return
            try:
                self.sock.sendto(data, addr)
            except OSError:
                return

    def close(self):
        self.stop = True
        self.sock.close()


class Gateway:
    def __init__(self, argv, listen_port, upstream_port, ctl_port, results_dir):
        env = dict(os.environ)
        env.update(
            NETEM_LISTEN=f"127.0.0.1:{listen_port}",
            NETEM_UPSTREAM=f"127.0.0.1:{upstream_port}",
            NETEM_HTTP=f"127.0.0.1:{ctl_port}",
            NETEM_RESULTS=results_dir,
            MEDIA_LOG_LEVEL="warn",
        )
        self.argv = argv
        self.ctl_port = ctl_port
        self.proc = subprocess.Popen(
            argv, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
        )

    def _ctl(self, path, body=None, timeout=3):
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.ctl_port}{path}",
            data=data,
            headers={"Content-Type": "application/json"},
            method="POST" if data is not None else "GET",
        )
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read() or b"{}")

    def wait_ready(self, timeout=5):
        deadline = time.time() + timeout
        while time.time() < deadline:
            try:
                self._ctl("/api/state", timeout=0.5)
                return True
            except Exception:
                if self.proc.poll() is not None:
                    return False
                time.sleep(0.1)
        return False

    def profile(self, p):
        self._ctl("/api/profile", p)

    def state(self):
        return self._ctl("/api/state")

    def cpu_seconds(self):
        try:
            with open(f"/proc/{self.proc.pid}/stat", "r", encoding="utf-8") as f:
                fields = f.read().split()
            return (int(fields[13]) + int(fields[14])) / os.sysconf("SC_CLK_TCK")
        except Exception:
            return 0.0

    def stop(self):
        self.proc.terminate()
        try:
            self.proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            self.proc.kill()


def recv_probe(port, n, size, interval, wait):
    """按固定间隔发 n 个带时间戳的包，边发边收，统计 RTT / 丢包 / 重复 / 乱序。"""
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4 << 20)
    sock.connect(("127.0.0.1", port))
    sock.setblocking(False)

    sent_at = {}
    rtts = []
    received = 0
    unique = set()
    dup = 0
    reorder = 0
    max_seq = -1
    stop = threading.Event()

    def receiver():
        nonlocal received, dup, reorder, max_seq
        while not stop.is_set():
            r, _, _ = select.select([sock], [], [], 0.05)
            if not r:
                continue
            while True:
                try:
                    data, _ = sock.recvfrom(65536)
                except BlockingIOError:
                    break
                now = time.perf_counter_ns()
                if len(data) < RTT_HEAD.size:
                    continue
                seq, _ = RTT_HEAD.unpack(data[: RTT_HEAD.size])
                received += 1
                if seq in unique:
                    dup += 1
                else:
                    unique.add(seq)
                    if seq in sent_at:
                        rtts.append((now - sent_at[seq]) / 1e6)
                if seq < max_seq:
                    reorder += 1
                max_seq = max(max_seq, seq)

    th = threading.Thread(target=receiver, daemon=True)
    th.start()
    for i in range(n):
        payload = RTT_HEAD.pack(i, time.perf_counter_ns()) + b"x" * max(0, size - RTT_HEAD.size)
        sock.send(payload)
        sent_at[i] = time.perf_counter_ns()
        if interval > 0:
            time.sleep(interval)

    deadline = time.time() + wait
    while time.time() < deadline and len(unique) < n:
        time.sleep(0.02)
    stop.set()
    th.join(timeout=1)
    sock.close()

    rtts.sort()
    p50 = rtts[len(rtts) // 2] if rtts else 0.0
    p95 = rtts[int(len(rtts) * 0.95)] if rtts else 0.0
    return {
        "sent": n,
        "received": received,
        "loss_pct": round(100.0 * (n - len(unique)) / n, 1),
        "dup_pct": round(100.0 * dup / n, 1),
        "reorder_pct": round(100.0 * reorder / max(1, received), 1),
        "rtt_p50_ms": round(p50, 1),
        "rtt_p95_ms": round(p95, 1),
    }


def flood_probe(port, n, size, gw, pps=2000):
    """按固定 pps 灌包（默认 2000pps × 1200B ≈ 19.2Mbps），测吞吐与网关 CPU。"""
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4 << 20)
    sock.connect(("127.0.0.1", port))
    payload = b"y" * size

    stop = threading.Event()
    stats = {"packets": 0, "bytes": 0}

    def receiver():
        sock.setblocking(False)
        while not stop.is_set():
            r, _, _ = select.select([sock], [], [], 0.05)
            if not r:
                continue
            while True:
                try:
                    data, _ = sock.recvfrom(65536)
                except BlockingIOError:
                    break
                stats["packets"] += 1
                stats["bytes"] += len(data)

    th = threading.Thread(target=receiver, daemon=True)
    th.start()
    cpu0 = gw.cpu_seconds()
    t0 = time.perf_counter()
    interval = 1.0 / pps if pps > 0 else 0.0
    for i in range(n):
        sock.send(payload)
        if interval > 0:
            target = t0 + (i + 1) * interval
            now = time.perf_counter()
            if target > now:
                time.sleep(target - now)
    send_elapsed = time.perf_counter() - t0
    # 等接收端把剩余包收完（最多 3s）。
    expect = n
    deadline = time.time() + 3.0
    while time.time() < deadline and stats["packets"] < expect:
        time.sleep(0.02)
    elapsed = time.perf_counter() - t0
    stop.set()
    th.join(timeout=1)
    cpu1 = gw.cpu_seconds()
    sock.close()

    return {
        "sent": n,
        "delivered": stats["packets"],
        "deliver_pct": round(100.0 * stats["packets"] / n, 1),
        "bytes": stats["bytes"],
        "send_s": round(send_elapsed, 2),
        "elapsed_s": round(elapsed, 2),
        "mbps": round(stats["bytes"] * 8 / elapsed / 1e6, 1) if elapsed > 0 else 0.0,
        "kpps": round(stats["packets"] / elapsed / 1000.0, 1) if elapsed > 0 else 0.0,
        "gw_cpu_pct": round(100.0 * (cpu1 - cpu0) / elapsed, 1) if elapsed > 0 else 0.0,
    }


CASES = {
    "baseline": ({"name": "baseline"}, 400, 300, 0.002, 1.0),
    "delay100": ({"name": "delay100", "delay_ms": 100}, 300, 300, 0.002, 2.0),
    "loss20": ({"name": "loss20", "loss_pct": 20}, 600, 300, 0.001, 1.0),
    "bw200": ({"name": "bw200", "bandwidth_kbps": 200}, 400, 1000, 0.001, 2.5),
    "reorder30": ({"name": "reorder30", "reorder_pct": 30, "reorder_ms": 30}, 400, 300, 0.002, 1.5),
    "dup20": ({"name": "dup20", "dup_pct": 20}, 400, 300, 0.002, 1.0),
}


def run_case(gw, port, name):
    profile, n, size, interval, wait = CASES[name]
    gw.profile(profile)
    time.sleep(0.3)
    res = recv_probe(port, n, size, interval, wait)
    res["case"] = name
    return res


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--bin", help="C++ 网关可执行文件")
    ap.add_argument("--py", help="Python 网关脚本")
    ap.add_argument("--tag", default="gw")
    ap.add_argument("--listen", type=int, default=19101)
    ap.add_argument("--upstream", type=int, default=18101)
    ap.add_argument("--ctl", type=int, default=19911)
    ap.add_argument("--flood", type=int, default=20000, help="灌包数量，0 表示跳过")
    ap.add_argument("--only", default="", help="只跑指定场景，逗号分隔")
    ap.add_argument("--out", default="")
    args = ap.parse_args()

    if bool(args.bin) == bool(args.py):
        print("需要且只能指定 --bin 或 --py 之一", file=sys.stderr)
        return 2

    argv = [args.bin] if args.bin else [sys.executable, args.py]
    results_dir = tempfile.mkdtemp(prefix="netgw-bench-")

    echo = EchoServer(args.upstream)
    echo.start()
    gw = Gateway(argv, args.listen, args.upstream, args.ctl, results_dir)
    if not gw.wait_ready():
        echo.close()
        gw.stop()
        print("网关启动失败", file=sys.stderr)
        return 1

    out = {"tag": args.tag, "impl": os.path.basename(argv[0]), "cases": []}
    only = set(x for x in args.only.split(",") if x)

    try:
        for name in CASES:
            if only and name not in only:
                continue
            res = run_case(gw, args.listen, name)
            out["cases"].append(res)
            print(json.dumps(res, ensure_ascii=False))

        if args.flood > 0 and (not only or "flood" in only):
            gw.profile({"name": "baseline"})
            time.sleep(0.3)
            res = flood_probe(args.listen, args.flood, 1200, gw, pps=2000)
            res["case"] = "flood"
            out["cases"].append(res)
            print(json.dumps(res, ensure_ascii=False))

        try:
            out["state"] = gw.state()
        except Exception:
            out["state"] = {}
    finally:
        gw.stop()
        echo.close()

    if args.out:
        with open(args.out, "w", encoding="utf-8") as f:
            json.dump(out, f, ensure_ascii=False, indent=2)
    return 0


if __name__ == "__main__":
    sys.exit(main())

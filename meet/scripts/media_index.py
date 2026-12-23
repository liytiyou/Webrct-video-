#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""媒体索引：定期扫描 DVR 目录与 VOD 目录，生成 web/dvr/index.json 和 web/vod/index.json。"""
import json
import os
import subprocess
import time

MEET_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB = os.path.join(MEET_DIR, "web")

# ABR 切换分辨率会让 MP4 的 AVCC 变化，SRS 会提前结束原画录制，留下几百 KB 的残片。
# 录制以固定分辨率的转码流（_sd / _ld）为准，这里过滤掉明显不完整的文件。
MIN_DVR_BYTES = 200 * 1024

VARIANT_LABEL = {"origin": "原画", "sd": "标清", "ld": "流畅"}

# 探测结果按（路径, mtime, 大小）缓存，避免每轮扫描都调 ffprobe。
_PROBE_CACHE = {}


def probe_video(p, st):
    key = (p, int(st.st_mtime), st.st_size)
    if key in _PROBE_CACHE:
        return _PROBE_CACHE[key]
    info = {"width": 0, "height": 0, "fps": 0.0, "kbps": 0}
    try:
        out = subprocess.run(
            [
                "ffprobe", "-v", "error", "-select_streams", "v:0",
                "-show_entries", "stream=width,height,avg_frame_rate,bit_rate:format=bit_rate,duration",
                "-of", "json", p,
            ],
            capture_output=True, timeout=6, text=True,
        ).stdout
        data = json.loads(out or "{}")
        stream = (data.get("streams") or [{}])[0]
        fmt = data.get("format") or {}
        info["width"] = int(stream.get("width") or 0)
        info["height"] = int(stream.get("height") or 0)
        rate = stream.get("avg_frame_rate") or "0/0"
        num, _, den = rate.partition("/")
        if float(den or 0) > 0:
            info["fps"] = round(float(num) / float(den), 1)
        bit_rate = int(stream.get("bit_rate") or 0) or int(fmt.get("bit_rate") or 0)
        if bit_rate <= 0 and fmt.get("duration"):
            info["kbps"] = int(st.st_size * 8 / float(fmt["duration"]) / 1000)
        else:
            info["kbps"] = int(bit_rate / 1000)
    except Exception:
        pass
    _PROBE_CACHE[key] = info
    return info


def variant_of(stem):
    # DVR 文件名形如 <stream>.<timestamp>.mp4，先去掉时间戳再判断档位后缀。
    parts = stem.rsplit(".", 1)
    if len(parts) == 2 and parts[1].isdigit():
        stem = parts[0]
    if stem.endswith("_sd"):
        return "sd"
    if stem.endswith("_ld"):
        return "ld"
    return "origin"


def scan_dvr():
    root = os.path.join(WEB, "dvr")
    items = []
    for dirpath, _, files in os.walk(root):
        for name in files:
            if not name.lower().endswith((".mp4", ".flv")):
                continue
            p = os.path.join(dirpath, name)
            st = os.stat(p)
            if st.st_size < MIN_DVR_BYTES:
                continue
            rel = os.path.relpath(p, WEB).replace(os.sep, "/")
            stem = name.rsplit(".", 1)[0]
            variant = variant_of(stem)
            probe = probe_video(p, st)
            items.append(
                {
                    "name": name,
                    "url": "/" + rel,
                    "size": st.st_size,
                    "variant": variant,
                    "variantLabel": VARIANT_LABEL.get(variant, variant),
                    # 原画录制跟随浏览器 ABR，弱网下分辨率/码率会大幅波动，回放画质明显更差。
                    "adaptive": variant == "origin",
                    "width": probe["width"],
                    "height": probe["height"],
                    "fps": probe["fps"],
                    "kbps": probe["kbps"],
                    "mtime": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(st.st_mtime)),
                }
            )
    # 固定分辨率的转码档位排在前面，原画（自适应）靠后，回放默认先看到画质稳定的一份。
    items.sort(key=lambda x: x["mtime"], reverse=True)
    items.sort(key=lambda x: x["variant"] == "origin")
    return {"updated": time.strftime("%Y-%m-%d %H:%M:%S"), "items": items}


def scan_vod():
    root = os.path.join(WEB, "vod")
    items = []
    if not os.path.isdir(root):
        return {"updated": time.strftime("%Y-%m-%d %H:%M:%S"), "items": items}
    for name in sorted(os.listdir(root)):
        d = os.path.join(root, name)
        master = os.path.join(d, "master.m3u8")
        if not os.path.isfile(master):
            continue
        meta = {}
        mp = os.path.join(d, "meta.json")
        if os.path.isfile(mp):
            try:
                with open(mp, "r", encoding="utf-8") as f:
                    meta = json.load(f)
            except Exception:
                meta = {}
        total = 0
        for dirpath, _, files in os.walk(d):
            for fn in files:
                total += os.path.getsize(os.path.join(dirpath, fn))
        items.append(
            {
                "name": meta.get("title") or name,
                "dir": name,
                "master": "/vod/%s/master.m3u8" % name,
                "size": total,
                "created": meta.get("created") or time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(os.path.getmtime(master))),
            }
        )
    items.sort(key=lambda x: x["created"], reverse=True)
    return {"updated": time.strftime("%Y-%m-%d %H:%M:%S"), "items": items}


def write_json(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def main():
    while True:
        try:
            write_json(os.path.join(WEB, "dvr", "index.json"), scan_dvr())
            write_json(os.path.join(WEB, "vod", "index.json"), scan_vod())
        except Exception as e:
            print("[media] scan failed:", e, flush=True)
        time.sleep(3)


if __name__ == "__main__":
    os.makedirs(os.path.join(WEB, "dvr"), exist_ok=True)
    os.makedirs(os.path.join(WEB, "vod"), exist_ok=True)
    print("[media] indexing", WEB, flush=True)
    main()

#!/usr/bin/env bash
# 停止 SRS Meet 的全部进程（按 pid 文件，避免误杀）
set -uo pipefail

MEET_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$MEET_DIR"

stop_one() {
  local name="$1" pidfile="$2"
  if [[ ! -f "$pidfile" ]]; then
    return
  fi
  local pid
  pid="$(cat "$pidfile" 2>/dev/null || true)"
  if [[ -z "${pid:-}" ]]; then
    rm -f "$pidfile"
    return
  fi
  if kill -0 "$pid" 2>/dev/null; then
    echo "停止 $name（pid $pid）..."
    kill -TERM "$pid" 2>/dev/null || true
    for _ in $(seq 1 50); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.1
    done
    if kill -0 "$pid" 2>/dev/null; then
      echo "$name 未在 5s 内退出，强制结束"
      kill -KILL "$pid" 2>/dev/null || true
    fi
  fi
  rm -f "$pidfile"
}

# 先停 WebRTC 服务，让 DVR 尽量完成收尾
stop_one "SRS" run/srs.pid
stop_one "弱网网关" run/netem.pid
stop_one "转码服务" run/transcoder.pid
stop_one "媒体索引" run/media.pid

# SRS 被强杀时可能留下转码子进程，按本项目 RTMP 端口精确匹配清理。
pkill -f "rtmp://127.0.0.1:11935/" 2>/dev/null || true

echo "已停止。"

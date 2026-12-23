#!/usr/bin/env bash
# 无头 Firefox 跑弱网自动化测试：虚拟摄像头/麦克风 + 网关 + 报告落盘
# 用法：scripts/run_weaknet_test.sh [run_id]
set -euo pipefail

MEET_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_ID="${1:-$(date +%Y%m%d-%H%M%S)}"
BASE="${BASE:-http://127.0.0.1:18080}"
API="${API:-http://127.0.0.1:11985}"
NETEM="${NETEM:-http://127.0.0.1:19900}"
TIMEOUT="${TIMEOUT:-240}"
FIREFOX_BIN="${FIREFOX_BIN:-firefox}"
TEST_QUERY="${TEST_QUERY:-autorun=1&netem=1}"

PROFILE="$MEET_DIR/run/firefox-$RUN_ID"
REPORT="$MEET_DIR/tests/results/weaknet-$RUN_ID.json"
FIREFOX_LOG="$MEET_DIR/run/firefox-$RUN_ID.log"

mkdir -p "$MEET_DIR/tests/results" "$MEET_DIR/run" "$PROFILE"

echo "== SRS Meet 弱网测试 =="
echo "run_id : $RUN_ID"
echo "页面   : $BASE/test.html?$TEST_QUERY&run=$RUN_ID"
echo "报告   : $REPORT"
echo

if ! command -v "$FIREFOX_BIN" >/dev/null 2>&1; then
  echo "找不到 Firefox：$FIREFOX_BIN"
  exit 1
fi
if ! curl -sf --max-time 3 "$API/api/v1/streams/" >/dev/null; then
  echo "SRS API 不可用：$API，先执行 scripts/start.sh"
  exit 1
fi
if ! curl -sf --max-time 3 "$NETEM/api/state" >/dev/null; then
  echo "弱网网关不可用：$NETEM，先执行 scripts/start.sh"
  exit 1
fi
if ! curl -sf --max-time 3 "$BASE/js/test.js" >/dev/null; then
  echo "测试页不可用：$BASE/test.html"
  exit 1
fi

# Firefox 在 Linux 上依赖 OpenH264 GMP 插件编码 H264。全新的临时 profile 里没有该插件，
# 结果就是视频轨能建立、SDP 能协商，但编码器不可用，SRS 侧 video_frames 恒为 0。
# 因此启动前从已有 profile 复制一份插件过来。
GMP_SRC=""
for d in "$HOME"/snap/firefox/common/.mozilla/firefox/*/gmp-gmpopenh264 \
         "$HOME"/.mozilla/firefox/*/gmp-gmpopenh264; do
  if [[ -d "$d" ]] && compgen -G "$d/*/libgmpopenh264.so" >/dev/null; then
    GMP_SRC="$d"
    break
  fi
done

GMP_VER=""
if [[ -n "$GMP_SRC" ]]; then
  rm -rf "$PROFILE/gmp-gmpopenh264"
  cp -r "$GMP_SRC" "$PROFILE/gmp-gmpopenh264"
  chmod -R u+rwX "$PROFILE/gmp-gmpopenh264" 2>/dev/null || true
  GMP_VER="$(cd "$PROFILE/gmp-gmpopenh264" && ls -1 | sort -V | tail -n 1)"
  echo "H264 编码器: OpenH264 $GMP_VER（已复制到测试 profile）"
else
  echo "警告：未找到 OpenH264 插件，Firefox 无法编码 H264，视频帧预计为 0"
fi

# 媒体源：默认用虚拟摄像头，保证无设备机器也能回归。
# 本机有真实摄像头时用 MEET_REAL_CAMERA=1 跑，测试的就是真实采集链路。
USE_REAL_CAMERA="${MEET_REAL_CAMERA:-0}"

# 无头浏览器默认使用虚拟媒体，避免依赖真实摄像头
cat > "$PROFILE/user.js" <<'EOF'
user_pref("media.navigator.permission.disabled", true);
user_pref("media.navigator.video.default_width", 640);
user_pref("media.navigator.video.default_height", 360);
user_pref("media.navigator.video.default_fps", 24);
user_pref("media.autoplay.default", 0);
user_pref("media.autoplay.blocking_policy", 0);
user_pref("media.peerconnection.ice.loopback", true);
user_pref("media.peerconnection.ice.obfuscate_host_addresses", false);
user_pref("browser.dom.window.dump.enabled", true);
user_pref("browser.shell.checkDefaultBrowser", false);
user_pref("browser.startup.homepage_override.mstone", "ignore");
user_pref("datareporting.policy.dataSubmissionEnabled", false);
user_pref("toolkit.telemetry.enabled", false);
user_pref("network.captive-portal-service.enabled", false);
user_pref("privacy.trackingprotection.enabled", false);
EOF

if [[ "$USE_REAL_CAMERA" == "1" ]]; then
  echo 'user_pref("media.navigator.streams.fake", false);' >> "$PROFILE/user.js"
  if ! compgen -G "/dev/video*" >/dev/null; then
    echo "警告：MEET_REAL_CAMERA=1 但未检测到 /dev/video*，浏览器会退回虚拟摄像头"
  else
    echo "媒体源：真实摄像头（$(ls /dev/video* | tr '\n' ' ')）"
  fi
else
  echo 'user_pref("media.navigator.streams.fake", true);' >> "$PROFILE/user.js"
  echo "媒体源：虚拟摄像头（如需真实设备，用 MEET_REAL_CAMERA=1）"
fi

if [[ -n "$GMP_VER" ]]; then
  {
    echo 'user_pref("media.gmp-gmpopenh264.enabled", true);'
    echo 'user_pref("media.gmp-gmpopenh264.autoupdate", false);'
    echo "user_pref(\"media.gmp-gmpopenh264.version\", \"$GMP_VER\");"
    echo "user_pref(\"media.gmp-gmpopenh264.lastUpdate\", $(date +%s));"
  } >> "$PROFILE/user.js"
fi

rm -f "$REPORT"
: > "$FIREFOX_LOG"

# Snap 版 Firefox 是 non-dumpable，且受 AppArmor 限制，外部 kill 会 EPERM，
# 沙箱内部按 PID 发信号也不稳定。用 systemd 用户单元托管后，
# systemctl kill 走 cgroup，能连同 -contentproc 子进程一起可靠回收。
FF_UNIT="meet-ff-$(echo "$RUN_ID" | tr -c 'A-Za-z0-9_.-' '-')"
USE_SYSTEMD=0
if command -v systemd-run >/dev/null 2>&1 && systemctl --user is-system-running >/dev/null 2>&1; then
  USE_SYSTEMD=1
fi

if (( USE_SYSTEMD )); then
  # 同名单元可能来自上一次同名测试，先清理再启动。
  systemctl --user stop "$FF_UNIT.service" >/dev/null 2>&1 || true
  systemctl --user reset-failed "$FF_UNIT.service" >/dev/null 2>&1 || true
  systemd-run --user --unit="$FF_UNIT" --collect --service-type=simple \
    --property=StandardOutput=append:"$FIREFOX_LOG" \
    --property=StandardError=append:"$FIREFOX_LOG" \
    "$FIREFOX_BIN" --headless --no-remote --new-instance \
    --profile "$PROFILE" \
    "$BASE/test.html?$TEST_QUERY&run=$RUN_ID" >/dev/null 2>&1
  echo "Firefox 单元 $FF_UNIT.service，等待测试完成（最长 ${TIMEOUT}s）…"
else
  setsid nohup "$FIREFOX_BIN" --headless --no-remote --new-instance \
    --profile "$PROFILE" \
    "$BASE/test.html?$TEST_QUERY&run=$RUN_ID" \
    >> "$FIREFOX_LOG" 2>&1 < /dev/null &
  echo "Firefox pid $!，等待测试完成（最长 ${TIMEOUT}s）…"
fi

browser_pids() {
  pgrep -f -- "--profile $PROFILE" 2>/dev/null || true
}

kill_browser() {
  local pids
  if (( USE_SYSTEMD )); then
    systemctl --user kill -s KILL "$FF_UNIT.service" >/dev/null 2>&1 || true
    sleep 1
    systemctl --user reset-failed "$FF_UNIT.service" >/dev/null 2>&1 || true
  fi
  # 兜底：如果仍有残留进程，再按 snap 沙箱规则处理。
  pids="$(browser_pids)"
  [[ -z "$pids" ]] && return 0
  local p
  for p in $pids; do
    kill -KILL "$p" 2>/dev/null || true
  done
}

cleanup() {
  kill_browser
}
trap cleanup EXIT

START=$(date +%s)
while true; do
  if [[ -s "$REPORT" ]]; then
    break
  fi
  if [[ -z "$(browser_pids)" ]]; then
    echo "Firefox 已退出，但没有生成报告。日志尾部："
    tail -n 30 "$FIREFOX_LOG" || true
    exit 1
  fi
  NOW=$(date +%s)
  if (( NOW - START > TIMEOUT )); then
    echo "等待超时（${TIMEOUT}s），未生成报告。"
    echo "检查：run/srs.log、run/netem.log、$FIREFOX_LOG"
    exit 1
  fi
  sleep 2
done

sleep 1
cleanup
trap - EXIT

echo
echo "== 测试报告摘要 =="
python3 - "$REPORT" <<'PY'
import json
import sys

with open(sys.argv[1], "r", encoding="utf-8") as f:
    r = json.load(f)

print("run_id :", r.get("run_id"))
print("ok     :", r.get("ok"), "" if r.get("ok") else ("error=" + str(r.get("error"))))
print("netem  :", r.get("netem"), "eip=", r.get("eip"))
print("重连   :", r.get("reconnects"))
print()
head = f"{'阶段':<14}{'上行kbps':>10}{'下行kbps':>10}{'发送丢包':>10}{'接收丢包':>10}{'RTT':>8}{'抖动':>8}{'帧率':>6}{'质量分':>7}{'ABR':>5}"
print(head)
print("-" * len(head))
for p in r.get("phases", []):
    s = p.get("summary", {})
    abr = ("L%d" % s.get("abrLevel")) if s.get("abrEnabled") else "关"
    print(
        f"{p.get('label', p.get('name')):<14}"
        f"{s.get('pubKbps', 0):>10}"
        f"{s.get('subKbps', 0):>10}"
        f"{(str(s.get('pubLossPct', 0)) + '%'):>10}"
        f"{(str(s.get('subLossPct', 0)) + '%'):>10}"
        f"{(str(s.get('rttMs', 0)) + 'ms'):>8}"
        f"{(str(s.get('jitterMs', 0)) + 'ms'):>8}"
        f"{s.get('fps', 0):>6}"
        f"{s.get('score', 0):>7}"
        f"{abr:>5}"
    )
print()
print("完整报告：", sys.argv[1])
PY

echo
echo "latest.json 已同步；可用 curl $NETEM/api/results/latest 查看。"

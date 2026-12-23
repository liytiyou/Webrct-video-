#!/usr/bin/env bash
# 启动 SRS Meet：SRS + 弱网网关 + 媒体索引
set -euo pipefail

MEET_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRS_BIN="${SRS_BIN:-$MEET_DIR/../srs-develop/trunk/objs/srs}"

detect_ip() {
  # 优先物理网卡的 RFC1918 地址：VPN 的 tun/FlClash 网卡会被默认路由选中，
  # 但它的地址（如 28.0.0.1）浏览器根本连不上，会导致 WebRTC 一直连不通。
  local dev ip
  for dev in $(ip -4 -o addr show scope global 2>/dev/null | awk '{print $2}'); do
    case "$dev" in
      docker*|veth*|br-*|tun*|tap*|utun*|FlClash*|clash*) continue ;;
    esac
    ip=$(ip -4 -o addr show dev "$dev" scope global 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | head -1)
    if [[ "$ip" =~ ^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.) ]]; then
      echo "$ip"
      return
    fi
  done
  ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src"){print $(i+1); exit}}'
}
# WebRTC candidate 必须是浏览器能访问到的网卡地址；127.0.0.1 会被 Firefox 过滤。
CANDIDATE="${CANDIDATE:-$(detect_ip)}"
CANDIDATE="${CANDIDATE:-127.0.0.1}"
ENABLE_NETEM="${ENABLE_NETEM:-1}"
# 浏览器只在安全上下文（HTTPS 或 localhost）里开放摄像头/麦克风。
# 用手机或另一台电脑通过 http://<内网IP> 访问时必须开 HTTPS。
ENABLE_HTTPS="${MEET_HTTPS:-0}"
HTTPS_SITE_PORT="${HTTPS_SITE_PORT:-18443}"
HTTPS_API_PORT="${HTTPS_API_PORT:-11986}"
CERT_KEY="$MEET_DIR/run/server.key"
CERT_CRT="$MEET_DIR/run/server.crt"

mkdir -p "$MEET_DIR/run" "$MEET_DIR/run/fflog" "$MEET_DIR/web/dvr" "$MEET_DIR/web/vod" "$MEET_DIR/tests/results"
cd "$MEET_DIR"

if [[ ! -x "$SRS_BIN" ]]; then
  echo "找不到 SRS 可执行文件：$SRS_BIN"
  echo "请先在 srs-develop/trunk 下执行：./configure --srt=off && make -j4"
  exit 1
fi

port_open() {
  (echo > "/dev/tcp/127.0.0.1/$1") >/dev/null 2>&1
}

# 生成带 IP SAN 的自签证书。自签证书在手机上需要手动点“继续访问”，
# 但足以让页面进入安全上下文，从而允许调用摄像头。
if [[ "$ENABLE_HTTPS" == "1" ]]; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 825 \
    -keyout "$CERT_KEY" -out "$CERT_CRT" \
    -subj "/C=CN/O=SRS Meet/CN=$CANDIDATE" \
    -addext "subjectAltName=IP:$CANDIDATE,IP:127.0.0.1,DNS:localhost" >/dev/null 2>&1 || {
      echo "生成自签证书失败，请确认已安装 openssl"
      exit 1
    }
  export SRS_HTTP_SERVER_HTTPS_ENABLED=on
  export SRS_HTTP_SERVER_HTTPS_LISTEN="$HTTPS_SITE_PORT"
  export SRS_HTTP_SERVER_HTTPS_KEY="$CERT_KEY"
  export SRS_HTTP_SERVER_HTTPS_CERT="$CERT_CRT"
  export SRS_HTTP_API_HTTPS_ENABLED=on
  export SRS_HTTP_API_HTTPS_LISTEN="$HTTPS_API_PORT"
  export SRS_HTTP_API_HTTPS_KEY="$CERT_KEY"
  export SRS_HTTP_API_HTTPS_CERT="$CERT_CRT"
fi

if [[ -f run/srs.pid ]] && kill -0 "$(cat run/srs.pid)" 2>/dev/null; then
  echo "SRS 已在运行（pid $(cat run/srs.pid)）"
else
  echo "启动 SRS（candidate=$CANDIDATE）..."
  SRS_RTC_SERVER_CANDIDATE="$CANDIDATE" setsid nohup "$SRS_BIN" -c "$MEET_DIR/conf/srs.meet.conf" > "$MEET_DIR/run/srs.log" 2>&1 < /dev/null &
  echo $! > run/srs.pid
fi

for i in $(seq 1 50); do
  if port_open 18080 && port_open 11985; then break; fi
  sleep 0.1
done
if ! port_open 18080; then
  echo "SRS 启动失败，查看 run/srs.log："
  tail -n 30 run/srs.log || true
  exit 1
fi

if [[ "$ENABLE_NETEM" == "1" ]]; then
  if [[ -f run/netem.pid ]] && kill -0 "$(cat run/netem.pid)" 2>/dev/null; then
    echo "弱网网关已在运行（pid $(cat run/netem.pid)）"
  else
    # 优先用 C++ 网关（media/netgw），协议与 Python 版完全兼容；
    # 没有编译产物时回退到 netem/netem_gateway.py，方便 A/B 对照。
    NETEM_BIN="${NETEM_BIN:-$MEET_DIR/../media/build/bin/netgw}"
    export NETEM_RESULTS="${NETEM_RESULTS:-$MEET_DIR/tests/results}"
    # 上游必须用本机网卡地址回连 SRS：若走 127.0.0.1，SRS 在 STUN 响应里报给浏览器的
    # 映射地址就是 127.0.0.1，浏览器会丢弃响应，ICE 永远停在 checking。
    export NETEM_UPSTREAM="${NETEM_UPSTREAM:-$(detect_ip):18000}"
    if [[ -x "$NETEM_BIN" ]]; then
      echo "启动弱网网关（C++，UDP 19000 -> 18000，控制 19900）..."
      setsid nohup "$NETEM_BIN" > "$MEET_DIR/run/netem.log" 2>&1 < /dev/null &
    else
      echo "启动弱网网关（Python，UDP 19000 -> 18000，控制 19900）..."
      setsid nohup python3 "$MEET_DIR/netem/netem_gateway.py" > "$MEET_DIR/run/netem.log" 2>&1 < /dev/null &
    fi
    echo $! > run/netem.pid
  fi
else
  echo "已跳过弱网网关（ENABLE_NETEM=0）"
fi

# 阶段二：C++ 转码服务。SRS conf 里的 CLI transcode 需要关掉，避免重复产出 _sd/_ld。
ENABLE_TRANSCODER="${ENABLE_TRANSCODER:-1}"
TRANSCODER_BIN="${TRANSCODER_BIN:-$MEET_DIR/../media/build/bin/transcoder}"
if [[ "$ENABLE_TRANSCODER" == "1" && -x "$TRANSCODER_BIN" ]]; then
  if [[ -f run/transcoder.pid ]] && kill -0 "$(cat run/transcoder.pid)" 2>/dev/null; then
    echo "转码服务已在运行（pid $(cat run/transcoder.pid)）"
  else
    echo "启动 C++ 转码服务（控制 19950，自动转码 pub-*）..."
    TC_HTTP="${TC_HTTP:-0.0.0.0:19950}" \
    TC_SRS_API="${TC_SRS_API:-http://127.0.0.1:11985}" \
    TC_SRS_RTMP="${TC_SRS_RTMP:-rtmp://127.0.0.1:11935}" \
    TC_APP="${TC_APP:-rtc-netlab}" \
    TC_PREFIX="${TC_PREFIX:-pub-}" \
    setsid nohup "$TRANSCODER_BIN" > "$MEET_DIR/run/transcoder.log" 2>&1 < /dev/null &
    echo $! > run/transcoder.pid
  fi
elif [[ "$ENABLE_TRANSCODER" == "1" ]]; then
  echo "未找到 $TRANSCODER_BIN，跳过 C++ 转码服务（SRS conf 内 CLI 转码若关闭则无低码率档）"
else
  echo "已跳过 C++ 转码服务（ENABLE_TRANSCODER=0）"
fi

if [[ -f run/media.pid ]] && kill -0 "$(cat run/media.pid)" 2>/dev/null; then
  echo "媒体索引已在运行（pid $(cat run/media.pid)）"
else
  setsid nohup python3 "$MEET_DIR/scripts/media_index.py" > "$MEET_DIR/run/media.log" 2>&1 < /dev/null &
  echo $! > run/media.pid
fi

sleep 0.3
cat <<EOF

SRS Meet 已启动：
  首页       http://localhost:18080/
  会议房间   http://localhost:18080/room.html?room=demo&name=alice
  监控面板   http://localhost:18080/monitor.html
  弱网测试   http://localhost:18080/test.html
  HLS 回放   http://localhost:18080/play.html
  弱网控制   http://localhost:19900/api/state
  转码控制   http://localhost:19950/api/status
  SRS API    http://localhost:11985/api/v1/streams/
  Prometheus http://localhost:19972/metrics
  日志       run/srs.log  run/netem.log  run/transcoder.log

当前 WebRTC candidate：$CANDIDATE
局域网访问：http://$CANDIDATE:18080/
EOF

if [[ "$ENABLE_HTTPS" == "1" ]]; then
  cat <<EOF

已开启 HTTPS（手机/局域网可用摄像头，首次访问需手动信任自签证书）：
  会议房间   https://$CANDIDATE:$HTTPS_SITE_PORT/room.html?room=demo&name=alice
  首页       https://$CANDIDATE:$HTTPS_SITE_PORT/
  SRS API    https://$CANDIDATE:$HTTPS_API_PORT/api/v1/streams/
  弱网控制   https://$CANDIDATE:$HTTPS_API_PORT/api/v1/netem/state（SRS 代理到本机 19900）
  证书       $CERT_CRT
EOF
else
  cat <<EOF

提示：浏览器只在 HTTPS 或 localhost 下允许摄像头。
      手机或另一台电脑要开会，请用 MEET_HTTPS=1 ./scripts/start.sh 启动。
EOF
fi

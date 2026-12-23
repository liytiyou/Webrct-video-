#!/usr/bin/env bash
# 用 FFmpeg 把 DVR 录制文件转成 3 档码率的 HLS VOD（含 master.m3u8）
# 用法：scripts/make_vod.sh web/dvr/rtc/demo/alice.20261216xxxx.mp4 ["会议回放标题"]
set -euo pipefail

MEET_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
INPUT="${1:-}"
TITLE="${2:-}"

if [[ -z "$INPUT" ]]; then
  echo "用法：$0 <录制文件.mp4> [标题]"
  exit 1
fi
if [[ ! -f "$INPUT" ]]; then
  INPUT="$MEET_DIR/$INPUT"
fi
if [[ ! -f "$INPUT" ]]; then
  echo "文件不存在：$INPUT"
  exit 1
fi
if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "未找到 ffmpeg"
  exit 1
fi

BASE="$(basename "${INPUT%.*}")"
SLUG="$(echo "$BASE" | tr -c 'A-Za-z0-9._-' '-' | cut -c1-48)"
STAMP="$(date +%Y%m%d-%H%M%S)"
OUT="$MEET_DIR/web/vod/${STAMP}-${SLUG}"
mkdir -p "$OUT"

if [[ -z "$TITLE" ]]; then
  TITLE="$BASE"
fi

# 三档：640x360@900k / 480x270@500k / 320x180@250k
render() {
  local dir="$1" w="$2" h="$3" vb="$4" ab="$5" fps="$6"
  mkdir -p "$OUT/$dir"
  ffmpeg -hide_banner -loglevel warning -y -i "$INPUT" \
    -map 0:v:0 -map 0:a:0? \
    -vf "scale=w=${w}:h=${h}:force_original_aspect_ratio=decrease" \
    -c:v libx264 -preset veryfast -profile:v main -pix_fmt yuv420p \
    -b:v "${vb}k" -maxrate "$((vb * 11 / 10))k" -bufsize "$((vb * 2))k" \
    -r "$fps" -g "$((fps * 2))" -keyint_min "$((fps * 2))" -sc_threshold 0 \
    -force_key_frames "expr:gte(t,n_forced*2)" \
    -c:a aac -b:a "${ab}k" -ar 44100 -ac 2 \
    -f hls -hls_time 2 -hls_playlist_type vod -hls_flags independent_segments \
    -hls_segment_filename "$OUT/$dir/seg_%03d.ts" \
    "$OUT/$dir/index.m3u8"
}

echo "生成 640p..."
render 640p 640 360 900 96 24
echo "生成 480p..."
render 480p 480 270 500 64 24
echo "生成 320p..."
render 320p 320 180 250 48 24

cat > "$OUT/master.m3u8" <<EOF
#EXTM3U
#EXT-X-VERSION:3
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-STREAM-INF:BANDWIDTH=1050000,AVERAGE-BANDWIDTH=900000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2"
640p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=600000,AVERAGE-BANDWIDTH=500000,RESOLUTION=480x270,CODECS="avc1.4d401e,mp4a.40.2"
480p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=330000,AVERAGE-BANDWIDTH=250000,RESOLUTION=320x180,CODECS="avc1.4d401e,mp4a.40.2"
320p/index.m3u8
EOF

python3 - "$OUT" "$TITLE" "$INPUT" <<'PY'
import json, os, sys, time
out, title, src = sys.argv[1:4]
meta = {
    "title": title,
    "created": time.strftime("%Y-%m-%d %H:%M:%S"),
    "source": os.path.basename(src),
    "renditions": ["640p", "480p", "320p"],
}
with open(os.path.join(out, "meta.json"), "w", encoding="utf-8") as f:
    json.dump(meta, f, ensure_ascii=False, indent=2)
PY

REL="${OUT#$MEET_DIR/web}"
echo "完成：$OUT"
echo "播放：http://localhost:18080${REL}/master.m3u8"
echo "回放页：http://localhost:18080/play.html"

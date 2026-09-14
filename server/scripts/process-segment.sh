#!/usr/bin/env bash
# Finalize derived MP4, thumbnail and metadata atomically; never modify the source.
# Requires ffmpeg, ffprobe and Bun (already used by the backend).
set -euo pipefail

if [ "$#" -ne 1 ] || [ ! -f "$1" ]; then
    echo "Usage: process-segment.sh <existing-segment.mp4>" >&2
    exit 1
fi
SEGMENT="$1"
DIR=$(dirname "$SEGMENT")
BASE=$(basename "$SEGMENT" .mp4)
FASTSTART="${DIR}/${BASE}_faststart.mp4"
THUMB="${DIR}/${BASE}_thumb.jpg"
META="${DIR}/${BASE}_meta.json"
# Same filesystem as the destinations: rename cannot expose a partial output.
WORK=$(mktemp -d "${DIR}/.process-segment.XXXXXX")
cleanup() { rm -rf -- "$WORK"; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

echo "[process-segment] Processing: $SEGMENT"
ffmpeg -hide_banner -loglevel error -nostdin -y -i "$SEGMENT" -map 0 -c copy -movflags +faststart "$WORK/video.mp4"
test -s "$WORK/video.mp4"

# ffmpeg can exit successfully without writing a frame when seeking past EOF.
ffmpeg -hide_banner -loglevel error -nostdin -y -i "$WORK/video.mp4" -ss 5 -frames:v 1 -q:v 3 -vf 'scale=480:-1' "$WORK/thumb.jpg" || true
if [ ! -s "$WORK/thumb.jpg" ]; then
    ffmpeg -hide_banner -loglevel error -nostdin -y -i "$WORK/video.mp4" -frames:v 1 -q:v 3 -vf 'scale=480:-1' "$WORK/thumb.jpg" || true
fi
HAS_THUMBNAIL=false
if [ -s "$WORK/thumb.jpg" ]; then HAS_THUMBNAIL=true; fi
export HAS_THUMBNAIL

# Parse data on stdin rather than interpolating media metadata into source code.
ffprobe -v error -show_format -show_streams -of json "$WORK/video.mp4" | bun -e '
const probe = JSON.parse(await Bun.stdin.text());
const format = probe.format ?? {}, streams = probe.streams ?? [];
const video = streams.find(s => s.codec_type === "video") ?? {};
const audio = streams.find(s => s.codec_type === "audio") ?? {};
console.log(JSON.stringify({
  duration: Number(format.duration ?? 0), size: Number(format.size ?? 0),
  bitrate: Number(format.bit_rate ?? 0), video_codec: video.codec_name ?? null,
  width: Number(video.width ?? 0), height: Number(video.height ?? 0),
  audio_codec: audio.codec_name ?? null, has_thumbnail: process.env.HAS_THUMBNAIL === "true"
}, null, 2));' > "$WORK/meta.json"

# Publish only finished outputs. Earlier failures leave any previous outputs intact.
mv -f -- "$WORK/video.mp4" "$FASTSTART"
if [ "$HAS_THUMBNAIL" = true ]; then mv -f -- "$WORK/thumb.jpg" "$THUMB"; fi
mv -f -- "$WORK/meta.json" "$META"
echo "[process-segment] Done: $FASTSTART"

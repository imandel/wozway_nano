#!/usr/bin/env bash
# Post-process a completed MediaMTX fMP4 segment:
#   1. Remux to regular MP4 with faststart (seekable) → *_faststart.mp4
#   2. Extract a thumbnail at ~5s → *_thumb.jpg
#   3. Write a metadata JSON sidecar → *_meta.json
#   Original fMP4 is kept as-is.
#
# Usage: process-segment.sh <segment_path>
# Called by MediaMTX runOnRecordSegmentComplete

set -euo pipefail

SEGMENT="$1"

if [ ! -f "$SEGMENT" ]; then
    echo "[process-segment] File not found: $SEGMENT" >&2
    exit 1
fi

echo "[process-segment] Processing: $SEGMENT"

DIR=$(dirname "$SEGMENT")
BASE=$(basename "$SEGMENT" .mp4)
TMP="${DIR}/${BASE}_faststart.mp4"
THUMB="${DIR}/${BASE}_thumb.jpg"
META="${DIR}/${BASE}_meta.json"

# 1. Remux with faststart (copy codecs, just move moov atom)
ffmpeg -y -i "$SEGMENT" -c copy -movflags +faststart "$TMP" 2>/dev/null
if [ $? -ne 0 ]; then
    echo "[process-segment] ERROR: ffmpeg remux failed for $SEGMENT" >&2
    rm -f "$TMP"
    exit 1
fi

# 2. Extract thumbnail at ~5s (or first frame if shorter)
ffmpeg -y -i "$TMP" -ss 5 -frames:v 1 -q:v 3 -vf "scale=480:-1" "$THUMB" 2>/dev/null || \
ffmpeg -y -i "$TMP" -frames:v 1 -q:v 3 -vf "scale=480:-1" "$THUMB" 2>/dev/null || true

# 3. Write metadata JSON via ffprobe
PROBE=$(ffprobe -v error -show_format -show_streams -of json "$TMP" 2>/dev/null)
python3 -c "
import json, sys
probe = json.loads('''$PROBE''')
fmt = probe.get('format', {})
streams = probe.get('streams', [])
video = next((s for s in streams if s.get('codec_type') == 'video'), {})
audio = next((s for s in streams if s.get('codec_type') == 'audio'), {})
meta = {
    'duration': float(fmt.get('duration', 0)),
    'size': int(fmt.get('size', 0)),
    'bitrate': int(fmt.get('bit_rate', 0)),
    'video_codec': video.get('codec_name'),
    'width': int(video.get('width', 0)),
    'height': int(video.get('height', 0)),
    'audio_codec': audio.get('codec_name'),
    'has_thumbnail': True,
}
json.dump(meta, sys.stdout, indent=2)
" > "$META" 2>/dev/null || true

# 4. Keep original fMP4, rename faststart version alongside it
FASTSTART="${DIR}/${BASE}_faststart.mp4"
# TMP is already at this path, so just leave it
# (TMP == FASTSTART by construction)

SIZE_MB=$(du -m "$FASTSTART" | cut -f1)
echo "[process-segment] Done: $FASTSTART (${SIZE_MB}MB)"

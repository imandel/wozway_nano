# Frame stamps and the analysis channel (v1)

Real-time analyzers and the console must agree on *which frame* a result belongs to. LiveKit's frame metadata
can't be attached by the Android SDK (2.28.2–2.31.0) and the Python SDK reports a zero timestamp on received
frames, so the phone stamps an ID **into the picture**, in a corner outside both lenses: Front, Back, Both and
Sphere never sample it; Raw shows it as a small checker in the top-left. Every subscriber (Python analyzers, the
browser console, the server's live-view recordings) reads the same pixels.

## 1. The stamp

- **Where:** the top-left corner of the packed dual-fisheye frame *as transmitted* (pixel row 0 = top of the image).
  The lens circles are centred at (W/4, H/2) and (3W/4, H/2) with radius ≈ W/4 = H/2, so the corner is outside both.
- **Block size:** `b = max(4, round(H / 60))` pixels, where H is the height of the frame being read
  (16 px at 960, 22 at 1328, 14 at 832, 11 at 640). `round` is half up, `floor(H/60 + 0.5)` (Kotlin
  `roundToInt`, JS `Math.round`; **not** Python's `round`, which is half-to-even: 270 px gives 5, not 4).
  WebRTC may downscale the stream; the stamp scales with it (see §2 for scales where b stops being whole).
- **Grid:** 8 columns × 6 rows of b×b blocks starting at (0, 0). The region is 8b × 6b
  (128 × 96 px at 1920×960); its inner corner stays ≥ 0.04·H outside the lens circle.
- **Row 0 (sync):** columns 0–7 = white, black, white, black, white, black, white, black.
- **Rows 1–5 (data):** 40 bits, row-major, most significant bit first: bits 0–31 are the **stamp**, bits 32–39 a
  **CRC-8** (CRC-8/SMBUS: polynomial 0x07, initial value 0x00, no reflection, no final XOR; check value of "123456789" = 0xF4) over the stamp's 4 bytes, big-endian.
- **Bit values:** 1 = white (RGB 255,255,255), 0 = black (0,0,0). Grey only, so 4:2:0 chroma doesn't matter.
- **Stamp value:** the frame's **camera timestamp on the phone's wall clock**: at the first frame of a publication the
  phone pairs the camera's clock with its own wall clock (`System.currentTimeMillis`), and every frame's stamp is
  that anchor plus the camera-clock time since it, `mod 2^32` ms (wraps every 49.7 days). Stamps are unique and
  strictly increasing within a publication, spaced by the camera's frame interval (≈ 33 ms); a new publication or a
  camera-clock re-sync starts a new anchor. Using USB arrival times instead collided (frames arrive in bursts ~5 ms
  apart). The stamp is in the **phone's clock**, which is not synchronised with other machines (measured ~2.3 s
  ahead of a Mac); compare stamps with each other, or correct with a measured phone-clock offset. It precedes the
  frame's arrival at the phone by the camera pipeline's fixed delay (~150 ms), and is not an exposure time.

## 2. Reading it

1. Compute b = round(H/60) (half up) from the height of the frame being read. If b < 4 (H < 210), there is
   no readable stamp. Read with pitch p = b; if that fails and |H/60 − b| ≥ 0.1, read again with the exact
   pitch p = H/60. (A downscaled stream keeps the *source* block size scaled: Full 2656×1328 has b = 22, so
   at 664×332 the blocks are 5.5 px and round(332/60) = 6 drifts 3.75 px by column 7. 1920×960 and its
   WebRTC scales 1440×720, 960×480, 720×360, 480×240 are exact either way.)
2. For each block (row r, column c), sum the luma of its central window: size s = max(2, floor(p/2)),
   offset o = floor((p − s)/2), rows floor(r·p) + o … + s, columns floor(c·p) + o … + s. Luma of RGB is
   `(77R + 150G + 29B + 128) >> 8`; grey/Y is used as is. (Integer sums keep the readers bit-identical.)
3. Threshold T = midpoint of the mean of the four sync whites and the mean of the four sync blacks. Require
   the darkest sync white minus the brightest sync black ≥ 40 grey levels, every sync white above T and every
   sync black below T. A data block is 1 when its mean is above T.
4. Read the 40 bits, check the CRC. On any failure the frame has no stamp (return null; never guess). Both
   pitches are CRC-checked; random data passes CRC-8 about 1 time in 256, and only after a valid sync row.

Reference implementations: Kotlin writer `android_app/media/.../FrameStamp.kt` (encoder + tests), Python reader
`wizbots/wozway.py` (`read_frame_stamp`, also `draw_frame_stamp` for tests), JS reader
`server/frontend/frame-stamp.js` (also `drawFrameStamp`), command line `bun server/tools/read-frame-stamps.ts
frame.ppm …` (P5/P6 files). Test vectors shared by all: stamp `0x00000000` → CRC `0x00`; stamp `0x12345678` →
CRC `0x1C`; stamp `0xFFFFFFFF` → CRC `0xDE`. Rows 0–5 for `0x12345678` (1 = white):
`10101010 00010010 00110100 01010110 01111000 00011100`.

## 3. The analysis channel

Analyzers send results over their existing **wizard WebSocket** (same rig key, same connection as `speak`). The
server validates, **logs** them in the active session's log and **relays** them to every other wizard connection
on the stream (the consoles). No new transport, no new LiveKit permissions.

```json
{ "type": "analysis", "source": "hands-v1", "kind": "frame", "frame": 3141592653, "at": 1796345239011,
  "shapes": [ { "line": [[12.5, -3.0], [14.0, -2.5]], "color": "#ffcc00", "width": 2 },
              { "points": [[12.5, -3.0]], "color": "#ff4d4d", "size": 6 },
              { "label": "right hand 0.91", "at": [12.5, -6.0] } ],
  "data": { "anything": "opaque, logged, not drawn" } }
```

- `source`: `^[a-z0-9][a-z0-9._-]{0,39}$`. `kind`: `"frame"` (per-frame results, replace the previous ones from the
  same source) or `"event"` (discrete; shown for 2 s and logged). Optional `name` (same pattern as `source`) says
  what happened, e.g. `"picked_up"`; the console's status line shows it.
- `frame`: the stamp of the analyzed frame (uint32), or null (or absent) when the frame had none.
- `at`: the analyzer's epoch **milliseconds** when it produced the result (2000–2100; seconds are rejected).
- `shapes` (optional, ≤ 64), each exactly one of: `{points: [dir…], color?, size?}` (1–64 directions, size
  1–20), `{line: [dir…], color?, width?}` (2–64 directions, width 1–10), `{label: text, at: dir, color?}`
  (1–80 printable characters). `color` `#rrggbb`. A direction is `[yaw, pitch]`, |yaw| ≤ 360, |pitch| ≤ 90.
  `data` (optional): any JSON object ≤ 8 KB. Whole message ≤ 16 KB; ≤ 60 messages/s per connection.
  Unknown fields are rejected. A bad or over-rate message gets `{type: "error", message: "Invalid analysis: …"}`
  (at most one error a second per connection) and is neither relayed nor logged.
- **Directions** are `[yaw, pitch]` in degrees in the **camera frame** used by `server/frontend/projection-math.js`
  (yaw 0 / pitch 0 = the front lens's axis, the Front view preset; yaw 180 = the back lens). They are converted to
  and from packed-frame pixels with the same lens model as `directionToPackedUV`, so the console draws them in any
  view (Front, Back, Both, Sphere, Raw) with the current mount/level rotation applied. As vectors: x right, y up,
  z = front lens axis; `[cos p·sin y, sin p, cos p·cos y]`. Python: `pixel_to_direction(x, y, W, H)` and
  `direction_to_pixel(yaw, pitch, W, H)` in `wizbots/wozway.py`, continuous pixel coordinates (pixel (col, row)
  has its centre at (col + 0.5, row + 0.5)); JS: `packedUVToDirection` / `directionToPackedUV`. Both default to
  the generic lens model (200°, circles at W/4 and 3W/4, radius W/4). When the console uses the camera-reported
  circles ("SDK V1 circles" in Adjust view), its Raw drawing can differ from an analyzer's default model by a few
  pixels near the rim; the perspective views don't depend on the circles.
- The server logs `{type: "analysis", server_timestamp, source, kind, [name], frame, at, shapes, data}` (`data`
  null when absent) in a sibling `<session>_analysis.jsonl` file (backed up to R2 alongside `_events.jsonl`),
  writing one `{type: "analysis_source", source, file}` pointer line into `_events.jsonl` the first time each
  source appears so playback telemetry stays bounded. It relays the validated message (plus `server_timestamp`)
  to the other wizards on the stream, never back to the sender nor to the phone. A console whose socket has more
  than 256 KB queued skips analysis messages rather than being disconnected by backpressure.

## 4. The console

- Reads the stamp of each displayed frame on the GPU, from the texture it already uploads for the projection: an
  8×6 pass averaging each block's central half (4×4 bilinear taps) and a 192-byte `readPixels`; no canvas copy
  of the video. Every frame while any source sent a result in the last 2 s; otherwise once a second, for
  Setup → Viewer diagnostics ("frame stamps: N/M read · step 33 ms").
- Buffers recent results per source (≈ 2 s, ≤ 16 sources). Draws, for each source, the latest `frame` result
  whose stamp is ≤ the displayed frame's stamp and within 200 ms of it (stamp arithmetic mod 2^32). With no
  stamps (the displayed frame has none, or the source sends `frame: null`) it falls back to the most recent
  result ≤ 500 ms old by this browser's receipt time. Stamps are never compared with the browser's clock.
- **Live decisions HUD** (top-right of the view): for slow semantic sources (~1–2 Hz) that include `data.answers`
  (the `noul` / `choice` / `score` map from Gemini Decisions or Decision 3.0, plus optional `data.tones` map of
  `good` | `alert` | `neutral` and `data.latency_ms`), the console renders a projector-readable probability panel
  kept visible for up to 5 s regardless of the 200 ms spatial matching window.
- **Event toast** (top-left of the view): `kind: "event"` messages (with optional `data.prompt` or `data.detail`)
  show a brief banner for 4.5 s.
- Shows a small status per source, bottom-left of the view: `● src · frame −66 ms` (matched, 66 ms older than
  the displayed frame), `● src · 485 ms` (fresh HUD source), `○ src · unmatched · 120 ms old`,
  `◌ src · ahead of video 340 ms` (results for frames not shown yet), `★ src · picked_up · 0.8 s ago`,
  `· src · no current result · 1.4 s`.

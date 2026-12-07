# WizBots

Async Python bots for authenticated WozWay control, sensors, and optional **official
LiveKit Python SDK** media. No RTSP, PyAV, or hardware access is used by the client.

## Run

Set `WIZARD_SHARED_SECRET` in your environment using your normal secret-management
mechanism. It must match the backend's rig key. **Never put the key in a command
argument, URL, query string, or source file.** `WizardClient(..., shared_secret=key)`
is also available for embedding applications. The client does not print keys/tokens.

From this directory:

```sh
uv run periodic_prompt.py --server https://wozway.example.com
uv run gps_narrator.py --server https://wozway.example.com --csv example_route.csv
uv run motion_alerts.py --server https://wozway.example.com --speed-limit 13.4
uv run stream_watcher.py --server https://wozway.example.com
uv run overlay_demo.py --server https://wozway.example.com   # draws on every console view
```

These examples **send speech when run against a rig**. For offline tests only:

```sh
uv run test_wozway.py
```

Inline uv metadata installs each example's dependencies. Control-only scripts need
`websockets>=15,<16`. Media additionally needs `livekit>=1.1.18,<2`, `httpx>=0.28,<1`, and
`numpy>=1.26,<3`; the watcher uses headless OpenCV for image analysis.

## Transport and authentication

- HTTP(S) and WS(S) base URLs work, including bracketed IPv6, explicit ports and
  reverse-proxy path prefixes, e.g. `wss://[2001:db8::1]:443/rig`.
- Bare public hosts use TLS **even with an explicit port**. Bare `localhost`,
  loopback IPs, RFC1918 IPs, IPv6 ULA/link-local addresses use cleartext. Unbracketed
  IPv6, URL userinfo, query strings, fragments, and zone escapes are rejected.
- Explicit public `ws://` / `http://` is refused. Constructor-only
  `allow_insecure=True` is a deliberate debug override, also applied to the returned
  LiveKit URL. There is no insecure CLI flag in the examples.
- Loopback/private cleartext is intended only for a **trusted isolated development
  LAN**. It sends the rig key unencrypted: private IP does not imply a secure network.
  Use TLS for shared networks. Private DNS names aren't automatically trusted.
- Control upgrades send `Authorization: Bearer …`. Media fetches
  `/api/viewer-credentials?stream=live%2Fstream` with the same header. With a prefix
  such as `/rig`, both endpoints are under that prefix; the proxy must strip it.
- Credential requests are asynchronous, reject redirects and environment proxies,
  have a 10-second total deadline / 5-second HTTP operation timeout, and accept at
  most 64 KiB of uncompressed JSON. Compressed responses are refused. Control
  WebSockets also disable proxies/redirects and bound message/queue sizes.
- The SDK receives only the short-lived viewer token, not the shared rig key. The
  returned LiveKit URL is checked for secure transport and must not contain URL
  credentials, a query, or a fragment. RTC/ICE transport is managed by LiveKit.

## Client API

```python
# /// script
# requires-python = ">=3.11"
# dependencies = ["websockets>=15,<16", "livekit>=1.1.18,<2", "httpx>=0.28,<1", "numpy>=1.26,<3"]
# ///
import asyncio
from wozway import WizardClient

async def main():
    async with WizardClient("localhost:3002") as client:
        # Synchronous access starts one lazy asyncio media task. First reads are None.
        client.video_frame()
        async for sensors in client.sensor_updates():
            frame = client.video_frame()  # fresh owned H×W×3 BGR uint8 numpy array, or None
            rms = client.audio_rms()      # fresh normalized PCM RMS, or None (unknown)
            # Analyze locally here; await client.speak(text) makes one immediate attempt.

asyncio.run(main())
```

Use one client on its entered asyncio loop, not from other threads. Media reads
outside the context raise `RuntimeError`. A client is single-use. Long/blocking
analysis should not block the loop, which services heartbeats and media reads.

- `sensor_updates()` is an async iterator over sensor dictionaries (GPS `location`,
  IMU `imu`). The queue holds at most 32 updates by default, dropping the oldest;
  it clears on disconnect and the iterator terminates on close.
- `speak(text)` preserves the server's `command` / `speak` shape. It never queues
  across a disconnect or retries a failed send. `ConnectionError` means dropped
  **or delivery uncertain**; do not retry the same mutation. There is no delivery
  acknowledgement/dedup guarantee. GPS waypoints are consumed before attempting
  speech, favoring no duplicate speech over guaranteed narration.
- Control and media independently reconnect with bounded exponential delay
  (0.5–8 seconds, reset after a stable 30-second connection). Initial control
  connection failure raises; later failures reconnect. Backend JSON heartbeat
  pings receive pongs; WebSocket protocol pings are also enabled.
- `connected` describes the control socket; `media_connected` describes the room,
  **not whether the phone has tracks**. `media_error` is a sanitized exception
  category; `None` after room join is not proof of media reception.
- Auto-subscribe is disabled. Only participant identity **`phone`**, as minted by
  `server/index.ts`, and sources **camera/microphone** are subscribed. Other wizards
  (including push-to-talk audio) and screen shares are ignored. Nothing is published.
- One latest sample per medium and SDK stream capacity 1; no recording or frame
  backlog. Images are BGR (not RGB), copied for callers. Samples older than 2 seconds
  return `None` (constructor `sample_max_age` changes this). Both samples clear on
  disconnect; a track ending/unsubscribing clears its sample immediately.
- `audio_rms() is None` means unavailable/stale; **0.0 is measured silence**. The
  watcher explicitly handles unknown audio. No phone microphone permission or live
  audio reception is assumed by tests.
- Context exit / `aclose()` cancels and joins tasks and closes SDK streams/rooms.
  A pending native room join is shielded and joined before disconnect (SDK connect
  timeout 10 seconds), rather than abandoned while it can still acquire resources.
  A close may therefore wait for that join to finish.

## Frame stamps and the analysis channel

The phone stamps every video frame with a 32-bit ID in its top-left corner, and analyzers send results the
consoles draw over the video, matched to that frame ([docs/frame-stamp.md](../docs/frame-stamp.md)).

```python
from wozway import WizardClient, pixel_to_direction

async with WizardClient(server) as client:
    async for frame in client.frames():          # new frames only; a busy loop skips, never queues
        h, w = frame.image.shape[:2]              # read-only BGR array; frame.stamp is an int or None
        x, y = find_something(frame.image)        # continuous pixel coordinates
        direction = pixel_to_direction(x, y, w, h)  # (yaw, pitch) degrees, or None outside the lenses
        if direction:
            await client.send_analysis("my-bot", [{"points": [direction]}, {"label": "here", "at": direction}],
                                       frame=frame.stamp, data={"score": 0.9})
```

- `latest_frame()` returns a `StampedFrame(image, stamp, seq, received_at)` or None; its image is shared and
  read-only (no copy per call; `video_frame()` still returns a writable copy). `frames(timeout=None)` yields each
  new one. `read_frame_stamp(image)` reads any BGR/BGRA/grey frame; `draw_frame_stamp` writes one for tests.
- `send_analysis(source, shapes, *, frame, kind="frame"|"event", name=None, data=None)` makes one immediate
  attempt, never queued or retried, like `speak`. The server answers a malformed message with an error, kept in
  `client.last_error`. Limits: 60 messages/s, 16 KB, 64 shapes of ≤ 64 directions.
- `pixel_to_direction` / `direction_to_pixel` use the console's default lens model
  (`server/frontend/projection-math.js`). Stamps are the **phone's** clock (seconds off yours): compare
  stamps with stamps, never with `time.time()`.
- `overlay_demo.py` marks the brightest spot in the lenses at ≤ 20 Hz (`--rate`); `--dry-run` prints instead of sending.

## Files and validation

- `wozway.py`: shared control + lazy media client.
- `periodic_prompt.py`: scheduled questions.
- `gps_narrator.py`: at-most-once waypoint speech attempts (`example_route.csv`).
- `motion_alerts.py`: speed/acceleration alerts with cooldown.
- `stream_watcher.py`: brightness/color and optional loudness analysis.
- `overlay_demo.py`: brightest-spot overlay with frame stamps (analysis channel).
- `test_wozway.py`: offline URL/auth bounds, mock HTTP/WS/SDK lifecycle/reconnect,
  freshness, phone filtering, cleanup, and real SDK synthetic frame/PCM conversion.

Legacy automatic RTSP fallback was removed rather than retaining unjoinable reader
threads and an unauthenticated default. Tests do **not** establish real phone media
reception, network/ICE connectivity, permissions, or TTS delivery.

## Vision WizBots: one bot per problem

Each bot is its own process with its own `source` name on the analysis channel (docs/frame-stamp.md), so consoles
draw them as separate layers and the session's `_analysis.jsonl` keeps them apart.

| Bot | Problem | How | Rate, latency (measured Dec 2026) |
|---|---|---|---|
| `hands.py` | Where are the hands; what gesture | Keypoint model per perspective view (`--backend auto`: Apple Vision on macOS, RTMW whole-body elsewhere, MediaPipe fallback), rule-based gestures | Every frame; Vision ~6–13 ms/view on M2 (Neural Engine); RTMW ~73 ms/view CPU |
| `decisions.py` | Many questions a perception model can't answer: is now a good time to talk, PPE, which procedure step, what is being held | A decision model (Gemini Decision 1, or Decision 3.0 self-hosted) over two views, a whole question set per call; renders in the console's live Decisions HUD + declarative triggers | ~2 answers/s; ~0.5–0.6 s from frame to answer; flat from 1 to 12 questions on Gemini |

Question sets live in `questions/` (`worn`: remote wearer with a 360° camera; `driving`: INAGT-style;
`factory`: safety, PPE, activity, step, ergonomics; `pickup`: object pick-up/put-down; `demo`: tabletop). Each is
`{context, views, questions, optional tones, optional triggers}`; copy one to change the demo or site without code.

```sh
GEMINI_API_KEY=… uv run decisions.py replay clip.mp4 --start 990 --seconds 60 --mount 0,0,90 --questions driving --video-out
GEMINI_API_KEY=… WIZARD_SHARED_SECRET=… uv run decisions.py live --questions worn --speak
deploy/rig-bot.sh decisions live --questions worn --speak                              # run directly on the rig server (0 stage Wi-Fi)
uv run decisions.py live --questions factory --backend d3 --d3-url http://gpu-host:8000 # vllm serve vllm-sr/d3-flash
WIZARD_SHARED_SECRET=… uv run hands.py live --server https://wozway.farlab.me          # local macOS Apple Vision hand overlay
```

Backends: Gemini Decision 1 scores all questions in one pass (latency flat in the number of questions, $0.10 per million
input tokens, paid-tier inputs not used for training). Decision 3.0 (`vllm-sr/d3*`, Apache 2.0) runs on your own GPU,
so frames never leave your machines, but answers each question with its own forward pass over the input: on an MI325X
d3-flash took 166 ms for an image with 1 question and about 1 s with 8 (533 ms batched), so it wins on few questions
and loses on many unless the GPU is large.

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

## Files and validation

- `wozway.py`: shared control + lazy media client.
- `periodic_prompt.py`: scheduled questions.
- `gps_narrator.py`: at-most-once waypoint speech attempts (`example_route.csv`).
- `motion_alerts.py`: speed/acceleration alerts with cooldown.
- `stream_watcher.py`: brightness/color and optional loudness analysis.
- `test_wozway.py`: offline URL/auth bounds, mock HTTP/WS/SDK lifecycle/reconnect,
  freshness, phone filtering, cleanup, and real SDK synthetic frame/PCM conversion.

Legacy automatic RTSP fallback was removed rather than retaining unjoinable reader
threads and an unauthenticated default. Tests do **not** establish real phone media
reception, network/ICE connectivity, permissions, or TTS delivery.

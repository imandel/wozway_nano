# `:media` — packed camera preview over LiveKit

Transport seam: `Publisher`, `PublishConfig`, `PublishCredentials`, `PublishState`. No LiveKit
or WebRTC types cross into `:camera` or the app service. Control/sensors/TTS stay on the control
WebSocket. No SD recording operations occur here.

- LiveKit Android **2.28.2** bundles **prefixed WebRTC 144.7559.14** (`livekit.org.webrtc`). Do not
  add an unprefixed WebRTC artifact alongside it. The encoder factory deliberately lives in that
  package to access its internal hardware encoder; recheck it on SDK upgrades.
- `CameraVideoCapturer`: copied Annex-B camera chunks → bounded queue → hardware AVC decoder →
  SurfaceTexture → texture scaling → WebRTC. SPS determines input size, not the SDK's preview
  parameter callback. Both fisheyes remain in one frame, without stitching/repacking.
- Output cap **1280×640 / 30 fps / 2.5 Mbps**, H.264 Baseline/level 3.1, no B-frames, simulcast or
  dynacast. Libwebrtc owns congestion control. `MAINTAIN_RESOLUTION` is a provisional default,
  still subject to intended-viewer/detail testing.
- Priming waits for live camera cadence and requests an IDR before anchoring camera timestamps
  to the phone monotonic clock. The first-frame state is emitted on a delivered texture, not an
  encoded-input callback. Decoder failure or a 10-second decoded-frame stall propagates to
  publication state (no automatic camera reconnect).
- Audio is **required**, not a video-only fallback. LiveKit enables the phone mic and manages the
  communication route: Bluetooth hands-free → wired → phone speaker/mic. Route changes update
  state. Remote audio subscriptions (wizard voice) use LiveKit playback on the same route.
  Capture-start callbacks do **not** establish audible audio; permission/privacy/mute/routing
  and acoustic acceptance still need hardware checks.
- The caller serializes start/stop and calls `stop()` in `finally`, including failed/cancelled
  startup. The app's `Streaming` owner does this, with a startup/first-frame timeout and cleanup
  ownership. Failed cleanup blocks restart rather than forgetting possibly-live resources.

## Validation status

**Initial LAN video smoke passed (2026-09-15, before subsequent lifecycle/audio corrections):**
X5 → Pixel 9a → local LiveKit 1.13.7 → one Chromium viewer using LiveKit JS 2.17.2. Both fisheyes
were visible at **1280×640**, ~**31 decoded fps**, **0 reported dropped frames** in the sampled
interval. Negotiated H.264 fmtp was `42001f`; the requested hardware encoder profile was Baseline.
That run did not independently capture the emitted SPS or qualify sustained freshness/latency.

**Audio gate did not pass:** Opus packets arrived (1,552 received, no packet loss in the sample),
but receiver `totalAudioEnergy` was **zero**. The implementation now uses LiveKit's complete
microphone enable lifecycle, verifies AudioRecord start, reports capture errors and rejects
missing microphone access. These changes are **not a confirmed fix** until retested.

On resuming 2026-09-16, the phone was reachable but Android reported **no USB camera attached**.
The revised APK was installed with `adb install -r`; authenticated control connection, remote
`stop_service` and truthful refusal to stream without a camera were verified. The service was
left running, camera/publication idle. The revised publisher has not passed a new end-to-end
hardware gate. A later BLE-wake gate on 2026-09-16 restored the USB camera connection; media/audio
checks are still pending. Wizard voice audibility,
Bluetooth routing, Egress audio/video recording, Stop/restart on hardware, cellular, SD capture
independence and screen-off/thermal endurance remain pending. Private samples/logs are outside
this repository; no SDK projects, credentials or camera recordings belong here.

```sh
cd android_app
./gradlew :media:testDebugUnitTest :wozway:testDebugUnitTest :wozway:assembleDebug
```

Nine media JVM tests cover Annex-B/SPS parsing and output caps. Twelve app JVM tests cover
streaming ownership, cancellation, late callbacks, first-frame timeout, mandatory microphone,
cleanup failure and reconnect anchors. Including the camera/legacy-network tests: **41 JVM
checks pass**; **30 Bun tests**, TypeScript checking, APK build and media/app lint pass (lint
still has warnings). These are not hardware acceptance.

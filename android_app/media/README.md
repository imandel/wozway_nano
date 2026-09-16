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
  communication route: automatic Bluetooth hands-free → phone, or explicitly required phone/BT.
  Wired/USB routes are currently refused by the audited route policy. Route changes update state. Remote audio subscriptions (wizard voice) use LiveKit playback on the same route.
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

**Historical audio failure:** the initial smoke received 1,552 Opus packets but zero energy.
After the complete microphone-enable lifecycle was implemented, a later hardware session received
nonzero audio energy. Missing microphone access still rejects startup. Neither sample establishes
audible bidirectional playback.

**Current checkpoint:** the actual dashboard received 1280×640 frames and phone audio; a short
SD-backed session produced an independently decoded official Egress H264/AAC recording. Explicit
End and earlier forced-SFU-outage/SD-survival gates passed. GPU raw/front/rear/sphere views and
compatible saved playback were checked. The SIM carried control/sensors in a short Wi-Fi-off
probe, **not qualified live cellular media**. Wizard voice/BT audibility, sustained freshness,
phone-emitted SPS and screen-off/thermal gates remain open. The service was stopped after phone
charge fell to 9% and camera USB disappeared. See the
[current acceptance checkpoint](../../docs/migration/acceptance.md); private media/logs remain
outside this repository.

```sh
cd android_app
./gradlew :media:testDebugUnitTest :wozway:testDebugUnitTest :wozway:assembleDebug
```

Current checks: 11 media JVM tests and 50 thin-app JVM tests, including parsing/output caps,
route policy, streaming/session ownership, cancellation, microphone and cleanup failures,
management and update reconciliation. With camera/legacy tests: **147 Android JVM tests**;
**128 Bun tests**, typecheck, app/instrumentation builds and camera/media/app lint passed.
These are not hardware audio or endurance acceptance.

## Audio route/focus audit (2026-09-16 implementation; not audible acceptance)

Later parent-run capture reported **nonzero received phone-audio energy**. That supersedes the
initial zero-energy sample above but does not establish intelligible or bidirectional sound.

Android's **Audio route for next live attempt** offers automatic (Bluetooth hands-free then phone),
phone required, or Bluetooth hands-free required. Changes do not reroute an active session.
Wired/USB is refused: the camera's USB audio mode conflicts with mandatory SD recording; use
phone microphone/speaker or Bluetooth. A required route cannot silently fall back to another.
Route names in `device_state.micRoute`/diagnostics are allowlisted communication-route selections,
not proof of actual AudioRecord hardware or audibility. Startup requires microphone capture AND
an available route; no route times out. Missing permission/mute, AudioRecord errors/unexpected stop,
playback errors, route loss and audio-focus loss fail publication; app cleanup retains the SD
master until explicit End. LiveKit still owns subscribed voice playback, audio mode/focus and
route teardown. No manual second AudioManager owner was introduced.

Required physical tests (parent coordinates; **not performed here**):

1. Phone route: intelligible phone→viewer AND viewer PTT→phone, with browser gesture/autoplay
   permission, mute/privacy toggles and route/volume observed; compare received energy to listening.
2. Bluetooth hands-free: both directions, connect/disconnect during live, explicit BT unavailable,
   phone-required while BT connected, output vs microphone choice and communications volume.
3. TTS while live/PTT: intelligibility, echo/ducking and audio-focus loss/recovery. TTS now respects
   explicit media mute; it does not raise volume. `set_volume` is media-only, not call volume.
4. Missing mic grant, Android privacy mute, record/playback initialization/runtime failure, lost
   focus/route: publication must fail visibly, media must release, **same SD master continues**.
   Retry live reuses continuous ownership; only End releases media then finalizes the master.
5. End/start and failed-cleanup cycles: microphone, AudioSwitch routing/mode/focus, decoder/EGL and
   remote audio must release. Screen-off, cellular, background, thermal and Egress A/V remain gates.

JVM route-policy tests check rejected USB/wired/unknown routes and explicit-selection fallback
refusals. These supplement existing preview/streaming/workflow ownership tests, not hardware audio
acceptance. No unsupported SDK USB charging control was added.

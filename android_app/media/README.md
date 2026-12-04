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

## Study-monitor microphone — v69

Implemented for live acoustic monitoring of phone/car-speaker TTS. **This is the default for new
publications, not an optional UI toggle.** `StudyMicrophone.options` disables echo cancellation and
noise suppression in `RoomOptions.audioTrackCaptureDefaults` **before** the SDK creates/prewarms
its owned microphone. The Java audio-device customizer uses the same flags to disable Android
hardware AEC/NS after LiveKit's default setup. Disabling only the software or hardware layer is
insufficient. Every new publisher applies the policy; no active AudioRecord is rebuilt or patched.

Gain control, high-pass/typing-filter defaults, the VOICE_COMMUNICATION capture source,
AudioSwitch routing/focus, phone/BT selection, microphone permission/privacy/mute handling,
TTS volume, and the existing start/stop/failure lifecycle are unchanged. No synthetic TTS audio
is mixed into the stream, no second audio owner/track is added, and camera/SD capture is unchanged.
The existing Egress still records that same phone/BT microphone track.

This is **AEC/NS-disabled monitoring, not guaranteed raw audio or confirmed TTS audibility**.
Android/vendor processing may remain; a car's Bluetooth hands-free DSP can suppress sound outside
our control. Test the **phone-required route first**. More background noise and returned wizard
speech are expected risks: use observer headphones and push-to-talk, not an open remote mic.

Local validation: 238 JVM tests (127 camera, 15 media, 96 app), media/app lint with zero errors,
and v69 debug APK assembly/signature verification passed. The two new JVM tests check requested
processing options and preservation of unrelated defaults; they do not measure actual hardware
AEC/NS state. Existing lint warnings remain. At that build checkpoint the rig was off, so no
installation or acoustic test was performed. The APK and build logs are in
`~/.local/share/wozway-tests/study-audio-20260923/`.

**Installed September 23:** the paired-ADB guarded updater installed v69 over the actual v68 APK,
with matching signer and installed APK SHA-256 verified. Fresh same-camera, unowned IDLE health,
matching service-instance release and USB-handle cleanup passed; prior connection intent was
restored. All 31 master-journal files were byte-identical, including 11 historical uncertain records
preserved through the documented historical-record option. Today's test was already finalized.
Preferences matched at the updater checkpoint; a later read differed only in the normal diagnostic
acknowledgement cursor, not configuration. No recording or TTS playback was started. The actual
v68 rollback APK, stopped backup and update receipt are retained privately under
`~/.local/share/wozway-tests/phone-update-2026-09-23T14-10-56-862Z/`.

**Acoustic acceptance remains pending.** Next physical gate: use the phone-required microphone
route and listen remotely on headphones while TTS actually plays from the phone speaker. Compare normal volume and explicit
mute, ordinary occupant speech, and a short PTT reply for echo/feedback. Then test the selected BT
route separately and verify restart/reconnect/cleanup. A speech-event callback or nonzero audio
energy alone is not acceptance that the observer heard the words. Do not bypass the existing
update/recording-ownership guards for future installs.

## Live-video latency, measured 2026-12-03 (v84–v88)

Optical benchmark (`wizbots/latency_bench.py`): a QR clock on screen, filmed by the camera, decoded by a LiveKit
subscriber; results and logs in `~/.local/share/wozway-tests/latency-bench/`. Camera → analyzer, live-only, Mac
subscriber: **~480 ms median before, ~424 ms after the SPS fix** (about 380 ms while recording to SD, few samples).
Analyzer location barely matters (rig server vs Mac: ~30 ms).

| Stage | Time | Source |
|---|---|---|
| Camera (exposure, its H.264 encode, USB) | ~200 ms | remainder; hardware |
| Phone decode (`c2.exynos.h264.decoder`) | 89 → **16–23 ms** with the SPS rewrite | `CameraVideoCapturer` `timing` log |
| Phone re-encode (Exynos H.264) | ~30 ms at 1920×960, ~19 ms at 1664×832 | `LiveKitPublisher` `sender 10s` log |
| Network phone → server → subscriber | ~25 ms | RTTs |
| Subscriber jitter buffer + decode | ~95 ms | inbound-rtp stats |

- **Why the decoder held frames:** the X5's SPS declares `max_num_reorder_frames = 2` (both the 2656×1328 live-only
  stream and the 1664×832 recording stream), so a conformant decoder holds two frames. The stream is IPPP.
  `SpsLowLatency` rewrites the SPS (csd-0 and every in-band SPS) to reorder 0 / `max_dec_frame_buffering` 1,
  bit-exact otherwise. `OutputOrderCheck` verifies every picture and falls back to the camera's own SPS if a picture
  would need reordering. Verified on X5 `IAHEA2501KSJW4` (firmware v1.11.10): b=0, outOfOrder=0 over ~11,000
  pictures in both modes, no codec errors. Background: `~/.local/share/wozway-tests/latency-bench/hw-decoder-findings.md`.
- **Rejected:** Android's software decoder (`c2.android.avc.decoder`): it holds 5 frames (178 ms p50) and costs
  +1.5 CPU cores. Releasing decoder output immediately instead of at the anchored PTS changed nothing.
- **Debug switches** (debug builds; read at each stream start): `files/debug-decoder-latency` with `off`
  (camera's SPS), `keep-dpb`, or vendor-key words; `files/debug-decoder` with a decoder name.
- **Subscriber jitter buffer (v89+, rig):** LiveKit `room.playout_delay` 0/0 (`deploy/rig-boot.sh`): analyzers' buffer
  74–177 → 7–12 ms per frame, camera → analyzer p50 452 → 367 ms. The console declines the extension
  (`server/frontend/playout-delay.js`) and keeps smooth playback. Cause and data: `latency-bench/jitter-findings.md`.
- **Start bitrate (v89–v90):** WebRTC's estimate starts at 5 Mbps (`PublishConfig.startBitrateBps`, set before media
  flows): full resolution from the first 10 s instead of ~30 s. Above that the bitrate follows the scene.
- **Live view resolution setting (v91):** Standard (1920×960, default) or Full (camera maximum: 2656×1328 without SD
  recording, 1664×832 while recording either way), cap 18 Mbps. Full costs ~+9 ms encode and ~+1.7 ms decode per frame
  and more upload bandwidth in busy scenes; set in the console (Setup) or on the phone.

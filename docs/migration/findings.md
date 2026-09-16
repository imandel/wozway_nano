# Findings to carry into implementation

Evidence collected 2026-09-14–15. These are configuration-specific results, not universal transport/SDK guarantees. Detailed trial history is privately archived; the [migration plan](README.md) is the active scope.

## Camera and recording

| Finding | Implementation consequence |
|---|---|
| Old WozWay/SDK 1.9.11 reproduced black preview and native teardown failure on two Pixel 9a phones. SDK 2.1.5 demo rendered/reopened. Both phones used 4-KB pages. | Re-integrate the new APIs and fix ownership/teardown. This does not isolate SDK versus app defects or establish 16-KB compatibility. |
| One H.264 preview stream contains both packed, unstitched fisheyes. No separate live lens callbacks were demonstrated. | Use one packed video track; no stitching or separate-track architecture is needed. |
| Native 8K30 master contains **two 3840×3840 HEVC lens tracks plus AAC**, not a stitched 7680×3840 image. | Preserve the original camera master and both lens timelines. |
| During native recording, preview was **1664×832, ~29.97 fps, ~8 Mbps**. Active bitrate setters and stopped-preview requests did not reliably reduce it. | Adapt the upload with independent hardware decode/resize/encode, not by lowering master quality. |
| Multiple full masters strictly decoded with matching continuous lens PTS despite preview restarts and network faults. A representative direct-WebRTC master was 141.475 s / 4,240 frames per lens. | SD/preview independence is established for those trials. Later retained masters were not all downloaded/full-decoded. |
| Raw-only screen-off acquisition sustained ~30 fps for 48.7 s; stitched demo publishing fell from ~20 foreground to ~10–11 background fps. | Avoid stitching. Sustained locked-phone/thermal behavior is still unverified. |

### SDK details worth preserving

- SDK 2.1.5 uses explicit `CameraDevice`, coroutine/Result APIs, typed parameters and release. Artifact names changed to `sdk-camera` / `sdk-media`.
- `release()` includes disconnect. Do not poll `isConnected()` on the released object: its cached flag stayed true after actual USB closure, causing a false failure in the first migration adapter. The corrected adapter passed three rapid reopen cycles and genuine pending-start cancellation, with process USB handle checks. This does not qualify preview/native-worker teardown or SD behavior.
- **Raw preview via the new owner (2026-09-15, idle X5, `VIDEO_NORMAL`):** opened in 353 ms; 239 VIDEO chunks in 8 s (~30 fps, ~8 Mbps, SPS/IDR present, no non-increasing timestamps), GYRO at 10 Hz, 32-byte OTHER chunks per frame, **zero AUDIO chunks**. The idle preview is packed **2656×1328 High profile**; `onParamsChanged` reported `1152x1152@30`, which is not the encoded size, so always parse the SPS. Strict decode of the sample passed and closing returned the camera to idle.
- **Camera audio is not available on the record-compatible preview.** `CameraPreviewService.startStream()` sets `enableAudio` (AAC 48 kHz/128 kbps) only when the function mode is `VIDEO_LIVE`, and the camera rejects native SD recording in live modes. SDK 2.1.5 is current and documents no override. Camera audio over USB and the SD master are therefore mutually exclusive through the supported SDK; see the audio section of the plan.
- SDK info/debug option dumps include camera Wi-Fi credentials. The new adapter defaults to WARN; keep all raw SDK logs private regardless.
- Select `SensorMode.ALL` and `VIDEO_NORMAL` before fetching dependent recording parameters; this resolved missing `record_resolution`. Formatting did not resolve parameter initialization.
- Completion callbacks can contain only a blank path. Keep a before/after media-list delta to identify the finalized master.
- Preview dimensions may change at SD start/stop, with ~1–2-second preview gaps. Those gaps did not imply master corruption.
- A zero preview-bitrate getter was not a valid original value; writing zero produced ~15 Mbps. The tested known stopped-preview baseline was **8,388,608 bps**. Setter acknowledgement is not measured throughput.
- SDK USB file access is phone-local HTTP; a temporary ADB forward can avoid an unnecessary extra full-file copy.
- SDK battery `scale=0` is not a verified percentage. Native master storage was approximately **56 GB/hour**; budget space before capture.

## Two important media fixes

1. **Camera timestamps:** the SDK replayed an IDR hundreds of seconds older than live pictures. Establish current camera cadence, request a fresh IDR, then anchor camera timestamps to the monotonic clock. Detect duplicates/non-increasing timestamps and discontinuities; do not substitute USB arrival time for acquisition time.
2. **Encoder negotiation:** the Pixel emitted High-profile H.264 while advertising Constrained Baseline. Explicit hardware Baseline/level 3.1 produced **`42001f`**, matching SDP. Validate emitted SPS, not only requested codec settings. The tested adapted output was **1248×624** (1280×640 cap) with both fisheyes preserved.

### Black fisheye corners are not a bandwidth problem

Each lens circle is inscribed exactly (radius = half the frame height), so ~21.5 % of the packed frame is black. Re-encoding an accepted 1248×624 capture with the corners forced to pure black saved **5.7 % at CRF 23 and 0.8 % at CRF 30**: the encoder already skip-codes black, and only the noisy edge ring costs anything. Consequences:

- Optional, cheap: zero pixels outside r = h/2 in the phone's GL pass once that path exists; verify the radius per mode so real pixels are never clipped. Not a priority.
- Not worth it: repacking/reprojecting the circles to reclaim the pixel budget. That is custom projection on both ends with seam costs — the stitching-class complexity kept out of scope. Android hardware encoders expose no supported ROI/QP maps.
- The useful lever is `degradationPreference`: prefer keeping resolution and dropping frame rate under pressure, decided together with the detail/latency question below.

The small [reference implementations](reference/README.md) retain these fixes. They are not a complete publisher or production lifecycle implementation.

## Streaming evidence that informs the choice

| Trial | Useful result / limitation |
|---|---|
| Native libwebrtc directly to a browser: two bandwidth/outage sweeps | Complete received H.264 strictly decoded; 3,748 and 3,728 received pictures all matched sender VCL hashes. Fresh presentation resumed ~2.5 s after a 10-s blackout. On the changed network, 1 Mbps gave ~28 decoded / ~24 non-dropped fps with freezes. |
| Native libwebrtc → LiveKit: one five-subscriber **ceiling check** | One phone upload. All 3,723 captured viewer-1 pictures matched and strictly decoded; all five supplied playback stats. Fresh presentation resumed ~2.42 s after blackout. At 1 Mbps, ~25–26 decoded / ~21 non-dropped fps per viewer, not smooth 30 fps. |
| Official LiveKit receiver reuse | 20 reconnect cycles, a reload and 8 s without viewers passed without restarting the phone publisher. SD continued. Nine captures / 3,009 pictures matched and strictly decoded. This did not test automatic publisher recovery. |
| One severely weak subscriber | At 250 kbps it stalled; healthy viewers mostly continued but had shared freezes. Extra keyframes and source-gateway drops confounded attribution. No evidence justifies adding layers now. |
| Earlier RTMP / MediaMTX paths | Tested configurations did not meet recovery/freshness/integrity goals. Sender codec mismatch and other variables also changed between trials, so this is not proof that every such configuration fails. A backend upgrade alone was insufficient. |

Tested reference versions: camera SDK **2.1.5**; native WebRTC **144.7559.15**; LiveKit server **1.13.7**; LiveKit JS **2.17.2**. These are reproducibility references, not a requirement to freeze production to these versions or combine incompatible bundled WebRTC libraries.

MoQ is out of scope by user decision. Its browser codec gate prevented a media comparison; no further integration or testing is needed for this migration.

## Integrated publisher checkpoint (2026-09-15–16)

The thin app's new `:media` module (LiveKit Android **2.28.2**, prefixed WebRTC **144.7559.14**)
reached a local LiveKit server and one Chromium viewer: both fisheyes visible, **1280×640**,
~**31 decoded fps**, **0 reported drops** in the sampled interval, negotiated H.264 `42001f`.
This is an initial LAN video smoke, not a new SPS/hash-integrity or endurance gate.

**Realtime audio remains unaccepted:** an Opus track delivered 1,552 packets / zero loss in the
sample, but `totalAudioEnergy` was zero. Packet receipt alone is not an audio pass. Follow-up
changes use LiveKit's full microphone enable lifecycle, observe capture-start/errors, report route
changes, and refuse startup without microphone access. These are unverified on hardware: when
work resumed on 2026-09-16, Android reported no USB camera attached. Wizard voice playback,
Bluetooth, Egress and acoustic/video synchronization still need their explicit gates.

The app now serializes media startup/cleanup, ignores stale callbacks, times out before the first
delivered frame and keeps failed cleanup owned. Twelve JVM tests cover this lifecycle; nine cover
media parsing/configuration. They do not qualify native teardown or explain the zero-energy result.

## Remote wake (2026-09-16)

- SDK 2.1.5 supports X5 BLE broadcast wake. The demo uses the **last six characters of the full
  serial** as `deviceName`; the documentation's human-readable-name example is misleading for
  this build. USB control still validates the full configured serial afterward.
- `onWakeUpSuccess` is Android advertising-start success, **not camera acknowledgement**.
  `CameraDevice.release()` does not stop advertising; explicit bundled-SDK
  `BleManagerCore.stopWakeupAdvertise(null)` cleanup is required. No custom payload is used.
- First integrated command gate passed: absent SDK USB interface → BLE advertisement → USB
  enumeration → verified connected state in **13.6 s**. The advertiser stopped after ~11.4 s;
  the system's duplicate USB-attach command did not create another owner. No preview, capture,
  power-off or Wi-Fi connection was requested. The camera was left connected at that checkpoint.
- Stop cancels the same owner and persists USB-auto-attach suppression, since a physical wake
  already triggered cannot be undone. An explicit Connect re-arms auto-attach. Fifteen new JVM
  tests cover wake sequencing, cancellation, cleanup and identity; physical cancellation and
  repeated cold-power-cycle reliability remain unverified. This does not establish USB-only wake.

## Guarded shutdown (2026-09-16)

- `CameraSystem.shutdown()` is present and X5 config reports `supportShutdown=true`; its
  `supportLowPowerMode` is false. No separate sleep mode was established.
- **Do not authorize power-off using `CameraCapture.isWorking()`:** SDK 2.1.5 returns false on
  mode-query failure and reads cached working state. Its higher-level capture-state conversion
  also maps unknown status/substatus to idle. The new guard instead checks the SDK's fresh,
  request-matched raw typed response: only NOT_CAPTURE + idle submode, with no unknown fields.
  This requires a small pinned internal-core/context bridge; layout/permission/query failure
  refuses shutdown rather than falling back. No custom wire protocol is introduced.
- Owner startup, shutdown and release share one coroutine. Media teardown must fully succeed;
  identity and capture-idle are rechecked afterward, immediately before public SDK shutdown.
  No SDK atomic idle-and-shutdown operation exists, so external physical-button races remain.
- Completion requires USB disappearance and release. Submission alone is not completion, and
  USB offline does not measure power draw. The phone/control service stays available for explicit
  BLE wake. Recording is never implicitly stopped; auto-attach stays suppressed.
- **79 Android JVM tests**, **30 Bun tests**, typecheck, APK/instrumentation build and lint passed.
  Installed with `-r`; dashboard refusal when disconnected passed. Actual shutdown/wake and
  active-recording refusal on hardware remain pending: phone on AC power, no camera USB interface.

## Current blockers and limits

- The earlier **45-second cold USB/SDK initialization timeout** remains unresolved; app restart was a workaround, not unattended recovery acceptance. The new owner's connection/cancellation gates now pass, but do not establish cold power-cycle recovery. A separate first instrumentation timeout was traced to USB permission pending behind a sleeping screen; do not assume this explains the earlier failures.
- The final attempted isolation/buffering batch failed ICE setup on direct and gateway routes **before SD capture**. No valid new quality/isolation result was obtained. Battery fell to 9% then and phone tests were stopped; ADB and adequate power for short USB tests have since recovered. Recheck net charging under camera load before endurance tests.
- A subsequent laptop-only STUN control received binding responses; this does **not** establish a repaired phone/media path or the cause of the earlier failures. Lab restarts also exposed process-drain/startup-validation pitfalls. Do not port those orchestration assumptions into production.
- Accepted media tests were video-only, over Wi-Fi/VPN with laptop receivers. Real cellular/NAT/handover, intended physical browsers, automatic publisher recovery and sustained background/power endurance remain unverified.
- Report decoded and displayed/non-dropped FPS separately. Hash-matched encoder-to-receiver age excludes acquisition/encoding/display stages and missing frames; it is not glass-to-glass latency. Visibility emulation is not actual screen presentation.
- Older long raw elementary captures had occasional strict-decoder warnings; the handcrafted direct receiver also had a reuse failure. Neither was proven fixed simply by the later official-SDK receiver tests.

## Upstream references

- [SDK raw-stream integration](https://github.com/Insta360Develop/Insta360-Developer_Docs/blob/main/docs/en/sdk/x-ace-go/android/camera-integration.md#option-2-consume-the-raw-stream-custom-rendering)
- [SDK camera API](https://github.com/Insta360Develop/Insta360-Developer_Docs/blob/main/docs/en/sdk/x-ace-go/android/camera-api.md)
- [Native Android WebRTC distribution](https://github.com/webrtc-sdk/android)
- [LiveKit Android SDK](https://github.com/livekit/client-sdk-android)

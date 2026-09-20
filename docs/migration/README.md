# Migration and improvements

**Current status:** [audit remediation](audit-remediation-2026-09-19.md). The vendor-demo `:app`/`:lib` and SDK 1.9.11 are now removed. Historical migration plans below are not current build/deploy instructions.

**The phone/camera migration and wizard/media integration are implemented locally; production cutover and full hardware acceptance are not complete.** See the [current acceptance checkpoint](acceptance.md) before interpreting older milestones below. This remains a bounded one-rig implementation, not another experiment platform. [Findings](findings.md) and [Android references](reference/README.md) retain the source/SDK evidence.

## Current integration status (2026-09-16)

- `:camera` owns SDK 2.1.5 USB and raw preview. `:wozway` is installed over the old app with data
  preserved: one dispatcher, foreground service, control WS, sensors, TTS, device-owner provisioning.
- [`:media`](../../android_app/media/README.md) now implements the app-owned `Publisher` seam,
  hardware decode/scale/Baseline encode and LiveKit Android 2.28.2. One LAN viewer received both
  fisheyes at 1280×640, ~31 decoded fps with zero reported drops in the sample on 2026-09-15.
- **Audible bidirectional audio has not passed:** the initial smoke had zero Opus energy; the revised
  microphone implementation now delivers nonzero received energy on hardware. Audible playback in
  both directions and sustained/background behavior still require acceptance. The missing SDK USB interface on resuming 2026-09-16 was subsequently
  recovered by the new remote wake sequence (below).
- Remote `connect_camera` now wakes the configured X5 over BLE when needed, waits for USB, stops
  the wake advertiser, and verifies full identity over USB. **First hardware pass: 13.6 s**, no
  duplicate owner or remaining advertiser. Stop cancels preparation and suppresses late USB
  auto-attach until explicit Connect. That wake change added no preview/recording/power-off operation; see
  [wake details](../../android_app/camera/README.md#x5-wake--usb-connection).
- `shutdown_camera` reserves the connected owner, verifies fresh identity and strict capture idle,
  joins media cleanup, rechecks and requests SDK shutdown. Guarded shutdown and a physical
  shutdown/wake/reconnect cycle now passed, including roughly 12 seconds for wake. A later wake
  timed out with USB absent: repeated/cold/replug qualification is still open. USB disappearance
  is not a power-consumption measurement. [Safety/SDK caveats](../../android_app/camera/README.md#guarded-camera-shutdown).
- The actual dashboard now uses LiveKit, safe hold-to-talk and GPU raw/front/rear/pannable-sphere
  views. The same packed upload is reused; lens projection is approximate, not factory stitching.
  Real dashboard frames and a short official Egress H264/AAC recording passed; full file decoding
  passed. Authenticated recording playback/downloads, received-time telemetry, guarded Android
  management/setup/signing and authenticated LiveKit WizBots are implemented. See the
  [acceptance checkpoint](acceptance.md) for codec compatibility and remaining gates.
- A bounded Wi-Fi-off SIM test carried control and sensors over LTE/Tailscale. **Cellular live
  video/audio, audible bidirectional audio and endurance remain unqualified.** No droplet cutover.
- SD-required session start/end, durable master metadata, Android quality and explicit Wi-Fi sync
  are implemented. Separate dashboard SD/profile/ingest controls were removed. The corrected APK
  is installed with data preserved. Hardware passed SD-before-publication, explicit owned finalization,
  and forced SFU outage/reconnection retaining the same master. Android sync copied five masters
  (2.59 GB), including pause/resume; checksums passed and originals remained on SD. Android quality
  selection and Tailscale reboot recovery also passed. Tailscale was restored after the Wi-Fi copy. See the
  [workflow and limitations](../../android_app/wozway/README.md#sessions-and-android-driven-sync).
- Latest hardware work stopped at 9% phone charge, ineffective/intermittent charging and absent
  camera USB. The last successful master was finalized; failed wake started no recording. The
  service was stopped to conserve power. Restore charging/USB before further mutating tests.
- Local JVM/Bun tests validate code behavior, not audible audio or endurance. **Implementation-order
  sections below retain the original plan and historical audits**, not a current completion list.

## Initial reliability checkpoint (before phone access)

- Ordered, non-truncating backend logs; exact segment/session association through late completion and backend restart; control disconnect no longer ends the logical session.
- Generated ZIP cleanup on delivery/cancel/error, safe recording-path resolution, and atomic derived-file publication with correct short-clip thumbnail handling.
- Dashboard reconnect snapshots, unknown/stale-state clearing, Android shutdown-state support and input validation.
- Android USB initialization no longer requires a camera Wi-Fi network. Network loss clears matching handles only; capability updates track replacements, and repeated listener registration is avoided. A temporary Wi-Fi binding is restored in `finally` without blindly overwriting another binding.
- Verified locally: **21 Bun regression/integration tests**, TypeScript checking, frontend build, **4 Android JVM tests** and debug APK build passed. See [server checks and behavior](../../server/README.md).

**Not done at that checkpoint:** wiring the new SDK owner into the app/UI/Wizard service, SD capture ownership, replacement media transport, deployment or full app/device validation. See current status above for subsequent integration. The `:app` SDK dependency remains 1.9.11; a successful build does not establish USB/cellular behavior. Original recording policy is unchanged.

## First SDK migration piece

[`android_app/camera/`](../../android_app/camera/README.md) now contains the SDK **2.1.5** USB adapter and a connection owner with cancellation, stale-callback guards and cleanup ownership. It is deliberately not linked into the old app yet: both native SDK generations must not ship in one APK. That first checkpoint exposed the record-compatible raw preview. Publishing in `:media` and guarded SD/session operations were subsequently implemented; see current status above.

- **16 module JVM tests passed** (15 owner + one adapter regression), alongside the existing four Android network tests and 21 Bun tests. App and instrumentation APK builds passed.
- Kotlin/compiler DSL upgraded to **2.3.20**, as required by the new SDK metadata; the existing app still builds. The test APK explicitly targets SDK 35, matching the app.
- **Both opt-in hardware gates passed** on Pixel 9a / Android 17 with an idle X5: three rapid connection/release cycles; Stop after USB opened while startup was genuinely pending, remaining stopped and then explicitly reconnecting. Final combined run: **2 tests, 4.754 s**. Camera identity, unchanged process binding and actual USB handle closure were checked.
- Fixed an adapter mistake exposed by hardware: polling the SDK's cached `isConnected()` after `release()` produced a false release failure. Release is now called once without querying the disposed object; rapid reopen and USB handle checks provide the physical evidence. This is not an exhaustive private-worker teardown guarantee.
- At this first owner checkpoint, only the instrumentation APK was installed with `-r`; the main app was replaced later by `:wozway` with data preserved. No preview/recording was started or media deleted. App/UI/Wizard cancellation, USB+cellular, media, SD independence and background/endurance gates remain pending.

## Scope

- One camera, one phone publisher, **one viewer as the normal case**. Five viewers is a ceiling, not a required operating mode or the default test fixture.
- SD recording is mandatory while streaming: confirm it before publishing. Keep the master running
  through preview/viewer/network failures; explicit End releases publishing, then finalizes SD.
  Quality selection and later explicit Wi-Fi sync belong in Android, not separate dashboard controls.
- Transmit both unstitched fisheyes; one packed side-by-side frame is sufficient. Transmit phone/BT microphone audio in realtime with it, and carry the wizard's voice back to the phone.
- The remote wizard controls the phone and camera without anyone touching the phone; screen-off operation must not throttle the pipeline.
- Use one adaptive phone upload. Additional viewers connect on demand through server-side fan-out, not additional phone encoders/uploads.
- Preserve useful Bun control, logging, dashboard and WizBot workflows. MediaMTX need not remain the media backend if it prevents reliable delivery.
- No upload-side stitching, simulcast/layers, custom codecs/congestion control, custom media server,
  fleet/account platform or further protocol comparison. The requested GPU viewer projection is
  local to the browser. An explicit bounded WebM compatibility copy addresses demonstrated missing
  MP4 codecs in the test browser; it does not add a phone upload or an automatic rendition.

## Intended minimal path

```text
Camera ── native high-quality recording ── SD card
   └── packed preview ── phone hardware decode/encode ─┐
   phone/BT mic ───────── Opus ────────────────────────┴─ WebRTC ── LiveKit ──► viewer(s)
                                                                   ├─► Egress ──► server preview recording
   phone speaker ◄── wizard push-to-talk audio track ◄────────────┘
   phone sensors/TTS/state ◄── control WebSocket ──► Bun logging, dashboard, commands
```

Native WebRTC with LiveKit is the best tested candidate, **not a production-qualified implementation**. Use supported SDK publishing, subscription and reconnection facilities. Do not ship the retired single-use SDP bridge, fixed ICE rewrites, browser workers or impairment gateways. Extra transmitted renditions are not part of the baseline. An explicitly requested archived playback
compatibility copy is separate from the live transport.

## Implementation order

### 1. Thin app rebuild around one camera owner

Re-integrate SDK 2.1.5 rather than only bumping the 1.9.11 dependency, and **rebuild the app as a thin shell instead of gutting the vendor demo**. `:app` is still the `com.arashivision.sdk.demo` skeleton (demo base classes, Glide loaders, pickers, Wi-Fi/settings screens, `ConnectService`, `LiveStreamingService`, `UsbMgr`), and the old and new native SDKs cannot ship in one APK, so this is the one moment a clean shell is cheaper than incremental removal.

**Module layout**

| Module | Contents | Depends on |
|---|---|---|
| `:camera` (exists) | `CameraConnectionOwner`, `InstaUsbSession`, raw preview (no camera audio in recording-compatible mode); grows to SD capture ownership | SDK 2.1.5 |
| `:media` (implemented; audio gate pending) | `CameraVideoCapturer`, pinned Baseline encoder factory, `Publisher`, `LiveKitPublisher`, phone/BT mic and wizard-voice subscription | `:camera`, prefixed WebRTC/LiveKit |
| `:wozway` (installed app) | `WozwayService` (foreground, owns everything), control client, sensors, speech, one status/permissions activity, boot and USB-attach entry points | `:camera`, `:media` |

Build the new app module beside `:app`, keep `:app` buildable until the new app passes the one-viewer gates, then delete `:app` and the 1.9.11 dependency. Application ID stays `com.wozway.app` so `adb install -r` replaces the old build and keeps app data; default SharedPreferences are keyed by application ID, so existing server/stream settings survive the package rename to `com.wozway.*`.

**Keep (moved, split where noted):** `WizardClient` (control WS), the sensor/GPS reporting and TTS parts of `WizardService` as separate components, `StreamProtection`, `LocationManager`, `BootReceiver`, the USB-attach intent filter with `usb_device_filter.xml`. **Drop:** everything else in `:app`, including the accessibility launcher (see unattended operation below) and the `WizardEvents` command fan-out to a UI activity.

**Owner rules** (unchanged):

- One controller owns USB connection, configuration, SD capture, preview and cleanup; local UI and remote commands both call it. Stop cancels a pending start; intentional shutdown suppresses reconnect/autostart.
- Async failures reach the owning operation and cleanup. Never report "live" while the pipeline is not.
- Persist recording ownership and verify camera identity before recovery. Never stop an unrelated recording or clear unresolved ownership to permit another start.
- Separate SD-recording, publishing, reconnecting and fresh-video states.
- Preserve acquisition timestamps, app data and existing sensor/control behavior.

What the current `WizardService` does that the owner replaces (audited 2026-09-15): streaming only works while `CaptureActivity` holds the preview, so remote start launches an activity through the accessibility service; stop is sent to the activity and then forced through the SDK after a 1-s `postDelayed`; disconnect and shutdown use 300/500-ms sleeps to "let streams close"; a 30-s timeout flips state to error without cancelling the start. None of that survives.

#### Unattended operation and remote control

Goal: the remote wizard has as much control of the phone as Android allows, and nothing is throttled with the screen off.

- **Provision the phone as device owner** (`dpm set-device-owner`, dedicated device, once at setup; no factory reset needed — remove the Google account, provision, re-add it. `DeviceAdmin` receiver is declared in `:wozway`). This is what actually unlocks remote control: silent APK updates through `PackageInstaller`, granting runtime permissions without prompts, `reboot()`, lock-task/kiosk, keyguard and status-bar control, uninstall protection, and exemption from several background-start restrictions. Without it, remote control stops at what a foreground service may do.
- Foreground service types `connectedDevice|location`, adding `microphone` when publishing. GPS uses background location ("Allow all the time", sideloaded app) so it does not depend on the location type being startable from the background; verified from a cold screen-off start. The camera is a USB device, not an Android camera, so the `camera` FGS type is unnecessary. Phone/BT microphone capture does require permission, the `microphone` FGS type and while-in-use eligibility (device-owner exemption on the rig). Missing access is an error, not silent video-only fallback. Verify on Android 17 that `BOOT_COMPLETED` and `USB_DEVICE_ATTACHED` can start this service type set.
- Screen off without throttling: unrestricted battery (`REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` is already declared), partial wake lock and low-latency Wi-Fi lock from `StreamProtection`, hardware codecs only. Thermal throttling is independent of the screen; the endurance gate measures it.
- USB permission: rely on the attach intent filter (default handler, no dialog) and log when a permission dialog would be required. Explicit Connect can now perform BLE wake → USB enumeration; after intentional Stop, automatic USB attach remains suppressed until another explicit Connect. A sleeping screen with a pending USB dialog caused the first hardware-gate timeout.
- Remote command set: connect/disconnect camera, start/end session (SD + publishing together), speak (TTS), wizard voice on/off, phone volume, shutdown camera, reboot phone, update app, fetch logs, plus telemetry (phone battery/thermal, camera battery/SD, publish state). All go through the owner; none go through a UI activity.

#### Session and time model without RTMP

- Anchor: when publishing goes live the phone sends a `stream_started` message carrying phone wall-clock time, the camera timestamp of the first published frame and the phone monotonic clock. Bun stores it as the session sync point and computes `video_ms` from phone timestamps exactly as today; the MediaMTX hook is no longer the source.
- Clock offset: the control WS ping/pong carries send/receive times; the phone logs a phone-to-server offset estimate (RTT/2) every minute so server-side events (Egress start, viewer joins) map onto the phone timeline.
- Egress alignment: record the Egress start webhook time and accept the resulting few-hundred-ms uncertainty for sensor overlays; do not build a frame-exact bridge. The camera-clock offset logged at SD start/stop re-anchors the master later.

#### Audio: required, realtime, both directions

- Camera to viewer: **gate result (2026-09-15): the X5 sends no AUDIO frames on the record-compatible preview.** The SDK only requests camera audio in `VIDEO_LIVE` mode, which excludes native SD recording (see [findings](findings.md)). Options: (a) phone microphone, optionally a Bluetooth mic routed through the phone for placement, published as the LiveKit audio track — supported, adds the `microphone` service type and its while-in-use rule; (b) `VIDEO_LIVE` camera audio at the cost of the SD master — rejected by the master requirement; (c) an unsupported protocol override — not pursued. **Decided (2026-09-15): (a).** Phone microphone by default; when a Bluetooth hands-free device is connected (car kit), capture from and play to it. Implementation notes: use LiveKit's audio-switch handling for routing and `AudioManager.setCommunicationDevice` on API 31+, not the deprecated SCO calls; car HFP mics are narrow/wideband (8–16 kHz) so expect speech-grade quality; the wizard's push-to-talk then also plays through the car speakers on the same link. Route selection must be reported in `device_state` so the dashboard shows which mic is live. The `microphone` service type is required.
- Wizard to phone: the dashboard publishes its microphone as a LiveKit audio track (push-to-talk); the phone subscribes and plays it on the speaker or Bluetooth route. TTS stays local as today (`speak` over the control WS). The phone is therefore publisher and subscriber on one connection.
- Egress will record phone/BT microphone audio with the video; record the wizard voice as a separate track so it is available but not mixed into the participant recording.
- The participant hears the wizard through the phone speaker and the phone/BT mic can pick it up; push-to-talk keeps the wizard from hearing their own delayed voice.

#### Config, signing and cruft (audit 2026-09-15)

- Replace the single "server address" preference that derives `rtmp://host:3001` and `wss://host` with an explicit base URL; the WS client currently strips any scheme and assumes WSS/443. Publish credentials come from one Bun endpoint. A shared key now gates control WS upgrades, credentials, legacy HTTP APIs/hooks and archive bytes; dashboard key entry is implemented. Public deployment/TLS cutover remains pending.
- Remove the accessibility-settings preference and demo settings screens; keep battery-optimization status and add device-owner status.
- Replace bundled `sdk.jks` release signing with external signing; no private SDK credentials in the repository.
- Dashboard: `ReconnectingWebSocket` gives up after 10 retries, and device state is wiped on socket close instead of showing the last snapshot as stale; `test.html` hardcodes `ws://localhost:3002`; `local-publisher.html` is a MediaMTX WHIP webcam publisher and goes with MediaMTX; the commented-out mic button becomes the push-to-talk control. Keep the phrase list and TTS chat.
- Server: `VITE_MEDIAMTX_DOMAIN` and the WHEP player become the LiveKit viewer; `setup.sh`, `Caddyfile` and `mediamtx.service` change accordingly.

### 2. One working preview path

Integrate the hardware preview pipeline through the supported streaming SDK. Preserve the camera-clock and H.264 negotiation fixes in the [references](reference/README.md), without adopting their diagnostic lifecycle or per-frame logging as production design.

First establish a fresh, unmodified **one-viewer** connection. The latest lab setup failed ICE before recording; do not assume the old bridge is healthy or spend migration effort making it a signaling product. Charge/check the rig before hardware work. Tune buffering/resolution only after normal delivery works and an actual viewing problem is reproduced.

#### Keep the SFU choice reversible

LiveKit is the first transport, not a commitment. Cloudflare Realtime was reviewed (2026-09-15) and deliberately **not benchmarked now**:

- **RealtimeKit** (Android Core SDK, meetings product, per-minute billing) is bound to the device camera/mic; custom media acquisition is documented as unavailable on mobile. Our source is the re-encoded Insta360 stream, so it does not fit without hacks.
- **Realtime SFU** (raw, HTTPS session/track API, H.264 supported, $0.05/GB egress with 1,000 GB/mo free, upload free) would take our existing libwebrtc publisher unchanged, but reconnection is the application's job, tracks time out after 30 s without packets, it cannot be self-hosted, and it has **no server-side recording** (only a WebSocket adapter for PCM audio / ~1 fps JPEG).
- Its adaptive primitives (per-subscriber `preferredRid`/priority ordering, per-track BWE, FIR on layer switch, tunable DataChannels) only matter with simulcast, which remains out of scope until a viewing problem demands it. LiveKit has equivalents.
- The one thing worth measuring later is cellular ingress at the nearest PoP versus a single VM. Revisit only if real-cellular tests show ingress problems or self-hosting becomes the operational pain, and only with a replacement for server preview recording, which is now a requirement (see below). That benchmark is one viewer, same publisher, same phone/cellular, comparing ICE setup, uplink estimate stability, fresh-picture recovery after a 10-s blackout and a Wi-Fi→cellular handover. About a day; not a return to protocol exploration.

To keep a later switch to a day or two of transport work:

1. Put publishing behind a small app-owned `Publisher` interface: `start(source, config)`, `stop()`, a state flow (connecting / publishing / reconnecting / failed) and a bitrate hint. LiveKit is the first implementation. LiveKit types must not leak into the camera owner, ViewModels or `WizardService`.
2. Keep video configuration (resolution cap, bitrate, Baseline `42001f` pin) in our own data class, mapped into the SDK at the edge.
3. Fetch publish credentials/URL from one Bun endpoint; do not hardcode a LiveKit URL/token flow in the app.
4. Do not adopt LiveKit-specific extras (simulcast/dynacast, data tracks) without a demonstrated need; those are what would create lock-in. Egress is the accepted exception: it is the server recording mechanism, kept behind the recording-association code rather than spread through the app.

#### Control, sensors and logging stay on the WebSocket

`WizardService` sends `sensor_update` (IMU ~50 Hz, GPS, activity), `speech_event` and `device_state` over one WebSocket; the Bun server stamps `video_ms`, writes JSONL and relays to dashboards; commands travel the same socket. **Do not move this onto WebRTC DataChannels/LiveKit data tracks:**

- The server is the consumer. A data channel goes phone → SFU → subscribers, so Bun would need to join as a headless participant to log anything.
- Control must work without media: `connect_camera`, `shutdown_camera` and idle `device_state` all precede publishing, and the session rules just implemented assume control is independent of the media connection.
- Data channels carry no media timestamps; `video_ms` alignment stays our own timestamp math either way.
- Control WS plus one media PeerConnection is the normal shape, not duplication.

If a viewer later needs low-latency synced sensor overlay, publish a data track **in addition to** the WS feed for that viewer and keep the WS as the single logging source of truth.

What the transport switch does simplify: the `mediamtx_hook` / `sourceId` generation plumbing and RTMP lifecycle entries in `server/index.ts` and `server/sessions.ts` are replaced by LiveKit webhooks (`track_published` / `participant_left`) or the phone's own `device_state`. Plan that removal with the publisher wiring; it does not touch the sensor path. Existing audio behavior is a separate decision (see below).

### 3. Bounded backend improvements

The logging, finalization, snapshots/validation and generated-file changes below are implemented locally with regression tests, independently of the media-backend choice. Authentication and mandatory-SD/Egress recording policies have since been implemented; public deployment remains pending:

| Files | Required improvement |
|---|---|
| `server/index.ts`: `createLogFile`, `writeLogEntry` | Serialize initialization and writes so concurrent first events cannot truncate logs or duplicate headers. |
| `server/index.ts`: `endSession`, segment hooks, device disconnect | Keep finalizing-session association; do not attach late segments to a newer session or treat control disconnect as media completion. |
| `server/index.ts` and dashboard reconnect handling | Accept Android's `shutdown` state and send a complete state snapshot on reconnect. |
| `server/index.ts`: session ZIP export | Clean temporary directories and ZIPs after delivery/error. |
| `server/scripts/process-segment.sh`, recording configuration | Atomic derived output implemented. Retain original/raw recording policy until the SD-master migration decides it; no original-file cleanup was performed. |
| Control/media/recording endpoints | Use a simple authenticated/private boundary, not an accounts platform. |

## Validation proportional to the change

- Add regression tests with each ownership, start/stop, logging and finalization fix.
- Normally test one viewer: fresh video, Stop during startup, receiver reconnect, one short outage and zero viewers while SD continues. Verify actual fresh pictures, not only connected sockets.
- Audio gates: viewer hears the required phone/BT microphone; wizard push-to-talk/TTS is heard on the phone; Egress contains phone/BT audio. Camera USB audio conflicts with native SD capture and is not the selected source. The SD master's own camera audio is separate.
- Unattended gates: device-owner provisioning, boot to connected service without touching the phone, camera power-cycle recovery via USB attach, remote app update, screen-off publishing with no throttling for a proportionate duration.
- Validate a representative finalized master, both lens timelines and audio. Keep preview integrity separate from master integrity.
- Before deployment, verify the intended browser/device, real uplink and locked-phone operation with adequate storage/power. Wi-Fi/VPN caps and CDP visibility emulation are not substitutes.
- Check a second subscriber when integrating fan-out. A five-viewer capacity smoke test is occasional ceiling coverage, not a blocker for every change.
- Do not require an exhaustive multi-viewer fault matrix or reopen protocol discovery before implementing bounded improvements.

## Decided: record both the preview and the master

Decision (clarified 2026-09-16): retain both transmitted preview and mandatory SD master. After a session, take phone and camera to Wi-Fi and explicitly initiate sync from Android. Consequences:

- **Implemented locally, not deployed to the droplet:** official LiveKit Egress records the phone's packed video and microphone; the library supplies playback, received-time telemetry and downloads. Sessions attempt publication after SD confirmation, without requiring a viewer. Failed publication/reconnection must leave SD running. A recording-less SFU is not eligible without reopening this requirement.
- **Implemented, initial hardware gate passed:** Android-driven sync reads finalized files through the SDK USB-local HTTP endpoint and uploads over pinned unmetered Wi-Fi. Five real masters copied with whole-file checksums, pause/resume, originals retained and a complete two-lens decode of one master. Long-session/full-card performance remains unqualified. Masters are ~56 GB/hour, so never over cellular. Masters are two 3840×3840 HEVC lens tracks that browsers cannot play; playback stays on the preview copy unless a transcode step is added.
- **Metadata/alignment implementation:**
  1. Journal/manifest metadata retains camera identity/firmware, finalized master paths and source sizes established during sync, native camera-clock query brackets and publication anchors. Recovered metadata never grants stop authority.
  2. Durable Egress records bind preview attempts to logical sessions and master IDs. The authenticated library exposes associations, original downloads and exact session-log links. Preview playback uses Egress start plus server-receive timestamps and a manual offset; native master clocks/frame-exact alignment remain uncalibrated.
  3. Preview and master roots are independently configurable, not a fixed per-session directory layout or assumed droplet root disk. The legacy ZIP exporter has since been removed with the rest of the MediaMTX surfaces.

## Decisions still needed

1. Which browser/device and acceptable detail/latency define useful viewing? Decide `degradationPreference` with it.
2. ~~Live audio~~ decided: phone/BT microphone and wizard return voice are mandatory. Nonzero received audio and recorded AAC do not close the outstanding audible bidirectional gate.

## Safety and retained history

No automatic formatting/deletion; the earlier one-time format permission was consumed. Check SD space, host space and actual power before recording. Install with `adb install -r`; do not erase app data for convenience.

Exploratory harnesses, detailed reports, dependencies and generated binaries were moved out of the repository to the local private `~/.local/share/wozway-tests/cleanup-20260915-005309/` archive. Existing private projects, logs and original recordings remain untouched. The archive is historical evidence, not an active dependency or test plan.

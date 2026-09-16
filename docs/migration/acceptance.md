# Integration and acceptance — 2026-09-16

This is the current checkpoint, not a claim of production readiness. Historical milestones in the
migration plan are retained as history. Normal operation remains one camera, one packed phone
upload and one wizard; five viewers is a ceiling.

## Implemented locally

- SDK 2.1.5 camera owner, thin Android app and reversible LiveKit publisher. SDK 1.9.11 remains
  isolated in the separately buildable legacy app.
- Mandatory SD-before-live sessions, continuous in-memory stop authority, independent SD/media
  failure lifetimes, Android next-session quality and explicit resumable unmetered Wi-Fi sync.
- Real dashboard LiveKit video/audio, bounded hold-to-talk, independent Join/Leave versus
  Start/End session, retained control/sensors/map/TTS, authenticated WizBot control and media.
- GPU raw/front/rear/sphere views from the **same packed track**. No extra phone upload, stitching
  service or simulcast. The equidistant lens model is approximate: physical lens direction,
  calibration, overlap and parallax require checking. Front initially means the left packed lens.
- Durable official LiveKit track-composite Egress, upstream phone video/microphone recordings,
  master/session associations, authenticated range playback and original downloads. Egress
  re-encodes H264/AAC at the packed dimensions; it is not encoded-bitstream preservation.
- Bounded received-time sensor/event playback timeline, explicitly approximate rather than
  calibrated native-SD/frame-exact synchronization.
- Explicit, bounded, on-demand VP8/Opus WebM compatibility copies for browsers without MP4 codecs.
  These are server-derived copies, not additional phone renditions. Originals are retained.
- Masked Android setup, next-publication audio-route preference, guarded device-owner reboot and
  same-signer increasing-version APK updates, bounded redacted diagnostics and explicit volume.
  Private release signing is opt-in; no production signing key has been supplied.
- Protected legacy HTTP paths and reviewed opt-in LiveKit/Redis/Egress/TLS/TURN templates.
  **No existing droplet cutover or public production deployment has occurred.**

## Hardware evidence

| Gate | Observation | Limit |
|---|---|---|
| SD lifecycle and outage | SD confirmed before publication; explicit End finalized owned capture; forced SFU outage retained the same master | Short sessions, not endurance |
| Android Wi-Fi archive | Five masters, 2,590,774,983 bytes; pause/resume, independent whole-file checksums, originals retained | Earlier gate; not a full card or long-session copy |
| Reboot networking | Tailscale Always-on recovered after a real reboot; lockdown remains off | Not proof of every camera cold-boot scenario |
| Camera power lifecycle | Guarded shutdown and BLE wake/reconnect succeeded, including a roughly 12-second wake; subsequent shutdown succeeded | SDK USB disappearance, not electrical power measurement; a later wake timed out with no USB device |
| SIM | Wi-Fi disabled for a bounded probe; LTE and Tailscale carried control/sensor traffic; Wi-Fi restored | **Cellular video/audio has not passed** |
| New dashboard | Real phone stream: 1280×640, 145 presented frames in roughly five seconds, received audio track; raw/front/rear/sphere screenshots | Received audio is not audible acceptance; no sustained freshness/latency qualification |
| Preview recording | Real short SD-backed session produced a ~5.7 MB MP4: 346 H264 Constrained Baseline frames at 1280×640 plus 48 kHz AAC; full decode passed | About 12 seconds of preview in a roughly 19-second master; recording starts after publication |
| Saved playback | Actual Egress MP4 → explicit VP8/Opus WebM; full decode, 1280×640 browser playback, seek and sphere projection passed; original checksum unchanged | One ~12-second copy, not an hour-long/resource qualification |
| Saved telemetry | Actual associated log: 424 rows, speed/acceleration samples and lifecycle events displayed with playback/seek | Approximate server-receive alignment, not calibrated native clocks |
| WizBot integration | Real authenticated control and official Python SDK room join in ~2 seconds; clean close, absent samples remain unknown, no speech commands | Phone was stopped; actual WizBot audio/video reception not qualified |
| App update | Version 60 installed with `adb install -r`; preferences and six finalized journal entries survived | This is **not** a successful remote PackageInstaller/OTA gate |
| Diagnostics | Authenticated remote bounded diagnostics returned installed version/device-owner/lifecycle state | Not arbitrary logcat access |

The test Chromium build lacks HTML MP4/H264/AAC support despite decoding WebRTC H264. This was
observed with both `canPlayType` and a demuxer error, not an archive corruption diagnosis. The
supported Egress version does not supply a VP8/WebM composite encoder; compatible copies use
explicit server-side ffmpeg instead. MP4-capable browsers need no derivative. Native `.insv`
masters remain original downloads for native tooling, not browser-playable video.

## Regression checkpoint

- 147 Android JVM tests: camera 82, thin app 50, media 11, legacy app 4; no failures.
- Camera/media/thin-app lint, debug app and camera instrumentation builds passed.
- 128 Bun tests across 17 files, typecheck and frontend production build passed. The existing
  large-chunk warning remains; no unsupported browser codec is implied by a successful build.
- 19 WizBot offline tests passed. Synthetic browser tests separately cover timeline gaps, PTT
  cancellation, compatibility UI, authenticated legacy routes and offline ZIP import.
- Build/debug artifacts are not a signed production release or hardware acceptance.

## Remaining acceptance and external prerequisites

- Audible phone/BT microphone → wizard and wizard microphone/TTS → phone, including Bluetooth,
  permissions, audio focus and route changes. Track events, packets and energy are not hearing.
- Cellular live video/audio, network handover, real screen-off/Doze, sustained thermal/power
  operation and continuous foreground freshness. Doze tests must not be kept awake by ADB polling.
- Repeated cold wake, physical replug, wake cancellation and refusal around unowned capture.
  Never create an unowned capture merely to test a stop path without a safe human cleanup plan.
- Independent inspection of the **phone-emitted** H264 SPS. Egress's encoded SPS is not that proof.
- Positive and negative real OTA tests, process-replacement reporting, management reboot, and
  native setup/audio-route interaction. A v60 baseline with durable OTA intent plus a same-signer
  v61 candidate are build artifacts; do not infer installation from their existence.
- Full-card/long-session transfer, preview restart/reconnect/failure under hardware load, retention
  operations and real production ICE/TURN. One short successful capture is not these gates.
- Exact native-camera clock units and frame-exact master alignment remain unestablished. Separate
  archival of wizard microphone audio is not implemented; current Egress records the phone upload.
- Existing droplet changes need the operator's confirmation after the earlier no-deployment
  constraint. Signing, DNS/certificates, storage, resources and rollback must be reviewed before
  cutover. No resource upgrade or paid infrastructure was provisioned.

Hardware testing initially stopped at 9% phone charge with ineffective wireless charging and
absent camera USB. A later fresh check showed charging had recovered to 17% / 35.5°C, but no
current camera USB device. One bounded connect retry again timed out after 30 seconds. Neither
failed attempt started capture; all six journal entries remained finalized. The app service was
explicitly stopped again. Check camera power/cable/Android USB mode and adequate charge before
resuming mutating tests. Native UI automation also returned `No active UI root`; setup interaction
is not hardware-qualified by JVM tests.

## Operational boundaries

- No SD deletion, formatting, firmware flashing, force-stop, unsupported USB charging toggle,
  account/fleet platform or implicit adoption of recovered capture.
- Active VPN still blocks direct Wi-Fi master sync. Explicitly pause/restore Tailscale; there is no
  silent bypass or cellular fallback. A tailnet-only test backend cannot serve direct Wi-Fi sync
  with VPN paused; use the known LAN test origin or a reviewed publicly reachable HTTPS origin.
- Local test services, private credentials, APKs, recordings and evidence live outside version
  control. Browser-specific DNS mapping was used only in an isolated test profile for the local
  tailnet hostname; certificate verification was not disabled. No such mapping is app code.
- Do not run the old `server/setup.sh` as a migration/cutover command. See
  [opt-in deployment templates](../../server/deploy/livekit/README.md),
  [viewer behavior](../../server/frontend/VIEWER.md) and
  [Android management](../../android_app/wozway/README.md).

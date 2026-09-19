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
- Reviewed opt-in LiveKit/Redis/Egress/TLS/TURN templates.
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
  cancellation and compatibility UI.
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

## Removed surfaces (2026-09-17)

The MediaMTX pipeline and every legacy playback surface were deleted rather than maintained:
`playback.html` and its player/sync/import modules, `style.css`, `local-publisher.html`,
`test.html`, `public/reader.js`, `public/publisher.js`, `mediamtx.yml`, `mediamtx.service`,
`scripts/process-segment.sh`, `setup.sh`, `bundle.ts`, `legacy-library.ts`, the
`/hooks/segment`, `/hooks/stream`, `/api/sessions*` and `/api/library/legacy/*` routes, their
segment/source ownership code in `sessions.ts`, the segment/stream hook validators and log types,
and the `?mode=legacy` dashboard branch. Session logs, the LiveKit path, masters, previews,
compatibility copies and the authenticated library are unchanged. Previously exported legacy ZIP
bundles and old segment recordings on disk are no longer served or converted by this server.

## Remote card maintenance (2026-09-17)

Verified on hardware: `format_storage` with the serial confirmation erased the X5 card, taking free
space from 19,360,776,192 to 63,830,097,920 bytes and the recording journal from six finalized
entries to zero. `delete_archived_recordings` (archived-only deletion) is implemented and unit
tested but has not yet been exercised against real archived media. Connecting now also turns the
camera's Wi-Fi radio off, which addresses the post-wake "failed to connect" state on the camera
screen; its effect on the camera's idle power-off behaviour is unmeasured.

## Hardware session results (2026-09-17)

Runs on the rig after the card wipe, with the rebuilt console. Evidence is private; this section
records what passed, what failed and what is still unmeasured.

**Passed**

- Wi-Fi sessions: live 1280x640 video (926 frames), received audio track, TTS, push-to-talk under
  keyboard and pointer holds, explicit End finalizing each owned master. LiveKit Egress produced a
  17,487,591-byte preview (ffprobe 33.32 s, H264 1280x640 + AAC 48 kHz) linked to its session log.
- Microphone lock: stayed live across button blur and a hidden tab, left incoming phone audio
  unmuted, and stopped on unlock. Audibility in either direction is still unverified by ear.
- Archive round trip: five masters synced over unmetered LAN Wi-Fi with the VPN down, 10 files and
  4.04 GiB verified by recomputing every stored SHA-256, then `delete_archived_recordings` cleared
  the card (0 files, 0 journal records, 59.45 GiB free) while every Mac copy remained.
- Remote format: 19,360,776,192 -> 63,830,097,920 bytes free, journal six entries to zero.
- **Cellular media**: an entire session on LTE with Wi-Fi off, 895 frames at 1280x640, audio track,
  push-to-talk and TTS, SD owned throughout.
- **Handover**: Wi-Fi -> cellular -> Wi-Fi inside one session. Frames 65 -> 999 -> 2,177, the same
  master `cc36dbed` held across both transitions and never restarted. Video stalled up to ~12 s
  around each switch, then resumed without operator action.
- Remote guarded shutdown: USB disappeared 4 s after the command, with the camera verified idle.

**Failed or unresolved**

- A native `SIGSEGV` in the WebRTC `AudioRecordJava` thread killed the app 13 s into a session.
  It appeared after a change that let the SDK rebuild the audio device under a live publication;
  that change is reverted to fail-fast, and handover recovery now relies on bounded republication.
  No tombstone was retained, so the native stack is unknown and the root cause is unproven.
- That crash orphaned an SD master. The restarted app saw `RECORDING` with no lease, marked the
  journal entry `uncertain` and refused to adopt or stop it, as designed; a human stopped it at the
  camera after ~25 GiB. Remote recovery from an orphaned capture is deliberately not possible.
- **Remote wake is unreliable.** After a successful remote shutdown, Bluetooth wake failed
  repeatedly with `lateinit property mInstaCameraStrategy has not been initialized` and no BLE
  advertising in logs. The camera battery was also low, so battery and SDK state are confounded.
  Remote power-off is proven; remote power-on is not.
- The local LiveKit SFU wedged twice, keeping HTTP 200 while accepting no media. It produced a false
  "cellular failed" reading and a false "no frames" endurance start. A deployment needs a media-path
  health check, not a port ping; `restart: unless-stopped` would not have caught this.
- Endurance (screen-off), long-session and near-full-card transfer are **not run**: the phone was
  discharging under load even while connected, reaching 16%, and the camera then went flat.

**Power finding**: with the camera drawing power over OTG, the phone discharged during sessions and
lost its charger mid-testing. A deployed rig needs external power to the phone, not phone-to-camera
power alone. Battery, not software, ended this session.

## Console refinements (2026-09-17)

Operator-facing vocabulary and layout, from rig feedback: "owned" is gone from the card readout
(ownership is an internal invariant, not something an operator acts on), card headroom now reads as
recording time rather than free bytes, routine `refresh_camera` polling no longer claims the status
line, and the status rows reserve their space so appearing text cannot shove the console down. A new
**Both** projection stacks the unwrapped front and rear hemispheres.

**Open: unwrapping quality.** Edges near the limb and seam are rough in all projected modes. The
shader uses a plain equidistant model with no per-lens centre, radius or distortion calibration.
Tuning is deliberately deferred; the projected views remain operator awareness, not measurement.

## Interruption, power-cycle and fault gates (2026-09-17)

**Cancellation and refusal (passed).** Ending 400 ms and 3 s into a start both finalized the master
with the camera idle; before the fix the 3 s case left the camera recording with no owner. A second
start during an active session created no second master, and End while idle refused without stopping
anything. Two pre-existing `uncertain` records from the earlier crash and orphan were left untouched.

**Remote power cycle (passed, with a limit).** Guarded shutdown dropped USB in 4 s; Bluetooth wake
reconnected the camera verified-idle in 11–17 s, including after a 70-second dark interval. Earlier
wake failures were a flat camera battery, not a broken wake path: the SDK reports that as
`lateinit property mInstaCameraStrategy has not been initialized`. A camera shut down while low
cannot be woken remotely. Physical cable replug remains untested.

**Fault injection (passed).** With a session live, killing the backend left SD recording, ownership
and session state intact, and control reconnected to the same master. Killing the SFU dropped
publication while SD continued; bounded republication restored live video **7 seconds** after the SFU
returned, on the same master. Explicit End finalized normally in both cases.

**Message accuracy.** The SD guard reported "SD recording lost; publication stopped" during an SFU
outage, when the master was fine and only the health sample was stale. Failures now distinguish
"SD state unverified: camera health is Ns old" from "SD recording stopped on the camera". The new
wording is unit tested; the hardware rerun surfaced the microphone path instead, so the corrected SD
text has not yet been observed on a device.

## Deployed host, road sessions and the camera's own horizon (2026-09-18/19)

**Deployment (executed).** The stack now runs on a public droplet — see
[the droplet guide](../deploy/droplet.md), rewritten from what actually ran. A browser joins the SFU
over the public internet with ICE `connected` at 22 ms. Two failures are recorded there rather than
smoothed over: container entrypoints cannot read root-only bind-mounted config, and Caddy's `handle`
blocks sort by matcher specificity, which sent LiveKit's signalling socket to the wrong server while
control and the console both appeared healthy.

**Road sessions.** Several sessions were driven on cellular against the droplet. Every stream stop
was preceded by a command — no session ended on its own. One mid-session publication dip recovered
unaided in about three seconds. SD recording survived throughout, and no `uncertain` records were
produced. Every phone departure from the SFU was `CLIENT_REQUEST_LEAVE` matching an operator stop.

**What "going stale" turned out to be.** During a drive the console reported constant freezes and
0.7–3 fps. A second viewer on a fixed home connection, subscribed to the same stream at the same
moment, measured **28.5 fps at 1664×832, 7.7 Mbps, 0.48 % loss**. The phone's uplink and the SFU
were both healthy; the wizard's laptop was tethered to a phone hotspot that could not carry the
stream while moving. `?monitor=1` exists for exactly this: it leaves video unsubscribed on that
viewer alone, costing roughly 25 MB/hour, while still reporting a publication that genuinely stops.

**Three self-imposed limits removed.** A 2.5 Mbps bitrate cap (an early experiment's number), an
H.264 level 3.1 declaration that pinned the packed frame at 1280×640, and the SDK's default preview
size. On LTE the link offered 19 Mbps while we used 2.5; under that self-inflicted pressure the
encoder held resolution and starved frame rate to 0.7 fps. Measured after: **1664×832 at 29 fps,
11.9 Mbps, zero loss, on cellular.**

**Preview recording.** Egress is deployed and enabled. Its first attempt failed with
`pipeline frozen`: it had been given one CPU against a documented minimum of four, and said so at
startup in a line that was missed. The host was resized to 4 vCPU / 8 GB and Egress given the full
allocation. **No preview file has yet been produced** — recording remains unverified until a session
runs to completion on the resized host.

### Camera inertial data and automatic horizon

The phone's IMU cannot orient the camera's views: **phone and camera are on separate mounts.** This
was confirmed rather than assumed, on 23 minutes of real drive telemetry — 26,314 samples at 19 Hz,
gravity `[-1.30, -1.84, 9.22]`, |g| = 9.49, drift under 1° between ten-second samples. A clean
horizon, for the phone's bracket, and irrelevant to the camera.

The camera's own inertial frames arrive in the preview stream and were being discarded. They are now
decoded live. **Their layout is undocumented**, so rather than trust one guess, seven plausible
packings are tried — doubles and floats, both byte orders, with and without timestamps — and a
result is accepted only if it is physically possible: acceleration between 3 and 40 m/s², rotation
under 35 rad/s, all values finite, every sample in the buffer valid. A layout that cannot produce one
gravity is not the layout, and nothing is reported rather than feeding a confident wrong horizon into
the projection. Undecodable payloads fall through to the frame-shape probe, which reports type,
sizes and a 48-byte prefix through `Collect diagnostics`, so an unrecognised packing still teaches
us something.

From camera gravity the console levels **both lenses automatically, with opposite handedness** —
which is why a single shared operator roll could never level front and rear together. Manual roll
still adds on top, so a wrong sensor is correctable rather than a trap. The horizon is withheld until
50 samples have settled, and survives hard braking in test.

**Not derivable from gravity: yaw.** Which way is forward needs either a motion correlation or an
operator gesture. The correlation was tested against the drive data and is impractical here: of 915
GPS fixes only 42 had accuracy ≤ 50 m, and only **3** coincided with a real acceleration event. City
driving under cover does not produce enough evidence. **Set forward** remains, for yaw only.

**Unverified.** The decoder has not yet seen a real camera payload — all seven layouts are covered by
unit tests, but which one the X5 uses, or whether any does, is unknown until a session runs with the
new build installed. `Collect diagnostics` will name the layout it identified, or report the shape it
could not decode.

### Console fixes found on the road

- **GPS froze by our own filter.** A fixed 50 m spike gate with no recovery: one coarse fix under
  cover, and every true fix 200 m away was "a spike" for the rest of the drive. Plausibility now
  scales with elapsed time and both fixes' reported accuracy, and three rejections that agree are
  accepted — the world moved, not the fix.
- **Acceleration was `|a| − g`**, which understates real driving acceleration by `a²/2g` and rings at
  full size for a pothole. A 2 m/s² brake read as 0.2. Gravity is now estimated and subtracted, and
  the horizontal remainder shown.
- **Speed from a fix hundreds of metres wide is not a speed**; it is withheld with the accuracy named.
- **The relay dropped the protections summary**, so six recorded discontinuities had no readable
  cause. It forwards them bounded. The cause was benign: the phone warned about locks it was not owed
  while idle, which it no longer does.
- **Commands now log the connection that sent them.** Two sessions ended on a `stop_stream` that
  nobody could attribute.

# `:wozway` — thin app shell

Replacement for the vendor-demo-based `:app`. Same application ID (`com.wozway.app`), so
`adb install -r` replaces the legacy build and keeps app data and preferences.

- `WozwayService`: the one process-wide camera owner (foreground, `connectedDevice|location`, plus
  `microphone` while publishing). Local UI and
  remote commands call it; nothing else creates SDK sessions. Intentional stop stays stopped.
- `MainActivity`: status, manual connect/disconnect/stop, boot auto-start, battery exemption.
  It is also the USB-attach entry point (system-launched with permission; tick "Always open").
- `BootReceiver`: starts the service at boot when enabled; connecting waits for an allowed USB
  attach or explicit Connect. An explicit Disconnect/Stop service suppresses later USB auto-attach
  until the next accepted dashboard/local/debug Connect.
- `Prefs`: reads the legacy preference keys.

Implemented: control WebSocket, sensors, TTS and the initial [`:media` publisher](../media/README.md).
`Streaming` owns credential acquisition, preview and publication as one cancellable attempt;
start/stop/disconnect use that cleanup barrier. Missing microphone permission or microphone FGS
access is a startup error, never an implicit video-only fallback. `device_state` reports stream
status, first delivered camera timestamp and selected mic route.

Still pending: SD capture ownership, phone reboot/update commands, dashboard LiveKit
viewer/PTT, recording integration and hardware acceptance. `:app` stays buildable until this
shell passes the one-viewer gates.

Hardware so far (2026-09-15, Pixel 9a / X5): connect and disconnect through the service work;
first connect needed the USB permission dialog because the package changed. A slow answer to
that dialog produced a truthful `FAILED: Timed out waiting for 45000 ms`, not a stuck state.

## Command API

Every operation is a `Command` (`connect_camera`, `disconnect_camera`, `start_stream`, `stop_stream`,
`shutdown_camera`, `speak`, `stop_service`) handled by `WozwayService.handle`. Sources:

- Dashboard: control WebSocket `command` messages via the Bun server (existing protocol).
- Local UI: `MainActivity` buttons.
- USB attach: `connect_camera` from the system launch.
- Debug builds only, for ADB and tests:
  `adb shell am broadcast -n com.wozway.app/.DebugCommandReceiver -a com.wozway.app.DEBUG_COMMAND --es action connect_camera`
  and configuration `--es server_url ws://host:3002 --es stream_path live/stream
  --es shared_secret <rig-key>` (do not save real keys in shell history or commit them).

Publishing requires the matching Bun `WIZARD_SHARED_SECRET` and `LIVEKIT_*` configuration; see
[server configuration](../../server/README.md). The phone sends the shared key as a Bearer header
on credential requests and control upgrades. Restart the service after changing preferences.
Release builds require HTTPS/WSS; local cleartext testing is enabled only in debug builds.

Verified 2026-09-15 with a local Bun server: dashboard `disconnect_camera` / `connect_camera` / `speak`
reached the dispatcher and `device_state` transitions came back. Server fix in the same change: the
server now sends `ping` itself (a quiet device was dropped after 15 s), and SIGTERM shutdown is bounded.

## Remote camera wake

`connect_camera` now wakes the configured **X5** over Bluetooth if its SDK USB interface is absent,
waits for enumeration and connects over USB. Configure the full serial once using the debug
configuration entry (`--es camera_serial <full-serial>`); the rig's previously verified serial has
been saved. This is not a scan-and-connect-to-any-camera feature. Bluetooth must be on and the
Nearby devices grant must include advertising. USB-only connections do not require BLE.

The same owner covers wake, USB startup and cleanup. Disconnect/Stop service cancels the sequence
and suppresses late USB auto-connect persistently; explicit Connect re-arms it. The wake change
added no recording or power-off operation; idle-only shutdown is now a separate command below. [SDK details and hardware evidence](../camera/README.md#x5-wake--usb-connection).

Verified 2026-09-16 after `adb install -r`: dashboard wake → USB connection in **13.6 s**, full camera
identity validated, no advertiser remaining, no duplicate USB owner. **56 JVM tests** and
camera/app lint passed. Hardware Stop-during-wake remains untested; cancellation/late callbacks
are covered by JVM tests. Preview/audio acceptance remains separate.

## Remote camera shutdown

Send `{"type":"command","action":"shutdown_camera"}` through the authenticated control WS, use
the local **Shut down camera (idle only)** button, or the debug receiver's same action.

- Requires an existing connection; never wakes the camera simply to shut it down.
- Checks fresh identity/power/storage and capture-idle state, stops and joins media, checks again,
  then sends the SDK shutdown command. Recording, saving, unknown status or failed cleanup refuse
  power-off. No implicit stop-recording and no force flag.
- Reports `shutting_down → shutdown` only after USB disappearance and successful SDK release.
  Pre-command refusals report an error while retaining the connection; uncertain post-command
  outcomes are failures, not success. [Safety details](../camera/README.md#guarded-camera-shutdown).
- The phone service/control WS remains running. Auto-attach is suppressed until accepted explicit
  Connect; `connect_camera` uses the existing BLE wake. Disconnect/Stop service only release the
  connection, not camera power. X5 has no supported dedicated low-power mode in SDK 2.1.5.

Installed with data preserved on 2026-09-16. Dashboard **disconnected-camera refusal** passed.
**79 Android JVM tests**, **30 Bun tests**, TypeScript checking and camera/media/app lint pass.
No physical shutdown/wake cycle yet: the phone was charging on AC, with no camera USB interface.

## Sensors and speech

`Sensors` emits `sensor_update` with IMU (accel/gyro/mag) at 20 Hz — the previous app sent one
message per sensor event, ~150/s — and GPS at 1 Hz when granted. `Speech` emits `speech_event`
(`started`/`done`/`error`) and raises media volume to ≥80 % before speaking.

GPS: Android 14+ only allows the `location` foreground-service type from an eligible state
(visible activity, device owner, …). The app therefore requests **background location ("Allow all
the time")**, which lets GPS run regardless of the service type; the location type is still used
when permitted. Without the background grant a true background start reports `GPS: pending`.
Verified: cold background start with the screen off (process killed, started by ADB broadcast)
delivered IMU 20 Hz + GPS 1 Hz + camera connected; TTS events verified over the dashboard path.

## Device owner (optional, one-time)

`DeviceAdmin` is declared so the phone can be provisioned with
`adb shell dpm set-device-owner com.wozway.app/.DeviceAdmin`. No factory reset is needed: remove the
Google account, run the command, add the account back. It unlocks remote reboot, silent updates and
permission grants; `clearDeviceOwnerApp()` reverses it. The rig phone was provisioned this way on 2026-09-15 and runs without any Google account, so Play-distributed apps (Tailscale, WebView, TTS engine) must be updated by sideloading.

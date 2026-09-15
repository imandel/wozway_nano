# `:wozway` — thin app shell

Replacement for the vendor-demo-based `:app`. Same application ID (`com.wozway.app`), so
`adb install -r` replaces the legacy build and keeps app data and preferences.

- `WozwayService`: the one process-wide camera owner (foreground, `connectedDevice`). Local UI and
  remote commands call it; nothing else creates SDK sessions. Intentional stop stays stopped.
- `MainActivity`: status, manual connect/disconnect/stop, boot auto-start, battery exemption.
  It is also the USB-attach entry point (system-launched with permission; tick "Always open").
- `BootReceiver`: starts the service at boot when enabled; connecting waits for the USB attach.
- `Prefs`: reads the legacy preference keys.

Not yet here: control WebSocket client, sensors, TTS, publisher/audio (`:media`), SD capture
ownership. `:app` stays buildable until this shell passes the one-viewer gates.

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
  and configuration `--es server_url ws://host:3002 --es stream_path live/stream`.

Verified 2026-09-15 with a local Bun server: dashboard `disconnect_camera` / `connect_camera` / `speak`
reached the dispatcher and `device_state` transitions came back. Server fix in the same change: the
server now sends `ping` itself (a quiet device was dropped after 15 s), and SIGTERM shutdown is bounded.

## Sensors and speech

`Sensors` emits `sensor_update` with IMU (accel/gyro/mag) at 20 Hz — the previous app sent one
message per sensor event, ~150/s — and GPS at 1 Hz when granted. `Speech` emits `speech_event`
(`started`/`done`/`error`) and raises media volume to ≥80 % before speaking.

GPS needs the `location` foreground-service type, which Android 14+ only allows from an eligible
state (visible activity, device owner, …). A background start falls back to `connectedDevice` only
and reports `GPS: pending`; opening the activity (or device-owner provisioning) upgrades it.
Verified: IMU 20 Hz + GPS 1 Hz + TTS events over the dashboard path with the camera connected.

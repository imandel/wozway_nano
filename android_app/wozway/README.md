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

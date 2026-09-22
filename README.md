# WozWay Nano

[Operator quickstart](docs/quickstart.md) · [Illustrated PDF](docs/quickstart.pdf)

## Migration and improvements

See the [current integration/acceptance checkpoint](docs/migration/acceptance.md), [scoped plan](docs/migration/README.md) and [key findings](docs/migration/findings.md). The baseline is one camera, one packed upload and one viewer; five is a ceiling. SDK 2.1.5, SD-backed Android sessions, LiveKit dashboard/PTT, GPU front/rear/sphere views, preview recording and recording/archive interfaces are implemented locally. Short hardware gates passed; audible audio, cellular media, sustained operation and production cutover remain open. The droplet is deployed. See the [audit remediation](docs/migration/audit-remediation-2026-09-19.md) for current fixes and remaining gates; no push has occurred.

## Hardware
- [Pixel 9A](https://store.google.com/product/pixel_9a)
- [Insta360 X5](https://store.insta360.com/product/x5)
- USB-C to C cable with data: I've had the most success with the cable that came with the camera. I need to run a USB tester and see what is configured.

Other android phones should work but have not been tested. Other Insta360 camera models *can* work, but the code needs to be updated.

## Current rig setup

- Build/install [`android_app/wozway`](android_app/wozway/README.md), the only application module. The vendor-demo modules have been removed.
  Update with `adb install -r`; never uninstall to work around signer/version checks.
- In Android, stop the service and open **Rig setup** to set the WSS backend origin, rig key,
  expected full camera serial and stream path. Grant microphone/location/Bluetooth permissions.
  Release builds require secure transport; device-owner management has separate idle/signer guards.
- Connect the camera in Android USB mode. **Start session** confirms SD before publishing;
  **End session** releases media then finalizes only continuously owned capture. Quality selection is idle-only; later master sync explicitly requires unmetered Wi-Fi. Both are available from the console.
- The [field console](server/frontend/VIEWER.md) uses the same rig key. Join/Leave affects only
  the viewer; raw/front/rear/sphere use GPU projection of the same packed track. PTT must be
  verified audibly on the actual phone/BT route.
- To host it, follow [the droplet deployment guide](docs/deploy/droplet.md), which uses the
  [reviewed opt-in templates](server/deploy/livekit/README.md). The phone reaches a public HTTPS/WSS
  origin directly: no VPN, mesh network or extra phone software is required. Deployment still needs
  explicit approval, private secrets/signing material, storage and a rollback plan.
  [WizBots](wizbots/README.md) use authenticated control and LiveKit.

## Camera power notes

Use **Start/End session** for the migrated workflow. Guarded camera shutdown/wake is separate.
SDK 2.1.5 reports charging state but exposes no supported charging enable/disable API. A camera
screen equivalent has not been qualified; Android USB-power changes may disrupt the connection.
SDK USB disappearance and electrical power consumption are different observations.

## Console notes

With the foreground service running and authenticated, the console header reports the phone as connected.

On phones, the same page defaults to a **quick remote**: start/end a session, check fresh SD recording status, send a message, or expand **Check video** for a small preview. **Open full console** restores the complete dashboard; `?view=remote` / `?view=console` explicitly choose either view. Share `https://YOUR_HOST/?key=YOUR_RIG_KEY` to auto-connect; the key stays in the copyable URL. Anyone with that link can control the rig.

Setup → Phrases accepts a `txt` upload or pasted text, one phrase per line; lines starting with `#` become collapsible sections in the console's **Saved** column.

- **Connect camera** wakes the camera and performs the phone/camera handshake; phone GPS and IMU stream to the server.
- **Start session** confirms SD recording before publishing 360 video.

Recordings live in the server's recordings directory and are browsable in the console's Recordings drawer.

## WizBots
WizBots let you consume audio, video, and sensor data to automate wizzard interactions. There are a handful of examples but there's no reason these couldn't be made more complex integrating LLMs or video understanding models.
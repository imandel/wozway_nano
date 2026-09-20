# Camera connection owner — SDK 2.1.5

This library compiles against **SDK 2.1.5**, with Kotlin 2.3.20, and is used by `:wozway` and `:media`. The vendor-demo modules and SDK 1.9.11 are removed.

`CameraConnectionOwner` is the reusable connection-lifecycle core, not a replacement application or a streaming probe. Supply one application/service-scoped instance, on a background dispatcher, and share it between UI and remote commands when porting those callers.

- One pending/established session; repeated starts are rejected, not queued.
- Stop cancels startup, including before dispatch. Late success/error and old disconnect callbacks cannot revive a stopped connection.
- Startup has a timeout. Errors become failed state rather than connected state.
- Cleanup runs despite caller cancellation. Another start cannot overlap it; failed release retains the session and blocks restart. There is no automatic reconnect or silent failed-release reset.
- `InstaUsbSession` uses the public SDK USB API, checks for exactly one supported USB device, supports expected-serial validation through the owner, and does not bind the process to Wi-Fi. An in-process lease prevents two SDK adapter instances from opening USB concurrently.
- Raw record-compatible preview is exposed through `PreviewSink`/`PreviewStream`; `:media` handles publishing. The preview adapter is independent of the separately guarded SD operations in `CameraControls`. Idle-only camera shutdown is separately guarded below.
- `:wozway` uses `InstaUsbSession.createWithWake`: when USB is unavailable, its owned preparation phase wakes the configured X5 over BLE before opening USB. Direct `create` remains USB-only for the existing hardware tests.

The SDK's public `release()` includes disconnect, so the adapter calls it once. **Do not poll `isConnected()` after release:** SDK 2.1.5 can retain its cached connected flag after USB has closed and its event collector has been destroyed. That caused a false release failure in the first adapter version and is now covered by a regression test. Hardware tests instead exercise immediate reopen and eventual closure of process USB descriptors. This is **not proof that every private SDK worker has joined**. Failed-release retention is in-process only. SD control now uses an atomic journal plus a continuous in-memory capture lease; recovered metadata never grants stop authority.

SDK logging defaults to WARN because info/debug option dumps contain camera Wi-Fi credentials. Keep raw SDK logs private even at this level.

## X5 wake → USB connection

`WakeThenUsbSession` is part of the existing owner's cancellable startup, not a reconnect loop.
Already-enumerated USB takes the normal path without requiring Bluetooth. Otherwise:

1. Require the configured **full camera serial**; never scan/select a random nearby camera.
2. Enter `WAKING` (`waking_up` on the control WS). `InstaBleWake` calls SDK
   `bleWakeUp(CameraType.X5, serial.takeLast(6), ...)`, following the 2.1.5 demo's naming contract.
   The phone requires Bluetooth enabled and `BLUETOOTH_CONNECT`/`BLUETOOTH_ADVERTISE` permission.
3. The callback means **advertising started**, not camera acknowledgement. Wait up to 30 seconds
   for a single SDK USB device to enumerate. The app's whole startup has a 75-second outer limit.
4. Explicitly stop advertising and release BLE before creating the USB adapter. USB connection
   then verifies the **full serial**, using the usual owner and no camera Wi-Fi connection.

SDK caveat: `CameraDevice.release()` does **not** stop the wake advertisement. The adapter calls
its bundled `BleManagerCore.stopWakeupAdvertise(null)` first. The public camera interface lacks
that stop method. This small pinned-SDK dependency needs review on upgrades; no BLE payload is
reimplemented. The vendor's stop callback is not a reliable completion barrier (Android's legacy
advertise callback has no `onStop`). Hardware checks inspect Android advertising state too.

Stop/timeout/error/scope cancellation release owned resources. Failed cleanup blocks restart.
A wake packet already received cannot be undone: Stop does not power the camera back off. The
app persists USB-auto-attach suppression on Disconnect/Stop service so a **late physical boot
cannot reconnect it**; an accepted explicit Connect clears suppression.

**First hardware pass, 2026-09-16:** with no SDK USB interface initially, the authenticated
`connect_camera` command progressed `waking_up → connecting → connected` in **13.6 s**. The
configured full X5 identity passed verification. Android logged advertising from 10:42:08.315
through 10:42:19.761 and no active advertiser afterward. The resulting USB-attach command was
rejected as a duplicate pending connection. No preview, recording or power-off was requested.
This is one wake/enumeration gate, not repeated cold-power-cycle acceptance; hardware cancellation
and all camera standby/settings variants still need coverage.

## Guarded camera shutdown

`CameraConnectionOwner.shutdown(stopMedia)` reserves the **already-connected** attempt. It never
wakes or connects a camera just to switch it off, and rejects duplicate/busy requests.

1. Re-fetch full identity, battery/storage and a request-matched capture-status response.
   Accept **only** `NOT_CAPTURE` with idle submode and no unknown fields. Recording, pre-record,
   photo/timelapse, starting, saving, unknown data and query errors refuse shutdown. No force option.
   Battery `scale=0` remains an unknown percentage, not a reason to prevent safe idle power-off.
2. Only after that check, stop/join publication and preview. A finished but failed media cleanup
   is not sufficient. The original owner coroutine performs the operation; no competing SDK job.
3. Recheck identity and idle state **after** media teardown, then call `CameraSystem.shutdown()`.
   No stop-capture, filesystem mutation or USB power cut is sent.
4. Wait up to 15 s for the USB camera interface to disappear, then release. `SHUTDOWN`/`shutdown`
   is emitted only after both steps; command submission alone is insufficient. It means requested
   shutdown with USB offline, **not measured power consumption**. The whole operation has a 45 s
   coroutine deadline. No automatic retries. Unconfirmed outcomes become failures; unresolved
   release still blocks another owner. Pre-command refusals leave the connection usable.

The app suppresses USB auto-attach persistently on shutdown requests. Stop cancels checks/waits;
a power command already submitted cannot be recalled. The phone control service remains running
for explicit `connect_camera`/BLE wake. Disconnect and Stop service still do **not** power off.

**Pinned SDK safety exception:** `CameraCapture.isWorking()` returns false if its mode query fails,
and SDK capture enum mapping defaults unknown values to idle. Neither authorizes shutdown.
`SdkCaptureTransport` uses the 2.1.5 internal core getter and one read-only reflected `context`
field to observe the SDK's unmapped `GetCaptureStatusEvent` response, matched to the SDK request ID.
No transport, protocol, decoder or listener replacement is implemented. Layout changes fail closed;
`consumer-rules.pro` protects that field and a JVM test checks the expected layout. Re-audit on SDK
upgrades. There is no camera-side atomic "shutdown if idle" primitive: external camera-button
races between the final status response and shutdown remain a limitation.

**2026-09-16 update:** authenticated absent-camera refusal passed, followed by actual guarded
idle shutdown → BLE wake → verified USB reconnect (about 12 seconds for wake), and further guarded
shutdowns. A later wake timed out with no SDK USB device while phone charge was low; no session
capture began in that attempt. Repeated cold/replug/cancellation and active-unowned-capture refusal
still need qualification. USB disappearance is not measured electrical power. See the
[current acceptance checkpoint](../../docs/migration/acceptance.md).

## Local checks

From `android_app/`:

```sh
./gradlew :camera:testDebugUnitTest :camera:assembleDebugAndroidTest \
  :wozway:testDebugUnitTest :wozway:assembleDebug
```

The 15 owner tests cover ordering, pre-dispatch/in-flight cancellation, delayed non-cancellable callbacks, timeout, factory/connect failures, cleanup barriers, failed-release retention, unexpected/stale disconnects, identity rejection and scope shutdown. One adapter regression test checks idempotent release without querying the disposed SDK object. Twelve wake/USB sequencing tests and three SDK wake-cleanup tests originally brought this module to 31 JVM tests. Thirteen shutdown-owner tests, seven raw-status/SDK-layout tests and a battery-scale regression now bring it to **52 JVM tests**. These are historical counts; use current Gradle reports for the current suite.

## First physical gates — passed

The standard instrumentation APK contains two opt-in tests:

1. `usbConnectStopAndReopen`: three idle-camera connection/release cycles with no inserted settling delay, checking identity, live USB handles and unchanged process network binding. Final USB handle count must return to zero.
2. `stopDuringUsbStartup`: wait for a real USB handle while startup is pending, then cancel. `stop()` returns the interrupted phase under the same lock as cancellation, so a race with completed startup cannot be counted as a pass. Check USB closure and two seconds remaining stopped, then reconnect explicitly and release again.

Before running: charge/check the phone, connect one idle camera over USB, check recording ownership and close competing camera clients. Keep the phone awake/unlocked for its USB permission dialog; a sleeping-screen permission timeout is not camera acceptance. The test APK explicitly targets SDK 35, matching the current app. Do not start or interrupt a recording. Set `PHONE` to the verified current ADB endpoint and `CAMERA_SERIAL` to the expected camera identity; do not commit these values.

```sh
adb -s "$PHONE" install -r -t -g camera/build/outputs/apk/androidTest/debug/camera-debug-androidTest.apk
adb -s "$PHONE" shell am instrument -w \
  -e allowHardware true -e expectedCameraSerial "$CAMERA_SERIAL" \
  -e class 'com.wozway.camera.UsbConnectionTest#usbConnectStopAndReopen' \
  com.wozway.camera.test/androidx.test.runner.AndroidJUnitRunner
```

Run the second method only after the first gate passes. Accept the camera USB permission prompt if shown. Tests skip without explicit opt-in; opted-in tests fail if the camera is missing. Do not mistake a skipped/default instrumentation run for hardware acceptance.

**Original USB gate result (2026-09-15):** 16 module JVM tests passed. Both hardware gates passed on Pixel 9a / Android 17 with an idle X5 / firmware v1.11.10, first individually and then together in one process (**2 tests, 4.754 s**). Identity and unchanged process binding were checked; each connection had real USB handles, and final/cancelled-session USB handles returned to zero. SD free space remained unchanged during the reopen cycles. No native fatal error appeared in the retained final process log.

At that checkpoint only the instrumentation APK was installed with `-r`; the main app was replaced later by the thin `:wozway` shell with data preserved. No recording/preview was started, camera shutdown requested, or media deleted during those connection gates. Preview/app integration, SD ownership and short publisher-recovery gates subsequently passed;
cellular media and background/thermal acceptance remain open. These original connection-only
tests do not qualify those paths. See the [current acceptance checkpoint](../../docs/migration/acceptance.md).

## Owned master/session operations

`CameraControls` provides fresh health, safe profiles, bounded catalog, native-unit clock brackets
and guarded start/stop. `MasterRecordingController` journals intent before mutation, confirms SD
before publication and only stops a continuous connection/generation lease. Restart, callback
changes or ambiguous acknowledgements revoke authority. Unknown/failed health suspends publication and stop until fresh same-lease evidence returns; it does not invent a replacement capture. Finalization
requires confirmed idle and a stable master-file delta; LRV files are excluded.

`CameraConnectionOwner.perform` awaits serialized work, including cancellation cleanup and short
waits behind health queries. The [app workflow](../wozway/README.md#sessions-and-android-driven-sync)
starts SD before media, retains it through media failures, and finalizes on explicit End after media
release. `MasterTransfer` implements bounded resumable, checksummed copy. Deletion and formatting are separate, explicit idle-only operations; sync never deletes SD files. Initial hardware gates now passed coupled streaming + SD, explicit finalization, an SFU
outage retaining capture, and Android-driven copy/resume with five verified masters. SDK 2.1.5
exposes battery/charging status but no supported charging enable/disable setter.

### v64 startup-stall recovery

The USB preparation wrapper now allows **one** fresh-instance retry for its own 20-second startup
timeout, only after the prior SDK releases. Both attempts remain inside the owner's total startup
budget. Outer cancellation, explicit SDK errors, failed release and established-connection loss do
not authorize retry. Retired callbacks are ignored. This is not an ongoing reconnect loop or capture
recovery. Physical enumeration is reported separately from SDK state. See
[connection follow-up](../../docs/migration/connection-reliability-2026-09-21.md).

**v65:** adapter release also checks real process USB handles before releasing `InstaSdkLease`.
It waits at most five seconds, fails closed if inspection is unavailable or live handles remain,
and does not reissue an acknowledged SDK release while waiting. Kernel-deleted nodes cannot
control the current device and are distinguished from live handles. This is stronger than a
cached SDK flag, but still not a claim that every proprietary worker thread has terminated.

### v66 disconnect-teardown candidate (hardware validation pending)

A preview-close timeout no longer skips full SDK release. The adapter retains preliminary
errors, issues `CameraDevice.release()`, then verifies both the OS USB-handle barrier and the
pinned SDK 2.1.5 local destruction barrier: destruction flag/mutex, completed parent job,
closed preview channel and unbound USB provider. `release()` is asynchronous; `isConnected`
and USB absence are not release proofs. Read-only reflection is layout-tested and guarded by
consumer rules; any unsupported layout or unconfirmed release fails closed. An SDK upgrade
requires renewed inspection and physical qualification, not just changing a dependency version.
Only verified full teardown permits the old preview close to complete and a new SDK lease.
See [incident and recovery candidate](../../docs/migration/session-drop-2026-09-21.md).

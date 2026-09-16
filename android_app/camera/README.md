# Camera connection owner — SDK 2.1.5

This library compiles against **SDK 2.1.5**. It is deliberately **not yet a dependency of `:app`**, which still uses 1.9.11. The two native SDK generations must not be packaged together. Kotlin was upgraded to 2.3.20 to read the new SDK's metadata; the existing app still builds and its JVM tests pass.

`CameraConnectionOwner` is the reusable connection-lifecycle core, not a replacement application or a streaming probe. Supply one application/service-scoped instance, on a background dispatcher, and share it between UI and remote commands when porting those callers.

- One pending/established session; repeated starts are rejected, not queued.
- Stop cancels startup, including before dispatch. Late success/error and old disconnect callbacks cannot revive a stopped connection.
- Startup has a timeout. Errors become failed state rather than connected state.
- Cleanup runs despite caller cancellation. Another start cannot overlap it; failed release retains the session and blocks restart. There is no automatic reconnect or silent failed-release reset.
- `InstaUsbSession` uses the public SDK USB API, checks for exactly one supported USB device, supports expected-serial validation through the owner, and does not bind the process to Wi-Fi. An in-process lease prevents two SDK adapter instances from opening USB concurrently.
- Raw record-compatible preview is exposed through `PreviewSink`/`PreviewStream`; `:media` handles publishing. There are **no recording, stop-capture, formatting, deletion or camera-shutdown calls** here.
- `:wozway` uses `InstaUsbSession.createWithWake`: when USB is unavailable, its owned preparation phase wakes the configured X5 over BLE before opening USB. Direct `create` remains USB-only for the existing hardware tests.

The SDK's public `release()` includes disconnect, so the adapter calls it once. **Do not poll `isConnected()` after release:** SDK 2.1.5 can retain its cached connected flag after USB has closed and its event collector has been destroyed. That caused a false release failure in the first adapter version and is now covered by a regression test. Hardware tests instead exercise immediate reopen and eventual closure of process USB descriptors. This is **not proof that every private SDK worker has joined**. Failed-release retention is in-process only; persistent recording ownership/recovery is still required before SD control.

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

## Local checks

From `android_app/`:

```sh
./gradlew :camera:testDebugUnitTest :camera:assembleDebugAndroidTest \
  :app:testDebugUnitTest :app:assembleDebug
```

The 15 owner tests cover ordering, pre-dispatch/in-flight cancellation, delayed non-cancellable callbacks, timeout, factory/connect failures, cleanup barriers, failed-release retention, unexpected/stale disconnects, identity rejection and scope shutdown. One adapter regression test checks idempotent release without querying the disposed SDK object. Twelve wake/USB sequencing tests and three SDK wake-cleanup tests bring this module to **31 JVM tests**. The app's four network-handle tests remain separate.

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

At that checkpoint only the instrumentation APK was installed with `-r`; the main app was replaced later by the thin `:wozway` shell with data preserved. No recording/preview was started, camera shutdown requested, or media deleted during those connection gates. Preview and app integration have since progressed; USB+cellular, SD capture ownership, publisher recovery and background/thermal acceptance remain pending. These connection-only tests do not qualify those paths. See the [migration plan](../../docs/migration/README.md).

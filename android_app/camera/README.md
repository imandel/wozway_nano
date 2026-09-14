# Camera connection owner — first SDK migration step

This library compiles against **SDK 2.1.5**. It is deliberately **not yet a dependency of `:app`**, which still uses 1.9.11. The two native SDK generations must not be packaged together. Kotlin was upgraded to 2.3.20 to read the new SDK's metadata; the existing app still builds and its JVM tests pass.

`CameraConnectionOwner` is the reusable connection-lifecycle core, not a replacement application or a streaming probe. Supply one application/service-scoped instance, on a background dispatcher, and share it between UI and remote commands when porting those callers.

- One pending/established session; repeated starts are rejected, not queued.
- Stop cancels startup, including before dispatch. Late success/error and old disconnect callbacks cannot revive a stopped connection.
- Startup has a timeout. Errors become failed state rather than connected state.
- Cleanup runs despite caller cancellation. Another start cannot overlap it; failed release retains the session and blocks restart. There is no automatic reconnect or silent failed-release reset.
- `InstaUsbSession` uses the public SDK USB API, checks for exactly one supported USB device, supports expected-serial validation through the owner, and does not bind the process to Wi-Fi. An in-process lease prevents two SDK adapter instances from opening USB concurrently.
- There are **no preview, publishing, recording, stop-capture, formatting, deletion, or camera-shutdown calls** in this module.

The SDK's public `release()` includes disconnect, so the adapter calls it once. **Do not poll `isConnected()` after release:** SDK 2.1.5 can retain its cached connected flag after USB has closed and its event collector has been destroyed. That caused a false release failure in the first adapter version and is now covered by a regression test. Hardware tests instead exercise immediate reopen and eventual closure of process USB descriptors. This is **not proof that every private SDK worker has joined**. Failed-release retention is in-process only; persistent recording ownership/recovery is still required before SD control.

SDK logging defaults to WARN because info/debug option dumps contain camera Wi-Fi credentials. Keep raw SDK logs private even at this level.

## Local checks

From `android_app/`:

```sh
./gradlew :camera:testDebugUnitTest :camera:assembleDebugAndroidTest \
  :app:testDebugUnitTest :app:assembleDebug
```

The 15 owner tests cover ordering, pre-dispatch/in-flight cancellation, delayed non-cancellable callbacks, timeout, factory/connect failures, cleanup barriers, failed-release retention, unexpected/stale disconnects, identity rejection and scope shutdown. One adapter regression test checks idempotent release without querying the disposed SDK object. The app's four network-handle tests remain separate.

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

**Current result:** 16 module JVM tests pass. Both hardware gates passed on Pixel 9a / Android 17 with an idle X5 / firmware v1.11.10, first individually and then together in one process (**2 tests, 4.754 s**). Identity and unchanged process binding were checked; each connection had real USB handles, and final/cancelled-session USB handles returned to zero. SD free space remained unchanged during the reopen cycles. No native fatal error appeared in the retained final process log.

Only the instrumentation APK was installed, using `-r`; the main app was not replaced. No recording/preview was started, camera shutdown requested, or media deleted. USB+cellular operation, full app/UI/Wizard wiring, preview, SD capture ownership, publisher recovery and background/thermal acceptance remain pending. These connection-only tests do not qualify those paths. See the [migration plan](../../docs/migration/README.md).

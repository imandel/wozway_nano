# Connection reliability follow-up — v64 / v65

**Bench follow-up completed:** the operator reported “looks great”; the actual 70-second recording, camera-up log and saved-level timeline were checked. See [v65 bench findings and scoped acceptance](bench-level-check-2026-09-21.md). Earlier pending-test statements below describe the pre-test checkpoint.

**Current installed version: v65.** v64 introduced the lifecycle/UI fixes; v65 additionally enforces live-USB-handle closure in the native adapter before releasing its SDK lease.

## What happened

After v63's paired-ADB update, the phone control service returned but the camera connection did not. Private before/after preferences establish the deployment error: `stop_service` changed `pref_usb_attach_suppressed` from false to true, and the update restored the stopped baseline rather than the operator's original intent. The first explicit SDK connection then opened USB but stalled before protocol synchronization, reaching the 75-second outer deadline.

A later connection succeeded without an app reinstall. **This does not isolate the underlying stall to SDK code:** Android's USB history also contains intervening device/hub re-enumerations. The old process retained descriptors to kernel-deleted USB nodes. We did not change hub power, phone networks, firmware or SD contents. The application now handles a bounded startup stall and accurately distinguishes physical presence from protocol connection; it cannot make an unstable physical link reliable by declaration.

The console also had an independent regression: Connect/Disconnect buttons were initialized disabled and no state renderer re-enabled them. That manual recovery path is now restored.

## Changes

### Bounded startup recovery

`WakeThenUsbSession` grants two USB startup attempts, each with a 20-second deadline, within the existing owner's 75-second wake/startup budget. The second uses a fresh SDK session after the first releases, with a 500ms separation. A bounded warning records the retry.

- Only this wrapper's startup deadline permits a retry. Explicit SDK errors, outer cancellation and an established-connection loss do not.
- No new SDK instance is created until release succeeds. **v65 additionally polls actual `/proc/self/fd` targets for up to five seconds:** all live USB handles must close before the SDK lease is released. Unreadable inspection fails closed. Only kernel-deleted nodes are excluded. An acknowledged SDK release is not issued twice while awaiting its asynchronous handles. Failed cleanup retains ownership and blocks competing starts.
- Retired-session callbacks cannot cancel the replacement. A Stop during release waits for cleanup and never retries.
- Recheck actual enumeration before each open. No extra Bluetooth wake for a retry.
- No recording/publication start, recovered-capture adoption or capture-stop authority is introduced.

This is a recovery mechanism for the observed failure class, not a patched vendor USB stack or a guarantee against physical disconnection.

### Update intent and cleanup

Normal explicit Stop/Disconnect still persists suppression and cancels any pending update-resume claim. Temporary OTA maintenance no longer writes that operator preference: its existing exclusive reservation already rejects attach/commands while resources are released.

A verified OTA install may restore prior connection intent once. The atomic pending-update record defaults legacy records to **no resume**, pins exact package/version/signer, expires connection resumption after 15 minutes and reserves it before action. The service additionally requires enabled operator intent, one physically present camera, idle owner/workflow and released media. It never wakes an absent camera or resumes recording. The old historical uncertain master still blocks the stricter in-app OTA safety guard; that guard was **not weakened**. OTA resume policy is unit-tested, not hardware-qualified through an actual OTA installation here.

For the authorized paired-ADB route, use:

```sh
JAVA_HOME='/Applications/Android Studio.app/Contents/jbr/Contents/Home' \
  bun android_app/tools/update-phone.mjs <paired-adb-endpoint> <apk>
```

The operator-run tool verifies package/version/signer, snapshots original intent, requires idle media/session and fresh camera identity/IDLE health when connection is enabled, gracefully stops, verifies cleanup, backs up data, uses only `adb install -r`, verifies preservation, starts control, restores only the prior enabled connection and requires fresh hardware readiness. A camera intentionally disconnected remains disconnected. A missing/unready camera is not called ready. Unfinalized journals refuse the operation; historical uncertain entries need explicit `--allow-historical-uncertain` and are preserved byte-for-byte, not reconciled. No capture command exists in the orchestration.

v64 writes a per-service-instance atomic lifecycle receipt: `running`, `released` or `unconfirmed`. The release receipt is written only after owner/media cleanup joins. Future paired-ADB updates require the matching receipt, not just a disappearing Android service. Live USB descriptors also block installation; descriptors to kernel-deleted nodes cannot control the current device and are distinguished from live handles. The v63 bootstrap, which lacked receipts, additionally proves the old configuration/cleanup boundary released through a control-only restart, then stops that never-connected service before installing.

### Truthful console state

Independent bounded fields report `cameraUsb`, exact `cameraPhase` and `cameraAutoConnect`. A system USB presence listener refreshes these without opening the camera. Backend validation, diagnostics, relay and reconnect snapshots retain them.

The console distinguishes detected-but-paused, connection failure, missing USB and unconfirmed cleanup. “Ready” still requires fresh camera health. Connect/Disconnect have a single state writer and are usable only at idle boundaries; unresolved cleanup blocks Connect. This is not a layout redesign or a capture-authority change.

## Checks and deployed result

- **205 server/frontend Bun tests**, 33,782 expectations; **5 installer-policy tests**, 42 expectations. Typecheck/build pass. Host stage: 202 tests (three repository-wide deployment checks local).
- **211 JVM tests**: 119 camera, 79 app, 13 media; lint and debug APK assembly pass. New cases cover one successful retry, two stalled attempts, parent cancellation, release failure, late callbacks, detach, explicit errors, established disconnection, one-shot install identity/expiry, legacy records, all resume-guard combinations and cleanup receipts.
- Real console layout checks at 1280/1440: paused/failed/unconfirmed states fit without overflow. The initial private fixture's favicon handler caused a server-side ENOENT; its corrected rerun passed. No UI runtime exceptions; design detector on changed JS reported no findings.
- Two installer preflight checks stopped safely before installation: legacy `aapt` could not resolve the system icon (switched to `aapt2`), and the conservative first FD check included old kernel-deleted USB nodes. The latter was investigated before introducing the explicit live/deleted distinction and legacy cleanup-barrier proof. Neither failure was reported as a successful update.
- **Actual v63 → v64 same-signer installation passed** using the new tool. Installed APK SHA-256 matches the retained v64 artifact. Preferences match the original pre-maintenance bytes after restoration; all six master-journal files match before/after, including after the subsequent connection test. The old uncertain record remains unchanged.
- Actual v64 Stop → matching `released` receipt → control-only restart stayed **IDLE / USB present / auto-connect false / media idle / session idle**. Explicit Stop was not undone.
- A trusted click on the deployed console's now-enabled **Connect camera** button connected the actual camera. Both 1280/1440 production checks show **Ready / SD idle**, Connect disabled, Disconnect and Start session enabled, no overflow or runtime exceptions. No Start session click occurred.
- The subsequent **v64 → v65** install also passed the tool, this time using the exact v64 service-instance release receipt. A real v65 Disconnect → IDLE → Connect → fresh unowned IDLE cycle passed the new native FD barrier. Preferences/journal remain unchanged; no recording started.
- Observed v64 and v65 connections succeeded on their first attempt. The automatic timeout/retry path is fault-injected in JVM tests; it was **not** physically reproduced under v64/v65. New live IMU/preview acceptance still awaits the operator's bench recording.

Backend rollback: `/srv/wozway-preview/deployments/reconnect-20260921T031655Z/rollback/` (old server and unchanged environment). No container/Caddy restart or key rotation. No commit or VCS push.

Private evidence: `~/.local/share/wozway-tests/reconnect-20260921/` and the successful install directory `~/.local/share/wozway-tests/phone-update-2026-09-21T03-23-11-279Z/` (v64) and `~/.local/share/wozway-tests/phone-update-2026-09-21T03-34-35-193Z/` (v65). APKs, credentials, SDK logs, app backups and screenshots remain outside VCS.

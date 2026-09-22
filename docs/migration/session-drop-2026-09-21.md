# v65 session interruption: confirmed failure chain and reliability gaps

**Status: v66 recovery candidate implemented locally; deployment and physical qualification pending.** The investigation below was read-only production inspection and source analysis. No camera commands, restart, installation, recording mutation or journal reset was performed. A `collect_diagnostics` request was the only device command issued during investigation. The operator's priority is reliability, not recovery of this test recording.

## Observed timeline

Times below are backend receive times, UTC on 2026-09-21. Do not combine them with phone-clock timestamps as an offset measurement.

| Time | Evidence |
|---|---|
| 05:06:32.751 | Session starting, camera connected. |
| 05:06:36.996 | Publication live, session active, camera connected. |
| 05:08:49.665 | Last successful camera health update: recording, owned, no reported error. Camera temperature was **not reported**, not confirmed normal. |
| 05:08:50.736 | Camera health and capture ownership disappear. |
| 05:08:50.779 | Camera disconnected while publication still reports live. |
| 05:08:50.886 | Publication stopping. |
| 05:09:00.761 | Error: `Native preview cleanup unconfirmed`. |
| 05:26:21.631 | Operator's End reaches the phone; session ending immediately becomes error. A later retry fails similarly. |
| 05:30:08.671 | Fresh read-only diagnostics: v65, camera `RELEASE_FAILED`, USB `absent`, media/session error. End refused because media cleanup remains unresolved. |

There were **133.783 seconds (2m14s)** of reported live publication before the camera disconnect. Phone sensor packets bracket that transition by **25 ms**, and phone control remained connected. No backend camera-stop/disconnect command is logged around the failure. The operator subsequently confirmed the camera continued recording independently, and only later accidentally powered it off; that power-off did not cause the earlier connection failure.

The server preview is complete at 133.779 seconds and 68,648,689 bytes, matching the streamed prefix. This is corroborating timing evidence, not proof of full SD finalization or endurance reliability.

## Confirmed application failure

1. `CameraConnectionOwner` reacts to an established camera disconnect by cancelling its connection attempt and calling session release.
2. `InstaUsbSession.SdkPreviewStream.shutdown()` requests preview stop, waits up to ten seconds for an idle callback, and attempts listener removal. Any error makes its completion permanently exceptional. The observed ten-second interval is consistent with the idle timeout; the exact underlying exception is not preserved in remote diagnostics.
3. **`InstaUsbSession.release()` awaits that preview shutdown before calling `device.release()`. If preview shutdown throws, full device release and USB-descriptor verification are skipped.** Retrying the already-closed preview returns the same failure.
4. The owner retains the session and SDK lease in `RELEASE_FAILED`. `Streaming` also retains its failed-cleanup attempt. New starts are deliberately blocked to avoid competing native resource owners, but there is no working recovery path out of this state.
5. `SessionWorkflow.end()` requires successful media release before SD finalization. It therefore refuses End. Independently, camera connection/capture ownership has been lost, so simply removing this check would not restore valid stop authority.

The safety checks prevent overlapping resources and false finalization; removing them or clearing flags is not a reliability fix. The problem is incomplete teardown and absent recovery, not that the checks detected uncertainty.

## Android follow-up: the entire hub connection dropped

After the operator restored shared Wi-Fi, wireless ADB became available. Read-only capture began at **05:42:07 UTC**: v65, Pixel 9a / Android 17, app PID 9284, same running service lifecycle receipt. Full retained logcat, USB/power/battery/thermal dumps, diagnostic ring, SDK log and process descriptors were saved privately under `~/.local/share/wozway-tests/session-drop-20260921/`. No restart, installation, USB-role change or camera command was issued.

Android's own clock supplies the following sequence; its absolute times differ from backend receive times above:

| Phone time (UTC) | Android evidence |
|---|---|
| 05:04:55.977 | USB connected, data role **host**, power role **sink** (phone receives power). |
| 05:08:51.150 | Entire USB-C port becomes **disconnected / no-power / no-data**. |
| 05:08:51.306 | Battery service reports external power removed. |
| 05:08:51.371 | Hub Ethernet adapter removed. |
| 05:08:51.509 | Hub card reader removed. |
| 05:08:51.534 | Insta360 X5 removed. Root hub nodes are also removed. |
| 05:08:52.138 | USB-C reconnects as **host / source** (phone supplies power). |
| 05:08:54.044–.163 | Ethernet and card reader enumerate again. |
| 05:08:55.634 | Phone returns to **host / sink**. External power is reported again. |

This is an **upstream USB/hub connection loss with a power-role transition**, not merely the camera SDK declaring its own session disconnected. The camera, Ethernet and card reader all disappear from Android together. It narrows isolation to the shared phone–hub link/power path, including connector, hub, supply/PD behavior or phone USB controller—not just camera streaming software. It does not identify the defective component or prove whether a physical plug was moved.

Repeated whole-port disconnects are also captured later: six during the retained 05:41 minute and one in the captured portion of 05:42. At the first capture the phone was supplying USB power and no longer receiving external power. A later snapshot showed external power restored, sink/host role, and the camera/Ethernet/card reader enumerated again. Thus descriptions of the current power state must be timestamped, not treated as permanent configuration. `dumpsys usb` connection count advanced 222 → 267 → 275 during these observations; this counts enumerated devices, **not** individual hub-reset events.

An application FD snapshot contains no `/dev/bus/usb/` descriptors while the app remains in its failed connection state. At phone time **05:44:05.600**, the SDK-mode camera attach invokes the app's USB-attach handler with `camera=RELEASE_FAILED`, demonstrating the absent recovery path after hardware returns. A missing descriptor is not by itself proof that every native preview worker has been released.

## What remains unknown

Whether the initial upstream interruption was deliberate unplugging, a loose connector, hub/supply brownout or PD reset, or phone USB-controller behavior is still **not established**. Ask the operator about the power arrangement and changes, then run controlled direct-cable / powered-hub comparison tests. Do not call this a bad cable, failed camera, overheating or screen-off timeout without further evidence.

In deployed v65, the initiating SDK exception is overwritten by teardown failure in application diagnostics. Android system logs establish the broader USB event despite that gap. Camera temperature was not reported; the phone's later normal thermal status cannot rule out earlier camera conditions. No hardware isolation or endurance test has yet been run.

## Remediation and acceptance plan

1. **Preserve fault evidence:** persist initial disconnect reason separately from cleanup errors; record bounded USB attach/detach, presence, connection phase and cleanup-step results. Capture private Android USB/SDK logs before restarting when possible. Do not log SDK option dumps/credentials.
2. **Complete teardown:** attempt full SDK device release even when preview close fails; retain the original failure plus cleanup failures. Only permit a replacement after proving old resources have been released. Validate the vendor release semantics and callback races on hardware; USB absence alone is not proof that native workers/resources are gone.
3. **Provide bounded recovery:** when USB returns and connection intent remains enabled, recover the camera-control connection with fresh identity/status verification. Do not undo intentional Disconnect, overlap owners, resume recording implicitly or treat a recovered journal as stop authority. Provide an explicit recovery path for End after ownership loss. Escalate genuinely unreleasable native resources through a controlled restart boundary rather than leaving an unexplained permanent error.
4. **Identify the initiating transport fault:** compare a short, known-good direct cable against the actual hub/power arrangement; log USB enumeration and power-role changes. Test screen-off and normal operating motion. Treat hardware swaps as controlled isolation tests, not proof the existing cable was bad.
5. **Qualify reliability separately from functionality:** run at least an hour continuously in the actual rig, then repeated deliberate USB disconnect/reconnect during recording, screen-off, network handover, and End during every transition. Require bounded recovery after transport returns, responsive control, truthful unknown/offline status, no competing owners and no false successful End. Include fault-injected preview-idle timeout/device-release tests, but do not substitute them for physical fault/endurance tests.

Earlier 70-second bench acceptance qualified the alignment pipeline, not USB/power endurance or recording-session recovery. This incident demonstrates those reliability gates remain unmet.

## Local v66 recovery candidate

The operator approved an implementation attempt. This does **not** establish a successful hardware
recovery. The phone has not yet been restarted or updated; confirmation that the camera is idle was
requested before any such operation. Candidate code and evidence live in
`~/.local/share/wozway-tests/auto-reconnect-20260921/` (private).

- Preview/control close errors cannot skip full device release. Full release must satisfy the existing
  process USB-descriptor check **and** an SDK 2.1.5 local-destruction barrier. Bytecode inspection
  established that `release()` only schedules destruction. The new layout-pinned, read-only observer
  checks the destruction mutex/flag, completed parent job, closed preview channel and unbound USB
  provider. It neither invokes private teardown nor substitutes a cached connected flag for release.
  Unsupported layouts and timeouts fail closed. Physical verification remains essential.
- Verified full teardown can supersede the old preview's failed completion. Streaming only retires
  that retained attempt after its publisher/codec release was already confirmed; unrelated media
  cleanup failures remain blockers. Original disconnect errors and preliminary cleanup failures
  are retained separately.
- A 500-ms service policy waits for two stable seconds of single-camera USB, then makes at most
  three USB-only control retries with 2/5/15-second backoff. USB chatter cannot replenish the budget.
  Thirty connected seconds or an accepted explicit Connect re-arms it. Serial verification remains
  mandatory. Recovery holds the wake lock during stability/backoff, but not indefinitely while merely
  waiting for absent USB or after exhausting retries.
- Disconnect, Stop service, End and maintenance suppress recovery. New connections synchronously
  revoke old capture authority, including if intermediate state-flow notifications were conflated.
  Fresh status is queried but no capture or journal is adopted, no recording is started, and no
  interrupted live session is automatically resumed. Network-only publication retries still work;
  camera/capture continuity loss terminates them with an error within the polling interval, including
  during backoff. End cannot manufacture SD finalization after ownership loss.
- USB events and reconnect attempts enter bounded diagnostics. The desktop's manual Connect fallback
  remains available for failed sessions/media after native release; RELEASE_FAILED and transitions
  remain blocked, and the phone independently enforces all resource barriers. This frontend change
  is built locally, not deployed.

### Next operator-led gate

1. Confirm the camera itself is not recording. Preserve private app configuration, journal, APK,
   lifecycle receipt and logs before restarting the old v65 process.
2. Normal `update-phone.mjs` intentionally refuses unresolved native release or an unfinalized
   journal. Do not silently weaken that guard. The already-stuck v65 process may require an explicitly
   authorized **process restart**, with process exit verified, rather than another service restart.
   Keep old journal evidence; do not erase it or relabel it finalized to enable installation.
3. Verify v66 signer/version, unchanged configuration and historical records, fresh same-camera idle
   status, and that no recording/publication was started by the update.
4. First test camera-only USB unplug/return while idle, then repeated faults and screen-off. Verify
   three-attempt bound, stable-USB delay, one SDK owner, and intentional Disconnect/End suppression.
   Do not cycle hub power or start a recording without a separate operator-led test decision.
5. Only then test recording interruption and longer actual-rig endurance. Control reconnection is not
   seamless capture recovery, verified SD finalization, or ignition-power continuity.

### Local verification

Final combined Gradle run succeeded: **231 JVM tests** (camera 127, app 91, media 13), v66 debug
assembly, camera/app debug lint with **zero errors**. SDK layout and release-fallback tests passed.
The initial run caught a delayed workflow error during publication backoff; the continuity polling
fix and its regression tests passed in the final run. Server/frontend **222 tests** passed on rerun
with a longer hook timeout (the first run hit a test hook timeout under concurrent build load),
TypeScript checking and the production frontend build passed, and all **five** update-policy tests
passed. Existing lint and frontend bundle-size warnings remain.

The v66 candidate APK's signature verifies. Its SHA-256 is
`73201e0ef54edea891463ac8bf86c9c53c470360d60ac628821892d8c4716802`.
The APK, build/test/lint reports, source hashes and working-copy diff are retained privately in the
candidate evidence directory above. No install, deployment, process restart, recording command,
physical USB recovery test or hub-power change has yet been performed for this candidate.

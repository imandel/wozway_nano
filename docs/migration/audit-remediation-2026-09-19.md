# Audit remediation — 2026-09-19

This is the corrective pass after [the implementation audit](implementation-audit-2026-09-19.md),
not release acceptance. New features and the coordinator rewrite remain deferred.

## Corrected

- **Capture authority:** removed interrupted-start reclaim. A journal intent, missing native Start,
  lost acknowledgement, cancellation or later foreign recording cannot acquire stop authority.
  Unknown health suspends publication/stop, while fresh same-connection/generation evidence can
  restore an existing lease. Positive replacement evidence still revokes it; reconnect never adopts.
- **Preview cleanup:** stop, idle acknowledgement and listener release are all required. Every
  cleanup step is attempted, errors propagate, and an unconfirmed native preview stays reserved.
- **IMU containment:** deleted the guessed decoder/accelerometer horizon and browser auto-roll.
  The remaining observation-only GYRO probe is bounded, reset per publication attempt and retained
  after Stop for diagnostics. Calibration survives entering live; retired callbacks cannot mutate
  a new attempt. Removing the numeric formatting path also removes the comma-decimal locale crash.
- **Existing diagnostics:** phone ring uses fsync + atomic replacement and exposes storage errors;
  publication failure is observed at its transition. Viewer fault acknowledgement now requires
  persistence in a bounded atomic ring. Corruption produces an explicit failure, not invented history.
- **Sessions:** changing publication timestamps no longer splits one owned SD master into unrelated
  logs. SD-owned/media-failed startup gets a log. Regular camera status is included. GPS and IMU
  have separate snapshot caches; phone acquisition/boot-relative timestamps replace callback-only
  timestamps. This is not a new correlated command/event protocol.
- **Control/management:** forwarding Stop no longer stops Egress. Busy refusals for every supported
  command reach the console. Diagnostics no longer reserve the mutation boundary and remain
  available during management. A post-submission watchdog outlives the installer coroutine;
  terminal identity/installer evidence releases the guard. **Unresolved platform operations remain
  guarded and report an explicit unresolved outcome**, rather than silently timing out into permission.
  Control callback exceptions are isolated and WebSocket closing is acknowledged.
- **Archive isolation/bounds:** corrupt preview or compatibility journals disable that optional
  subsystem, not authenticated control. No-op Egress status/binding fsyncs are skipped. Preview
  reconciliation checks a 1 GiB reserve; master writes leave 2 GiB. Session append queues and WebSocket
  output are bounded. A known optional writer can still be stopped if its journal write fails.
- **Local control:** the debug broadcast receiver requires Android's privileged `DUMP` permission.
  Debug APK version is 62; application ID, preference keys, signer configuration and app data are
  preserved. No signing key was created or changed. Origins must be explicitly configured.
- **Console:** fixed monitor's actual SDK void-return exception and used audio-only selective
  subscription. Added bounded recovery after failed join/terminal disconnect/visible decoder stall;
  explicit Leave cancels it and microphone capture never resumes automatically. Corrected NACK
  deltas, misleading setup/SD wording, archived counts and idle-only quality selection. Restored
  safety-state contrast without redesigning the desktop workspace.
- **Sensors/projection:** GPS recovery now checks agreement rather than counting arbitrary rejected
  fixes. Rejected positions and unknown accuracy do not yield trusted speed. Filters/trails reset
  across master changes/disconnects; trails/buffers are capped and chart rendering is reduced to
  4 Hz. Stacked yaw is applied, playback does not borrow live heading, Shift-clear works from the
  activation event, and misleading source-UV “supersampling” is removed. Factory distortion and
  optical transforms remain unqualified.

## Removed/cleaned

The vendor-demo `android_app/app` and `android_app/lib` (201 tracked files) and their obsolete
version-catalog dependencies are removed. Only `:camera`, `:media`, `:wozway` build. The four old
network-handle tests exercised an implementation no longer used; they were not copied as dead code.
Current unmetered-Wi-Fi/USB transfer tests remain. Local retired source/build artifacts were moved
outside the repository, not installed or erased. MediaMTX/experimental executable paths were already
absent from the tracked tree.

Removed the unused frame-shape callback, unused lens-offset cache, duplicate button-state writer,
duplicate selected-profile field and false reclaimed-capture event. The command action allowlist
is shared with result validation. Root TODO, build documentation, overstated IMU acceptance and
Egress deployment/resource instructions were corrected; historical audit evidence is retained.

## Operational action and verification

The **only production change** was the Egress output directory:
`/srv/wozway-preview/previews/files` is now UID1001:GID0, mode2750. The actual container identity
and mount were checked; creating/writing/removing a small temporary file as that user succeeded.
Bun currently runs as root and can read the resulting directory. No recursive permission changes,
camera commands, recording, backend deployment/restart, APK installation or push occurred.

Verification: 174 Bun tests; TypeScript check and production frontend build; 184 Android JVM tests
(camera98, app73, media13), lint and debug APK build. Chromium synthetic desktop checks at 1440×900
and 1280×900 showed no horizontal overflow or runtime exceptions; axe reported no violations in
that fixture (some contrast checks remained incomplete). The card warning and locked-mic text use
contrasting ink colors (6.00:1 and 6.16:1 against the paper background). Detector palette/em-dash advisories were reviewed: deliberate existing
palette and unavailable-value markers, not reasons to redesign.

Private logs/screenshots/retired artifacts: `~/.local/share/wozway-tests/cleanup-20260919/`.
No ADB device was attached. The corrected APK and backend/console are **not deployed**.

## Remaining gates and deliberately deferred work

- Install version62 using same-signer `adb install -r`, then repeat ownership/cancellation, native
  cleanup, locale, management callback-loss and powered USB/cellular recovery gates. Never Start
  the older unsafe phone build for Egress qualification.
- Obtain a finalized nonempty Egress MP4, ffprobe and audible playback with matching SD/session
  metadata. A writable directory is necessary, not proof of recording success.
- Live camera IMU requires real payload/time/axis/optical-transform evidence and motion replay;
  guessed auto-levelling is not a fallback. Endurance, near-full-card, power recovery and physical
  phone/BT/wizard/TTS audibility remain hardware gates.
- Wizard-voice recording, command IDs/receipts, a complete durable boot/session/attempt event model,
  new status panels and uncertain-master reconciliation tooling remain new-feature work. Current
  logs do not provide complete cause chains or per-component IMU acquisition clocks; restoring a
  session across backend restart still depends on an existing Egress binding.
- Shared filesystem quotas/retention/retirement and full slow-disk/ENOSPC acceptance remain open.
  Current reserve checks are not a quota; archive record caps still require operator retirement.
  The five-viewer ceiling is not enforced. Large frontend bundle and per-row log I/O remain.
- Release signing/build-identity policy, schema consolidation/JS typechecking and the serialized
  coordinator refactor are not solved by these fixes. Do not use green tests to waive these gates.

# Implementation and operational audit — 2026-09-19

## Verdict

**Not release-clean.** The working tree was clean except for `.DS_Store`, but that is not the same as a correct or qualified implementation. Two blockers were confirmed: interrupted-start reclaim can stop foreign capture, and the deployed Egress process cannot write its output directory.

Audited parent: `75746b7c` (including `d541aee4`). No production configuration, camera state, application code or console code was changed during this audit. This report records the pre-remediation findings; subsequent corrective work is documented separately.

**21 findings: 2 P0, 13 P1, 6 P2.** P0 = block qualification; P1 = fix before unattended/release use; P2 = next hardening pass. Evidence is distinguished below: reproduced locally, observed on the host/in logs, or a source-confirmed risk not yet observed on hardware.

### Scope and evidence

- Android `:camera`, `:media`, `:wozway`, plus residual `:app`/`:lib`; server control, sessions, archives, Egress, auth; console state, projection, speech, management, sensors and playback.
- Read-only SSH inspection: backend journal from September 18 onward (24,133 lines at collection), current LiveKit log (1,441 lines), current Egress log, preview journal, mounted-directory permissions, disk/memory and service state.
- Seven session JSONL files: **87,786 sensor rows, 1,811 lifecycle rows, 82 preview updates, six speech events**. Earlier local cellular before/after logs were also inspected. Current container logs do not retain the earlier container's full history.
- Existing checks: **171 Bun tests / 14,156 expectations passed**; TypeScript passed; **189 Android JVM tests passed** (camera 102, thin app 70, media 13, legacy app 4), plus camera/thin-app/media lint.
- Additional audit-only reproductions: **seven JVM tests, two console cases, three server cases** reproduce defects while the existing suite stays green. These assertions deliberately describe the broken behaviour, not the desired regression behaviour.
- Chromium inspection at **1440×900 and 1280×900**, synthetic device state, no camera/media connection. Axe found two safety-state contrast failures. No horizontal overflow at either tested size. Mobile was not scored: the agreed console brief is expert desktop.
- Phone was not available to ADB. Installed build identity, fresh phone logcat, live IMU decoding and physical audio were **not verified**. No Start/End/format/reboot/install commands were sent.

Private evidence and reproduction scripts: `~/.local/share/wozway-tests/audit-20260919/`. Raw identifiers, GPS, log captures and screenshots stay outside version control.

## P0 — qualification blockers

### 01. Interrupted-start reclaim can acquire and stop a foreign recording

**Location:** `android_app/camera/src/main/java/com/wozway/camera/MasterRecording.kt:93–105,163–177`.

**Reproduced twice.** Reclaim accepts any `captureGeneration >= pending.generation` on the same connection/profile within two minutes. This does not establish that no other capture intervened. Worse, `intent` is assigned before the final idle check and before `camera.startRecording()` is called.

Reproductions:

1. Our start loses its acknowledgement; a different capture appears at generation 99; `refresh()` grants ownership and `stop()` stops it.
2. External capture starts during the final preparation check; our native start is **never called** (`starts == 0`); `refresh()` still adopts it and `stop()` stops it.

**Fix:** recovery needs command-issued evidence and an exact, validated native transition sequence, not a lower bound on a counter. Track the start attempt and any intervening stop/finish/error; clear its authority on contradictory events. The SDK increments this counter more than once during normal startup, so simply changing the comparison to `baseline + 1` is not a valid fix. If an ambiguous acknowledgement cannot be safely correlated, retain an uncertain, read-only capture instead of granting stop authority.

**Gate:** add both reproductions as refusal tests, plus stop/restart between polls, external capture before command issuance, cancellation, late callbacks, reconnect and process restart. This fix must precede the broader owner refactor.

### 02. Deployed Egress cannot write recordings

**Location:** host Egress bind mount; `server/egress.ts:43–48,199–207`; deployment directory provisioning.

**Observed, read-only:** the running process is UID 1001, GID 0. Its `/out` and `/out/files` directories are owned by root with mode `0755`. `test -w` inside the container returns false for both. A writable bind mount does not override Unix permissions.

The preview journal contains one failed capture (`pipeline frozen`), and no MP4 exists. The present container reports four available CPUs and is ready, but has not completed a capture. The resize did not address this filesystem blocker. The retained evidence does **not** establish CPU shortage as the sole cause of the earlier freeze.

**Fix:** provision a narrowly scoped shared output directory writable by the actual Egress UID/group; keep secrets private. Test write/create/rename through that same runtime identity during deployment. Do not use world-writable permissions or run the container as root as a shortcut.

**Gate:** two-minute live capture, explicit End, nonempty finalized MP4, `ffprobe` video/audio streams, actual playback, correct session association. Follow with resolution adaptation and network interruption. HTTP health and “Egress active” are not recording proof.

## P1 — correctness, evidence and unattended-operation gaps

### 03. Automatic horizon is based on speculative parsing and unverified geometry

**Location:** `camera/.../CameraImu.kt:18–88,98–135`; `wozway/.../Streaming.kt:69–85`; `server/frontend/live-viewer.js:366–370`; `packed-viewer.js:185–193`.

**Source-confirmed; numerical failure reproduced.** The documented `GyroData` object is not a binary wire-format specification. Seven candidate byte layouts are guesses. Acceleration magnitude in `[3,40]` and angular rates below 35 do not prove field order, byte order, units, timestamp units or camera axes. The parser accepts `Long.MAX_VALUE` followed by timestamp `1` and calls the layout identified. There is no ambiguity check, timestamp monotonicity/cadence check, device-specific verification or decoder confidence state.

The orientation estimator ignores the decoded gyro entirely. Accelerometers measure gravity plus motion, not gravity alone: a stationary camera model with 3 m/s² lateral acceleration for ten seconds develops **over 15° of false roll**. Fifty samples are not a settling criterion; at 200 Hz that is 0.25 seconds against a three-second filter time constant. The existing “hard braking” test lasts only 0.1 seconds.

The console applies only `rollDegrees`, ignores `pitchDegrees`, and assumes axis/sign relationships to both lenses. A camera-body-to-optical-frame transform has not been established. Adding opposite scalar lens rolls is not general 3D levelling.

**Fix:** keep candidate parsing in observation mode, not automatic display control. Obtain timestamped raw samples in known poses; verify an explicit layout and axis transform. Then use a tested gravity/gyro fusion method with dynamic-acceleration rejection, sample age and confidence. Default to manual orientation on missing/invalid evidence; provide an explicit auto/manual override. This does not require another media upload or a custom codec.

**Gate:** real stationary upright/sideways/inverted poses, known-axis rotations, sustained braking/cornering, timestamp reset, byte-layout mismatch and stale data. Test rendered straight horizons, not source-code substrings.

### 04. Optical and IMU state are not scoped to the preview generation

**Location:** `wozway/.../Streaming.kt:69–104,194–211`; `camera/.../Preview.kt:33–41`; `server/frontend/main.js:193–210`; `live-viewer.js:214–224,366–377`.

**Reproduced:** entering `PUBLISHING` replaces the entire `Streaming.State` and erases calibration received during preview open. A retired preview's `onCalibration` can mutate the next attempt. The IMU/shape callbacks also bypass attempt ownership checks.

Orientation, layout identification, shape counters and publish throttle live on the long-lived object rather than the attempt. They are not reset on a new preview. Once the shape counter exceeds eight, a later session may never report a shape. A single `frameShape` can also be overwritten by another payload type. On the browser, invalid/missing IMU or a viewer rejoin does not clear applied automatic roll (reproduced). No sample timestamp/TTL accompanies the level. A snapshot's `cameraStatus.calibration` is displayed but not applied through `applyLensOffset`; a later live status may mask that omission.

**Fix:** attempt-scoped telemetry, immutable/atomic state updates, generation checks on every SDK callback, explicit invalidation and freshness timestamps. Apply the same snapshot projection as incremental updates. Retain a bounded probe result until it can be collected; do not claim a 48-byte prefix of one payload uniquely identifies a format.

### 05. IMU telemetry throws in comma-decimal locales

**Location:** `wozway/.../WozwayService.kt:565–571`.

**Reproduced:** `String.format("%.2f", 89.4).toDouble()` under `Locale.GERMANY` throws `NumberFormatException`. Once camera orientation exists, `reportState()` can terminate state collectors or escape a control callback. The supervisor leaves sibling jobs alive, creating a partially running but stale/unreporting service.

**Fix:** put finite numeric values directly into JSON; no locale-dependent text round trip. Add a locale test through telemetry serialization and ensure observer failures are explicitly surfaced.

### 06. The SDK preview adapter reports release despite unconfirmed cleanup

**Location:** `camera/.../InstaUsbSession.kt:157–166`; `camera/.../Preview.kt` close contract; `wozway/.../Streaming.kt:147–153,224–239`.

**Source-confirmed risk; not injected on hardware.** Preview shutdown swallows `stopStream()` and listener-unregister errors, ignores the idle timeout, clears the preview reference and returns success. The higher-level “require released” barrier can therefore succeed even though the adapter never proved native preview closure.

**Fix:** distinguish verified release from uncertain cleanup in the adapter contract. Try all releases but retain unresolved ownership and report failure where it matters; do not create another preview merely because the wait expired. A timeout is a bound, not proof. Test a withheld idle callback, stop failure and unregister failure at the adapter layer, not only a fake `PreviewStream.close()` that throws correctly.

### 07. Wizard microphone audio has no recording path

**Location:** `server/egress.ts:43–48,178–190`; `server/frontend/live-viewer.js:196–201`; `hold-to-talk.js`.

**Source-confirmed missing requirement.** Track-composite Egress records one phone video and one **phone microphone** track. The console publishes `wizard-voice` separately, but nothing records that track. TTS text events exist; PTT start/end events and wizard audio assets do not. A phone microphone accidentally hearing a speaker is not a reliable wizard-voice recording.

**Fix:** record each published wizard mic interval using supported LiveKit recording facilities, linked to the same session. Handle short holds and locked-mic intervals explicitly, including release before recording startup completes. Keep the phone's one upload; do not add TTS audio capture, a browser-layout video recorder, or a homegrown mixer just to solve this.

**Gate:** two-second hold, longer hold, permission cancellation, disconnect during hold, locked mic and playback of both sides. Resource budget must include any extra Egress job.

### 08. Server sessions are publication attempts, not SD sessions; evidence is omitted

**Location:** `server/index.ts:283–349`; `server/sessions.ts`; `wozway/.../Sensors.kt:62–96`.

**Observed and reproduced.** The September 18 microphone failure split a continuous master into two JSONL sessions (`new_stream_start`). Both files carry the same master ID. The server starts logs from `data.stream`, not the SD workflow: an owned SD session whose media never starts gets no session log. A local reproduction confirms this.

`cameraOrientation` is broadcast but dropped from lifecycle JSONL, also reproduced. `camera_status` is only cached/relayed; health/card/thermal/ownership transitions are not routinely recorded. Camera IMU vectors and their acquisition/arrival timestamps have no session-log path.

Phone sensor timestamps are callback-time `System.currentTimeMillis()`, not the location measurement time or each sensor's monotonic timestamp. GPS batches and callback delays can be stamped fresh, weakening the proposed GPS/acceleration correlation and freshness UI. The latest-sensor cache holds only one message, so IMU usually replaces the cached GPS fix before a viewer joins.

**Fix:** one durable SD/session identity, with publication-attempt IDs beneath it; log from SD start preparation through finalization, including media failures. Preserve camera and phone monotonic sample clocks plus periodic wall-clock anchors, source/units and bounded camera-IMU samples. Cache latest GPS and IMU separately. Do not describe this as frame-exact alignment until measured.

### 09. Fault evidence is not yet reliably durable or diagnostic

**Location:** `server/index.ts:68–69,529–547`; `wozway/.../ManagementPolicy.kt:49–90`; `WozwayService.kt:370–414,444–474`.

**Source-confirmed.** Viewer faults survive a tab reload but not a backend restart; they are an in-memory array, not durable logs. The Android ring truncates/re-writes its file in place with `writeText`, without atomic replacement/fsync, and suppresses errors. It saves event names but drops the cause, command, source and attempt. The two-second discontinuity poll misses short transitions and a `live → stopping → error` sequence can miss `_publication_lost`.

`Collect diagnostics` includes the shape probe but **not** the decoded `cameraOrientation/layout`; the earlier promise that it names the identified layout is not implemented. A stream reset can also erase the probe before collection. The seven saved logs contain no regular diagnostic/health history; only six explicit management records.

**Fix:** bounded structured transition events at their origin, with boot/session/attempt/command correlation and a small redacted reason. Atomic rotated local persistence, observable persistence failures, server-side viewer-fault persistence and an explicit loss counter if spooling overflows. Keep GPS/raw logs private. Expose build ID, probe/decoder status, last sensor age and last error without requiring a long-held management reservation.

### 10. “Command sent” is confused with “command accepted”

**Location:** `server/index.ts:253–280,432–453`; `wozway/.../WozwayService.kt:273–278`; `ControlClient.kt:90–97`.

**Source-confirmed.** The backend stops Egress immediately after forwarding `stop_stream` or `stop_service`, before the phone accepts or finishes anything. A busy/failed/refused phone can continue while its archive preview is ended. Most commands have no request ID, result or deadline.

The new busy guard emits `management_result` for **every** command; the server only accepts four management actions. A refused `stop_stream`, `start_stream` or sync is rejected as an invalid management event, so the operator still receives no useful refusal. The phone reduces server errors to “server reported error.”

**Fix:** one small command-result envelope for all actions: ID, accepted/refused/completed/uncertain, bounded reason, source and timestamps. Change preview ownership only on an acknowledged session transition. Do not blindly replay destructive commands after reconnect. Test double-clicks, a busy phone, lost acknowledgement and concurrent wizard commands.

### 11. The management watchdog does not bound an outstanding install/reboot lease

**Location:** `wozway/.../WozwayService.kt:440–515`.

**Source-confirmed risk.** The watchdog is a child of the management coroutine and is cancelled in `finally`. Successful install submission sets `installing = true`; `finally` leaves the lease held and kills the watchdog. If the installer result never arrives, the job is finished but management can remain reserved indefinitely. Similar logic applies if reboot returns without the process going away. Thus “all management is bounded to ten minutes” is not true.

**Fix:** model submitted/install-pending/reboot-pending as explicit states with a separate deadline and platform reconciliation. A deadline must not blindly unlock while an install is still uncertain. Diagnostics and an explicit End request must receive useful, bounded answers. Add a test where the callback is permanently missing, and test a callback from an older attempt.

### 12. Optional recording faults and shared disk pressure can take down control

**Location:** `server/index.ts:469–477`; `server/egress.ts:64–78,204–205`; `server/masters.ts:146–147`; `server/sessions.ts:8–23`; deployed shared filesystem.

**Source-confirmed risks; disk was healthy at inspection.** A corrupt/unreadable preview journal rejects `capture.ready` before Bun starts listening. Duplicate recording should fail closed, but an optional archive journal should not make the entire control service unavailable.

Egress checks a 1 GiB reserve only at start. Masters can consume shared free space down to roughly 64 MiB. The current Egress config bounds a file (12 GB/six hours), but there is no shared runtime reserve policy across masters, previews, JSONL and OS logs. Several bounded files can still fill the disk. The host had 71 GiB available: roughly 1.3 hours of 8K masters before other use/reserves, not an archive strategy.

**Fix:** disable only new Egress captures when its journal is unsafe; retain authenticated diagnostics/control. Add shared free-space reporting and admission/runtime guards that pause ingest/preview work, **never SD**. Show remaining archive capacity before sync and define explicit retention/export for previews. Keep completion/checksum verification, but test ENOSPC during append, manifest commit and Egress finalization.

### 13. The deployed debug APK has a local unauthenticated control surface

**Location:** `android_app/wozway/src/debug/AndroidManifest.xml:4–8`; `DebugCommandReceiver.kt:14–30`.

**Source-confirmed; phone build not reverified this audit.** The documented deployed build is debug. Its exported receiver has no sender permission and accepts commands/configuration from any local app that can deliver the broadcast, not only ADB. Normal ownership guards still apply; this is not an Internet bypass of the server's key.

**Fix:** use a properly signed release with the debug receiver absent, or narrowly authenticate the development entry point. Keep the existing app ID/data and plan signer continuity: a different signing key generally cannot replace the currently signed install with `adb install -r`. Do not “solve” that by uninstalling or clearing the rig. Add an explicit build/source identifier because repeated debug APKs currently share version code 61.

### 14. Two safety indicators fail contrast in the actual desktop theme

**Location:** `server/frontend/wizard.css` rules for `#sd-state[data-warning='true']` and `#talk-lock[aria-pressed=true]`.

**Chromium + Axe confirmed:** card-full warning is **1.51:1**, locked-mic button text **1.45:1**, against the paper background; required normal-text contrast is 4.5:1 (WCAG 1.4.3). Both colors were suitable for a dark panel and reused on a light surface. These are precisely the states that must remain readable.

**Fix:** semantic warning/live-mic foreground tokens for each surface, plus text/state rather than color alone. Preserve the dense desktop brief; no mobile redesign is needed. Regression screenshots must include card-low and locked-mic states, not just idle/healthy screens. Suggested UI pass: `/impeccable harden` then `/impeccable polish`.

### 15. Monitor-only video subscription throws at runtime

**Location:** `server/frontend/live-viewer.js:262–266,310`; installed LiveKit client `RemoteTrackPublication.setSubscribed`.

**Reproduced using the installed SDK:** `setSubscribed(false)` returns `void`, so `.catch(...)` throws `TypeError`. Unsubscription is requested first, so this does not prove continuous video consumption; it does abort the handler before the monitor status is painted. The existing monitor test checks source text and misses it.

The viewer also joins with `autoSubscribe: true` and only unsubscribes after video arrives. That needlessly establishes a video subscription on every initial/replacement track.

**Fix:** call the synchronous method correctly. For `?monitor=1`, subscribe only to audio from the start, while watching video publication metadata. Keep this a query flag, not a new product settings system. Add an SDK-faithful event test and a short measured data-usage test.

## P2 — consistency and efficiency

### 16. Several diagnostic statements are stronger than their evidence

**Locations:** `server/frontend/management.js:10`; `live-viewer.js:136–140,164`; `camera-panel.js:33–37`; `WozwayService.kt:381–404`.

- A running service normally holds the configuration boundary. Diagnostics render that as **“restart the app to start the service”**, even when it is working correctly. Distinguish an ordinary active reservation from unresolved cleanup.
- Retransmit count is always zero: `lastStat = current` happens before calculating the delta.
- “SD unaffected/SD recording continues” is used for generic media failures even when SD is unknown or stopped. Say that viewer operations do not control SD, or use current independently verified SD state; do not assert its health from receiver stats.
- UI `archived = recordTotal - pendingSync` counts uncertain/unfinalized records as archived because `pendingSync` only includes finalized unsynced records. Deletion on the phone is stricter, so this is misleading counts, not demonstrated unsafe deletion. Report confirmed archived, unsynced and uncertain counts directly. Consider fresh archive verification before deleting the only SD copy rather than trusting an old URL-keyed local receipt forever.
- Disappearance of an unowned recording is logged as “capture reclaimed,” even if it merely stopped. Record the actual transition/reason.
- The continuity narrative says authority is revoked only on positive evidence. `MasterRecordingController.refresh()` still drops its lease on any health-query exception (`MasterRecording.kt:80–84`) and treats `UNKNOWN` as a changed capture. Conservative refusal is safer than adoption, but this can strand healthy SD capture after a transient query fault. Distinguish stale/unknown evidence from proven replacement in state and diagnostics; any recovery must retain independently proven native continuity, not weaken the no-adoption rule.

**Fix:** derive summaries from typed evidence, not inference from unrelated counters/flags. Add negative-state tests. Suggested UI pass: `/impeccable clarify`.

### 17. GPS recovery, speed trust and sensor freshness disagree

**Locations:** `server/frontend/main.js:44–49,310–317,482–494`; `sensors.js:137–148,196–204`; `wozway/.../Sensors.kt:88–96`.

**Source-confirmed.** “Three rejections that agree” is only a rejection counter: fixes are not compared with one another, and the next fix is accepted regardless. Speed is still pushed when the position was rejected, despite the comment. Unknown horizontal accuracy is treated as trusted speed. Horizontal position accuracy alone does not establish Doppler speed quality; Android offers speed accuracy separately. Receipt time makes replayed/delayed samples appear fresh, and live filters/trails are not reset on a session change.

**Fix:** retain a small rejected-fix cluster, compare its internal distance/time consistency, return an acceptance result, and keep display/replay semantics explicit. Forward measurement time, elapsed-realtime age and available speed accuracy. Label the acceleration display as horizontal magnitude, not signed braking; it cannot distinguish braking from turning and sustained acceleration biases its low-pass gravity estimate. Add urban multipath, four unrelated spikes, stale batch, clock jump and stationary tests.

### 18. Viewer self-healing covers only one failure shape

**Location:** `server/frontend/live-viewer.js:108–118,305–320`; `ControlClient.kt:81–108`.

**Source-confirmed.** The watchdog rejoins only a connected room with the phone present and **no selected track**. It does not recover a permanently disconnected room, a failed initial join, or a track that remains attached but no longer decodes. The phone SDK may recover independently while the operator remains offline. Hidden tabs should not be diagnosed by renderer counters; packet health and rendering health are different.

**Fix:** if the user still intends to view, bound/jitter retries after terminal connection failure; manual Leave cancels that intent. Distinguish publication absent, no packets, decoder stalled and GPU failed. Do not restart the rig to repair the viewer, and do not silently reopen a released microphone. On Android, explicitly handle server-initiated closing and isolate exceptions thrown by `onConnected`/`onCommand`; test against real OkHttp callback ordering.

### 19. Projection controls and filtering have avoidable inconsistency

**Location:** `server/frontend/packed-viewer.js:29–44,67–70,163–173,225–232`; `main.js:193–210`; playback creation in `recordings.js:142–151`.

**Source-confirmed.** Both/stacked mode never applies `yaw`, so Set forward does not orient that mode like Front/Rear/Sphere. Mount heading is shared in browser local storage with playback and has no recording/calibration association. Old manual roll is added to new automatic roll, potentially double-correcting a previously levelled mount. Shift-clear is latched on pointerdown rather than the click event, so keyboard activation does not implement the same operation.

The advertised four-tap “supersampling” samples around a **single mapped source UV**, not four projected output rays or a derivative-sized footprint. It can soften raw video and does not solve fisheye minification correctly. Camera distortion coefficients and seam treatment remain unimplemented.

**Fix:** one tested camera/body/view transform across modes; separate calibration, mount heading and manual residual corrections. Associate playback transforms with the recording rather than today's mount. Keep raw sampling unaltered, measure projection filtering with known line/checkerboard footage and source/output footprints. Suggested pass: `/impeccable harden`, then `/impeccable optimize` after correctness.

### 20. Backpressure, storage caps and long-session work need explicit budgets

**Locations:** `server/sessions.ts:8–23`; `server/index.ts:112–151`; `server/egress.ts:85–99,160`; `server/library.ts:63–117`; `server/frontend/main.js:509–516`; `sensors.js:210–276`.

**Source-confirmed risks, not measured saturation:**

- Session appends are a promise chain with no queue-depth/byte budget, and WebSocket send results/backpressure are ignored. A slow disk/viewer should not grow an unbounded backlog of stale sensor data.
- Each sensor row opens/appends/closes a file. Every state snapshot can fsync the whole Egress binding journal even if unchanged; reconciliation logs repeated identical active preview status. There were 82 preview updates in the 15-minute recorded attempt.
- Library list/detail/asset requests rescan inventories and up to 256 KiB per session before pagination. As the archive grows, loading a range request becomes metadata scanning work.
- GPS trail grows indefinitely and is retransmitted as full GeoJSON. Both SVG plots are reconstructed at 10 Hz while IMU moves their shared time window, even though speed updates about once a second.
- Journals have hard lifetime capacities (512 previews, 1,000 phone records), without a complete supported retirement workflow. These limits become future outages rather than useful retention controls.
- The token/control paths do not enforce the stated five-viewer ceiling. If that is a hard resource limit, implement a bounded admission check rather than silently allowing arbitrary viewer growth. This needs no accounts or fleet infrastructure.

**Fix:** persistent bounded append writers with batching and explicit flush policy; coalesce replaceable telemetry, never silently drop critical command/ownership events; report queue loss. Avoid no-op journal writes. Keep a small durable archive index, cap/decimate the display trail, and update plot paths instead of rebuilding the plotting system if profiling shows cost. Add explicit metadata retirement/export; never auto-delete masters. Suggested console pass: `/impeccable optimize`.

### 21. Wire and acceptance tests often verify wording rather than behaviour

**Locations:** `server/frontend-tests/packed-viewer.test.js:124–147`; `wizard-console.test.js:320–333`; `server/tsconfig.json`; `camera/.../CameraImuTest.kt`; `docs/migration/acceptance.md:249–274`.

**Confirmed by reproductions passing beside a green suite.** Monitor/automatic-level tests assert that strings occur in source. They do not exercise the SDK event, geometry, reset, stale sample or temporal convergence. `allowJs` is enabled but `checkJs` is not; TypeScript therefore misses the actual `void.catch` mistake. The acceptance document says all seven layouts are tested, but successful sample decoding exercises only three of the seven candidate packings. Its “settled” and “survives hard braking” claims overstate the tests. `GyroData` is not a promise that every video frame contains a directly usable gravity vector.

The same fields are hand-maintained in Kotlin JSON builders, TS types, validators, safe projections, frontend reducers and diagnostics. `configuredProfile`/`selectedProfile` are duplicate values; the app accepts a next-session profile preference during recording even though the UI says idle-only. This does not mutate the active capture, but the contract is inconsistent.

**Fix:** behavioural SDK-adapter tests, actual frame/pose fixtures and a small golden wire-contract suite from Android serialization through server relay/storage to console. Use shared TS schemas/inferred types and checked JS/JSDoc or incremental TS for frontend boundary modules; no framework rewrite. Source-string tests remain useful for a few architectural prohibitions, not proof of runtime capability. Correct the acceptance claims and add a real live-IMU hardware procedure before calling it qualified.

## Cruft to remove, and structure worth keeping

### Remove or consolidate

1. **Legacy Android implementation still ships in the repository/build graph.** `settings.gradle.kts:35–39` includes `:app` and `:lib`; `:app` has **197 tracked files** (189 under `src/main`) and the incompatible SDK 1.9.11/media demo plus its UI dependencies. `:lib` has four tracked files. The thin app does not depend on them. Remove them after moving any still-relevant network regression tests; preserve application ID, preferences and signed-install continuity. Keeping old preference keys is migration compatibility, not a reason to keep the old executable.
2. **Multiple deployment truths.** `docs/deploy/droplet.md` still says Egress is off/not deployed; the generic compose file gives it two CPUs/3 GiB while the actual container uses four/4 GiB. Top-level `server/Caddyfile`, `wizard-caddy.service` and the opt-in deployment templates describe different installation layouts. Select one supported host deployment, document actual ownership and resources, and mark other templates explicitly unsupported or delete them. The old Caddy unit's `--environ` also risks printing environment-file secrets if revived.
3. **Stale task lists and legacy UI language.** Root `TODO.md` suggests a second phone rear-camera stream and PiP, contrary to the present brief. `server/TODO.md` asks for GPS accuracy already implemented. Consolidate actionable work into the current tasks/docs. Remove “Legacy app” compatibility branches once `:app` is removed. Setup still says quality/sync are Android-only although both have console controls.
4. **Unused scaffolding.** `PreviewSink.onFrameShape` has no callers/overrides; `FrameShape` lives in stream state instead. Other small residue includes `lensOffset` written but not read in the viewer, duplicate button-state writers in `main.js` and `camera-panel.js`, leftover calibration-control UI on playback after live calibration was removed, unused imports and old headings/comments. Remove these after deciding the single state/transform model, rather than accumulating another compatibility layer.

### Keep

- One packed video upload; LiveKit owns congestion control/reconnection. Do not replace it with custom media transport.
- Separate SD, live publication and viewer lifetimes; explicit End and fail-closed handling of genuinely uncertain capture.
- Intent-before-mutation journaling, camera identity checks, strict explicit Wi-Fi sync, no VPN bypass, chunk and whole-file checksums, immutable completed originals.
- Guarded update identity/signature validation, app-private storage, authenticated control and narrowly scoped library cookies.
- PTT immediately disabling/stopping the local media track before asynchronous unpublish; late permission results cannot resurrect a released hold.
- One video decoder/GPU projection, hidden-tab rendering pause, named controls, keyboard PTT, skip link and readable state text. Do not trade these for a frontend framework migration or a mobile-first redesign.

## Cleaner architecture — bounded to this rig

1. **Fix the actual invariants first.** Do not begin a large refactor by declaring the current machines sound; finding 01 disproves that premise in `state-machine-refactor.md`.
2. **One serialized rig coordinator, independent resource owners.** Commands and native events enter one coordinator with attempt IDs and a consistent snapshot. Effects remain asynchronous; a long sync must not block End/cancel/diagnostics. Preserve immediate rejection of unsafe commands rather than queueing destructive actions for surprising later execution. Camera, capture and publication remain distinct resources, not one coupled lifecycle.
3. **One protocol definition per message.** Typed results and telemetry schemas, explicit revisions/capabilities, shared golden fixtures. Derive UI from one snapshot rather than scattered readers of separate flows and JSON strings.
4. **One bounded evidence pipeline.** Boot/session/publication/command IDs, source acquisition clocks, a persistent phone ring and server event journal. Redact known identifiers/secrets rather than deleting all useful failure detail. No fleet event bus or accounts system.
5. **One deployment recipe and release identity.** Code hash, APK source hash/version and server release ID visible in diagnostics; filesystem and media-path readiness tests run as actual service users. Rollback should identify what changed without relying on the operator's memory.

## Small features with high operational value

- **A compact recording/readiness row:** SD owned/fresh, live publishing, preview recording/file growth, wizard-audio recording, archive free space, last telemetry age and current protection warning. Receiving video must never imply that a preview is being saved. Use the existing expert panel, not a tutorial or new dashboard.
- **Command receipts:** accepted/refused/uncertain with source and request ID; explicit timeout, no silent queued destructive commands.
- **Read-only diagnostic bundle:** version IDs, recent reason-coded events, connection/USB transitions, phone thermal/battery/charging, SD health age, queue drops and IMU probe status. Export without stopping capture.
- **Explicit preview retry after a known terminal failure:** reconcile first, never blindly duplicate an unknown Egress start. A failed capture currently blocks every retry for the same exact track pair.
- **Safe reconciliation of uncertain masters:** inspect/list/export/associate evidence without ever granting stop authority to a recovered capture. Otherwise one uncertain record can permanently block setup/maintenance until destructive card cleanup.
- **A verified auto-level override/status:** off/probing/valid/stale with sample age. Do this only after real IMU qualification, not as a disguise for heuristic decoding.

## Console technical score (desktop scope only)

| Dimension | Score / 4 | Evidence |
|---|---:|---|
| Accessibility | 2 | Two verified safety-state contrast failures; controls/landmarks/PTT otherwise deliberate. |
| Performance | 3 | One decoder/event-driven projection; plot reconstruction, growing trail and eager heavy bundle remain. |
| Desktop responsiveness | 3 | No overflow at 1280/1440; zoom/reflow and touch not qualified. Mobile is out of scope. |
| Theming | 2 | Useful tokens, but dark-surface safety colors leak onto paper; charts hard-code colors. |
| Implementation integrity | 1 | Monitor runtime exception, stale automatic state, inaccurate diagnostic/recording claims. |
| **Total** | **11 / 20** | **Significant corrective work, not a redesign.** |

Implementation-integrity verdict: **fail on behaviour, not visual identity**. The panel is recognizably a dense rig console. The mechanical detector's “cream palette” and “em-dash overuse” reports were not accepted as defects: the palette is deliberate and most dashes are unavailable-value indicators. They are not reasons to override the brief.

## Recommended order and acceptance gates

1. **Contain now:** do not install/activate speculative auto-levelling for road use. Fix reclaim authority and preview output ownership. Qualify the two-minute recording with real video/audio before claiming archival capture works.
2. **Make failures observable:** command results, durable correlated events, preserve camera telemetry in logs, separate SD session from publication attempts, remove unsafe false-success cleanup. Fix monitor exception, locale serialization and safety contrast in the same bounded hardening pass.
3. **Complete the required audio contract:** capture wizard voice and verify audible two-way/locked-mic operation. TTS remains text/timestamps only.
4. **Run the live camera-IMU test:** timestamped raw probe; known poses and rotations; verify format/units/frame transform; estimator replay with sustained motion; loss/reset/reconnect tests; then a live rendered comparison. Save raw and rendered evidence outside VCS.
5. **Close operational holes:** missing install callback, storage exhaustion, corrupted preview journal, SFU restart, terminal viewer disconnect, slow disk/viewer, USB detach/replug, near-full card and long powered session. Each test must assert SD authority and recording evidence separately from visible video.
6. **Simplify:** remove the old modules/deployment paths and redundant protocol/state code, then proceed incrementally with the serialized coordinator. Keep a behaviour-preserving hardware gate at each step.
7. **UI finish:** `/impeccable harden` for state/contrast, `/impeccable clarify` for evidence-accurate copy, `/impeccable optimize` for measured costs, `/impeccable polish` last. Re-run the audit after fixes.

### Reproduction commands (private evidence, no hardware)

```sh
OUT="$HOME/.local/share/wozway-tests/audit-20260919"
cd android_app
JAVA_HOME='/Applications/Android Studio.app/Contents/jbr/Contents/Home' \
./gradlew --offline --console=plain -I "$OUT/audit.init.gradle" \
  :camera:testDebugUnitTest --tests 'com.wozway.camera.AuditEvidenceTest' \
  :wozway:testDebugUnitTest --tests 'com.wozway.app.AuditStreamingEvidenceTest'
bun "$OUT/reproduce-console.mjs"
bun "$OUT/reproduce-server.mjs"
```

These reproductions succeeding means the defects were observed. Before fixing, turn them into assertions of the desired safe behaviour in the regular test suite. Do not confuse their green status with a safety pass.

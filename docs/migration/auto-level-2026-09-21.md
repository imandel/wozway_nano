# Camera-IMU setup alignment — v63

**Bench follow-up completed:** the operator reported “looks great”; the actual 70-second recording, camera-up log and saved-level timeline were checked. See [v65 bench findings and scoped acceptance](bench-level-check-2026-09-21.md). Earlier pending-test statements below describe the pre-test checkpoint.

**Follow-up:** [v64 connection reliability fixes](connection-reliability-2026-09-21.md) are now installed/deployed. Actual camera identity, fresh IDLE health, explicit-stop behaviour and the console Connect button were verified. The new live IMU recording test remains pending.

## Current status

Implemented, locally tested and deployed on 2026-09-21. The user authorized an update over the phone's Wi-Fi/Tailscale connection; no old car footage or metadata-only native-file retrieval feature was needed.

- Phone: same-signer `adb install -r`, version **63**. Preferences and the entire master journal match the post-graceful-stop backup byte-for-byte, including after control-only restart. The old uncertain record was not reconciled or rewritten.
- Backend/console: staged, tested and swapped at an idle boundary. Rollback is `/srv/wozway-preview/deployments/auto-level-20260921T021929Z/rollback/`. Its environment retains the current keys and `/out` output mapping. No container/Caddy restart, network change, SD command, capture start, deletion, commit or VCS push occurred.
- Preflight: zero active sessions, phone publications and active Egress jobs. Phone had media/session idle and a disconnected USB camera. Afterward v63 reported camera IDLE, media/session idle and Wi-Fi active; the public console sees the phone.
- **The newly installed live camera-to-browser/recording path still needs the operator's physical bench test.** No live recording was started by the assistant. Automated checks are not that acceptance test.

## Behaviour

Exactly Raw / Front / Back / Both / Sphere. Defaults remain 100°/120° horizontal rectilinear FoV, opposite centers and 4:3 panes. The camera's own IMU supplies up; a lens axis projected onto its horizontal plane supplies heading. Labels are interchangeable: no semantic road/cabin detection, faces, recognition or world-yaw lock.

Near-vertical lenses use a side-axis fallback with hysteresis and equivalent-direction sign continuity. This cannot remove unstitched seams or close-object parallax.

Front and Back can now be dragged independently, and Both shares those adjusted views. FoVs stay fixed. Sphere retains separate free look/zoom. Manual dragging/alignment freezes automation; **Reset views** resumes the latest camera estimate and opposite defaults. No confirmation button or required setup ceremony. Manual transforms are memory/source-bound, not inherited from old tab-wide mount storage. Swap preserves up and exchanges adjusted centers. Saved playback never borrows live adjustments.

This is **setup alignment, not continuous stabilization**: hold still for roughly two seconds when testing a new pose. During motion the previous setup alignment is explicitly labelled held; another quiet, gyro-consistent pose can replace it.

## Sensor boundary and filter

`CameraLevel.kt` only decodes the qualified X5 live **56-byte** little-endian timestamp + six doubles format. The gate requires X5, observed v1.11.10 firmware, panoramic sensors and normal video. SDK sources confirm panoramic X5 uses `X3_FISHEYE`; single-lens/selfie variants are not admitted. Unsupported profiles remain manual. The 20-byte raw records in native `.insv` files are not interpreted as live packets.

The source convention is the current generic/V1-circle **packed preview**, whose lens order is reversed relative to the native file: `up = (-az, -ax, -ay)`. This is not an additional factory-lens roll. A future optical-extrinsic model needs a consistent sensor transform rather than double-applying rotations.

Processing runs off the SDK callback in a four-packet bounded worker. Packets are capped at 512 records; channel overflow and late data invalidate the estimate rather than creating unbounded queues. Units, finite values, timestamp monotonicity and plausible channel ranges are checked. Camera-clock rollback latches invalid for the attempt, including after an intervening malformed packet or silence. New preview attempts create new estimators; retired callbacks cannot update them.

The setup estimator uses a 750–800ms window, decimated to at most 50 samples, with acceleration/gyro dispersion and magnitude gates. Gyro propagation uses the experimentally verified negative body-frame sign. An established displayed alignment only changes after at least 3° of gyro-supported tilt and a quiet acceleration direction within 5° of that prediction. Translation alone cannot change an established view in the regression tests. Small bias/drift handling is bounded. These thresholds are engineering heuristics, not a stationary-vehicle classifier: **initialization during sustained acceleration is fundamentally ambiguous**, and real driving performance remains unqualified.

## Wire and playback

`device_state.cameraUp` contains profile, status, unit up vector or null, camera sample timestamp and accepted-alignment timestamp. Reports are emitted by the worker at most once per second. They are independent of recording authority and optical calibration. IMU heartbeats do not enqueue redundant publication-link operations on the native owner.

The backend validates this bounded shape and logs `camera_up` rows with exact video SID/publication anchor, including absence. Identical SDK calibration remains deduplicated. Unchanged device-state heartbeats no longer generate thousands of fake lifecycle transitions.

Live requires an exact subscribed track and a report's original receive age ≤2.5 seconds. Missing/stale/invalid auto level clears automatic orientation; manual overrides remain explicit until source invalidation/reset. The existing optics freshness/provenance rules are retained separately.

Saved playback uses its exact associated JSONL via the existing bounded streaming loader. It additionally filters camera-level rows by exact track and publication anchor. Seeking selects an earlier report at most 2.5 seconds old; explicit absence clears it. No future sample, newest-log guess, native-clock offset guess or current-camera fallback. Camera level uses the existing approximate server-receive-time/Egress timeline and its visible offset adjustment, **not frame-exact sensor/video synchronization**. Old records without these rows remain manually alignable.

## Validation and limits

- **202 Bun tests**, 33,751 expectations; typecheck and production build pass. Host stage: 199 tests (three repository-wide deployment checks run locally).
- **195 JVM tests**: 107 camera / 75 app / 13 media, plus lint and debug APK assembly. Includes six-axis mapping, clock rollback, malformed/gapped/stale data, unsupported profiles, translation after initialization, gyro-supported quarter-turn, yaw-only rotation, worker retirement and source isolation.
- **1,782 GPU/CPU comparisons**, no failures, maximum error about 0.615/255. Actual shader screenshots of six recorded held-pose references are upright, including the original unswapped preview source. Those six renderer references use offline held-position estimates; they are not six successful automatic acquisitions by the new filter.
- Executed the compiled production estimator against the older actual live gyro binary: it acquires at about 0.9 seconds. Also replayed native sensor values converted into the qualified live field representation: the stricter setup filter accepts **two** quiet poses in the hand-held rotation test, not every brief pause. This is a filter replay, not a recovered complete live sequence or a driving qualification.
- Private saved-player fixture plays a real 1920×960 VP8/Opus derivative through the library renderer, with synthetic source-bound camera-level log rows. Seeking from 0.8s to 2.2s changes automatic roll −90° → 0°. One texture, two draws; 12 uploads stay unchanged while paused. FoV/mode controls, isolation, missing optics and disposal pass.
- Desktop 1280/1440/1920 layouts: no overflow or runtime errors. Initial verification was interrupted by a hidden Chromium target and produced black images; the complete rerun with CDP focus emulation passed. Production normal/monitor consoles at 1440/1280 also pass, with phone connected and no camera publication.
- Public health 200, private library 401 without auth / 200 with auth, public recordings path 404. Camera recording, Egress output, physical audio and driving acceptance are **not** inferred from these checks.
- Existing large-bundle warning and incumbent palette/copy detector advisories remain; no redesign or additional video source was introduced.

Private evidence: `~/.local/share/wozway-tests/auto-level-20260921/` (tests, executable replays, screenshots, saved-player checks, installation/preservation evidence and deployment rollback identifier). No APKs, credentials, recordings, SDK binaries or raw sensor logs are in VCS.

## Operator bench check

1. Reload the console, connect the USB camera and start a normal session. SD confirmation must still precede publication.
2. Select Both. Hold the camera steady for about two seconds; look for **Camera level: auto**.
3. Rotate about 90°, hold steady again, and check that both views become level. Repeat on another axis. Straight-up/down lens positions may show central seams.
4. Drag one pane, verify the other keeps its framing and incoming estimates do not override the manual view; Reset views should resume auto.
5. End normally. Check the saved preview and its source-bound camera-level log, including seeking across holds. Do not delete/format the card for this test.

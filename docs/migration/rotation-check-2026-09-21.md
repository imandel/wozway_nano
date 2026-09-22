# Camera-IMU rotation check — 2026-09-21

**Subsequent implementation:** [v63 camera-IMU setup alignment](auto-level-2026-09-21.md) is now implemented and deployed. Front/Back FoVs and 4:3 panes remain; independent dragging and Reset views replace mandatory orientation confirmation. The measurements below remain historical evidence, not a claim that the new live bench test has passed.

## Decision

**The supplied rotation-and-hold recording is sufficient to develop a basic IMU-only automatic alignment.** The user explicitly does not care which opposite view is called Front or Back. Road/cabin classification, face detection, face recognition and occupant-specific aiming are therefore unnecessary for this goal.

A private offline prototype produces upright opposite rectilinear views from the native recording and the corresponding server preview. This is **not implemented in the app/browser or deployed**. No camera/SD/network-state changes or phone installation were made. The original file's SHA-256 is unchanged.

## Evidence recovered

The original `.insv` has two 3840×3840 HEVC streams, 770 frames each, approximately 25.69 seconds, plus AAC. Both video streams pass a full strict decode. Its metadata identifies X5 firmware v1.11.10, two-lens factory offsets, per-eye crop 5376×5376 → 5312×5312, first-frame time, gyro timing correction, and sensor ranges. The server's approximately 21.67-second packed preview had already passed strict decoding.

The native trailer contains **25,968 camera IMU samples**, about **1 kHz**, covering the video (approximately −0.167 through 25.777 seconds relative to its first frame). The held positions cover all six dominant accelerometer directions, though they are hand-held, not a precision jig.

Native records are **20 bytes**, explicitly selected by `is_raw_gyro=true`: a timestamp and six biased unsigned 16-bit channels. The file declares ±32 g and ±2000°/s ranges. This is different from the **56-byte converted live GYRO format** validated earlier. Never apply one layout to the other by guessing.

- Native timestamp units are microseconds; the camera's retained live-sample timestamp is milliseconds.
- The three native acceleration channels, scaled to g, match the actual retained live sample within approximately **0.0034 g** at the corresponding timestamp.
- The two available live gyro channels match native values converted to radians/second within approximately **0.00066 rad/s**. The bounded 48-byte sample lacks the third gyro channel; this is not a six-channel live-sequence test.
- Full-clip raw acceleration norm ranges approximately **0.70–2.47 g**. Motion readings must not be blindly interpreted as gravity.

The installed v62 app still retains only eight live packet lengths and a 48-byte startup prefix. The continuous sensor rows in the backend session log are **phone**, not camera IMU. Obtaining the native file resolved the analysis-data gap; that gap was not a defect in the user's test motion.

## Rotation and image checks

Integrating native gyro with the body-frame gravity propagation sign predicts independently observed later held gravity directions. Across three held-position intervals, errors were approximately **0.33°, 0.93° and 0.89°**. The first interval integrates to **91.04°**. These are relative sensor-consistency measurements, not sub-degree absolute image-horizon certification.

Whole-image SIFT feature matches and robust spherical rotation fits were used **offline only** to check the sensor-to-image axis mapping. No face model, identity inference, person selection or per-frame occupant aim was used.

In the prototype's ray convention (x right, y up, z toward the first lens), the simplest signed-axis mapping supported by this recording is:

- Native file, video stream 0 then 1: `up = (az, −ax, ay)`.
- Actual packed preview: `up = (−az, −ax, −ay)`.

**The preview puts the lenses in the opposite order to the native file.** Cross-source feature matching found 177 and 156 inliers for the cross-lens pairings, median affine residual about 0.84 pixels at 640 pixels per eye. Same-index pairings had only five and four matches. This packing distinction must not be lost in implementation.

On 14 selected native motion intervals, a fitted continuous rotation had about 1.07° median disagreement; the simpler signed-axis mapping had about 1.50°. The largest signed-mapping disagreement was 13.66°, in a difficult near-object/hand-held interval. On ten preview intervals, the same mapping after reordering the halves had about 2.06° median and 4.74° maximum disagreement. These fits include translation, parallax, rolling shutter and approximate optical modeling; they do not establish universally calibrated distortion or sensor clocks.

The preview-to-native timing offset was estimated from this footage at approximately **2.65 seconds**. The native image fit also used a small timing nuisance parameter (about −22.5 ms). Neither is a reusable latency constant or proof of frame-exact clock synchronization.

## Minimal view estimator demonstrated

For a valid, sufficiently quiet camera-gravity estimate:

1. Normalize the camera's measured up vector after the qualified source-specific axis mapping.
2. Project a fixed lens axis into the horizontal plane: `heading = normalize(axis − up · dot(axis, up))`.
3. Use the opposite heading for the second view, with one shared up direction.
4. If the lens axis is nearly vertical, use an alternate camera axis rather than normalizing a near-zero vector.
5. Render using the existing finite rectilinear framing. There is no semantic Front/Back decision.

The examples use trailing 0.4-second accelerometer medians at selected held positions; these are not a qualified continuous driving filter. The basis calculation passed 10,006 cardinal/random-direction checks for finite values, orthonormality, determinant, up alignment and exactly opposite centers (maximum orthonormal error below 9e−16).

Experimental native-V3 and existing generic-200°-equidistant projection references both produce usable upright examples. **Basic levelling does not depend on completing every optical-calibration improvement first.** The native-V3 experiment is not a deployed factory stitch or a blanket qualification of preview crop/distortion behavior.

## Limitations and implementation boundary

- With lenses pointing approximately straight up/down, horizontal perspectives necessarily use their overlap/seam. Close hands and nearby objects show visible discontinuities/parallax. The current projection does not stitch depth or exposure; levelling alone cannot fix this. Ordinary approximately horizontal lens axes avoid this central seam much more often.
- Close objects may fall outside finite rectilinear coverage. The prototype does not aim at faces to keep them inside a crop.
- These examples re-estimate selected static poses independently. Smooth transitions, heading fallback hysteresis and behavior after a physical remount remain implementation work.
- Prefer automatic setup alignment that is held stable, rather than letting acceleration/braking continuously change framing. Stability/confidence and user drag overrides need explicit tests; acceleration magnitude alone is not a sufficient stationary detector.
- Runtime can use camera IMU and a small matrix calculation, not SIFT or an image model. Preserve the single packed upload, decoder and texture, and existing independent capture/viewer lifetimes.
- Publish/persist source-bound orientation separately from optical calibration. The phone sync/archive path should be the normal means of obtaining native originals. This local user-supplied file did not exercise or complete resumable ingest, nor change backend archive status.

## Reproducibility and sources

Private evidence and executable analysis are under `~/.local/share/wozway-tests/rotation-20260921/native/`: footer/metadata extraction, sensor summaries, axis and timing fits, live/native comparison, strict decode log, checksums, basis checks, and native/preview renders. No media, raw sensor arrays, SDK binaries or screenshots are included in VCS.

The footer, metadata schema and raw sensor interpretation were checked against [telemetry-parser's Insta360 implementation](https://github.com/AdrianEddy/telemetry-parser/tree/d45ebf2afce85fa691838fd32b3da8ae2fcac773/src/insta360) and ExifTool's QuickTime trailer reader. The private V3 experiment also consulted [Gyroflow's Insta360 distortion model](https://github.com/gyroflow/gyroflow/blob/d918ab3594e539f25a67a9f1d2b8e042798f61f7/src/core/stabilization/distortion_models/insta360.rs). Third-party source files stayed private; no stabilization library or production dependency was added.

# Saved-frame projection check — 2026-09-20

**Subsequent implementation:** [v63 camera-IMU setup alignment](auto-level-2026-09-21.md) is now implemented and deployed. Front/Back FoVs and 4:3 panes remain; independent dragging and Reset views replace mandatory orientation confirmation. The measurements below remain historical evidence, not a claim that the new live bench test has passed.

Local implementation and qualification; **not deployed**. No camera, SD, session, phone or network-state commands were sent. Existing preview/log files were read; private analysis outputs and a short derivative were created separately. The original recording was not edited. This work does not complete native-master or physical-audio acceptance.

**Current implementation:** fixed rectilinear Front / Back / Both, full Raw, independent free Sphere, and SDK-preview provenance. See the final section below. Earlier framing passes are historical; both the run-specific rear aim and circular overview have been removed.

## Evidence and diagnosis (first pass)

Used the successful 16m37s preview described in [recording-check-2026-09-20.md](recording-check-2026-09-20.md), extracting full-resolution 1920×960 frames at 10, 500 and 980 seconds. Private evidence is under `~/.local/share/wozway-tests/projection-20260920/`; raw images/logs/identifiers are not tracked.

1. **FoV convention caused strong window-dependent perspective distortion.** With the previous vertical 90° setting, a 900px-high browser produced these canvas widths/heights and horizontal angles:

   | Window width | Canvas CSS size | Horizontal FoV |
   |---|---|---|
   | 1280 | 730.4×348 | 129.05° |
   | 1440 | 826.4×348 | 134.33° |
   | 1920 | 1114.4×348 | 145.32° |

   Canvas backing and display aspects agreed to pixel rounding: this was primarily rectilinear edge magnification, not ordinary CSS anisotropic scaling. Stacked panes doubled the aspect, worsening it. The new horizontal 90° setting remains 90° across these widths; vertical coverage changes. Adjustable 35–120° FoV is shared by controls, wheel and keyboard. A narrower view magnifies fewer source pixels; it cannot restore optical/encoded detail.

2. **A rigid roll explains the opposing lens rolls in these samples.** A manual −90° mount roll produces upright cabin/street content in both hemispheres at all three times. This does not prove precise horizon levelling, optical axes, vehicle heading or a universal X5 default. It is not shipped as an automatic preset. The new transform applies `mount × look × ray`, then selects/maps the lens. A mount pitch consequently has the opposite effect looking rearward; the former additive pitch/per-lens roll approach was not a rigid pose. Use view as front now composes matrices and preserves the picture, rather than adding Euler angles.

3. **The camera-status path has no logged calibration.** All 611 `camera_status` rows have null calibration. The old backend did not log the separate `device_state.calibration` preview path; these nulls do **not** establish whether Android received/sent SDK preview calibration. The earlier camera offset string is not contemporaneous evidence for this preview. A thresholded outer-support ellipse fit across the three frames was stable (approximately left centre 484.5–484.8, 452.9–453.6; right 1434.0–1434.5, 466.3–467.0 pixels). These are **image-support boundaries, not calibrated principal points or focal lengths**. Their fitted diameters also exceed the frame height; edge clipping/packing matters. Do not install those numbers as optical calibration or infer a distortion polynomial from them. The existing generic 200° equidistant model remains approximate. Reported offset rotations and V3 coefficients remain unapplied/unqualified.

4. **Layout no longer depends on canvas backing size.** The canvas is absolutely positioned within its stage, preventing intrinsic-size feedback. Saved playback gets an explicit 16:9 stage. A fixed 784×441 CSS saved stage stayed unchanged when backing width was varied from 300 to 2560. The live desktop grid remains flexible and information-dense; opening mount controls can reduce vertical coverage, never squeeze the image.

## State/lifetime distinctions

| Property | Meaning | Current treatment |
|---|---|---|
| Optical profile | Lens centres, angular mapping, fixed packing/body-to-lens transforms | Separate from mount. Metadata fractions retained when reported; assumptions still unqualified. No automatic fitting/persistence from this one recording. |
| Mount alignment | Camera relative to the vehicle/reference frame | Explicit rigid yaw/pitch/roll. Live sessionStorage is tab-local, not an automatic physical-session identity. Recheck after remounting. |
| Look/FoV | Wizard's temporary framing | Sphere drag/arrows and horizontal FoV; Home resets look/FoV, not alignment. |
| Time-varying attitude | Motion of the camera/vehicle relative to gravity/world | Not estimated. A static mount correction is not world stabilization. |
| Saved playback | Historical camera/mount state | Starts independently at zero; never inherits or overwrites live alignment. |

The old `wozway-mount-heading` localStorage entry is ignored, not heuristically converted from independent lens rolls. The new live key is `wozway-mount-alignment-v2` in sessionStorage. Playback adjustments remain in that player's memory.

## Automatic alignment assessment

A few seconds of low apparent movement cannot establish a valid gravity/body-axis contract or reliable vehicle-forward direction. The phone is separately mounted; its gravity does not orient this camera. Even a validated camera gravity vector would leave yaw unobservable. Image-only levelling here is confounded by the cabin, buildings, rain, windshield refraction and obscured horizon; image support gives no world-up or vehicle-forward semantics. Three broadly consistent manual sample orientations are not a detector's confidence test.

No automatic settling, horizon locking or front/back classification is claimed or implemented. Reliable optical calibration requires a known target/straight-line constraints across the lens plus a documented or measured packing model. Camera-attitude tracking separately requires verified camera IMU timestamps, axes and body-to-optical transforms, including motion tests. These remain under optical/IMU qualification rather than being hidden behind a confidence timer.

## Validation

- **178 Bun tests, 17,176 expectations**, typecheck and production build pass. Existing large-bundle warning remains.
- New numeric regressions: horizontal FoV/equal pixel-angle scale, opposing rear pitch/roll, matrix/CPU handedness, full composition including poles, normalized optical geometry, bounded inputs and independent playback/storage.
- WebGL compiled and rendered the real extracted frames. **180 actual GPU pixel checks** against a CPU reference with a UV-coded texture: zero failures, maximum channel error **0.611/255**, tolerance 2/255. Covered Front/Rear/Sphere/Both, FoV 35/90/120, three nontrivial mount poses and non-default optical centres/radii. This validates implementation agreement, **not the physical optical model**.
- Local browser checks at 1280×800, 1440×900/DPR2 and 1920×1080: no horizontal overflow or runtime exceptions. Controls open/closed and real front/rear/stacked renders inspected. Mechanical UI detector: no findings. This is scoped projection/layout inspection, not a fresh full-console accessibility certification.
- Exercised the actual saved-library/player integration with fixture metadata and a local video-only VP8 derivative of a short segment of the recording: 1920×960 playback, 25 texture uploads in ~0.85s; paused seek to 2.2s; settled upload count unchanged during a subsequent 250ms observation; FoV slider and keyboard stay synchronized; closing player releases source and removes player. The first automated play attempt was correctly blocked without a user gesture; the user-gesture path passed. This is **not full-length MP4 playback, audible acceptance or a production library/auth test**.
- No second projection decoder, CPU pixel-projection loop, intermediate canvas texture copy or continuous animation timer was added. Optical work and UI rendering remain independent from camera capture and viewer admission.

Deployment remains a separate deliberate step. See [VIEWER.md](../../server/frontend/VIEWER.md) for operator controls and remaining acceptance limits.

## Historical follow-up: include the seated person in Rear (superseded)

The user's subsequent requirement supersedes the initial common-FoV/stacked-Both framing described above. **Still local, not deployed.**

- Rear now fits a square viewport rather than a wide strip. Its independent default is **120° horizontal/vertical FoV, 40° downward pitch**, rear yaw offset zero. Evaluated candidate framings against the saved images, then rendered the actual shared shader at 10/500/980 seconds. With the previously observed manual −90° mount roll, the frame includes the head, torso, arms, hands and lap/seat context. The raw recording does not show unobscured legs/feet; no projection can manufacture those.
- Both is now **side-by-side**: Front in the left 60% allocation, square Rear fitted to the right 40%. The whole cabin framing is retained, not cropped into a shallow half-height strip. Rear alone uses the largest centred square fitting the stage. Padding is deliberate; Front alone is unchanged.
- Rear has its own FoV/yaw/pitch state and explicit reset, independent of front FoV and the rigid mount. Drag/arrows adjust rear framing in Rear/Both. Both exposes two FoV sliders. Wheel targets the actual pane; padding does not respond. Keyboard +/− and Home in Rear/Both operate on Rear. Framing survives mode switches but is memory-only for that viewer instance, not an inferred factory/capture property.
- The generic model includes overlap beyond 90°. Rear now prefers its centre's physical hemisphere through that modelled overlap (up to the existing 100° half-angle) instead of cutting the lower hands/wheel to the other lens at the equator. CPU and shader use the full preferred-lens angle, not `acos(abs(z))` folded back into the same lens. Outside modelled support, hemisphere fallback remains. This does **not** qualify true lens coverage/distortion, remove every seam or create a factory stitch.
- Both uses **one decoder/texture/upload**, rendering two GPU viewports with the shared shader. No CPU projection or animation loop was added. No hardware, backend, recording or storage-state commands were sent.

Validation for this follow-up:

- **184 Bun tests / 17,394 expectations**, typecheck and build pass. New tests cover aspect-invariant cabin coverage, independent rear state/reset, pointer-pane targeting, one-upload/two-draw behavior and overlap selection/fallback. Existing bundle-size warning remains.
- **864 actual GPU sample comparisons** against the CPU reference across three desktop sizes, Front/Rear/Sphere/Both, FoV 60/90/120, three mount poses, optical offsets and letterbox pixels: zero failures; maximum error **0.614/255** (rounded), tolerance 2/255.
- 1280×800, 1440×900/DPR2 and 1920×1080: no horizontal overflow or runtime exceptions. Inspected the actual cabin and Both renders; a trusted browser drag changed rear yaw/pitch while preserving front FoV and mount. Reset restored only Rear.
- Actual saved-player integration with the existing private video-only derivative: **25 texture uploads / 50 viewport draws** during ~0.85 seconds of Both playback; paused seek to 2.2 seconds; settled upload count 27 remained unchanged for the next 250ms. Independent FoV controls, no errors, and disposal released the video source. Fixture metadata/local media only; not production auth/full-length or audio acceptance.
- UI detector reports two existing `index.html` advisories: the established cream desktop palette and em-dashes used for unknown telemetry values. Both are intentional incumbent console choices, unchanged by this scoped framing work.

Private evidence: `~/.local/share/wozway-tests/projection-20260920/rear/` (candidate renders, GPU screenshots, browser/reference checks, playback results and test/build logs). Factory optics and automatic attitude/forward identification remain unqualified.

## Historical follow-up: broad views and preview-calibration delivery (circular framing superseded)

**Local only; not installed/deployed.** User rejected the recording-specific −40° aim. It has been removed along with rear-only pan/aim/reset state. Outside and Inside now default to **centered 180° circular equidistant overviews**, with equal square panes in Both. This deliberately accepts fisheye appearance to preserve both seat areas and broad exterior context, without detecting occupants or matching a particular car. Inspect retains optional rectilinear perspective. General remount/car acceptance remains separate from these saved-frame checks.

Orientation is explicit: select outside via Swap, quarter-turn upright, fine-level, verify both and confirm. All operations use one rigid transform. The visible confirmation is invalidated on mount/source/control changes; a physical remount without a software identity change still requires manual rechecking. No automatic attitude or forward claim is made.

### SDK findings and corrected evidence

Read vendor SDK 2.1.5 source artifacts (`sdk-camera`, `sdk-common`, `sdk-bridge`), retained privately. `CameraPreviewService.resolvePreviewParamsUpdate` already provides offsets, crop, stabilization offset and preview dimensions/FPS. No additional camera polling is needed for this transport fix. Android now preserves the previously discarded stabilization/dimension reports and forwards the exact LiveKit video publication SID.

Correction to the earlier posture investigation: `CameraPosture` includes **ROTATE_0/90/180/270 as well as UP/DOWN**. This enum alone does not establish whether rotation is already applied to packed pixels, its body-to-optical convention, or vehicle-forward. No posture-based auto-rotation was added.

An older private SDK callback reports **per-lens 5376×5376 → 5312×5312**, offsets zero, while reporting preview 1152×1152; the decoder there reports 1664×832. These fields are not safely interchangeable with packed video dimensions, nor is zero crop offset evidence of no crop. Source-to-preview mapping, crop origin, distortion, fixed rotations and stabilization need a documented/physically qualified contract. V3 coefficients, `stabOffset` and the ~90° lens rotations remain evidence only.

A full recursive inspection of the saved session JSONL finds exactly **611 calibration fields, all null, all at `camera_status.data.calibration`**, with no preserved preview-calibration event. The old backend dropped that preview path from logs. It is therefore impossible to reconstruct this recording's received preview profile from that log; no old/different capture's profile was retrofitted.

### Implemented delivery and fallback

- Live consumes the preview callback path, matched to its exact subscribed phone video track; camera-status calibration is diagnostics only. Late/missing/malformed/stale (>15s) state and disconnection clear old optics. Fresh reconnect snapshots restore the correct source.
- Backend records changes/absence in `preview_calibration` JSONL rows. Exact-track provenance is also journaled in Egress `previewProjection` and served through authenticated library detail and metadata export. Restart preserves it. Metadata for a replacement cannot overwrite the older recording. Same-track changes/anchor disagreement mark whole-file calibration ambiguous; the first report and detailed log remain available.
- Saved playback adopts only its record's matching, consistent track/anchor profile and starts with independent mount state. Older/missing/changed profiles use generic optics. Native-master calibration extraction and frame-exact optical change timelines are not implemented.
- The renderer applies only observed-format **V1 circle geometry with explicitly identity crop and matching reference dimensions**, labeled approximate. Unknown/nonidentity crop, unsupported offsets and absent metadata explicitly fall back. It does **not** claim factory-calibrated rendering of the observed cropped X5 stream. The generic 200° lens angle is still an unqualified approximation.

### Validation

- Bun/Android totals and final validation are recorded below after the final regression run. Typecheck, all module unit/lint tasks and debug APK build pass; no install performed. The existing Vite large-bundle warning remains.
- **1,782 actual GPU/CPU comparisons**, zero failures; max channel error **0.610/255** rounded, tolerance 2/255. Covers overview/Inspect/Both at three desktop sizes, zoom, identity/90°/180°/reversed/tilted mounts, non-default optical circles and padding. Agreement is not physical optical validation.
- Browser 1280×800, 1440×900/DPR2, 1920×1080: no horizontal overflow or runtime exceptions. Real 10/500/980s frames rendered as broad Both. Both front-seat areas are visible in this source with manually chosen −90° mount roll; no claim of recovered occluded legs or qualification across different remounts/cars.
- Actual saved-player integration with the private short video-only WebM derivative and synthetic identity-crop metadata: capture-specific SDK-circle status applied; **25 uploads / 50 draws in ~0.85s**, seek 2.2s, settled upload count 26 unchanged for 250ms. Missing/changed metadata on reopening falls back and does not inherit earlier optics. Saved mount starts at zero and leaves live storage unchanged. Disposal releases source. Not full-length original playback, physical audio, or production authentication qualification.
- Unit/integration regressions cover callback attempt retirement, SDK fields and exact track identity, real backend relay/snapshot/logging, Egress restart/replacement/immutability, authenticated metadata export, actual live renderer dispatch, stale/absent profiles, equal hemisphere coverage, transform composition, mount confirmation and one-upload/two-draw behavior.

Private evidence is in `~/.local/share/wozway-tests/projection-20260920/broad/`. No recordings/SDK sources/screenshots/identifiers are added to VCS. Deployment and physical optics/remount qualification remain separate tasks.

Final regression result: **196 Bun tests / 17,629 expectations**, typecheck and production build pass; **185 JVM tests** (98 camera / 74 app / 13 media), all three module lint tasks and debug APK build pass. The separate camera-query schema is validated independently from preview callbacks and remains available in diagnostics; both reports are labeled separately, rather than silently treating one as a replacement for the other. Mechanical detector reports only the incumbent cream palette and unknown-telemetry em-dash advisories; the added diagnostics files have no findings. Final browser confirmation repeats the 1,782 GPU samples with zero failures/overflow/runtime errors. No commit, push, installation, deployment, camera or SD mutation performed.

## Current follow-up: fixed rectilinear Front / Back / Both

The user clarified the intended mode contract: **Raw already exposes the whole source; Sphere is the viewer's free rotation. Front, Back and Both should be dependable calibrated defaults**, not circular overviews. Removed the circular-ray shader branch/CPU helper, overview state/reset, per-preset zoom sliders, and Outside/Inside/Inspect labels. No extra overview mode was retained.

- Front is a centered 100° horizontal rectilinear view; Back is centered opposite at 120°. Both displays exactly those same presets. They share one rigid mount alignment, with **no independent cabin pitch or person-specific framing**.
- Each preset always fits a **4:3 rectangle**, alone or in Both. Both angular dimensions are identical across window shapes, DPRs and mode changes; only displayed size/padding changes. These FoVs are framing choices, not measured optical parameters or a claim of universal vehicle/seat acceptance.
- Sphere owns its own 35–120° FoV/yaw/pitch and preserves them across switching modes. Only explicit Use view as front changes the shared mount. Drag/zoom/arrow/Home gestures on the presets cannot silently change their framing. Raw remains the unchanged complete packed source.
- All previous preview-calibration delivery, freshness/track matching, durable provenance, recording isolation, explicit mounting controls and generic fallback remain. **Cropped-X5 optical calibration is still unqualified.** This change corrects projection and mode behavior; it does not complete the physical-calibration requirement.

Validation: **196 Bun tests / 17,607 expectations**, typecheck/build pass. **1,782 actual GPU/CPU comparisons**, zero failures; maximum channel error **0.615/255** rounded. Browser1280×800,1440×900/DPR2,1920×1080: no overflow/runtime exceptions. Real saved10/500/980s frames rendered. A separate test-only screenshot demonstrates a manually chosen shared +25° Sphere look adopted as mount forward, not a shipped angle, calibration measurement or occupant detection.

Actual saved-player short private derivative: **24 uploads /48 viewport draws over~0.85s**, paused seek2.2s,25 settled uploads unchanged250ms. Front100°/Back120° controls stay fixed/hidden while Sphere's106° personal view survives switching between presets. Metadata adoption/changed-or-missing fallback, zero initial playback mount/live-storage isolation and disposal still pass. No physical-audio or full-length playback claim. Android/backend unchanged by this follow-up; their preceding185-JVM qualification is not a new run. Detector only reports the incumbent palette/unknown-telemetry advisories. Existing large-bundle warning remains.

Private evidence: `~/.local/share/wozway-tests/projection-20260920/rectilinear/`. This supersedes `broad/` screenshots as the current UI. Local only: no install, deployment, camera/SD command, commit or push.

## Subsequent physical-data check

The [2026-09-21 rotation check](rotation-check-2026-09-21.md) recovered full camera IMU from the user's native file and demonstrated private IMU-only level/opposite views, including the actual packed preview. Front/Back semantic identity is no longer a requirement. That advances the former IMU-format/axis blocker and allows basic auto-setup without waiting for perfect optics or adding face detection. It does not mean automatic alignment is already implemented in this renderer; see that report for lens-order differences, evidence and remaining seam/motion limitations.

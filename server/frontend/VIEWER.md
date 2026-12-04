# Field console

The **full console** remains an expert desktop control panel: prioritize information density and simultaneous video, map and sensor visibility. Use short functional labels, not onboarding explanations. Mobile defaults to a separate, deliberately small **quick remote**, not a compressed dashboard.

## Quick remote

On a narrow screen the same URL opens the remote: **Start / End session**, fresh SD status and remaining card time, and one **Message → Speak** field. Setup only asks for the tab-local rig key. The remote does not load maps, sensor plots, the archive or live media on startup. Unknown/stale health never claims verified recording; sending a command does not itself turn the status into “recording.” Speech sends remain unconfirmed and failed/offline sends keep the draft.

**Check video** opens a small, lazy-loaded viewer with the same view selector and adjustment tools as the full console. Closing it leaves the media room, including audio, without ending the SD session. Reopening reuses the viewer; pending loads/joins cannot reopen it after closure. Cached calibration retains its original age, rather than becoming fresh when the disclosure opens.

**Open full console** switches to the complete interface. `?view=remote` and `?view=console` explicitly select either interface and preserve `wsStream` and other URL options. Automatic selection happens once on load (narrow screens, including touch-phone landscape); resizing/rotation never replaces a running interface. No recording state or camera command is tied to switching interfaces.

The desktop wizard console uses LiveKit. Open **Setup**, enter the rig key and select **Connect**, or share `https://YOUR_HOST/?key=YOUR_RIG_KEY`. Query keys auto-connect in either interface and stay in the URL for normal copy-and-paste sharing. URL-encode keys containing reserved characters. The key is also saved in this tab's session storage; a URL key takes precedence. Anyone with the link has rig-control access, and query URLs can appear in browser history/server logs. `wsStream` selects the control/LiveKit stream (default `live/stream`). There is no legacy player, MediaMTX reader or offline ZIP importer.

## Independent controls

- **Start / End session** stays above the workspace and controls the phone's SD-backed camera session. The single **Join / Leave view** toggle controls only this browser: it reports joining/leaving/reconnecting, cancels a pending join, refuses to rejoin until SDK retirement finishes and never sends a camera command.
- The audio button is **Mute / Unmute**, a user preference that outlasts PTT ducking, reconnection and newly subscribed tracks. It becomes **Enable sound** only while the browser actually blocks playback, including a video-only autoplay refusal; a stale unlock cannot alter a replacement room. Incoming phone audio has separate SDK-attached audio elements; the one video decoder stays muted and supplies the GPU texture.
- **Lock mic** keeps the microphone published for normal two-way conversation: key release, button blur and a hidden tab no longer stop it. Unlocking, losing the phone participant, reconnecting, a decoder or media-device failure, leaving the viewer, page unload and disposal all stop it outright, and it never resumes by itself. A momentary hold still ducks incoming phone audio to limit feedback; a locked microphone deliberately leaves the phone audible and relies on the browser's echo cancellation, which still needs a real listening test.
- **Hold to talk** publishes only a LiveKit microphone track while held. Pointer/keyboard release, lost capture, blur, hiding, media failure, reconnect, leave and disposal synchronously disable/stop capture. Late permission/publication results are discarded and cleaned up. No camera or screen publication exists.
- One top row carries session state, vitals, relevant session actions and Setup. Connect disappears once connected; Start gives way to End during a session, while Resume live stays available after an interrupted upload. Recordings remains below the workspace. Live view, map, sensors and speech occupy the first screen; the page scrolls below that.
- **Saved** and **Recent** phrases are two vertical columns of full-width buttons that scroll internally and are keyboard focusable. Saved keeps collapsible sections from `#` header lines; every sent message becomes a reusable Recent button (30 unique, newest first).
- **TTS** sends text using the Speak button or Enter. Offline/failed sends retain the draft; “sent” is not proof of playback. Quick phrases remain browser-local, with import/edit under a disclosure. Recent messages are bounded to 30 unique entries.
- **Setup → Phone management** supports media volume, bounded diagnostics, confirmed reboot. Android enforces ownership/idle/device-owner eligibility; the dashboard does not force camera shutdown.
- Video, a large map, two full-width sensor strips, receipt ages, batteries, SD free space/profile and resolution/freshness are visible together. Region names are screen-reader headings, not repeated on screen. Unknown/stale states stay explicit. Live sensor values clear after five seconds without a new received sample; the map labels stale location after fifteen seconds.
- Both strips share one 20-second window anchored to the newest received sample, so unequal GPS and IMU rates cannot desynchronize them.
- **Setup → Camera → Camera & card maintenance** shows how many recordings are on the card, how many are archived here and how many are not. **Sync unarchived** copies them, **Delete archived** removes only masters with a verified receipt for this archive (plus their LRV proxies), and **Format** erases the whole card after a warning and confirmation; the phone verifies the serial supplied from fresh camera status. All three require a connected phone, a released session and a fresh, verified, idle camera; journal entries are dropped only after the camera stops listing the media.
- **Setup** holds control, camera, phone management, read-only lens evidence, units, phrase editing and viewer diagnostics (cumulative frames and audio bytes). **Recordings** and phrase history disclose the rest. Closing Recordings stops local playback/polling without revoking another tab's read session.

## Projection

`packed-viewer.js` projects one packed source with one decoder and one uploaded GPU texture. Live and saved previews share one **View** selector instead of five competing buttons. **Adjust view** holds Reset views, Swap and Sphere zoom; its **Manual alignment** disclosure holds numeric/rotation tools. Recording quality stays directly in Setup; power and card maintenance are collapsed separately. No projection or maintenance functionality was removed. Exactly five modes:

- **Raw:** the whole packed source, aspect-preserved and unchanged by mount/view adjustments.
- **Front:** rectilinear perspective, fixed 100° horizontal FoV; drag/arrows adjust its direction.
- **Back:** fixed 120° horizontal FoV, initially opposite Front; independently draggable. No person-specific pitch/crop.
- **Both:** those **same two adjusted views**, Front left and Back right. Each preset keeps a **4:3 viewport** alone and in Both, so neither horizontal nor vertical coverage changes with the browser layout. Padding contains the view instead of cropping/stretching it.
- **Sphere:** free viewer rotation/zoom (drag/arrows, wheel/+−, horizontal FoV 35–120°, initial 90°). Its personal look/FoV survives switching modes and never changes Front/Back. Home / Reset Sphere resets only that free view. Front/Back FoVs stay fixed; their independent pans are shared between single-view and Both. Dragging/arrows change only the look direction and keep auto-level active. Explicit manual alignment holds automation until **Reset views**. Home outside Sphere also restores auto/default views.

There is **no circular overview mode**; Raw already covers the full image. FoV/pane choices are reproducible framing defaults, **not evidence of optical calibration**. Until the SDK crop/distortion contract and mount are qualified, the displayed optics remain explicitly approximate/generic.

**Automatic level:** the qualified X5 normal panoramic preview supplies camera IMU, not phone gravity. After a quiet window, the phone estimates up and the viewer chooses opposite camera-relative directions. No face detector, semantic road/cabin classification, world-yaw lock or confirmation step. Labels are interchangeable. Nearly vertical lenses use a side-axis fallback with hysteresis; seams/parallax remain visible. This is setup alignment, not continuous stabilization.

An established alignment is held through motion/translation. A new tilt needs gyro evidence and another agreeing quiet window. A new publication attempt starts without the old alignment and can show video while level is still waiting for a quiet hold; looking around during that wait does not block the eventual correction. **Reset views** cannot create a missing estimate. Startup during sustained acceleration remains ambiguous; “auto” is an estimate, not a stationary-vehicle or calibrated-horizon certificate. See the [implementation and bench-check limits](../../docs/migration/auto-level-2026-09-21.md).

**Adjustments:** drag either pane or use arrows in Front/Back; Both uses its last pointer-selected pane. Sphere remains independently rotatable/zoomable. Pans and Swap preserve the current automatic/manual alignment mode; late automatic level updates preserve the chosen look directions. No-op drags do not change state. Only explicit mount edits (±90°/fine roll, numeric mount fields, Sphere → Use view as front, Zero manual alignment) freeze automatic alignment, without changing the camera or other viewers. **Reset views** resumes the latest available camera level and restores opposite default Front/Back directions. **Adjust view** retains Swap, with the mount tools under **Manual alignment**. All share one rigid `mount × look × ray` transform; Swap exchanges adjusted Front/Back directions without changing the shared mount, each pane's fixed FoV, or Sphere's look. Old tab-wide mount storage is no longer read or written. Source/control changes clear manual alignment; saved playback is isolated.

Camera-level reports travel in `device_state.cameraUp`, with exact video SID/publication anchor. Phone processing uses a bounded worker and reports at most once per second; silence, malformed packets and timestamp rollback do not masquerade as fresh level. Live requires an exact track and ≤2.5s original control-receipt age, independently of optics' 15s limit. Backend persists source-bound `camera_up` rows in the associated JSONL. Playback uses the existing bounded exact-session log loader, additionally checking track and publication anchor; seeks select an earlier sample no more than 2.5s old. Explicit missing/invalid reports clear auto level. This follows the approximate server-receive-time timeline, not frame-exact sensor/video synchronization. It never backfills an old recording from today's camera.

Canvas backing size cannot affect CSS layout. Saved stage is 16:9; live retains the dense desktop grid. Both draws two viewports of one texture, not another decoder/upload. Presets prefer their center's lens through the approximate overlap, then fall back outside its support; seams/parallax remain unstitched. No extra mode or person detector was added.

### Analysis overlay

Analyzers (WizBots) send `analysis` results over their wizard socket; the console draws them over every view
(Raw, Front, Back, Both, Sphere) with the current mount, look and FoV, from [`analysis-overlay.js`](analysis-overlay.js).
The phone stamps each frame with an ID in its top-left corner; the viewer reads it on the GPU from the texture it
already uploads (one 8×6 pass, 192 bytes read back) and draws each source's result for the displayed frame, or
up to 200 ms before it. A status line per source, bottom-left, says matched or not and how old. No extra render
loop: the overlay redraws with the projection. Format and rules: [docs/frame-stamp.md](../../docs/frame-stamp.md).

### SDK calibration and provenance

The source is **`device_state.calibration` from SDK preview callbacks**, not separately queried `camera_status.calibration.mediaOffset`. Android retains V1/V2/V3/V6 offsets, state/type, crop fields, stabilization offset and reported preview dimensions/FPS. These are bounded raw reports, not decoded-frame measurements. Oversized strings are omitted, never silently truncated into a different offset. It also reports the LiveKit video track SID.

Live adopts metadata only for that **exact subscribed phone video track**, with a fresh control report (15s receipt-age limit). Absent/malformed metadata, stale snapshots, replacement tracks and control/device disconnection clear prior optics. Camera-status queries have a separate validated schema and cannot overwrite preview optics. Full console → Setup → Viewer diagnostics labels both the last SDK preview report and the explicit camera query separately; the optics report in **Adjust view** says what the renderer actually uses.

Backend logs deduplicated `preview_calibration` changes, including absence, independently of optional Egress. The durable Egress journal and authenticated library detail/metadata expose `previewProjection` (version, exact video track ID, publication anchor, first calibration, changed flag). New tracks never inherit old optics. A changed/missing report or anchor disagreement on the same track permanently marks that file ambiguous. Playback uses only consistent, exact-track/anchor metadata from **its own record**, never the current live camera or newest log. Full changes remain in the associated JSONL; no frame-exact calibration timeline is claimed. Existing recordings are not backfilled.

**What is actually applied:** only the observed V1 circle shape for an explicitly identity crop with matching reference dimensions. Those normalized circles still use an approximate 200° equidistant lens model. Nonidentity/unknown crops and unsupported offsets explicitly show **Generic optics**. The observed X5 crop is per-lens; its origin/scaling and reported rotations/V3 distortion/stabilization semantics are not qualified, so they are preserved but not guessed. Optical metadata still does not supply orientation. The separate, qualified camera-IMU setup alignment above is now implemented; semantic forward detection and posture-enum rotation are not. See [qualification and SDK findings](../../docs/migration/projection-check-2026-09-20.md).

Rendering remains video-frame-driven (event-driven fallback), with no CPU projection/canvas copy/animation timer. Static/paused video does not loop. DPR is capped at 2, longest canvas dimension at 2560; visibility/disposal cancels callbacks and releases GPU resources.

Fresh decoded frames, audio track/byte counts and selected phone communication route are diagnostics, **not proof of physical capture routing or audible acceptance**. Validate listening on actual devices, mounting orientation and latency separately.

## Recordings

The library uses authenticated `/api/library` list/detail contracts. A same-origin Bearer POST to `/api/library/playback-session` grants a 30-minute HttpOnly, SameSite=Strict, read-only cookie scoped to `/api/library`. Native video Range reads/downloads use only returned same-origin URLs, no query tokens and no whole-file blob buffering. Key changes and disposal stop playback and serialize cookie revocation after in-flight exchanges. An expired cookie requires **Load recordings** again.

Finalized packed preview MP4s use the same projection module. LiveKit track-composite Egress re-encodes at the source packed dimensions (H264/AAC); it is not bitstream passthrough. Native SD `.insv` originals are **download-only**, never advertised as browser playable. Associated sensor logs and alignment metadata are downloadable. Camera clock units and frame-exact master alignment remain uncalibrated.

The saved-preview receive-time timeline uses Egress's explicit nanosecond start and the exactly associated session log's `server_timestamp`, not phone `video_ms` or native SD ticks. Speed, raw acceleration magnitude (including gravity), nearby TTS/events and plots follow seeking. Missing/stale samples are blank, with ages; the manual ±30 s shift is approximate, not clock calibration. Log parsing is streamed and capped at 16 MiB, 64 KiB per line, 100k lines, 80k rows, 20k retained samples and 2k events. Truncation/skipped rows are visible. Selection/disposal cancels the read.

Playback buttons check browser video **and audio** codec support. The pinned Egress produces H264/AAC MP4, which some Chromium builds cannot decode as HTML media even though live WebRTC H264 works. **Prepare compatible copy** explicitly requests a separate VP8/Opus WebM derivative through a Bearer+Origin POST; it never replaces/deletes the original or changes live capture. Queued/running status checks stop after two minutes; manual refresh/retry is available. Conversion limits are 2 GiB / one-hour source, not a six-hour qualification. No automatic conversion or automatic failed-job retry occurs.

## Checks

From `server/`: `bun test frontend-tests`, `bun run typecheck`, `bun run build`. Tests cover labeled synthetic lens geometry, render lifecycle/DPR/disposal, PTT permission/publication cancellation, credential/room epoch cancellation and secure library asset eligibility. Real microphone audibility, Egress and cellular hardware acceptance are separate gates. See [the UI audit](../../docs/migration/wizard-ui-audit.md) for the desktop simplification and its bounded browser checks. `wizard.css` is the console's only stylesheet. Quick-remote regression tests cover mode overrides, context-sensitive session actions, deferred viewer loading, close/key-change/disposal races and calibration receipt age. Local Chromium checks exercised the built remote at 320/390px and phone landscape plus the full desktop console, using synthetic control messages only; no physical recording, live-camera or mobile-browser hardware acceptance is implied.

## Connection status (v64)

`cameraUsb` reports physical presence; `cameraPhase` reports the SDK owner; `cameraAutoConnect`
reports operator intent. A detected camera can be deliberately paused or have a failed handshake.
These are no longer all labelled disconnected. Only fresh capture health qualifies Ready.
Connect/Disconnect are rendered from the same state and remain disabled for busy sessions or
unconfirmed cleanup. See the [connection reliability report](../../docs/migration/connection-reliability-2026-09-21.md).

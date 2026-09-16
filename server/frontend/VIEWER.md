# Field console

The dashboard defaults to LiveKit. Enter the rig key in Device → Use key; it is kept in this tab's session storage. `?mode=legacy` explicitly selects the old MediaMTX reader. `wsStream` selects the control/LiveKit stream (default `live/stream`); `stream` only selects a legacy video path.

## Independent controls

- **Start / End session** controls the phone's SD-backed camera session. **Join / Leave viewer** controls only this browser. Viewer errors never send camera stop/disconnect commands.
- **Listen / unlock audio** is a user-gesture autoplay unlock. Incoming phone audio has separate SDK-attached audio elements; the one video decoder stays muted and supplies the GPU texture.
- **Hold to talk** publishes only a LiveKit microphone track while held. Pointer/keyboard release, lost capture, blur, hiding, media failure, reconnect, leave and disposal synchronously disable/stop capture. Late permission/publication results are discarded and cleaned up. No camera or screen publication exists.
- Phone management supports media volume, bounded diagnostics, confirmed reboot and confirmed operator-staged release ID installation. Android enforces ownership/idle/device-owner eligibility; the dashboard does not force camera shutdown.

## Projection

`packed-viewer.js` uses one WebGL shader against the original side-by-side packed video. Raw preserves source aspect ratio. Front defaults to the **left packed lens**, rear to right; actual mounting direction must be verified. Sphere supports drag/arrows, wheel or +/− zoom and Home reset. Calibration exposes lens FOV, swap, mirror and common lens rotation.

This is an **approximate equidistant lens model**, not factory calibration/stitching. Seams, overlap and parallax remain. There is no CPU pixel projection, intermediate canvas texture copy, second video playback or animation timer. Upload/render is video-frame-driven (event-driven fallback); paused/static video does not run a render loop. DPR is capped at 2 and longest canvas dimension at 2560. Visibility/disposal cancels frame callbacks and releases GPU resources.

Fresh decoded frames, audio track/byte counts and selected phone communication route are diagnostics, **not proof of physical capture routing or audible acceptance**. Validate listening on actual devices, mounting orientation and latency separately.

## Recordings

The library uses authenticated `/api/library` list/detail contracts. A same-origin Bearer POST to `/api/library/playback-session` grants a 30-minute HttpOnly, SameSite=Strict, read-only cookie scoped to `/api/library`. Native video Range reads/downloads use only returned same-origin URLs, no query tokens and no whole-file blob buffering. Key changes and disposal stop playback and serialize cookie revocation after in-flight exchanges. An expired cookie requires Unlock / refresh.

Finalized packed preview MP4s use the same projection module. LiveKit track-composite Egress re-encodes at the source packed dimensions (H264/AAC); it is not bitstream passthrough. Native SD `.insv` originals are **download-only**, never advertised as browser playable. Associated sensor logs and alignment metadata are downloadable. Camera clock units and frame-exact master alignment remain uncalibrated.

The saved-preview receive-time timeline uses Egress's explicit nanosecond start and the exactly associated session log's `server_timestamp`, not phone `video_ms` or native SD ticks. Speed, raw acceleration magnitude (including gravity), nearby TTS/events and plots follow seeking. Missing/stale samples are blank, with ages; the manual ±30 s shift is approximate, not clock calibration. Log parsing is streamed and capped at 16 MiB, 64 KiB per line, 100k lines, 80k rows, 20k retained samples and 2k events. Truncation/skipped rows are visible. Selection/disposal cancels the read.

Playback buttons check browser video **and audio** codec support. The pinned Egress produces H264/AAC MP4, which some Chromium builds cannot decode as HTML media even though live WebRTC H264 works. **Prepare compatible copy** explicitly requests a separate VP8/Opus WebM derivative through a Bearer+Origin POST; it never replaces/deletes the original or changes live capture. Queued/running status checks stop after two minutes; manual refresh/retry is available. Conversion limits are 2 GiB / one-hour source, not a six-hour qualification. No automatic conversion or automatic failed-job retry occurs.

### Legacy recordings / offline ZIP

`/playback.html` retains the older map, sensor, speech and session timeline. Enter the tab's rig key and choose **Unlock / refresh online**. JSON uses Bearer-authenticated `/api/library/legacy/sessions` aliases, and native media Range reads/bundle downloads use the library-scoped read-only cookie. Video URLs are returned opaque routes; no `/recordings` static-path probing or query keys remain. The matched backend aliases must be deployed alongside this frontend. Unknown legacy segment timestamps are not invented; those segments are excluded from seek alignment and remain available in downloads. Online metadata is capped at 16 MiB and the list at 2,000 sessions, with visible limits.

Offline ZIP import needs no rig key. To avoid large in-memory recordings, import is explicitly limited to 128 MiB compressed, 256 MiB expanded (including reserved metadata), 64 MiB per video, 8 MiB per JSON entry, 256 videos and 512 ZIP entries. Actual decompressed entry output is bounded; local media object URLs are revoked on replacement/leave. Larger/ZIP64/multidisk archives require native tools. Online video and bundles are never fetched into whole-file blobs.

## Checks

From `server/`: `bun test frontend-tests`, `bun run typecheck`, `bun run build`. Tests cover labeled synthetic lens geometry, render lifecycle/DPR/disposal, PTT permission/publication cancellation, credential/room epoch cancellation and secure library asset eligibility. Real microphone audibility, Egress and cellular hardware acceptance are separate gates.

# Field console

This is an **expert desktop control panel**: prioritize information density and simultaneous video, map and sensor visibility. Use short functional labels, not onboarding explanations. Do not hide operational telemetry behind disclosures or optimize the wizard for mobile.

The desktop wizard console uses LiveKit. Open **Setup**, enter the rig key and select **Connect**; the key stays in this tab's session storage. `wsStream` selects the control/LiveKit stream (default `live/stream`). There is no legacy player, MediaMTX reader or offline ZIP importer.

## Independent controls

- **Start / End session** stays above the workspace and controls the phone's SD-backed camera session. The single **Join / Leave view** toggle controls only this browser: it reports joining/leaving/reconnecting, cancels a pending join, refuses to rejoin until SDK retirement finishes and never sends a camera command.
- The audio button is **Mute / Unmute**, a user preference that outlasts PTT ducking, reconnection and newly subscribed tracks. It becomes **Enable sound** only while the browser actually blocks playback, including a video-only autoplay refusal; a stale unlock cannot alter a replacement room. Incoming phone audio has separate SDK-attached audio elements; the one video decoder stays muted and supplies the GPU texture.
- **Lock mic** keeps the microphone published for normal two-way conversation: key release, button blur and a hidden tab no longer stop it. Unlocking, losing the phone participant, reconnecting, a decoder or media-device failure, leaving the viewer, page unload and disposal all stop it outright, and it never resumes by itself. A momentary hold still ducks incoming phone audio to limit feedback; a locked microphone deliberately leaves the phone audible and relies on the browser's echo cancellation, which still needs a real listening test.
- **Hold to talk** publishes only a LiveKit microphone track while held. Pointer/keyboard release, lost capture, blur, hiding, media failure, reconnect, leave and disposal synchronously disable/stop capture. Late permission/publication results are discarded and cleaned up. No camera or screen publication exists.
- One top row carries session state, vitals, session actions, Setup and Recordings. Live view, map, sensors and speech occupy the first screen; the page scrolls below that.
- **Saved** and **Recent** phrases are two vertical columns of full-width buttons that scroll internally and are keyboard focusable. Saved keeps collapsible sections from `#` header lines; every sent message becomes a reusable Recent button (30 unique, newest first).
- **TTS** sends text using the Speak button or Enter. Offline/failed sends retain the draft; “sent” is not proof of playback. Quick phrases remain browser-local, with import/edit under a disclosure. Recent messages are bounded to 30 unique entries.
- **Setup → Phone management** supports media volume, bounded diagnostics, confirmed reboot and confirmed operator-staged release ID installation. Android enforces ownership/idle/device-owner eligibility; the dashboard does not force camera shutdown.
- Video, a large map, two full-width sensor strips, receipt ages, batteries, SD free space/profile and resolution/freshness are visible together. Region names are screen-reader headings, not repeated on screen. Unknown/stale states stay explicit. Live sensor values clear after five seconds without a new received sample; the map labels stale location after fifteen seconds.
- Both strips share one 20-second window anchored to the newest received sample, so unequal GPS and IMU rates cannot desynchronize them.
- **Setup → Camera → Card** shows how many recordings are on the card, how many are archived here and how many are not. **Sync unarchived** copies them, **Delete archived** removes only masters with a verified receipt for this archive (plus their LRV proxies), and **Format** erases the whole card after the operator retypes the camera serial. All three require a connected phone, a released session and a fresh, verified, idle camera; journal entries are dropped only after the camera stops listing the media.
- **Setup** holds control, camera, phone management, lens calibration, units, phrase editing and viewer diagnostics (cumulative frames and audio bytes). **Recordings** and phrase history disclose the rest. Closing Recordings stops local playback/polling without revoking another tab's read session.

## Projection

`packed-viewer.js` uses one WebGL shader against the original side-by-side packed video. Raw preserves source aspect ratio. Front defaults to the **left packed lens**, rear to right; actual mounting direction must be verified. Sphere supports drag/arrows, wheel or +/− zoom and Home reset; the live view therefore omits zoom buttons, while the saved player keeps its own zoom and calibration controls. **Setup → Lens calibration** exposes lens FOV, swap, mirror and common lens rotation.

This is an **approximate equidistant lens model**, not factory calibration/stitching. Seams, overlap and parallax remain. There is no CPU pixel projection, intermediate canvas texture copy, second video playback or animation timer. Upload/render is video-frame-driven (event-driven fallback); paused/static video does not run a render loop. DPR is capped at 2 and longest canvas dimension at 2560. Visibility/disposal cancels frame callbacks and releases GPU resources.

Fresh decoded frames, audio track/byte counts and selected phone communication route are diagnostics, **not proof of physical capture routing or audible acceptance**. Validate listening on actual devices, mounting orientation and latency separately.

## Recordings

The library uses authenticated `/api/library` list/detail contracts. A same-origin Bearer POST to `/api/library/playback-session` grants a 30-minute HttpOnly, SameSite=Strict, read-only cookie scoped to `/api/library`. Native video Range reads/downloads use only returned same-origin URLs, no query tokens and no whole-file blob buffering. Key changes and disposal stop playback and serialize cookie revocation after in-flight exchanges. An expired cookie requires **Load recordings** again.

Finalized packed preview MP4s use the same projection module. LiveKit track-composite Egress re-encodes at the source packed dimensions (H264/AAC); it is not bitstream passthrough. Native SD `.insv` originals are **download-only**, never advertised as browser playable. Associated sensor logs and alignment metadata are downloadable. Camera clock units and frame-exact master alignment remain uncalibrated.

The saved-preview receive-time timeline uses Egress's explicit nanosecond start and the exactly associated session log's `server_timestamp`, not phone `video_ms` or native SD ticks. Speed, raw acceleration magnitude (including gravity), nearby TTS/events and plots follow seeking. Missing/stale samples are blank, with ages; the manual ±30 s shift is approximate, not clock calibration. Log parsing is streamed and capped at 16 MiB, 64 KiB per line, 100k lines, 80k rows, 20k retained samples and 2k events. Truncation/skipped rows are visible. Selection/disposal cancels the read.

Playback buttons check browser video **and audio** codec support. The pinned Egress produces H264/AAC MP4, which some Chromium builds cannot decode as HTML media even though live WebRTC H264 works. **Prepare compatible copy** explicitly requests a separate VP8/Opus WebM derivative through a Bearer+Origin POST; it never replaces/deletes the original or changes live capture. Queued/running status checks stop after two minutes; manual refresh/retry is available. Conversion limits are 2 GiB / one-hour source, not a six-hour qualification. No automatic conversion or automatic failed-job retry occurs.

## Checks

From `server/`: `bun test frontend-tests`, `bun run typecheck`, `bun run build`. Tests cover labeled synthetic lens geometry, render lifecycle/DPR/disposal, PTT permission/publication cancellation, credential/room epoch cancellation and secure library asset eligibility. Real microphone audibility, Egress and cellular hardware acceptance are separate gates. See [the UI audit](../../docs/migration/wizard-ui-audit.md) for the desktop simplification and its bounded browser checks. `wizard.css` is the console's only stylesheet.

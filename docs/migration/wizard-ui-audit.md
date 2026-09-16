# Wizard UI audit and simplification

## Scope

Impeccable 4.3.1 audit → distill pass on the existing operator console, not a new brand or application. Goal: watch the rig and communicate, with explicit safe session control. Keep the existing warm neutral / dark viewfinder identity and single video decoder. No hardware commands, deployment, or recording acceptance are part of this UI work.

Baseline: Chromium, 1440×900 and emulated 390×844, with a synthetic disconnected control channel. Source: `server/frontend/{index.html,main.js,style.css,camera-panel.js,live-viewer.js,sensors.js}`. Screenshots and fixtures are private, outside the repository. Scores are a scoped engineering assessment, not WCAG certification or physical-device testing.

## Baseline verdict: inconsistent hierarchy

Real domain safeguards are present, but session actions sit inside a device disclosure while technical diagnostics compete with video. Speech is below the main working area. CSS includes several generations of conflicting layout rules and obsolete microphone styling.

| Dimension | Score / 4 | Evidence |
|---|---:|---|
| Accessibility | 2 | Speech has only a placeholder; no main landmark or page heading; usable keyboard PTT and projection already exist. |
| Performance | 2 | One video decoder is good; sensor SVGs are rebuilt at 10 Hz, including when hidden; map/media bundles remain large. |
| Responsive design | 2 | No horizontal overflow at 390 px, but speech begins at y=1610; primary controls measure roughly 32–36 px high. |
| Theming | 2 | Tokens coexist with hardcoded overrides and dead rules; no theme switch is promised. |
| Implementation integrity | 2 | Independent viewer/session lifetimes are sound; failed speech sends still clear the draft and enter history. |
| **Total** | **10 / 20** | **Significant work needed** |

## Findings, highest impact first

1. **P1 — Speech can appear sent when it was not.** `main.js` ignores the command send result, clears input and adds history even without control connectivity. Preserve the draft, gate sends on phone connection, and distinguish “sent” from “heard.” **Harden / clarify.**
2. **P1 — Core actions are offstage.** `index.html` nests Start/End in Device while speech starts below the video/diagnostics block (1610 px down on the tested mobile viewport). Put safe session actions above the working area; speech beside video on desktop and immediately below it on mobile. **Distill / layout.**
3. **P1 — Speech is mislabeled and lacks an explicit submit action.** “Chat” suggests messaging; Enter is the only affordance. Add a persistent label, a Speak button, keyboard submit and clear phone-output feedback. Relevant: WCAG 3.3.2. **Clarify / harden.**
4. **P2 — Black preview gives no next step.** Viewer status is small text above an empty stage. Explain missing key, waiting phone, disconnected viewer and stale video in place. Never imply missing video means SD stopped. **Onboard / clarify.**
5. **P2 — Setup and diagnostics dominate routine operation.** Rig key, SD health details, calibration prose, management, phrase editing and archive all compete with operation. Disclose these on demand; keep SD state and errors visible. **Distill.**
6. **P2 — Small targets and dense type (original touch-oriented assessment).** Many baseline buttons were 32–36 px high. The user subsequently clarified that this is an expert desktop tool, not a mobile wizard: the delivered 30 px controls are intentional. Do not increase spacing merely to meet a touch target; retain keyboard focus, meaningful labels and contrast. **Typeset**, within the desktop brief.
7. **P2 — Styling drift.** `style.css` retains unused `#micButton` animation and multiple opposing 50vh/grid/flex rules. Consolidate the actual layout instead of adding another override layer. **Distill.**
8. **P2 — Sensor redraws continue without visible work.** `sensors.js` repeatedly constructs SVGs; suspended input leaves old numeric values looking current. Skip hidden plots and label stale readings. **Optimize / harden.**
9. **P2 — Default map implies a location before GPS arrives.** `main.js` centers a specific city without a fix. Add an explicit waiting state and stale-location label; preserve map attribution. **Clarify.**

No P0 blocker established. Three P1 and six P2 findings. Avoid spending the pass on cosmetic P3 changes.

## Preserve

- SD before live; explicit End; leaving a viewer never stops the camera.
- Ownership/freshness gates, authenticated control, independent camera/media status.
- PTT release on blur, hide, pointer cancellation and room loss; no microphone auto-start.
- Raw/front/rear/sphere from one decoded track; approximate-projection caveat.
- Android-owned quality and Wi-Fi archive sync; guarded maintenance.
- Existing recordings, compatibility copies and saved telemetry.

## Implementation direction

**Accepted brief: expert desktop control panel, information-dense and complete.** Video, map and sensor plots must be visible simultaneously. Use compact controls, short functional labels and operational data rather than explanatory/onboarding text. The first simplification overcorrected by hiding telemetry; the user rejected that direction. Telemetry must not return to a collapsed drawer.

Keep End directly accessible and preserve separate session/viewer lifetimes. Setup, maintenance, lens adjustment, phrase editing/history and archive work may remain disclosed.

**Accepted control cleanup.** Lens calibration (FOV, rotation, mirror, swap), the unit choice, phrase import/editing and cumulative frame/byte counters are setup-time or diagnostic, so they moved into Setup. Main-view zoom buttons were redundant with wheel and keyboard zoom. Join/Rejoin plus Leave became one viewer toggle that stays independent of Start/End. Audio offers real mute/unmute and only shows an unlock action when the browser actually blocks playback. Raw/Front/Rear/Sphere are viewing controls and stay. Region labels such as “Video”, “Map” and “TTS” are visually apparent, so they remain only as screen-reader headings.

**Layout.** Maps need area and time series need width: video and a large map share the top row, with two thin full-width sensor strips on a shared time axis below, then speech and phrases.

**Scrolling and phrases.** Forcing everything into one viewport made phrases unusable as a thin horizontal strip. Phrases return to the earlier shape: two vertical columns of full-width buttons with collapsible `#` sections, each scrolling internally, and each sent message becoming a reusable button. The page may scroll for the rest. The top strip merges branding, session state, vitals and navigation into one row so the live view, map, sensors and speech still occupy the first screen.

The map and projection canvas consume wheel events, so the first screen never depends on scrolling over them; the phrase columns and the page scroll independently.

The user excluded wizard mobile work. Baseline mobile evidence is retained for history only; final acceptance and further work focus on desktop.

## Delivered

- One compact session bar shows SD state, ownership/readiness, phone/camera batteries, SD free space and recording profile.
- Video, a large map, both sensor strips, receipt ages, resolution/freshness, PTT, TTS and phrase buttons are visible together. Removed tutorial copy and redundant region headings.
- Saved and recent phrases are two scrollable columns under speech: saved keeps collapsible sections from `#` headers, recent turns every sent message into a button. Columns are keyboard focusable and capped at roughly half the viewport; only phrase editing lives in Setup.
- Session state, vitals, session actions, Setup and Recordings share one top row instead of two stacked bars.
- Visible viewer controls reduce to one toggle, four projection modes and one audio button. Mute is a user preference that survives PTT ducking, reconnection and newly subscribed tracks; unlock appears only while playback is actually blocked, including video-only autoplay refusal.
- The viewer toggle reports joining, leaving and reconnecting phases, cancels a pending join and refuses to rejoin until SDK retirement completes. It never sends a camera command.
- Sensor strips share one time window anchored to the newest received sample, so a slow GPS stream cannot desynchronize them.
- Setup holds control, camera, maintenance, lens calibration, units, phrase editing and viewer diagnostics. No camera or archive feature was removed.
- Speak / Enter uses the same guarded send path. Disconnected/failed sends preserve the draft; successful sends explicitly do not promise audible playback. Recent messages are bounded; phrase storage failures are explained.
- Empty/stale video uses concise status labels independently of SD capture. Closing the recordings drawer stops its local player and bounded polling, not the live camera session or another tab's read authorization.
- `wizard.css` is the console's only stylesheet.
- Hidden sensor plots are not rebuilt; unchanged plots are reused. Stale numeric readings clear. The map does not imply a specific starting city and retains attribution.

## Verification

- **144 Bun tests passed**, 18 files / 13,972 expectations; typecheck and production build passed. The existing large-JavaScript-chunk warning remains. New tests cover mute persistence, PTT ducking, blocked-playback unlock, stale unlock completion against a replacement room, viewer-toggle cancellation/retirement, projection control variants, shared sensor windows and control placement.
- Chromium desktop inspections at **1440×900** and **1280×800**, with no horizontal overflow. Video stage 378 / 278 px, map 470 / 370 px, and the phrase columns begin around y=625 so both are partly visible before scrolling. With 40 saved phrases the saved column caps at 468 px and scrolls internally rather than stretching the page.
- Verified collapsible sections (two sections, collapsing hides their buttons), per-message recent buttons, vertical column direction and internal overflow.
- Visible buttons in the live state are Setup, Resume live, End session, Leave view, four projection modes, Mute, Hold to talk, Speak and the saved phrases.
- Synthetic GPS/IMU data rendered both real Plot SVGs. Fixed the first-fix map zoom being cancelled by follow updates; charts expose meaningful accessible image names rather than prohibited labels on generic SVG groups.
- Browser exercised offline draft preservation, ready/active/stale SD states, explicit End, saved quick phrases, separate viewer leave, all four GPU projection modes, relocated lens calibration, and keyboard PTT plus blur release.
- Browser media used a clearly labeled **synthetic canvas stream and injected room/microphone stubs**. Commands were captured by an intercepted control socket, not sent to the rig. Leaving the viewer emitted no session command and retained the simulated SD-recording state. No hardware session, deployment or audible-audio acceptance occurred.
- axe-core 4.10.3 reported **zero detected violations** in the idle and expanded desktop states for the selected WCAG A/AA and best-practice rules. Contrast had an incomplete/manual-review result, so this is not WCAG certification. Manual token contrast checks were 5.46:1 or higher for normal text, placeholders, selected controls and error copy. Dynamic camera imagery is not covered by those token checks.
- No application errors or unhandled promise rejections were observed during the final synthetic desktop run. Actual saved-recording playback was not requalified by this UI pass; existing playback/compatibility tests passed.
- The Impeccable detector ran on the finished console. Reported cramped sensor-strip padding, undersized axis text and a flat type ramp were fixed. Remaining: a `cream-palette` warning for the deliberately preserved `#f0ecdf` surface, and an advisory about em dashes that are the placeholder for missing values. No hooks were installed.

**Legacy removal (2026-09-17).** At the operator's request the console dropped the duplicate header Recordings link, the legacy/ZIP import link and the `?mode=legacy` MediaMTX branch, and the repository dropped every legacy playback and segment surface (see [acceptance](acceptance.md)). Phrases returned to two scrollable columns with Recent first and no count.

Remaining follow-on, only if wanted: `/impeccable optimize` for map/media bundle splitting, then `/impeccable polish` after real desktop operator feedback. Full assistive-technology and physical-device testing remain separate.

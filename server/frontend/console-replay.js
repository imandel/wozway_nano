// Console replay: plays a recorded preview right inside the main wizard console (360° viewer,
// saved hand skeletons + Decisions HUD + event toasts, GPS map, speed/accel plots, recent speech).
import { createPackedViewer, bindProjectionControls, projectionControls } from './packed-viewer.js';
import { createAnalysisOverlay, normalizeAnalysis, MATCH_WINDOW_MS, HUD_MAX_AGE_MS, EVENT_SHOW_MS } from './analysis-overlay.js';
import { savedPreviewCalibration } from './preview-calibration.js';
import { normalizeCameraUp } from './camera-up.js';
import { stampDelta } from './frame-stamp.js';
import { egressStartMs, timelineSession, playheadServerMs, TIMELINE_LIMITS } from './timeline.js';

const MAX_ANALYSIS_BYTES = 32 * 1024 * 1024, MAX_ANALYSIS_LINES = 150_000, UNSTAMPED_SHAPE_MS = 600;
const finite = v => typeof v === 'number' && Number.isFinite(v);
const epochMs = v => finite(v) && v >= 946684800000 && v < 4102444800000;

/** Latest index i with list[i].at <= target, or -1. */
export function lastIndexAtOrBefore(list, target) {
    let lo = 0, hi = list.length - 1, found = -1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (list[mid].at <= target) { found = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return found;
}

/** Parse `_events.jsonl` into replay series for GPS map, speed/accel plots, camera-up and speech. */
export function parseReplayEvents(text) {
    const gps = [], accel = [], cameraUp = [], speech = [];
    const lines = String(text ?? '').slice(0, TIMELINE_LIMITS.maxBytes).split(/\r?\n/);
    for (let i = 0; i < lines.length && i < TIMELINE_LIMITS.maxLines; i++) {
        const line = lines[i];
        if (!line || line.length > TIMELINE_LIMITS.maxLineBytes) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        const at = row?.server_timestamp;
        if (!epochMs(at)) continue;
        if (row.type === 'sensor' && row.data) {
            const loc = row.data.location;
            if (loc && finite(loc.lat) && finite(loc.lng) && Math.abs(loc.lat) <= 90 && Math.abs(loc.lng) <= 180 && gps.length < TIMELINE_LIMITS.maxSamples) {
                gps.push({ at, lng: loc.lng, lat: loc.lat, speed: finite(loc.speed) ? loc.speed : null, accuracy: finite(loc.accuracy) ? loc.accuracy : null });
            }
            const a = row.data.imu?.accel;
            if (Array.isArray(a) && a.length === 3 && a.every(finite) && accel.length < TIMELINE_LIMITS.maxSamples) {
                accel.push({ at, x: a[0], y: a[1], z: a[2] });
            }
        } else if (row.type === 'camera_up') {
            cameraUp.push({ at, value: normalizeCameraUp(row.camera_up) });
        } else if (row.type === 'speech_event' && typeof row.text === 'string' && row.text.trim()) {
            if (row.event === 'started' || row.event === 'done') speech.push({ at, event: row.event, text: row.text.trim() });
        }
    }
    for (const s of [gps, accel, cameraUp, speech]) s.sort((a, b) => a.at - b.at);
    return { gps, accel, cameraUp, speech };
}

/** Parse `_analysis.jsonl` into per-source frame, HUD and event series ready for replay selection. */
export function parseReplayAnalysis(text) {
    const sources = new Map();
    const lines = String(text ?? '').slice(0, MAX_ANALYSIS_BYTES).split(/\r?\n/);
    for (let i = 0; i < lines.length && i < MAX_ANALYSIS_LINES; i++) {
        const line = lines[i];
        if (!line || line.length > 64 * 1024) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        const at = epochMs(row?.server_timestamp) ? row.server_timestamp : (epochMs(row?.at) ? row.at : null);
        if (at === null) continue;
        const entry = normalizeAnalysis(row, at);
        if (!entry) continue;
        entry.at = at;
        let s = sources.get(entry.source);
        if (!s) { s = { frames: [], hud: [], events: [] }; sources.set(entry.source, s); }
        if (entry.kind === 'event') s.events.push(entry);
        else {
            if (entry.shapes.length) s.frames.push(entry);
            if (entry.answers?.length) s.hud.push(entry);
        }
    }
    for (const s of sources.values()) {
        s.frames.sort((a, b) => a.at - b.at);
        s.hud.sort((a, b) => a.at - b.at);
        s.events.sort((a, b) => a.at - b.at);
    }
    return sources;
}

/**
 * Pick the exact analysis entries active at `(playheadMs, displayedStamp)` for every source.
 * Spatial shapes prefer exact frame-stamp matching (within MATCH_WINDOW_MS); HUD answers and
 * unstamped shapes match by server timestamp; events stay visible for EVENT_SHOW_MS.
 */
export function selectReplayAnalysis(sources, playheadMs, displayedStamp) {
    if (!sources || sources.size === 0) return [];
    const out = [];
    for (const s of sources.values()) {
        // 1. Spatial shapes (hand skeletons, boxes, etc.)
        let frameEntry = null;
        if (s.frames.length) {
            if (displayedStamp != null) {
                // Search locally around playheadMs first when available, else scan the whole list.
                const center = playheadMs != null ? Math.max(0, lastIndexAtOrBefore(s.frames, playheadMs + 5000)) : s.frames.length - 1;
                const lo = playheadMs != null ? Math.max(0, lastIndexAtOrBefore(s.frames, playheadMs - 15000)) : 0;
                let best = null, bestDelta = Infinity;
                for (let i = center; i >= lo; i--) {
                    const e = s.frames[i];
                    if (e.frame == null) continue;
                    const d = stampDelta(e.frame, displayedStamp);
                    if (d <= MATCH_WINDOW_MS && d < bestDelta) { best = e; bestDelta = d; if (d === 0) break; }
                }
                frameEntry = best;
            }
            if (!frameEntry && displayedStamp == null && playheadMs != null) {
                const idx = lastIndexAtOrBefore(s.frames, playheadMs);
                if (idx >= 0 && playheadMs - s.frames[idx].at <= UNSTAMPED_SHAPE_MS) frameEntry = s.frames[idx];
            }
            if (frameEntry) out.push(frameEntry);
        }
        // 2. Structured Decisions HUD (kept up to HUD_MAX_AGE_MS regardless of the 200 ms spatial window)
        if (s.hud.length && playheadMs != null) {
            const idx = lastIndexAtOrBefore(s.hud, playheadMs);
            if (idx >= 0 && playheadMs - s.hud[idx].at <= HUD_MAX_AGE_MS) {
                const h = s.hud[idx];
                if (h !== frameEntry) out.push(h);
            }
        }
        // 3. Event toasts (active for EVENT_SHOW_MS after their timestamp)
        if (s.events.length && playheadMs != null) {
            const idx = lastIndexAtOrBefore(s.events, playheadMs);
            for (let i = idx; i >= 0 && playheadMs - s.events[i].at <= EVENT_SHOW_MS; i--) out.push(s.events[i]);
        }
    }
    return out;
}

/** Trailing sensor/GPS/speech/cameraUp slice for any playhead time (supports instant scrubbing). */
export function replaySliceAt(events, playheadMs, windowMs = 20_000) {
    if (!events || playheadMs == null) return { gpsTrail: [], speedWindow: [], accelWindow: [], cameraUp: null, speech: [] };
    const gi = lastIndexAtOrBefore(events.gps, playheadMs);
    const gpsTrail = gi >= 0 ? events.gps.slice(0, gi + 1) : [];
    const speedStart = Math.max(0, lastIndexAtOrBefore(events.gps, playheadMs - windowMs));
    const speedWindow = gi >= 0 ? events.gps.slice(speedStart, gi + 1).filter(p => p.at >= playheadMs - windowMs) : [];
    const ai = lastIndexAtOrBefore(events.accel, playheadMs);
    const accelStart = Math.max(0, lastIndexAtOrBefore(events.accel, playheadMs - windowMs));
    const accelWindow = ai >= 0 ? events.accel.slice(accelStart, ai + 1).filter(p => p.at >= playheadMs - windowMs) : [];
    const ci = lastIndexAtOrBefore(events.cameraUp, playheadMs);
    const cameraUp = ci >= 0 ? events.cameraUp[ci].value : null;
    const si = lastIndexAtOrBefore(events.speech, playheadMs);
    const seen = new Set(), speech = [];
    for (let i = 0; i <= si; i++) {
        const s = events.speech[i];
        const key = `${Math.round(s.at / 5000)}:${s.text}`;
        if (!seen.has(key)) { seen.add(key); speech.push(s); }
    }
    return { gpsTrail, speedWindow, accelWindow, cameraUp, speech };
}

const fmtTime = sec => {
    if (!Number.isFinite(sec) || sec < 0) return '0:00';
    const s = Math.floor(sec);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/**
 * Mount a full-console replay of `record` + `file` directly inside `#live-panel`.
 * Coordinates the 360° viewer, analysis overlay (hands + Decisions HUD + toasts), and callbacks for
 * the console's map, sensor charts and recent speech list.
 */
export function createConsoleReplay({
    video, canvas, projectionRoot, barHost, record, file, key, resolveURL,
    onCameraUp = () => {}, onGps = () => {}, onSensors = () => {}, onSpeech = () => {}, onStatus = () => {}, onExit = () => {},
}) {
    const ac = new AbortController(), on = (t, ev, fn) => t.addEventListener(ev, fn, { signal: ac.signal });
    let disposed = false, clock = 0, displayedStamp = null, lastOverlaySig = '', lastVideoSec = -1;
    let events = null, analysis = null, startMs = egressStartMs(record.startedAt);
    let lastGpsCount = -1, lastAccelIdx = -1, lastSpeechCount = -1, lastUp = undefined;

    // Compact replay bar placed at the top of #live-panel.
    const bar = document.createElement('div');
    bar.className = 'replay-bar';
    const playBtn = document.createElement('button'); playBtn.className = 'primary'; playBtn.textContent = 'Play';
    const muteBtn = document.createElement('button'); muteBtn.textContent = 'Mute';
    const seek = document.createElement('input'); seek.type = 'range'; seek.min = '0'; seek.max = '0'; seek.step = '0.05'; seek.value = '0'; seek.disabled = true; seek.setAttribute('aria-label', 'Replay position');
    const timeOut = document.createElement('output'); timeOut.className = 'replay-time'; timeOut.textContent = '0:00';
    const note = document.createElement('span'); note.className = 'replay-note'; note.textContent = 'Loading logs…';
    const exitBtn = document.createElement('button'); exitBtn.textContent = 'Exit replay';
    bar.append(playBtn, muteBtn, seek, timeOut, note, exitBtn);
    barHost.prepend(bar);

    const innerOverlay = createAnalysisOverlay({ canvas, now: () => clock });
    const overlay = {
        wantsStamp: () => true,
        frame(stamp) {
            displayedStamp = stamp ?? null;
            innerOverlay.frame(stamp);
            syncAnalysis();
        },
        draw(projector) { innerOverlay.draw(projector); },
        diagnostics: () => innerOverlay.diagnostics(),
        clear() { innerOverlay.clear(); },
        dispose() { innerOverlay.dispose(); },
    };

    const viewer = createPackedViewer(video, canvas, {
        overlay, mountHeading: false,
        onFrame: () => syncTelemetry(false),
        onError: msg => onStatus(msg, true),
    });
    viewer.applyPreviewCalibration(record.kind === 'offline-preview' ? null : savedPreviewCalibration(record));
    projectionRoot.innerHTML = projectionControls();
    const unbindProjection = bindProjectionControls(projectionRoot, viewer);
    viewer.setMode(file.projection === 'dual-fisheye' ? 'both' : 'raw');

    function currentPlayheadMs() {
        return startMs != null ? playheadServerMs(video.currentTime || 0, startMs, 0) : null;
    }

    function syncAnalysis() {
        if (disposed || !analysis) return;
        const ms = currentPlayheadMs();
        const picked = selectReplayAnalysis(analysis, ms, displayedStamp);
        const sig = `${displayedStamp ?? 'n'}|` + picked.map(e => `${e.source}:${e.kind}:${e.at}:${e.frame ?? ''}`).join(',');
        if (sig === lastOverlaySig) return;
        lastOverlaySig = sig;
        clock += 1000;
        innerOverlay.setSnapshot(picked);
    }

    function syncTelemetry(isSeek) {
        if (disposed) return;
        const sec = video.currentTime || 0;
        const jumped = isSeek || sec < lastVideoSec || sec - lastVideoSec > 1.5;
        lastVideoSec = sec;
        const ms = currentPlayheadMs();
        syncAnalysis();
        if (!events || ms == null) return;
        const slice = replaySliceAt(events, ms);
        if (slice.cameraUp !== lastUp) {
            lastUp = slice.cameraUp;
            viewer.applyCameraUp(slice.cameraUp);
            onCameraUp(slice.cameraUp);
        }
        if (jumped || slice.gpsTrail.length !== lastGpsCount) {
            lastGpsCount = slice.gpsTrail.length;
            onGps(slice.gpsTrail, jumped);
        }
        const ai = lastIndexAtOrBefore(events.accel, ms);
        if (jumped || ai !== lastAccelIdx) {
            lastAccelIdx = ai;
            onSensors(slice.speedWindow, slice.accelWindow, jumped);
        }
        if (jumped || slice.speech.length !== lastSpeechCount) {
            lastSpeechCount = slice.speech.length;
            onSpeech(slice.speech);
        }
    }

    // Load session event + analysis logs in parallel without blocking video start.
    const session = timelineSession(record);
    if (!session) {
        note.textContent = record.kind === 'offline-preview' ? 'Video only' : 'No linked session log';
    } else {
        const headers = key ? { Authorization: `Bearer ${key}` } : {};
        const fetchText = url => fetch(resolveURL(url), { headers, signal: ac.signal, credentials: 'same-origin', cache: 'no-store' })
            .then(r => r.ok ? r.text() : null).catch(() => null);
        Promise.all([fetchText(session.logUrl), session.analysisUrl ? fetchText(session.analysisUrl) : Promise.resolve(null)])
            .then(([evText, anText]) => {
                if (disposed) return;
                if (evText) events = parseReplayEvents(evText);
                if (anText) analysis = parseReplayAnalysis(anText);
                const bits = [];
                if (events?.gps.length) bits.push('GPS');
                if (events?.accel.length) bits.push('IMU');
                if (analysis?.size) bits.push([...analysis.keys()].join(', '));
                note.textContent = bits.length ? bits.join(' · ') : 'No telemetry';
                lastOverlaySig = '';
                syncTelemetry(true);
            });
    }

    video.muted = false;
    video.src = resolveURL(file.url);
    on(playBtn, 'click', async () => {
        if (!video.paused) video.pause();
        else try { await video.play(); } catch { video.muted = true; muteBtn.textContent = 'Unmute'; await video.play().catch(() => {}); }
    });
    on(muteBtn, 'click', () => { video.muted = !video.muted; muteBtn.textContent = video.muted ? 'Unmute' : 'Mute'; });
    on(exitBtn, 'click', () => onExit());
    const updateDuration = () => {
        if (Number.isFinite(video.duration)) { seek.max = String(video.duration); seek.disabled = false; }
        timeOut.textContent = `${fmtTime(video.currentTime)} / ${fmtTime(video.duration)}`;
    };
    on(video, 'loadedmetadata', updateDuration);
    on(video, 'durationchange', updateDuration);
    on(video, 'play', () => { playBtn.textContent = 'Pause'; onStatus('Replaying', false); });
    on(video, 'pause', () => { playBtn.textContent = 'Play'; onStatus('Paused', false); });
    on(video, 'timeupdate', () => {
        if (document.activeElement !== seek) seek.value = String(video.currentTime || 0);
        timeOut.textContent = `${fmtTime(video.currentTime)} / ${fmtTime(video.duration)}`;
        syncTelemetry(false);
    });
    on(video, 'seeked', () => { lastOverlaySig = ''; syncTelemetry(true); });
    on(seek, 'input', () => {
        const s = Number(seek.value);
        if (Number.isFinite(s)) video.currentTime = s;
    });
    onStatus('Replay ready', false);
    void video.play().catch(() => { /* autoplay may require clicking Play */ });

    return {
        dispose() {
            disposed = true; ac.abort();
            unbindProjection(); viewer.dispose(); overlay.dispose();
            video.pause(); video.removeAttribute('src'); video.load();
            bar.remove();
        },
    };
}

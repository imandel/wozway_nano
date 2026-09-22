import { normalizeCameraUp } from './camera-up.js';
import { validTrackId } from './preview-calibration.js';

// Saved preview telemetry is aligned by SERVER RECEIVE time, never phone video_ms or native SD ticks.
export const TIMELINE_LIMITS = Object.freeze({ maxBytes: 16 * 1024 * 1024, maxLineBytes: 64 * 1024, maxLines: 100000, maxRows: 80000, maxSamples: 20000, maxEvents: 2000, sampleIntervalMs: 200 });
const MIN_EPOCH_MS = 946684800000, MAX_EPOCH_MS = 4102444800000;
const epochMs = value => typeof value === 'number' && Number.isFinite(value) && value >= MIN_EPOCH_MS && value < MAX_EPOCH_MS;
const finite = value => typeof value === 'number' && Number.isFinite(value);
const short = value => typeof value === 'string' ? value.slice(0, 240) + (value.length > 240 ? '…' : '') : '';

export function egressStartMs(startedAt) {
    // The contract is a decimal nanoseconds string. Reject missing/zero/ms/us clocks rather than infer units.
    if (typeof startedAt !== 'string' || !/^\d{19}$/.test(startedAt)) return null;
    const ns = BigInt(startedAt), ms = Number(ns / 1000000n) + Number(ns % 1000000n) / 1000000;
    return epochMs(ms) ? ms : null;
}
export function timelineSession(record) {
    if (record?.kind !== 'preview' || typeof record.sessionId !== 'string' || !record.sessionId) return null;
    const matches = (record.sessions || []).filter(s => s.sessionId === record.sessionId && typeof s.logUrl === 'string');
    // An ambiguous association must not silently pick the newest/first log.
    return matches.length === 1 ? matches[0] : null;
}
export const boundedOffset = value => finite(value) ? Math.max(-30, Math.min(30, value)) : 0;
// Positive adjustment moves sensor/event markers LATER on the video timeline.
export function eventVideoSeconds(serverMs, startMs, offset = 0) {
    return epochMs(serverMs) && epochMs(startMs) ? (serverMs - startMs) / 1000 + boundedOffset(offset) : null;
}
export function playheadServerMs(videoSeconds, startMs, offset = 0) {
    return finite(videoSeconds) && epochMs(startMs) ? startMs + (videoSeconds - boundedOffset(offset)) * 1000 : null;
}
export function sampleAt(series, targetMs, maxAgeMs = 2000) {
    if (!finite(targetMs)) return { value: null, ageMs: null, stale: false };
    let low = 0, high = series.length;
    while (low < high) { const mid = (low + high) >>> 1; if (series[mid].at <= targetMs) low = mid + 1; else high = mid; }
    const sample = series[low - 1];
    if (!sample) return { value: null, ageMs: null, stale: false };
    const ageMs = targetMs - sample.at;
    return { value: ageMs <= maxAgeMs ? sample.value : null, ageMs, stale: ageMs > maxAgeMs };
}
function eventLabel(row) {
    switch (row.type) {
        case 'speech_event': return `TTS ${short(row.event)}: ${short(row.text)}`;
        case 'stream_lifecycle': return `Stream ${short(row.event)}${row.error_message ? ` · ${short(row.error_message)}` : ''}`;
        case 'device_event': return `Device ${short(row.event)}`;
        case 'session_end': return `Session ended · ${short(row.reason)}`;
        case 'preview_capture': return `Preview ${short(row.status)}`;
        case 'device_management': return row.data?.type === 'management_result' ? `Phone ${short(row.data.action)} · ${short(row.data.status)} · ${short(row.data.code)}` : 'Phone diagnostics';
        default: return null;
    }
}

export async function parseTimelineStream(body, { signal, expectedSessionId, expectedVideoTrackId, expectedStreamStartTime, limits: overrides = {} } = {}) {
    if (!body?.getReader) throw new Error('Log streaming is unavailable in this browser.');
    // Callers/tests may lower budgets but cannot remove the production ceilings.
    const limits = Object.fromEntries(Object.entries(TIMELINE_LIMITS).map(([k,v]) => [k, Number.isSafeInteger(overrides[k]) && overrides[k] > 0 ? Math.min(v, overrides[k]) : v]));
    const result = { speed: [], acceleration: [], cameraUp: [], events: [], stats: { bytes: 0, lines: 0, rows: 0, samples: 0, malformed: 0, oversized: 0, invalidClock: 0, decimated: 0 }, truncated: false, reason: '', headerVerified: false };
    const reader = body.getReader(), decoder = new TextDecoder('utf-8', { fatal: true });
    let line = new Uint8Array(limits.maxLineBytes), length = 0, oversized = false, done = false;
    const truncate = reason => { result.truncated = true; result.reason = reason; };
    const aborted = () => { if (signal?.aborted) throw new DOMException('Log loading cancelled', 'AbortError'); };
    const cancel = () => { void reader.cancel().catch(() => {}); };
    signal?.addEventListener('abort', cancel, { once: true });
    function addSample(series, at, value) {
        const previous = series.at(-1);
        if (previous && at >= previous.at && at - previous.at < limits.sampleIntervalMs) { result.stats.decimated++; return; }
        if (result.stats.samples >= limits.maxSamples) { truncate('sample limit'); return; }
        series.push({ at, value }); result.stats.samples++;
    }
    function consume() {
        if (result.stats.lines >= limits.maxLines) { truncate('line limit'); return; }
        result.stats.lines++;
        if (oversized) { result.stats.oversized++; return; }
        let row;
        try {
            const text = decoder.decode(line.subarray(0, length)).trim();
            if (!text) return;
            row = JSON.parse(text);
            if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('row');
        } catch { result.stats.malformed++; return; }
        if (result.stats.rows >= limits.maxRows) { truncate('row limit'); return; }
        result.stats.rows++;
        if (row.type === 'session_header') {
            if (expectedSessionId && row.session_id !== expectedSessionId) throw new Error('Sensor log session does not match this preview.');
            result.headerVerified = !!expectedSessionId && row.session_id === expectedSessionId;
            return;
        }
        if (!epochMs(row.server_timestamp)) { result.stats.invalidClock++; return; }
        const at = row.server_timestamp;
        if (row.type === 'camera_up') {
            if (expectedSessionId && validTrackId(expectedVideoTrackId) && row.video_track_id === expectedVideoTrackId &&
                finite(expectedStreamStartTime) && expectedStreamStartTime > 0 && row.stream_start_time === expectedStreamStartTime) {
                // Explicit null/invalid samples clear orientation; never use another publication.
                addSample(result.cameraUp,at,normalizeCameraUp(row.camera_up));
            }
        } else if (row.type === 'sensor') {
            const speed = row.data?.location?.speed, accel = row.data?.imu?.accel;
            // Missing/negative GPS speed and malformed vectors are not sensor zero.
            if (finite(speed) && speed >= 0 && speed <= 10000) addSample(result.speed, at, speed);
            if (!result.truncated && Array.isArray(accel) && accel.length === 3 && accel.every(v => finite(v) && Math.abs(v) <= 10000)) addSample(result.acceleration, at, Math.hypot(...accel));
        } else {
            const label = eventLabel(row);
            if (label) {
                if (result.events.length >= limits.maxEvents) { truncate('event limit'); return; }
                result.events.push({ at, label, type: row.type });
            }
        }
    }
    try {
        aborted();
        while (!result.truncated) {
            const chunk = await reader.read(); aborted();
            if (chunk.done) { done = true; if (length || oversized) consume(); break; }
            const bytes = chunk.value;
            for (let i = 0; i < bytes.length; i++) {
                if (result.stats.bytes >= limits.maxBytes) { truncate('byte limit'); break; }
                result.stats.bytes++;
                if (bytes[i] === 10) { consume(); length = 0; oversized = false; if (result.truncated) break; }
                else if (!oversized) { if (length >= limits.maxLineBytes) { oversized = true; length = 0; } else line[length++] = bytes[i]; }
            }
        }
        aborted();
        if (expectedSessionId && !result.headerVerified) throw new Error('Sensor log header is missing; session association cannot be verified.');
        for (const series of [result.speed, result.acceleration, result.cameraUp, result.events]) series.sort((a,b) => a.at - b.at);
        return result;
    } finally {
        signal?.removeEventListener('abort', cancel);
        if (!done) await reader.cancel().catch(() => {});
        reader.releaseLock(); line = null;
    }
}

// Keep first/min/max/last in each time bucket. Segment IDs preserve gaps even after decimation.
export function plotPoints(series, startMs, duration, offset = 0, buckets = 150) {
    if (!epochMs(startMs) || !finite(duration) || duration <= 0) return [];
    buckets = Math.max(1, Math.min(150, Math.floor(buckets) || 1));
    const bins = new Map(); let segment = 0, previous = null;
    for (let index = 0; index < series.length; index++) {
        const sample = series[index];
        if (previous !== null && sample.at - previous > 2000) segment++;
        previous = sample.at;
        const time = eventVideoSeconds(sample.at, startMs, offset);
        if (time < 0 || time > duration) continue;
        const point = { time, value: sample.value, segment, index }, key = Math.min(buckets - 1, Math.floor(time / duration * buckets));
        const bin = bins.get(key);
        if (!bin) bins.set(key, { first: point, min: point, max: point, last: point });
        else { bin.last = point; if (sample.value < bin.min.value) bin.min = point; if (sample.value > bin.max.value) bin.max = point; }
    }
    const selected = new Map();
    bins.forEach(bin => Object.values(bin).forEach(point => selected.set(point.index, point)));
    return [...selected.values()].sort((a,b) => a.index - b.index);
}

export function createSavedTimeline({ root, video, record, key, resolveURL, onCameraUp = () => {} }) {
    root.className = 'saved-timeline';
    root.innerHTML = `<div class="timeline-heading"><h4>Receive-time timeline</h4><label>Shift log later (+) / earlier (−) <input data-offset type="number" min="-30" max="30" step="0.1" value="0" aria-label="Sensor and event offset in seconds"> s</label></div>
    <p class="timeline-caveat">Approximate server-receive-time alignment to Egress start. Network latency varies; not frame-exact. Native SD clock units remain uncalibrated. Positive offset moves log markers later.</p>
    <p data-load role="status" class="timeline-notice">Loading associated sensor / event log…</p>
    <div class="timeline-readouts"><p>Speed <strong data-speed>—</strong><span data-speed-age>No sample</span></p><p>Acceleration |a| <strong data-accel>—</strong><span data-accel-age>No sample · includes gravity</span></p></div>
    <div data-graphs class="timeline-graphs"></div><div class="timeline-scale"><span>0:00</span><output data-position>0:00</output><span data-duration>—</span></div>
    <div class="timeline-event-heading"><strong>Nearby TTS / events · nearest 8 within ±15 s</strong><button data-previous>Previous event</button><button data-next>Next event</button></div><ol data-events class="timeline-events"></ol>`;
    const el = selector => root.querySelector(selector), controller = new AbortController(), { signal } = controller;
    const on = (target, name, fn) => target.addEventListener(name, fn, { signal });
    const startMs = egressStartMs(record.startedAt), session = timelineSession(record);
    let data = null, offset = 0, disposed = false, seeking = false, alignedEvents = [], lastEventKey = '';
    const duration = () => finite(video.duration) && video.duration > 0 ? video.duration : null;
    const format = seconds => `${Math.floor(Math.max(0,seconds)/60)}:${String(Math.floor(Math.max(0,seconds)%60)).padStart(2,'0')}`;
    function clearReadouts(reason = 'Seeking · awaiting playhead') {
        el('[data-speed]').textContent = '—'; el('[data-accel]').textContent = '—';
        el('[data-speed-age]').textContent = reason; el('[data-accel-age]').textContent = reason;
    }
    function seekTo(seconds) {
        if (!finite(seconds) || duration() === null) return false;
        seeking = true; clearReadouts(); el('[data-events]').replaceChildren(); lastEventKey = '';
        video.currentTime = Math.max(0, Math.min(duration(), seconds));
        // Seeking to the same decoded position may not dispatch seeked.
        if (!video.seeking) { seeking = false; update(); }
        return true;
    }
    const graphs = [];
    for (const [name,label,color] of [['speed','Speed · km/h','#e7bb66'],['acceleration','Acceleration |a| · m/s² · includes gravity','#a8c7ac']]) {
        const section = document.createElement('div'); section.className = 'timeline-graph';
        section.innerHTML = `<div class="timeline-graph-label"><span></span><output></output></div><svg viewBox="0 0 1000 100" preserveAspectRatio="none" role="img" tabindex="0"><title></title><path class="timeline-grid" d="M0 10H1000M0 90H1000"/><path data-line fill="none" stroke-width="1.5" vector-effect="non-scaling-stroke"/><path data-markers/><line data-cursor y1="0" y2="100" stroke-width="1.5" vector-effect="non-scaling-stroke"/></svg>`;
        section.querySelector('span').textContent = label;
        const svg = section.querySelector('svg'); svg.setAttribute('aria-label', `${label}. Click to seek; arrows seek five seconds.`); section.querySelector('title').textContent = label;
        const path = section.querySelector('[data-line]'); path.setAttribute('stroke',color);
        on(svg, 'click', event => { const rect = svg.getBoundingClientRect(); if (duration()) seekTo((event.clientX - rect.left) / Math.max(1,rect.width) * duration()); });
        on(svg, 'keydown', event => { if (!['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return; event.preventDefault(); seekTo(event.key === 'Home' ? 0 : event.key === 'End' ? duration() : video.currentTime + (event.key === 'ArrowRight' ? 5 : -5)); });
        el('[data-graphs]').append(section);
        graphs.push({ name, path, scale: section.querySelector('output'), cursor: section.querySelector('[data-cursor]'), markers: section.querySelector('[data-markers]') });
    }
    function rebuildPlots() {
        const length = duration(); alignedEvents = [];
        if (data && startMs !== null && length) alignedEvents = data.events.map(e => ({ ...e, time: eventVideoSeconds(e.at,startMs,offset) })).filter(e => e.time >= 0 && e.time <= length);
        for (const graph of graphs) {
            const points = data ? plotPoints(data[graph.name],startMs,length,offset) : [];
            const scale = graph.name === 'speed' ? 3.6 : 1, maximum = Math.max(1,...points.map(p => p.value * scale));
            graph.scale.textContent = points.length ? `0–${maximum.toFixed(1)}` : 'No data in video range';
            let previous = null;
            graph.path.setAttribute('d', points.map(p => { const command = previous?.segment === p.segment ? 'L' : 'M'; previous = p; return `${command}${(p.time/length*1000).toFixed(2)},${(90-p.value*scale/maximum*80).toFixed(2)}`; }).join(' '));
            // At most 80 marks; event navigation below retains every bounded loaded event.
            const marks = alignedEvents.filter((_,i) => i % Math.max(1,Math.ceil(alignedEvents.length/80)) === 0);
            graph.markers.setAttribute('d',marks.map(e => `M${(e.time/length*1000).toFixed(2)},0v8`).join(' '));
        }
        el('[data-duration]').textContent = length ? format(length) : 'Duration unknown';
        lastEventKey = ''; update();
    }
    function update() {
        if (disposed) return;
        const time = video.currentTime || 0, length = duration(); el('[data-position]').textContent = format(time);
        for (const graph of graphs) { graph.cursor.setAttribute('x1', length ? String(time/length*1000) : '0'); graph.cursor.setAttribute('x2', length ? String(time/length*1000) : '0'); }
        const unavailable = !data || startMs === null || seeking || video.seeking;
        // Camera level shares this bounded exact-session loader, not a second fetch or latest-camera cache.
        onCameraUp(unavailable ? null : sampleAt(data.cameraUp,playheadServerMs(time,startMs,offset),2500).value);
        if (unavailable) clearReadouts(seeking || video.seeking ? 'Seeking · awaiting playhead' : 'No aligned sample');
        else {
            const target = playheadServerMs(time,startMs,offset);
            for (const [series,valueNode,ageNode,factor,unit] of [['speed','[data-speed]','[data-speed-age]',3.6,'km/h'],['acceleration','[data-accel]','[data-accel-age]',1,'m/s²']]) {
                const sample = sampleAt(data[series],target);
                el(valueNode).textContent = sample.value === null ? '—' : `${(sample.value*factor).toFixed(1)} ${unit}`;
                el(ageNode).textContent = sample.ageMs === null ? 'No earlier sample' : `${sample.stale ? 'STALE · last' : 'Sample age'} ${(sample.ageMs/1000).toFixed(1)} s${series === 'acceleration' ? ' · includes gravity' : ''}`;
            }
        }
        const previous = alignedEvents.filter(e => e.time < time - .05).at(-1), next = alignedEvents.find(e => e.time > time + .05);
        el('[data-previous]').disabled = !previous; el('[data-next]').disabled = !next;
        const nearby = unavailable ? [] : alignedEvents.filter(e => Math.abs(e.time-time) <= 15).sort((a,b) => Math.abs(a.time-time)-Math.abs(b.time-time)).slice(0,8).sort((a,b) => a.time-b.time);
        const eventKey = nearby.map(e => `${e.at}:${e.label}`).join('|') || (unavailable ? 'unavailable' : 'empty');
        if (eventKey !== lastEventKey) {
            lastEventKey = eventKey; const nodes = [];
            for (const event of nearby) { const li = document.createElement('li'), button = document.createElement('button'); button.textContent = `${format(event.time)} · ${event.label}`; button.onclick = () => seekTo(event.time); li.append(button); nodes.push(li); }
            if (!nodes.length) { const li = document.createElement('li'); li.textContent = unavailable ? 'No aligned events available.' : 'No loaded events within 15 seconds. Use Previous / Next event.'; nodes.push(li); }
            el('[data-events]').replaceChildren(...nodes);
        }
    }
    on(el('[data-previous]'), 'click', () => { const previous = alignedEvents.filter(e => e.time < video.currentTime-.05).at(-1); if (previous) seekTo(previous.time); });
    on(el('[data-next]'), 'click', () => { const next = alignedEvents.find(e => e.time > video.currentTime+.05); if (next) seekTo(next.time); });
    on(el('[data-offset]'), 'input', event => { const value = event.target.valueAsNumber; if (!finite(value)) return; offset = boundedOffset(value); if (value !== offset) event.target.value = String(offset); clearReadouts('Alignment changed'); rebuildPlots(); });
    on(video, 'seeking', () => { seeking = true; clearReadouts(); lastEventKey = ''; update(); });
    on(video, 'seeked', () => { seeking = false; update(); });
    for (const event of ['timeupdate','pause','loadeddata']) on(video,event,update);
    for (const event of ['loadedmetadata','durationchange']) on(video,event,rebuildPlots);
    rebuildPlots();
    const notice = el('[data-load]');
    el('[data-offset]').disabled = startMs === null || !session;
    if (startMs === null) notice.textContent = 'Timeline unavailable: Egress nanosecond start timestamp is missing/unknown. No phone/native-clock fallback is used.';
    else if (!session) notice.textContent = 'Timeline unavailable: no unique log matching this preview’s sessionId. No newest-log guess is used.';
    else void (async () => {
        try {
            const response = await fetch(resolveURL(session.logUrl), { headers: key ? { Authorization: `Bearer ${key}` } : {}, credentials: 'same-origin', cache: 'no-store', signal });
            if (!response.ok) throw new Error('Sensor log unavailable or read session expired. Unlock / refresh the library to retry.');
            const loaded = await parseTimelineStream(response.body,{ signal, expectedSessionId: session.sessionId, expectedVideoTrackId: record.videoTrackId, expectedStreamStartTime: record.streamStartTime });
            if (disposed || signal.aborted) return;
            data = loaded;
            const s = data.stats;
            notice.textContent = `${data.truncated ? `TRUNCATED · ${data.reason}. Later data is not loaded. ` : ''}${s.rows.toLocaleString()} rows · ${s.samples.toLocaleString()} retained samples (≤5 Hz per metric for ordered logs) · ${data.events.length} events. ${s.malformed} malformed, ${s.oversized} oversized and ${s.invalidClock} unknown-clock rows skipped. Bounds: 16 MiB / 100k lines / 80k rows / 20k samples / 2k events.`;
            notice.dataset.truncated = String(data.truncated || s.oversized > 0 || s.malformed > 0 || s.invalidClock > 0);
            rebuildPlots();
        } catch (error) { if (!disposed && !signal.aborted) { notice.textContent = error.message || 'Timeline loading failed.'; clearReadouts('Log unavailable'); } }
    })();
    return { seekTo, dispose() { disposed = true; controller.abort(); data = null; alignedEvents = []; root.replaceChildren(); } };
}

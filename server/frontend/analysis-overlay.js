// Analysis overlay (docs/frame-stamp.md §3–4): results that analyzers send over the wizard socket, drawn on
// top of the projection in every view. No render loop of its own: packed-viewer calls frame() per uploaded
// video frame and draw() after each projection draw. Directions are converted to vectors once, on receipt.
import { directionFromAngles } from './projection-math.js';
import { stampDelta } from './frame-stamp.js';

export const MATCH_WINDOW_MS = 200;     // a result may be drawn on frames up to 200 ms after its own
export const FALLBACK_MAX_AGE_MS = 500; // without stamps: the latest result, if this fresh
export const BUFFER_MS = 2000;          // results kept per source
export const EVENT_SHOW_MS = 2000;      // events are shown this long after receipt
export const MAX_SOURCES = 16;
const MAX_ENTRIES = 128, MAX_EVENTS = 8, STATUS_INTERVAL_MS = 250, IDLE_STAMP_INTERVAL_MS = 1000;
const PALETTE = ['#ffcc00', '#4dd2ff', '#ff6b8b', '#7dff7a', '#c58cff', '#ff9f43', '#e8e8e8', '#2ee6c5'];
const SOURCE = /^[a-z0-9][a-z0-9._-]{0,39}$/, COLOR = /^#[0-9a-fA-F]{6}$/;

export function sourceColor(source) {
    let h = 0;
    for (let i = 0; i < source.length; i++) h = (h * 31 + source.charCodeAt(i)) >>> 0;
    return PALETTE[h % PALETTE.length];
}
const finite = v => typeof v === 'number' && Number.isFinite(v);
function directions(list, max = 64) {
    if (!Array.isArray(list) || list.length === 0 || list.length > max) return null;
    const out = new Float64Array(list.length * 3), scratch = [0, 0, 0];
    for (let i = 0; i < list.length; i++) {
        const d = list[i];
        if (!Array.isArray(d) || !finite(d[0]) || !finite(d[1])) return null;
        directionFromAngles(d[0], d[1], scratch);
        out[3 * i] = scratch[0]; out[3 * i + 1] = scratch[1]; out[3 * i + 2] = scratch[2];
    }
    return out;
}
/** Server-validated message → drawable entry; defensive anyway (the console must not throw). */
export function normalizeAnalysis(message, receivedAt) {
    if (!message || message.type !== 'analysis' || typeof message.source !== 'string' || !SOURCE.test(message.source)) return null;
    if (message.kind !== 'frame' && message.kind !== 'event') return null;
    const frame = Number.isInteger(message.frame) && message.frame >= 0 && message.frame <= 0xffffffff ? message.frame : null;
    const fallback = sourceColor(message.source), shapes = [];
    for (const s of Array.isArray(message.shapes) ? message.shapes.slice(0, 64) : []) {
        if (!s || typeof s !== 'object') continue;
        const color = typeof s.color === 'string' && COLOR.test(s.color) ? s.color : fallback;
        if (s.points !== undefined) {
            const dirs = directions(s.points);
            if (dirs) shapes.push({ type: 'points', dirs, color, size: finite(s.size) ? Math.max(1, Math.min(20, s.size)) : 5 });
        } else if (s.line !== undefined) {
            const dirs = directions(s.line);
            if (dirs && dirs.length >= 6) shapes.push({ type: 'line', dirs, color, width: finite(s.width) ? Math.max(1, Math.min(10, s.width)) : 2 });
        } else if (typeof s.label === 'string' && s.label) {
            const dirs = directions([s.at], 1);
            if (dirs) shapes.push({ type: 'label', dirs, color, text: s.label.slice(0, 80) });
        }
    }
    return { source: message.source, kind: message.kind, frame, at: finite(message.at) ? message.at : null,
        name: typeof message.name === 'string' ? message.name.slice(0, 40) : null, shapes, receivedAt };
}

/**
 * Which frame result to draw for one source. `entries` are that source's frame results, oldest receipt
 * first. With a displayed stamp: the newest result whose stamp is ≤ it and within MATCH_WINDOW_MS.
 * Without stamps (displayed frame unstamped, or the source sends frame null): the latest result, if
 * ≤ FALLBACK_MAX_AGE_MS old. Returns { entry, matched, delta } / { entry, matched: false, age } / null.
 */
export function selectFrameResult(entries, displayed, now) {
    if (displayed != null) {
        let best = null, bestDelta = Infinity;
        for (const e of entries) {
            if (e.frame == null) continue;
            const delta = stampDelta(e.frame, displayed);
            if (delta <= MATCH_WINDOW_MS && delta <= bestDelta) { best = e; bestDelta = delta; }
        }
        if (best) return { entry: best, matched: true, delta: bestDelta };
    }
    const latest = entries[entries.length - 1];
    if (latest && (displayed == null || latest.frame == null) && now - latest.receivedAt <= FALLBACK_MAX_AGE_MS)
        return { entry: latest, matched: false, age: now - latest.receivedAt };
    return null;
}

/** Results per source, pruned to BUFFER_MS; at most MAX_SOURCES sources (least recently heard dropped). */
export function createResultBuffer() {
    const sources = new Map();
    function prune(now) {
        for (const [name, s] of sources) {
            let drop = 0;
            while (drop < s.frames.length && now - s.frames[drop].receivedAt > BUFFER_MS) drop++;
            if (drop) s.frames.splice(0, drop);
            while (s.events.length && now - s.events[0].receivedAt > EVENT_SHOW_MS) s.events.shift();
            if (now - s.lastAt > 10_000) sources.delete(name); // forget a source after 10 s of silence
        }
    }
    return {
        sources,
        add(entry) {
            let s = sources.get(entry.source);
            if (!s) {
                if (sources.size >= MAX_SOURCES) {
                    let oldest = null;
                    for (const [name, v] of sources) if (!oldest || v.lastAt < sources.get(oldest).lastAt) oldest = name;
                    sources.delete(oldest);
                }
                s = { frames: [], events: [], lastAt: entry.receivedAt, color: sourceColor(entry.source) };
                sources.set(entry.source, s);
            }
            s.lastAt = entry.receivedAt;
            const list = entry.kind === 'event' ? s.events : s.frames;
            list.push(entry);
            if (list.length > (entry.kind === 'event' ? MAX_EVENTS : MAX_ENTRIES)) list.shift();
        },
        prune,
        active(now) { for (const s of sources.values()) if (now - s.lastAt <= BUFFER_MS) return true; return false; },
        clear() { sources.clear(); },
    };
}

/** Human status for one source: age, matched to the displayed frame or not. */
export function statusText(name, source, selection, displayed, now) {
    if (selection?.matched) return `● ${name} · frame −${Math.round(selection.delta)} ms`;
    if (selection) return `○ ${name} · unmatched · ${Math.round(selection.age)} ms old`;
    const latest = source.frames[source.frames.length - 1];
    if (latest && latest.frame != null && displayed != null) {
        const ahead = stampDelta(displayed, latest.frame);
        if (ahead > 0 && ahead < BUFFER_MS * 4) return `◌ ${name} · ahead of video ${Math.round(ahead)} ms`;
    }
    const event = source.events[source.events.length - 1];
    if (event && event.receivedAt >= (latest?.receivedAt ?? -Infinity)) return `★ ${name} · ${event.name ?? 'event'} · ${((now - event.receivedAt) / 1000).toFixed(1)} s ago`;
    return `· ${name} · no current result · ${((now - source.lastAt) / 1000).toFixed(1)} s`;
}

/** Draw one entry's shapes into one pane. `scratch` avoids per-point allocation. */
export function drawShapes(ctx, entry, pane, pixelRatio, scratch = [0, 0]) {
    const vec = [0, 0, 0];
    const at = (dirs, i) => { vec[0] = dirs[3 * i]; vec[1] = dirs[3 * i + 1]; vec[2] = dirs[3 * i + 2]; return pane.project(vec, scratch); };
    for (const shape of entry.shapes) {
        const n = shape.dirs.length / 3;
        if (shape.type === 'line') {
            ctx.beginPath();
            let open = false, lastX = 0, lastY = 0;
            for (let i = 0; i < n; i++) {
                const p = at(shape.dirs, i);
                // Break the path behind the view, and across a lens seam in Raw (never a line across the frame).
                if (!p || (open && pane.kind === 'raw' && Math.abs(p[0] - lastX) > pane.width / 4)) { open = false; if (!p) continue; }
                if (open) ctx.lineTo(p[0], p[1]); else ctx.moveTo(p[0], p[1]);
                open = true; lastX = p[0]; lastY = p[1];
            }
            ctx.lineWidth = (shape.width + 2) * pixelRatio; ctx.strokeStyle = 'rgba(0,0,0,.6)'; ctx.stroke();
            ctx.lineWidth = shape.width * pixelRatio; ctx.strokeStyle = shape.color; ctx.stroke();
        } else if (shape.type === 'points') {
            ctx.beginPath();
            for (let i = 0; i < n; i++) {
                const p = at(shape.dirs, i);
                if (!p) continue;
                ctx.moveTo(p[0] + shape.size * pixelRatio, p[1]);
                ctx.arc(p[0], p[1], shape.size * pixelRatio, 0, 2 * Math.PI);
            }
            ctx.fillStyle = shape.color; ctx.fill();
            ctx.lineWidth = 1.5 * pixelRatio; ctx.strokeStyle = 'rgba(0,0,0,.7)'; ctx.stroke();
        } else if (shape.type === 'label') {
            const p = at(shape.dirs, 0);
            if (!p) continue;
            ctx.font = `600 ${Math.round(13 * pixelRatio)}px system-ui, sans-serif`;
            ctx.lineWidth = 3 * pixelRatio; ctx.strokeStyle = 'rgba(0,0,0,.8)'; ctx.lineJoin = 'round';
            ctx.strokeText(shape.text, p[0], p[1]); ctx.fillStyle = shape.color; ctx.fillText(shape.text, p[0], p[1]);
        }
    }
}

/**
 * The overlay a live viewer passes to createPackedViewer({ overlay }). `canvas` is the projection canvas;
 * the overlay canvas and status line are created next to it on the first analysis message.
 */
// Stamps are the phone's clock (seconds off this one): they are only ever compared with each other.
export function createAnalysisOverlay({ canvas, now = () => performance.now() } = {}) {
    const buffer = createResultBuffer(), scratch = [0, 0];
    let layer = null, ctx = null, status = null, painted = false, statusAt = -Infinity, statusShown = '';
    let displayed = null, stampReadAt = -Infinity, lastStamp = null, lastStampAt = -Infinity, stampStep = null, framesRead = 0, framesStamped = 0;
    function ensureLayer() {
        if (layer || typeof document === 'undefined' || !canvas?.parentElement) return !!layer;
        try {
            layer = document.createElement('canvas');
            layer.className = 'analysis-overlay'; layer.setAttribute('aria-hidden', 'true');
            ctx = layer.getContext('2d');
            status = document.createElement('div');
            status.className = 'analysis-status'; status.setAttribute('role', 'status'); status.hidden = true;
            canvas.parentElement.append(layer, status);
        } catch { layer = null; ctx = null; }
        return !!ctx;
    }
    function paintStatus(t, lines) {
        if (!status || t - statusAt < STATUS_INTERVAL_MS) return;
        statusAt = t;
        const text = lines.join('\n');
        if (text !== statusShown) { statusShown = text; status.textContent = text; status.hidden = !text; }
    }
    return {
        receive(message) {
            const t = now(), entry = normalizeAnalysis(message, t);
            if (!entry) return;
            buffer.add(entry);
            ensureLayer();
        },
        wantsStamp() { const t = now(); return buffer.active(t) || t - stampReadAt >= IDLE_STAMP_INTERVAL_MS; },
        /** Per uploaded video frame: its stamp, null if unreadable, undefined if not read. */
        frame(stamp) {
            displayed = stamp ?? null;
            if (stamp === undefined) return;
            const t = now(); stampReadAt = t; framesRead++;
            if (stamp !== null) {
                // Frame-to-frame step, only between frames read back to back (idle reads are 1 s apart).
                if (lastStamp !== null && t - lastStampAt < 100) stampStep = stampDelta(lastStamp, stamp);
                framesStamped++; lastStamp = stamp; lastStampAt = t;
            }
        },
        draw(projector) {
            if (!ctx) return;
            const t = now();
            buffer.prune(t);
            if (!projector || buffer.sources.size === 0) {
                if (painted) { ctx.clearRect(0, 0, layer.width, layer.height); painted = false; }
                paintStatus(t, []);
                return;
            }
            if (layer.width !== projector.width || layer.height !== projector.height) { layer.width = projector.width; layer.height = projector.height; }
            else if (painted) ctx.clearRect(0, 0, layer.width, layer.height);
            painted = false;
            const lines = [];
            for (const [name, source] of buffer.sources) {
                const selection = selectFrameResult(source.frames, displayed, t);
                lines.push(statusText(name, source, selection, displayed, t));
                const draw = selection ? [selection.entry, ...source.events] : source.events;
                if (!draw.length) continue;
                for (const pane of projector.panes) {
                    ctx.save();
                    ctx.beginPath(); ctx.rect(pane.x, pane.y, pane.width, pane.height); ctx.clip();
                    for (const entry of draw) drawShapes(ctx, entry, pane, projector.pixelRatio, scratch);
                    ctx.restore();
                }
                painted = true;
            }
            lines.push(displayed != null ? `frame stamp ${displayed}` : 'no frame stamp · drawing latest results');
            paintStatus(t, lines);
        },
        /** Viewer diagnostics: are stamps arriving (and the stamp step between consecutive displayed frames). */
        diagnostics() {
            const t = now();
            if (!framesRead) return 'frame stamps: not read yet';
            if (lastStamp === null || t - lastStampAt > 3000) return `frame stamps: none (${framesRead} read)`;
            return `frame stamps: ${framesStamped}/${framesRead} read${stampStep !== null && stampStep < 2000 ? ` · step ${stampStep} ms` : ''}`;
        },
        clear() {
            buffer.clear(); displayed = null;
            if (ctx && painted) { ctx.clearRect(0, 0, layer.width, layer.height); painted = false; }
            paintStatus(Infinity, []); statusAt = -Infinity;
        },
        dispose() { buffer.clear(); layer?.remove(); status?.remove(); layer = ctx = status = null; },
    };
}

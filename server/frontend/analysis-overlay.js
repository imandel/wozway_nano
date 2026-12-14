// Analysis overlay (docs/frame-stamp.md §3–4): results that analyzers send over the wizard socket, drawn on
// top of the projection in every view. No render loop of its own: packed-viewer calls frame() per uploaded
// video frame and draw() after each projection draw. Directions are converted to vectors once, on receipt.
import { directionFromAngles } from './projection-math.js';
import { stampDelta } from './frame-stamp.js';

export const MATCH_WINDOW_MS = 200;     // a result may be drawn on frames up to 200 ms after its own
export const FALLBACK_MAX_AGE_MS = 500; // without stamps: the latest result, if this fresh
export const HUD_MAX_AGE_MS = 5000;     // structured decision answers stay visible this long (slow ~1-2 Hz sources)
export const BUFFER_MS = 2000;          // spatial results kept per source
export const EVENT_SHOW_MS = 4500;      // events & spoken-prompt toasts are shown this long after receipt
export const MAX_SOURCES = 16;
const MAX_ENTRIES = 128, MAX_EVENTS = 8, STATUS_INTERVAL_MS = 250, IDLE_STAMP_INTERVAL_MS = 1000;
const PALETTE = ['#ffcc00', '#4dd2ff', '#ff6b8b', '#7dff7a', '#c58cff', '#ff9f43', '#e8e8e8', '#2ee6c5'];
const SOURCE = /^[a-z0-9][a-z0-9._-]{0,39}$/, COLOR = /^#[0-9a-fA-F]{6}$/;
const TONES = new Set(['good', 'alert', 'neutral']);

export function humanizeKey(key) {
    const s = String(key ?? '').replace(/^(?:trigger|gesture|decisions)[._-]/i, '').replace(/[._-]+/g, ' ').replace(/\s+/g, ' ').trim();
    return s ? s[0].toUpperCase() + s.slice(1) : '';
}

function normalizeAnswers(data) {
    const raw = data?.answers;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const rawTones = data?.tones && typeof data.tones === 'object' ? data.tones : null;
    const out = [];
    for (const [key, v] of Object.entries(raw).slice(0, 16)) {
        if (!key || key.length > 48 || !v || typeof v !== 'object') continue;
        const tone = rawTones && TONES.has(rawTones[key]) ? rawTones[key] : 'neutral';
        const conf = finite(v.confidence) ? Math.max(0, Math.min(1, v.confidence)) : null;
        if (v.type === 'noul' && finite(v.noul)) {
            out.push({ key, type: 'noul', noul: Math.max(0, Math.min(1, v.noul)), confidence: conf, tone });
        } else if (v.type === 'choice' && typeof v.choice === 'string' && v.choice) {
            out.push({ key, type: 'choice', choice: v.choice.slice(0, 48), confidence: conf, tone });
        } else if (v.type === 'score' && finite(v.score)) {
            const max = finite(v.max) && v.max > 0 ? v.max : (v.probabilities && typeof v.probabilities === 'object'
                ? Math.max(1, Object.keys(v.probabilities).length - 1) : 1);
            out.push({ key, type: 'score', score: Math.max(0, v.score), max, confidence: conf, tone });
        } else if (v.type === 'number' && finite(v.value)) {
            out.push({ key, type: 'number', value: v.value, unit: typeof v.unit === 'string' ? v.unit.slice(0, 16) : '', confidence: conf, tone });
        } else if (v.type === 'estimate' && finite(v.value)) {
            out.push({ key, type: 'estimate', value: v.value, p10: finite(v.p10) ? v.p10 : null, p90: finite(v.p90) ? v.p90 : null,
                unit: typeof v.unit === 'string' ? v.unit.slice(0, 16) : '', confidence: conf, tone });
        } else if (v.type === 'boolean' && typeof v.value === 'boolean') {
            out.push({ key, type: 'boolean', value: v.value, confidence: conf, tone });
        } else if (v.type === 'text' && typeof v.value === 'string' && v.value.trim()) {
            out.push({ key, type: 'text', value: v.value.trim().slice(0, 64), confidence: conf, tone });
        } else if (v.type === 'list' && Array.isArray(v.value)) {
            const items = v.value.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()).slice(0, 5);
            if (items.length) out.push({ key, type: 'text', value: items.join(', ').slice(0, 64), confidence: conf, tone });
        }
    }
    return out.length ? out : null;
}

export function barTone(value, tone = 'neutral') {
    if (tone === 'good') return value >= 0.65 ? 'good' : value >= 0.4 ? 'warn' : 'bad';
    if (tone === 'alert') return value >= 0.65 ? 'bad' : value >= 0.4 ? 'warn' : 'muted';
    return value >= 0.6 ? 'accent' : 'muted';
}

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
    const answers = normalizeAnswers(message.data);
    const detail = typeof message.data?.prompt === 'string' && message.data.prompt.trim()
        ? message.data.prompt.trim().slice(0, 200)
        : (typeof message.data?.detail === 'string' && message.data.detail.trim() ? message.data.detail.trim().slice(0, 200) : null);
    const latencyMs = finite(message.data?.latency_ms) && message.data.latency_ms >= 0 ? Math.round(message.data.latency_ms) : null;
    return { source: message.source, kind: message.kind, frame, at: finite(message.at) ? message.at : null,
        name: typeof message.name === 'string' ? message.name.slice(0, 40) : null, shapes, answers, detail, latencyMs, receivedAt };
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

/** Structured decision answers for a source: kept visible up to HUD_MAX_AGE_MS regardless of the 200 ms spatial window. */
export function selectHudResult(source, now) {
    const hud = source?.hud;
    if (!hud?.answers?.length || now - hud.receivedAt > HUD_MAX_AGE_MS) return null;
    return { entry: hud, age: now - hud.receivedAt };
}

/** Results per source, pruned to BUFFER_MS; at most MAX_SOURCES sources (least recently heard dropped). */
export function createResultBuffer() {
    const sources = new Map();
    function prune(now) {
        for (const [name, s] of sources) {
            let drop = 0;
            while (drop < s.frames.length && now - s.frames[drop].receivedAt > BUFFER_MS) drop++;
            if (drop) s.frames.splice(0, drop);
            if (s.hud && now - s.hud.receivedAt > HUD_MAX_AGE_MS) s.hud = null;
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
                s = { frames: [], events: [], hud: null, lastAt: entry.receivedAt, color: sourceColor(entry.source) };
                sources.set(entry.source, s);
            }
            s.lastAt = entry.receivedAt;
            if (entry.kind === 'frame' && entry.answers?.length) s.hud = entry;
            const list = entry.kind === 'event' ? s.events : s.frames;
            list.push(entry);
            if (list.length > (entry.kind === 'event' ? MAX_EVENTS : MAX_ENTRIES)) list.shift();
        },
        prune,
        active(now) { for (const s of sources.values()) if (now - s.lastAt <= BUFFER_MS) return true; return false; },
        clear() { sources.clear(); },
    };
}

/** Human status for one source (diagnostics and exception banner). Empty string when healthy if `onlyProblems`. */
export function statusText(name, source, selection, displayed, now, { onlyProblems = false } = {}) {
    if (selection?.matched) return onlyProblems ? '' : `${name} · frame -${Math.round(selection.delta)} ms`;
    if (selection) return `${name} · unmatched · ${Math.round(selection.age)} ms old`;
    const hud = selectHudResult(source, now);
    if (hud) {
        if (onlyProblems) return '';
        const lag = hud.entry.latencyMs != null ? `${hud.entry.latencyMs} ms` : `${(hud.age / 1000).toFixed(1)} s`;
        return `${name} · ${lag}`;
    }
    const latest = source.frames[source.frames.length - 1];
    if (latest && latest.frame != null && displayed != null) {
        const ahead = stampDelta(displayed, latest.frame);
        if (ahead > 0 && ahead < BUFFER_MS * 4) return `${name} · ahead of video ${Math.round(ahead)} ms`;
    }
    const event = source.events[source.events.length - 1];
    if (event && event.receivedAt >= (latest?.receivedAt ?? -Infinity))
        return onlyProblems ? '' : `${name} · ${humanizeKey(event.name ?? 'event')} · ${((now - event.receivedAt) / 1000).toFixed(1)} s ago`;
    return `${name} · stale · ${((now - source.lastAt) / 1000).toFixed(1)} s`;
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
    let layer = null, ctx = null, status = null, hud = null, toast = null;
    let painted = false, statusAt = -Infinity, statusShown = '', hudShown = '', toastShown = '';
    const hudCards = new Map(); // source -> { card, age, keys, rows: Map<key, { el, type, val, fill, choice, conf }> }
    let displayed = null, stampReadAt = -Infinity, lastStamp = null, lastStampAt = -Infinity, stampStep = null, framesRead = 0, framesStamped = 0;
    const makeEl = (tag, className, text = '') => {
        const el = document.createElement(tag);
        if (className) el.className = className;
        if (text) el.textContent = text;
        return el;
    };
    function ensureLayer() {
        if (layer || typeof document === 'undefined' || !canvas?.parentElement) return !!layer;
        try {
            layer = makeEl('canvas', 'analysis-overlay'); layer.setAttribute('aria-hidden', 'true');
            ctx = layer.getContext('2d');
            status = makeEl('div', 'analysis-status'); status.setAttribute('role', 'status'); status.hidden = true;
            canvas.parentElement.append(layer, status);
        } catch { layer = null; ctx = null; }
        return !!ctx;
    }
    function ensureHud() {
        if (hud || !ensureLayer()) return !!hud;
        hud = makeEl('div', 'analysis-hud'); hud.setAttribute('aria-live', 'polite'); hud.hidden = true;
        canvas.parentElement.append(hud);
        return true;
    }
    function ensureToast() {
        if (toast || !ensureLayer()) return !!toast;
        toast = makeEl('div', 'analysis-toast'); toast.setAttribute('role', 'status'); toast.hidden = true;
        canvas.parentElement.append(toast);
        return true;
    }
    function paintHud(t) {
        if (!hud) return;
        const blocks = [];
        for (const [name, source] of buffer.sources) {
            const picked = selectHudResult(source, t);
            if (picked) blocks.push({ name, color: source.color, entry: picked.entry, age: picked.age });
        }
        if (!blocks.length) {
            if (hudShown) { hudShown = ''; hudCards.clear(); hud.hidden = true; hud.replaceChildren?.(); }
            return;
        }
        const sig = JSON.stringify(blocks.map(b => [b.name, b.entry.receivedAt, b.entry.answers, Math.round(b.age / 500)]));
        if (sig === hudShown) return;
        hudShown = sig;
        if (!hud.replaceChildren) {
            const fmt = a => a.type === 'noul' ? `${a.key} ${Math.round(a.noul * 100)}%`
                : a.type === 'choice' ? `${a.key} ${a.choice}`
                : a.type === 'score' ? `${a.key} ${a.score.toFixed(1)}/${a.max}`
                : a.type === 'boolean' ? `${a.key} ${a.value ? 'yes' : 'no'}`
                : a.type === 'number' || a.type === 'estimate' ? `${a.key} ${a.value}${a.unit ? ' ' + a.unit : ''}`
                : `${a.key} ${a.value}`;
            hud.textContent = blocks.map(b => `${b.name}: ${b.entry.answers.map(fmt).join(', ')}`).join('\n');
            hud.hidden = false;
            return;
        }
        const activeNames = new Set(blocks.map(b => b.name));
        let layoutChanged = false;
        for (const [name, c] of hudCards) if (!activeNames.has(name)) { c.card.remove?.(); hudCards.delete(name); layoutChanged = true; }
        const hasBar = type => type === 'noul' || type === 'score';
        for (const b of blocks) {
            const keySig = b.entry.answers.map(a => `${a.key}:${hasBar(a.type) ? 'bar' : 'val'}`).join(',');
            let existing = hudCards.get(b.name);
            if (!existing || existing.keys !== keySig) {
                const card = makeEl('section', 'analysis-hud-source');
                const head = makeEl('div', 'analysis-hud-head', humanizeKey(b.name));
                card.append(head);
                const rows = new Map();
                for (const a of b.entry.answers) {
                    const row = makeEl('div', `analysis-hud-row analysis-hud-${a.type}`);
                    if (!hasBar(a.type)) {
                        const top = makeEl('div', 'analysis-hud-line');
                        const val = makeEl('span', a.type === 'choice' || a.type === 'boolean' ? 'analysis-hud-choice' : 'analysis-hud-val');
                        const conf = makeEl('span', 'analysis-hud-conf');
                        const right = makeEl('span', 'analysis-hud-right');
                        right.append(val, conf);
                        top.append(makeEl('span', 'analysis-hud-label', humanizeKey(a.key)), right);
                        row.append(top);
                        rows.set(a.key, { bar: false, val, conf });
                    } else {
                        const top = makeEl('div', 'analysis-hud-line');
                        const val = makeEl('span', 'analysis-hud-val');
                        top.append(makeEl('span', 'analysis-hud-label', humanizeKey(a.key)), val);
                        const track = makeEl('div', 'analysis-hud-track');
                        const fill = makeEl('div', 'analysis-hud-fill');
                        track.append(fill);
                        row.append(top, track);
                        rows.set(a.key, { bar: true, val, fill });
                    }
                    card.append(row);
                }
                existing = { card, keys: keySig, rows };
                hudCards.set(b.name, existing);
                layoutChanged = true;
            }
            // Update values in place so probability bar transitions glide smoothly.
            for (const a of b.entry.answers) {
                const r = existing.rows.get(a.key);
                if (!r) continue;
                if (!r.bar) {
                    if (a.type === 'choice') {
                        r.val.textContent = humanizeKey(a.choice);
                        r.conf.textContent = a.confidence != null ? `${Math.round(a.confidence * 100)}%` : '';
                    } else if (a.type === 'boolean') {
                        r.val.textContent = a.value ? 'Yes' : 'No';
                        r.conf.textContent = a.confidence != null ? `${Math.round(a.confidence * 100)}%` : '';
                    } else if (a.type === 'number') {
                        r.val.textContent = `${Number.isInteger(a.value) ? a.value : a.value.toFixed(1)}${a.unit ? ' ' + a.unit : ''}`;
                        r.conf.textContent = '';
                    } else if (a.type === 'estimate') {
                        r.val.textContent = `${Number.isInteger(a.value) ? a.value : a.value.toFixed(1)}${a.unit ? ' ' + a.unit : ''}`;
                        r.conf.textContent = a.p10 != null && a.p90 != null ? `${a.p10}–${a.p90}` : '';
                    } else {
                        r.val.textContent = a.value;
                        r.conf.textContent = '';
                    }
                } else {
                    const frac = a.type === 'noul' ? a.noul : Math.max(0, Math.min(1, a.score / a.max));
                    r.val.textContent = a.type === 'noul' ? `${Math.round(a.noul * 100)}%` : `${a.score.toFixed(1)} / ${a.max}`;
                    r.fill.className = `analysis-hud-fill tone-${barTone(frac, a.tone)}`;
                    r.fill.style.width = `${Math.round(frac * 100)}%`;
                }
            }
        }
        if (layoutChanged) hud.replaceChildren(...blocks.map(b => hudCards.get(b.name).card));
        hud.hidden = false;
    }
    function paintToast(t) {
        if (!toast) return;
        let latest = null;
        for (const [name, source] of buffer.sources) {
            const ev = source.events[source.events.length - 1];
            if (ev && t - ev.receivedAt <= EVENT_SHOW_MS && (!latest || ev.receivedAt > latest.ev.receivedAt))
                latest = { name, color: source.color, ev };
        }
        if (!latest) {
            if (toastShown) { toastShown = ''; toast.hidden = true; toast.replaceChildren?.(); }
            return;
        }
        const sig = `${latest.name}:${latest.ev.receivedAt}:${latest.ev.name ?? ''}:${latest.ev.detail ?? ''}`;
        if (sig === toastShown) return;
        toastShown = sig;
        const label = humanizeKey(latest.ev.name ?? latest.name);
        if (!toast.replaceChildren) {
            toast.textContent = latest.ev.detail ? `${label}: ${latest.ev.detail}` : label;
            toast.hidden = false;
            return;
        }
        const parts = [makeEl('div', 'analysis-toast-label', label)];
        if (latest.ev.detail) parts.push(makeEl('div', 'analysis-toast-body', latest.ev.detail));
        toast.replaceChildren(...parts);
        toast.hidden = false;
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
            if (entry.answers?.length) { ensureHud(); paintHud(t); }
            if (entry.kind === 'event') { ensureToast(); paintToast(t); }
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
                paintStatus(t, []); paintHud(t); paintToast(t);
                return;
            }
            if (layer.width !== projector.width || layer.height !== projector.height) { layer.width = projector.width; layer.height = projector.height; }
            else if (painted) ctx.clearRect(0, 0, layer.width, layer.height);
            painted = false;
            const lines = [];
            for (const [name, source] of buffer.sources) {
                const selection = selectFrameResult(source.frames, displayed, t);
                // Only surface problems on the video itself; healthy sources stay out of the way.
                const problem = statusText(name, source, selection, displayed, t, { onlyProblems: true });
                if (problem) lines.push(problem);
                const draw = selection ? [selection.entry, ...source.events] : source.events;
                if (!draw.some(e => e.shapes.length)) continue;
                for (const pane of projector.panes) {
                    ctx.save();
                    ctx.beginPath(); ctx.rect(pane.x, pane.y, pane.width, pane.height); ctx.clip();
                    for (const entry of draw) drawShapes(ctx, entry, pane, projector.pixelRatio, scratch);
                    ctx.restore();
                }
                painted = true;
            }
            paintStatus(t, lines); paintHud(t); paintToast(t);
        },
        /** Viewer diagnostics (Setup -> Viewer diagnostics): stamps plus active analyzer sources. */
        diagnostics() {
            const t = now();
            const parts = [];
            if (!framesRead) parts.push('frame stamps: not read yet');
            else if (lastStamp === null || t - lastStampAt > 3000) parts.push(`frame stamps: none (${framesRead} read)`);
            else parts.push(`frame stamps: ${framesStamped}/${framesRead} read${stampStep !== null && stampStep < 2000 ? ` · step ${stampStep} ms` : ''}`);
            for (const [name, source] of buffer.sources) {
                const selection = selectFrameResult(source.frames, displayed, t);
                parts.push(statusText(name, source, selection, displayed, t));
            }
            return parts.join(' | ');
        },
        /** Replay mode: replace buffered entries with pre-normalized entries for the current playhead. */
        setSnapshot(entries) {
            const t = now();
            buffer.clear();
            if (entries?.length) ensureLayer();
            let hasHud = false, hasEvent = false;
            for (const entry of entries ?? []) {
                if (!entry) continue;
                buffer.add({ ...entry, receivedAt: t });
                if (entry.answers?.length) hasHud = true;
                if (entry.kind === 'event') hasEvent = true;
            }
            if (hasHud) ensureHud();
            if (hasEvent) ensureToast();
            paintHud(t); paintToast(t);
        },
        clear() {
            buffer.clear(); displayed = null;
            if (ctx && painted) { ctx.clearRect(0, 0, layer.width, layer.height); painted = false; }
            paintStatus(Infinity, []); statusAt = -Infinity;
            paintHud(Infinity); paintToast(Infinity);
        },
        dispose() { buffer.clear(); hudCards.clear(); layer?.remove(); status?.remove(); hud?.remove(); toast?.remove(); layer = ctx = status = hud = toast = null; },
    };
}

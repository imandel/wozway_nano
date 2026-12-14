import { afterEach, describe, expect, test } from 'bun:test';
import { DEFAULT_CALIBRATION, directionToPackedUV, packedUVToDirection, directionFromAngles, anglesFromDirection, rotationMatrix,
    transformRay, inverseTransformRay, projectionPanes, projectToPane, radians, lensGeometryForPreview } from '../frontend/projection-math.js';
import { normalizeAnalysis, selectFrameResult, selectHudResult, createResultBuffer, statusText, drawShapes, createAnalysisOverlay,
    humanizeKey, barTone, MATCH_WINDOW_MS, FALLBACK_MAX_AGE_MS, HUD_MAX_AGE_MS, EVENT_SHOW_MS, BUFFER_MS, MAX_SOURCES } from '../frontend/analysis-overlay.js';
import { createPackedViewer } from '../frontend/packed-viewer.js';

function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
const close = (a, b, digits = 9) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i], digits));

describe('directions', () => {
    test('[yaw, pitch] follows the viewer: yaw 0 front, +90 right, 180 back, pitch up', () => {
        close(directionFromAngles(0, 0), [0, 0, 1]); close(directionFromAngles(90, 0), [1, 0, 0]);
        close(directionFromAngles(180, 0), [0, 0, -1]); close(directionFromAngles(0, 90), [0, 1, 0]);
        const r = rng(1);
        for (let i = 0; i < 200; i++) {
            const yaw = r() * 360 - 180, pitch = r() * 178 - 89;
            close(directionFromAngles(yaw, pitch), transformRay(rotationMatrix(yaw, pitch), [0, 0, 1]));
            close(anglesFromDirection(directionFromAngles(yaw, pitch)), [yaw, pitch], 7);
        }
    });
    test('packedUVToDirection inverts directionToPackedUV for every lens option and the SDK circles', () => {
        const r = rng(2), sdk = lensGeometryForPreview('2_2652.627_2713.410_2682.850_-0.258_0.136_89.376_2652.890_8088.130_2715.940_0.165_0.035_91.062_10752_5376_1137');
        const options = [[DEFAULT_CALIBRATION, null], [{ ...DEFAULT_CALIBRATION, swap: true }, null], [{ ...DEFAULT_CALIBRATION, mirror: true, rotation: 37 }, null],
            [{ ...DEFAULT_CALIBRATION, lensFov: 190 }, null], [DEFAULT_CALIBRATION, sdk]];
        for (const [calibration, geometry] of options) for (let i = 0; i < 300; i++) {
            const d = directionFromAngles(r() * 360 - 180, r() * 180 - 90), uv = directionToPackedUV(d, calibration, geometry, 2);
            if (!uv.valid) continue;
            const back = packedUVToDirection(uv.u, uv.v, calibration, geometry, 2);
            // In the lens overlap (θ 90–100°) a pixel belongs to one lens; the direction is the same either way.
            close(back, d, 7);
        }
        expect(packedUVToDirection(0.02, 0.98)).toBeNull(); // the stamp corner is outside both lenses
        close(packedUVToDirection(.25, .5), [0, 0, 1]); close(packedUVToDirection(.75, .5), [0, 0, -1]);
    });
    test('inverseTransformRay undoes transformRay', () => {
        const m = rotationMatrix(30, -20, 75), v = [.2, -.5, .84];
        close(inverseTransformRay(m, transformRay(m, v)), v);
    });
});

// Shader math, forward: canvas pixel → camera direction (what FRAGMENT_SHADER samples there).
function shaderDirection(px, py, pane, view) {
    const uvx = (px - pane.x) / pane.width, uvy = (view.canvasHeight - py - pane.y) / pane.height;
    if (pane.kind === 'raw') {
        const scale = (pane.width / pane.height) / view.sourceAspect;
        const su = (uvx - .5) * Math.max(scale, 1) + .5, sv = (uvy - .5) * Math.max(1 / scale, 1) + .5;
        return packedUVToDirection(su, sv, view.calibration, view.geometry, view.sourceAspect);
    }
    const t = Math.tan(radians(view.fov) / 2), sx = (uvx * 2 - 1) * t, sy = (uvy * 2 - 1) * (pane.height / pane.width) * t;
    const n = Math.hypot(sx, sy, 1);
    return transformRay(view.mount, transformRay(view.look, [sx / n, sy / n, 1 / n]));
}
test('projectToPane puts a direction exactly where the shader draws it, in every view', () => {
    const r = rng(3), width = 1700, height = 900;
    for (const mode of ['front', 'rear', 'both', 'sphere', 'raw']) for (let i = 0; i < 40; i++) {
        const mount = rotationMatrix(r() * 60 - 30, r() * 40 - 20, r() * 360 - 180);
        for (const pane of projectionPanes(mode, width, height)) {
            const view = { mount, look: rotationMatrix(r() * 360 - 180, r() * 80 - 40), fov: 40 + r() * 90, calibration: DEFAULT_CALIBRATION,
                geometry: null, sourceAspect: 2, canvasHeight: height };
            const px = pane.x + pane.width * (.05 + .9 * r()), py = height - pane.y - pane.height * (.05 + .9 * r());
            const d = shaderDirection(px, py, pane, view);
            if (!d) continue; // raw letterbox / outside lenses
            const p = projectToPane(d, pane, view);
            // Raw shows the lens overlap ring (θ 90–100°) in both lenses: any pixel showing d is right.
            if (pane.kind === 'raw') close(shaderDirection(p[0], p[1], pane, view), d, 6);
            else { expect(p[0]).toBeCloseTo(px, 6); expect(p[1]).toBeCloseTo(py, 6); }
        }
    }
    const pane = projectionPanes('front', 800, 600)[0];
    const view = { mount: rotationMatrix(), look: rotationMatrix(), fov: 100, canvasHeight: 600, calibration: DEFAULT_CALIBRATION, geometry: null, sourceAspect: 2 };
    expect(projectToPane([0, 0, -1], pane, view)).toBeNull(); // behind the view
    const up = projectToPane(directionFromAngles(0, 20), pane, view);
    expect(up[1]).toBeLessThan(300); // up is up on the canvas (top-left origin)
});

describe('result selection', () => {
    const entry = (frame, receivedAt) => ({ frame, receivedAt, shapes: [] });
    test('newest result at or before the displayed frame, within 200 ms', () => {
        const entries = [entry(1000, 0), entry(1033, 10), entry(1066, 20), entry(1100, 30)];
        expect(selectFrameResult(entries, 1066, 40)).toMatchObject({ matched: true, delta: 0, entry: entries[2] });
        expect(selectFrameResult(entries, 1080, 40)).toMatchObject({ matched: true, delta: 14, entry: entries[2] });
        expect(selectFrameResult(entries, 1100 + MATCH_WINDOW_MS - 50, 40)).toMatchObject({ entry: entries[3], delta: MATCH_WINDOW_MS - 50 });
        expect(selectFrameResult(entries, 1100 + MATCH_WINDOW_MS + 1, 40)).toBeNull(); // stale for this frame
        expect(selectFrameResult(entries, 990, 40)).toBeNull(); // every result is ahead of the video: wait
    });
    test('matching works across the 2^32 wrap', () => {
        const entries = [entry(0xFFFFFFF0, 0), entry(0x00000010, 1)];
        expect(selectFrameResult(entries, 0x20, 2)).toMatchObject({ matched: true, delta: 0x10, entry: entries[1] });
        expect(selectFrameResult(entries, 0xFFFFFFF8, 2)).toMatchObject({ matched: true, delta: 8, entry: entries[0] });
    });
    test('without stamps: latest result if ≤ 500 ms old', () => {
        const entries = [entry(null, 0), entry(null, 100)];
        expect(selectFrameResult(entries, 5000, 300)).toMatchObject({ matched: false, entry: entries[1], age: 200 });
        expect(selectFrameResult(entries, null, 100 + FALLBACK_MAX_AGE_MS + 1)).toBeNull();
        const stamped = [entry(1000, 0)];
        expect(selectFrameResult(stamped, null, 100)).toMatchObject({ matched: false, entry: stamped[0] }); // display unstamped
    });
    test('buffer keeps 2 s per source and a bounded number of sources', () => {
        const buffer = createResultBuffer();
        for (let i = 0; i < 300; i++) buffer.add({ source: 'a', kind: 'frame', frame: i, receivedAt: i * 10, shapes: [] });
        expect(buffer.sources.get('a').frames.length).toBeLessThanOrEqual(128);
        buffer.prune(3000);
        expect(buffer.sources.get('a').frames.every(e => 3000 - e.receivedAt <= BUFFER_MS)).toBe(true);
        for (let i = 0; i < 40; i++) buffer.add({ source: `s${i}`, kind: 'frame', frame: 1, receivedAt: 4000 + i, shapes: [] });
        expect(buffer.sources.size).toBe(MAX_SOURCES);
        expect(buffer.sources.has('s39')).toBe(true);
        buffer.prune(20_000); expect(buffer.sources.size).toBe(0);
    });
    test('status says matched or not, and hides healthy sources when onlyProblems is set', () => {
        const source = { frames: [entry(1000, 0)], events: [], lastAt: 0 };
        expect(statusText('hands', source, { matched: true, delta: 66 }, 1066, 0)).toBe('hands · frame -66 ms');
        expect(statusText('hands', source, { matched: true, delta: 66 }, 1066, 0, { onlyProblems: true })).toBe('');
        expect(statusText('hands', source, { matched: false, age: 120 }, null, 0)).toBe('hands · unmatched · 120 ms old');
        expect(statusText('hands', source, null, 900, 0)).toBe('hands · ahead of video 100 ms');
        expect(statusText('hands', source, null, 5000, 1500)).toBe('hands · stale · 1.5 s');
    });
});

test('messages are normalized once, directions become vectors, junk is skipped', () => {
    const e = normalizeAnalysis({ type: 'analysis', source: 'hands-v1', kind: 'frame', frame: 3141592653, at: 1,
        shapes: [{ line: [[0, 0], [90, 0]], color: '#ffcc00', width: 2 }, { points: [[180, 0]] }, { label: 'hi', at: [0, 45] }, { points: 'x' }, null] }, 5);
    expect(e.frame).toBe(3141592653); expect(e.receivedAt).toBe(5);
    expect(e.shapes.map(s => s.type)).toEqual(['line', 'points', 'label']);
    close([...e.shapes[0].dirs], [0, 0, 1, 1, 0, 0]);
    expect(e.shapes[1].color).toMatch(/^#/); // default colour per source
    expect(normalizeAnalysis({ type: 'analysis', source: 'BAD', kind: 'frame' }, 0)).toBeNull();
    expect(normalizeAnalysis({ type: 'analysis', source: 'a', kind: 'frame', frame: -1, shapes: [] }, 0).frame).toBeNull();
});

function mockContext() {
    const calls = [];
    return { calls, ctx: new Proxy({}, { get: (o, k) => k in o ? o[k] : (...args) => { calls.push([k, ...args]); }, set: (o, k, v) => { o[k] = v; calls.push(['set', k, v]); return true; } }) };
}
test('drawShapes projects each shape; lines break behind the view and across the Raw lens seam', () => {
    const { ctx, calls } = mockContext();
    const entry = normalizeAnalysis({ type: 'analysis', source: 'a', kind: 'frame', shapes: [
        { line: [[0, 0], [10, 0], [180, 0], [20, 0]] }, { points: [[0, 0], [180, 0]], size: 4 }, { label: 'x', at: [0, 0] }] }, 0);
    const pane = { kind: 'front', x: 0, y: 0, width: 400, height: 300, project: (d, out) => d[2] > 0 ? (out[0] = 200 + 100 * d[0], out[1] = 150, out) : null };
    drawShapes(ctx, entry, pane, 2);
    expect(calls.filter(c => c[0] === 'moveTo').length).toBe(2 + 1); // line: 2 runs; points: 1 visible
    expect(calls.filter(c => c[0] === 'lineTo').length).toBe(1);
    expect(calls.filter(c => c[0] === 'arc').length).toBe(1);
    expect(calls.find(c => c[0] === 'fillText')).toEqual(['fillText', 'x', 200, 150]);
    expect(calls.find(c => c[0] === 'set' && c[1] === 'font')[2]).toContain('26px'); // DPR-scaled
    const raw = { ...pane, kind: 'raw', project: (d, out) => (out[0] = d[2] >= 0 ? 100 : 300, out[1] = 150, out) };
    const { ctx: c2, calls: rawCalls } = mockContext();
    drawShapes(c2, normalizeAnalysis({ type: 'analysis', source: 'a', kind: 'frame', shapes: [{ line: [[0, 0], [180, 0]] }] }, 0), raw, 1);
    expect(rawCalls.filter(c => c[0] === 'lineTo').length).toBe(0);
});

describe('overlay in the live viewer', () => {
    let restore = () => {};
    afterEach(() => restore());
    function dom() {
        const original = { document: globalThis.document, window: globalThis.window, ResizeObserver: globalThis.ResizeObserver };
        const created = [];
        const element = tag => {
            const { ctx, calls } = mockContext();
            const el = Object.assign(new EventTarget(), { tag, width: 0, height: 0, hidden: false, textContent: '', className: '', attrs: {}, calls,
                setAttribute(k, v) { this.attrs[k] = v; }, getContext: () => ctx, remove() { this.removed = true; } });
            created.push(el); return el;
        };
        const doc = Object.assign(new EventTarget(), { hidden: false, createElement: element });
        Object.assign(globalThis, { document: doc, window: Object.assign(new EventTarget(), { devicePixelRatio: 1 }), ResizeObserver: class { observe() {} disconnect() {} } });
        restore = () => Object.assign(globalThis, original);
        return { created, doc };
    }
    test('the overlay is created on the first result, draws matched results per pane and reports status', () => {
        const { created } = dom();
        let t = 0;
        const stage = { appended: [], append(...els) { this.appended.push(...els); } };
        const overlay = createAnalysisOverlay({ canvas: { parentElement: stage }, now: () => t });
        expect(overlay.wantsStamp()).toBe(true); // idle: once a second for diagnostics
        overlay.frame(1000); expect(overlay.wantsStamp()).toBe(false);
        expect(created).toHaveLength(0);
        overlay.receive({ type: 'analysis', source: 'hands', kind: 'frame', frame: 1000, at: 1, shapes: [{ points: [[0, 0]] }] });
        expect(created.map(e => e.tag)).toEqual(['canvas', 'div']);
        expect(stage.appended).toHaveLength(2); expect(overlay.wantsStamp()).toBe(true);
        const [layer, status] = created;
        const projected = [];
        const projector = { width: 800, height: 400, pixelRatio: 1, panes: [
            { kind: 'front', x: 0, y: 0, width: 400, height: 300, project: (d, out) => { projected.push('front'); out[0] = 1; out[1] = 2; return out; } },
            { kind: 'rear', x: 400, y: 0, width: 400, height: 300, project: (d, out) => { projected.push('rear'); return null; } }] };
        t = 10; overlay.frame(1033); overlay.draw(projector);
        expect(layer.width).toBe(800); expect(projected).toEqual(['front', 'rear']);
        expect(layer.calls.filter(c => c[0] === 'arc')).toHaveLength(1);
        // Healthy matched source stays out of the way on the video; full status lives in diagnostics().
        expect(status.hidden).toBe(true);
        expect(overlay.diagnostics()).toContain('hands · frame -33 ms');
        // A displayed frame 300 ms later: the result is stale for it, not drawn, and surfaced on the status banner.
        t = 400; overlay.frame(1333); projected.length = 0; overlay.draw(projector);
        expect(projected).toEqual([]);
        expect(status.hidden).toBe(false); expect(status.textContent).toContain('hands · stale');
        overlay.clear(); expect(status.hidden).toBe(true);
        overlay.dispose(); expect(layer.removed && status.removed).toBe(true);
    });
    test('slow decision sources render in the HUD past the 200 ms spatial window and event toasts show spoken prompts', () => {
        const { created } = dom();
        let t = 0;
        const stage = { appended: [], append(...els) { this.appended.push(...els); } };
        const overlay = createAnalysisOverlay({ canvas: { parentElement: stage }, now: () => t });
        const projector = { width: 800, height: 400, pixelRatio: 1, panes: [{ kind: 'front', x: 0, y: 0, width: 800, height: 400, project: () => null }] };
        // Decision reply for frame 1000 arrives when displayed frame is already 1600 (600 ms > MATCH_WINDOW_MS).
        t = 600; overlay.frame(1600);
        overlay.receive({ type: 'analysis', source: 'decisions-worn', kind: 'frame', frame: 1000, at: 1, shapes: [],
            data: { latency_ms: 520, tones: { good_time: 'good' }, answers: {
                good_time: { type: 'noul', noul: 0.82, confidence: 0.82 },
                object: { type: 'choice', choice: 'cup_or_bottle', confidence: 0.91 },
                clutter: { type: 'score', score: 1.5, max: 3, confidence: 0.7 },
            } } });
        overlay.draw(projector);
        const status = created.find(e => e.className === 'analysis-status');
        const hud = created.find(e => e.className === 'analysis-hud');
        expect(hud).toBeDefined(); expect(hud.hidden).toBe(false);
        expect(hud.textContent).toContain('good_time 82%');
        expect(hud.textContent).toContain('object cup_or_bottle');
        // Healthy HUD source keeps the error/status overlay hidden; latency stays in diagnostics().
        expect(status.hidden).toBe(true);
        expect(overlay.diagnostics()).toContain('decisions-worn · 520 ms');
        // Still visible 2 s later; hidden after HUD_MAX_AGE_MS.
        t = 2600; overlay.frame(3600); overlay.draw(projector); expect(hud.hidden).toBe(false);
        t = 600 + HUD_MAX_AGE_MS + 100; overlay.frame(7000); overlay.draw(projector); expect(hud.hidden).toBe(true);
        // Event toast with spoken prompt appears and expires after EVENT_SHOW_MS.
        overlay.receive({ type: 'analysis', source: 'decisions-worn', kind: 'event', name: 'trigger.good_time_ready', frame: 7000, at: 2,
            shapes: [], data: { prompt: 'Looks like you have a moment.' } });
        const toast = created.find(e => e.className === 'analysis-toast');
        expect(toast).toBeDefined(); expect(toast.hidden).toBe(false);
        expect(toast.textContent).toContain('Looks like you have a moment.');
        t += EVENT_SHOW_MS + 50; overlay.draw(projector); expect(toast.hidden).toBe(true);
        overlay.dispose(); expect(hud.removed && toast.removed).toBe(true);
    });
    test('HUD normalizes Clairic number, text, boolean, estimate and list fields and skips nulls', () => {
        const entry = normalizeAnalysis({ type: 'analysis', source: 'decisions-room', kind: 'frame', frame: 1000, at: 1, shapes: [],
            data: { answers: {
                people: { type: 'number', value: 14, confidence: 0.9 },
                standing: { type: 'number', value: 2 },
                scene: { type: 'text', value: 'conference room talk' },
                empty: { type: 'text', value: null },
                active: { type: 'boolean', value: true, confidence: 0.95 },
                objects: { type: 'list', value: ['laptop', 'coffee cup'] },
            } } }, 10);
        expect(entry.answers.map(a => `${a.key}:${a.type}`)).toEqual(['people:number', 'standing:number', 'scene:text', 'active:boolean', 'objects:text']);
        expect(entry.answers.find(a => a.key === 'objects').value).toBe('laptop, coffee cup');
    });
    test('humanizeKey and barTone map question keys and polarities cleanly', () => {
        expect(humanizeKey('good_time_ready')).toBe('Good time ready');
        expect(humanizeKey('trigger.good_time_ready')).toBe('Good time ready');
        expect(humanizeKey('gesture.thumb_up')).toBe('Thumb up');
        expect(barTone(0.8, 'good')).toBe('good'); expect(barTone(0.5, 'good')).toBe('warn'); expect(barTone(0.2, 'good')).toBe('bad');
        expect(barTone(0.8, 'alert')).toBe('bad'); expect(barTone(0.2, 'alert')).toBe('muted');
        expect(barTone(0.7, 'neutral')).toBe('accent'); expect(barTone(0.3, 'neutral')).toBe('muted');
    });
    test('packed viewer hands the overlay each new frame and a projector matching its panes and mount', () => {
        dom();
        const gl = new Proxy({ getShaderParameter: () => true, getProgramParameter: () => true, getAttribLocation: () => 0, getUniformLocation: (_, k) => k },
            { get: (o, k) => k in o ? o[k] : () => ({}) });
        const canvas = Object.assign(new EventTarget(), { width: 0, height: 0, getContext: () => gl, getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 600, width: 1200, height: 600 }), focus() {}, setPointerCapture() {} });
        let callback = null;
        const video = Object.assign(new EventTarget(), { paused: true, readyState: 2, videoWidth: 1920, videoHeight: 960,
            requestVideoFrameCallback(fn) { callback = fn; return 1; }, cancelVideoFrameCallback() { callback = null; } });
        const frames = [], projectors = [];
        const overlay = { wantsStamp: () => true, frame: s => frames.push(s), draw: p => projectors.push(p) };
        const viewer = createPackedViewer(video, canvas, { overlay });
        try {
            const uploads = frames.length;
            callback(0, { mediaTime: 0, presentedFrames: 1 });
            expect(frames.length).toBe(uploads + 1); expect(frames.at(-1)).toBeNull(); // mock GL: no readable stamp
            viewer.setMode('both');
            const p = projectors.at(-1);
            expect(p.panes.map(x => x.kind)).toEqual(['front', 'rear']); expect(p.width).toBe(1200);
            const centre = (pane, d) => { const out = pane.project(d, [0, 0]); expect(out[0]).toBeCloseTo(pane.x + pane.width / 2, 6); expect(out[1]).toBeCloseTo(pane.y + pane.height / 2, 6); };
            centre(p.panes[0], [0, 0, 1]); centre(p.panes[1], [0, 0, -1]);
            viewer.setMount({ yaw: 30 }); // mount rotates where the camera frame lands on screen
            const q = projectors.at(-1);
            centre(q.panes[0], directionFromAngles(30, 0));
            viewer.setMode('raw');
            const raw = projectors.at(-1).panes[0].project([0, 0, 1], [0, 0]);
            expect(raw[0]).toBeCloseTo(1200 * .25, 6); expect(raw[1]).toBeCloseTo(300, 6);
            const before = frames.length; viewer.setMode('sphere'); expect(frames.length).toBe(before); // no new frame, no stamp read
        } finally { viewer.dispose(); }
    });
});

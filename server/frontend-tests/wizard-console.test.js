import { expect, test } from 'bun:test';
import { sendSpeech } from '../frontend/speech-panel.js';
import { sessionHint, cameraFlags } from '../frontend/camera-panel.js';
import { previewMessage } from '../frontend/live-viewer.js';

test('speech only reports sent when the phone is connected and transport accepts it', () => {
    const sent = [];
    const send = (action, options) => { sent.push({ action, ...options }); return true; };
    expect(sendSpeech(' hello ', true, send)).toEqual({ ok: true, text: 'hello', message: 'Sent · unconfirmed' });
    expect(sent).toEqual([{ action: 'speak', text: 'hello' }]);
    expect(sendSpeech('hello', false, send).ok).toBe(false);
    expect(sent).toHaveLength(1);
    expect(sendSpeech('hello', true, () => false).message).toContain('not been sent');
    expect(sendSpeech('hello', true, () => { throw Error('lost'); }).ok).toBe(false);
});
test('speech validates blank, wrong type and oversized messages before sending', () => {
    let sends = 0; const send = () => { sends++; return true; };
    for (const text of ['', '  ', null, {}, 'a'.repeat(2001)]) expect(sendSpeech(text, true, send).ok).toBe(false);
    expect(sends).toBe(0); expect(sendSpeech('a'.repeat(2000), true, send).ok).toBe(true);
});
test('session copy distinguishes external capture, unknown health and recording ownership', () => {
    const d = { connected: true, stateKnown: true, camera: 'connected', stream: 'idle', session: 'active' };
    const s = { timestamp: 100, health: { sampledAt: 100, capture: 'RECORDING' }, ownedId: null };
    expect(sessionHint(d, cameraFlags(s, d, 100, 101), s)).toContain('External recording');
    s.ownedId = 'continuous-owner';
    expect(sessionHint(d, cameraFlags(s, d, 100, 16000), s)).toContain('unverified');
    expect(sessionHint({ ...d, connected: false }, {}, s)).toContain('Phone offline');
    expect(sessionHint({ ...d, session: 'ending' }, {}, s)).toContain('SD finalization');
    expect(sessionHint({ ...d, session: 'starting' }, {}, s)).toContain('Starting SD → live');
});
test('preview empty and stale states never imply that camera recording has ended', () => {
    const p = { key: 'test', connected: true, phonePresent: true, age: .1 };
    expect(previewMessage(p)).toBe('');
    expect(previewMessage({ ...p, age: null })).toBe('Awaiting video');
    expect(previewMessage({ ...p, age: 3.4 })).toContain('SD independent');
    expect(previewMessage({ ...p, connected: false })).toContain('SD independent');
    expect(previewMessage({ ...p, phonePresent: false })).toBe('No phone upload');
    expect(previewMessage({ ...p, key: '' })).toContain('key required');
});
test('session controls and telemetry stay exposed and only secondary work collapses', async () => {
    const html = await Bun.file(new URL('../frontend/index.html', import.meta.url)).text();
    expect(html.indexOf('id="btn-stop-stream"')).toBeLessThan(html.indexOf('<main'));
    for (const id of ['device-details', 'phrases-details', 'recordings-panel']) {
        const tag = html.match(new RegExp(`<details[^>]+id="${id}"[^>]*>`))?.[0];
        expect(tag).toBeDefined(); expect(tag).not.toMatch(/\sopen[\s>]/);
    }
    expect(html).toContain('<section id="context-panel"');
    expect(html.indexOf('id="context-panel"')).toBeLessThan(html.indexOf('</main>'));
    expect(html).not.toContain('Speak through the phone');
    expect(html).not.toContain('Message to say aloud');
    for (const id of ['speed-plot', 'accel-plot', 'map', 'sd-free', 'sd-profile']) expect(html).toContain(`id="${id}"`);
    expect(html).toContain('for="chat-input"'); expect(html).toContain('id="speak-submit"');
    expect((html.match(/<video\b/g) || [])).toHaveLength(1);
    expect(html).toContain('href="wizard.css"');
    // The console no longer ships or links any legacy player, importer or MediaMTX asset.
    expect(html).not.toMatch(/playback\.html|style\.css|reader\.js|ZIP/i);
    expect(await Bun.file(new URL('../frontend/playback.html', import.meta.url)).exists()).toBe(false);
    expect(await Bun.file(new URL('../frontend/style.css', import.meta.url)).exists()).toBe(false);
});
test('live and saved projection expose fixed presets, free Sphere and shared mount controls, not guessed optical calibration', async () => {
    const { projectionControls } = await import('../frontend/packed-viewer.js');
    const controls=projectionControls();
    for (const mode of ['raw','front','rear','sphere','both']) expect(controls).toContain(`<option value="${mode}"`);
    expect(controls).toContain('data-fov');expect(controls).toContain('Zoom: horizontal field of view of the selected view');
    for(const key of ['yaw','pitch','roll'])expect(controls).toContain(`data-mount="${key}"`);
    expect(controls).toContain('data-reset-mount');expect(controls).not.toContain('data-calibration');
});
test('sensor strips share a time window despite different stream rates or stale GPS', async () => {
    const { sensorWindow } = await import('../frontend/sensors.js');
    expect(sensorWindow([{time:10000}], [{time:10500}])).toEqual([-9500,10500]);
    expect(sensorWindow([{time:10000}], [{time:45000}])).toEqual([25000,45000]);
    expect(sensorWindow([], [{time:50000}])).toEqual([30000,50000]);
    expect(sensorWindow([{time:60000}], [])).toEqual([40000,60000]);
});
test('recording quality, unit choice, phrase editing and cumulative counters reside in Setup', async () => {
    const html=await Bun.file(new URL('../frontend/index.html',import.meta.url)).text();
    const setup=html.slice(html.indexOf('<details id="device-details"'),html.indexOf('<main'));
    const main=html.slice(html.indexOf('<main'),html.indexOf('</main>'));
    for(const id of ['recording-profile','units-toggle','phrases-textarea','sayings','viewer-stats','audio-route']){
        expect(setup).toContain(`id="${id}"`);expect(main).not.toContain(`id="${id}"`);
    }
    // Landmarks keep accessible names, but the working area shows data instead of restating each region.
    for (const id of ['live-title', 'telemetry-title', 'speech-title']) {
        expect(main).toMatch(new RegExp(`id="${id}"[^>]*class="sr-only"`));
    }
    const visible = main.replace(/<(\w+)[^>]*class="sr-only"[^>]*>.*?<\/\1>/gs, '');
    expect(visible).not.toMatch(/>\s*(Video|Map|Location|Telemetry|TTS|Phrases)\s*</);
    expect(main).toContain('id="viewer-toggle"');expect(main).not.toContain('id="join-viewer"');expect(main).not.toContain('id="leave-viewer"');
    for(const id of ['viewer-summary','talk','chat-input','phrase-buttons','speed-plot','accel-plot'])expect(main).toContain(`id="${id}"`);
});
test('saved and recent phrases stay visible as scrollable columns', async () => {
    const html = await Bun.file(new URL('../frontend/index.html', import.meta.url)).text();
    const main = html.slice(html.indexOf('<main'), html.indexOf('</main>'));
    const speech = main.slice(main.indexOf('id="speech-panel"'));
    for (const id of ['phrase-buttons', 'chat-messages']) {
        const before = speech.slice(0, speech.indexOf(`id="${id}"`));
        // Neither list may sit inside a collapsed disclosure.
        expect((before.match(/<details/g) || []).length).toBe((before.match(/<\/details>/g) || []).length);
    }
    expect(speech).toContain('id="saved-label"');
    expect(speech).toContain('id="recent-label"');
    const css = await Bun.file(new URL('../frontend/wizard.css', import.meta.url)).text();
    // Vertical lists that scroll inside their own column, as before; the page may scroll for the rest.
    expect(css).toMatch(/\.button-list \{[^}]*flex-direction: column/);
    expect(css).toMatch(/\.phrase-scroll \{[^}]*overflow-y: auto/);
    expect(css).not.toMatch(/body \{[^}]*height: 100dvh/);
});
test('card maintenance is offered only for a settled, owned, idle camera', async () => {
    const { storageActions } = await import('../frontend/camera-panel.js');
    const device = { connected: true, stateKnown: true, camera: 'connected', stream: 'idle', session: 'idle' };
    const status = { recordTotal: 6, archivedCount: 5, pendingSync: 1, ownedId: null, health: { serial: 'CAM123', capture: 'IDLE' } };
    const settled = storageActions(status, device, { fresh: true, idle: true, mediaIdle: true });
    expect(settled).toMatchObject({ archived: 5, pending: 1, canSync: true, canDelete: true, canFormat: true, serial: 'CAM123' });
    expect(settled.summary).toBe('6 on card · 5 archived · 1 unarchived');
    // Recording, an owned master, live media, an unknown app or a disconnected phone all refuse.
    for (const [s, d, f] of [
        [status, device, { fresh: true, idle: false, mediaIdle: true }],
        [{ ...status, ownedId: 'owned' }, device, { fresh: true, idle: true, mediaIdle: true }],
        [status, device, { fresh: true, idle: true, mediaIdle: false }],
        [status, { ...device, session: 'active' }, { fresh: true, idle: true, mediaIdle: true }],
        [status, { ...device, connected: false }, { fresh: true, idle: true, mediaIdle: true }],
    ]) {
        const a = storageActions(s, d, f);
        expect([a.canSync, a.canDelete, a.canFormat]).toEqual([false, false, false]);
    }
    expect(storageActions(null, device, { fresh: false, idle: false, mediaIdle: true }).summary).toBe('—');
    const html = await Bun.file(new URL('../frontend/index.html', import.meta.url)).text();
    for (const id of ['btn-sync-recordings', 'btn-delete-archived', 'btn-format-storage'])
        expect(html.slice(html.indexOf('<details id="device-details"'), html.indexOf('<main'))).toContain(`id="${id}"`);
});
test('diagnostics render every machine phase, the journal and a held setup boundary', async () => {
    const { rigPhases } = await import('../frontend/management.js');
    const healthy = rigPhases({ cameraPhase: 'CONNECTED', mediaPhase: 'live', sessionPhase: 'active',
        journal: { available: true, records: 3, owned: true, uncertain: 0, pendingSync: 2, captureState: 'RECORDING' } });
    expect(healthy).toBe('camera CONNECTED · media live · session active · capture RECORDING · 3 records · owned · 0 uncertain · 2 unarchived');
    // The state that made a refusing service look like a dead app must be impossible to miss.
    const stuck = rigPhases({ cameraPhase: 'IDLE', mediaPhase: 'idle', sessionPhase: 'idle', configurationBoundaryHeld: true,
        journal: { available: true, records: 1, owned: false, uncertain: 1, pendingSync: 1, captureState: 'RECORDING' } });
    expect(stuck).toContain('setup reserved by service');
    expect(stuck).toContain('unowned');
    expect(stuck).toContain('1 uncertain');
    expect(rigPhases({ cameraPhase: 'FAILED', mediaPhase: 'error', sessionPhase: 'error', mediaError: 'Microphone capture stopped' }))
        .toContain('media error: Microphone capture stopped');
    expect(rigPhases(null)).toBe('');
});
test('card headroom reads as recording time and routine polling never claims the status line', async () => {
    const { cardRemaining, createCameraPanel } = await import('../frontend/camera-panel.js');
    expect(cardRemaining({ remainingSeconds: 1090 })).toBe('18 min left');
    expect(cardRemaining({ remainingSeconds: 45 })).toBe('45 s left');
    expect(cardRemaining({ remainingSeconds: 7500 })).toBe('2 h 5 min left');
    expect(cardRemaining({ freeBytes: 13835960320, profile: '8k30' })).toBe('~15 min left');
    expect(cardRemaining({})).toBe('—');
    const nodes = new Map();
    const root = { querySelector(id) { if (!nodes.has(id)) nodes.set(id, { dataset: {}, textContent: '', disabled: false }); return nodes.get(id); } };
    const device = { connected: true, stateKnown: true, camera: 'connected', stream: 'idle', session: 'idle' };
    const panel = createCameraPanel(root, () => device);
    try {
        const health = { sampledAt: Date.now(), capture: 'IDLE', remainingSeconds: 600, profile: '8k30' };
        panel.receive({ timestamp: Date.now(), health, operation: 'refresh_camera' });
        expect(root.querySelector('#camera-operation').textContent).toBe('');   // background polling stays quiet
        expect(root.querySelector('#sd-free').textContent).toBe('10 min left');
        panel.receive({ timestamp: Date.now(), health, operation: 'format_storage' });
        expect(root.querySelector('#camera-operation').textContent).toBe('format storage…');
    } finally { panel.dispose(); }
});
test('the two-pane view is offered and drives its own projection mode', async () => {
    const { projectionControls } = await import('../frontend/packed-viewer.js');
    expect(projectionControls()).toContain('<option value="both"');
    const css = await Bun.file(new URL('../frontend/wizard.css', import.meta.url)).text();
    // Status lines keep their space so appearing text cannot shove the console down.
    expect(css).toMatch(/#camera-operation, #camera-ops-error \{[^}]*min-height/);
});
test('a hidden tab reports paused rendering rather than stale video', async () => {
    const { previewMessage } = await import('../frontend/live-viewer.js');
    const live = { key: 'k', connected: true, phonePresent: true, age: 9 };
    expect(previewMessage(live)).toContain('Video stale');
    // Rendering stops by design when the tab is hidden; that is not a fault to chase.
    expect(previewMessage({ ...live, hidden: true })).toBe('Rendering paused · this tab is hidden');
    expect(previewMessage({ ...live, age: null, hidden: true })).toBe('Rendering paused · this tab is hidden');
    // A hidden tab never masks a real disconnection.
    expect(previewMessage({ ...live, connected: false, hidden: true })).toContain('SD independent');
    expect(previewMessage({ ...live, phonePresent: false, hidden: true })).toBe('No phone upload');
});
test('the viewer names reception faults the operator cannot otherwise see', async () => {
    const { receiveFault } = await import('../frontend/live-viewer.js');
    const at = 1_000_000;
    const base = { at, framesReceived: 0, totalFreezesDuration: 0, packetsReceived: 0, packetsLost: 0 };
    const after = (s, over = 3) => ({ ...base, at: at + over * 1000, ...s });

    // Healthy reception stays quiet: 30 fps, no freeze, no loss.
    expect(receiveFault(base, after({ framesReceived: 90, packetsReceived: 3000 }))).toBeNull();
    // A freeze is reported in seconds, because that is what was watched.
    expect(receiveFault(base, after({ framesReceived: 40, totalFreezesDuration: 1.4, packetsReceived: 2000 })))
        .toBe('Video froze 1.4s of the last 3s · SD independent');
    // Nothing arriving at all is distinct from arriving slowly.
    expect(receiveFault(base, after({}))).toBe('No video arriving for 3s · SD independent');
    expect(receiveFault(base, after({ framesReceived: 9, packetsReceived: 400 }))).toBe('Video at 3.0 fps · SD independent');
    expect(receiveFault(base, after({ framesReceived: 60, packetsReceived: 1800, packetsLost: 120 })))
        .toBe('Losing 6.3% of video packets · SD independent');
    expect(receiveFault(base, after({ framesReceived: 30, packetsReceived: 1500 }))).toBe('Video slow: 10 fps · SD independent');
    // Every message says SD is unaffected: video trouble must never read as lost recording.
    for (const s of [{ totalFreezesDuration: 2 }, {}, { framesReceived: 9, packetsReceived: 400 }])
        expect(receiveFault(base, after(s))).toContain('SD independent');
    // Missing or too-close samples are not evidence.
    expect(receiveFault(null, after({}))).toBeNull();
    expect(receiveFault(base, { ...base, at: at + 200 })).toBeNull();
});
test('the reception line never outlives the stream it describes', async () => {
    const { createLiveViewer } = await import('../frontend/live-viewer.js');
    const nodes = {};
    const doc = { hidden: false, getElementById: id => nodes[id] ??= { textContent: '', dataset: {}, style: {}, classList: { toggle() {}, add() {}, remove() {} }, addEventListener() {}, removeEventListener() {}, querySelector: () => null, appendChild() {}, children: [] } };
    expect(typeof createLiveViewer).toBe('function');
    // The line is cleared on teardown, so a stale "receiving normally" cannot survive a lost track.
    const source = await Bun.file(new URL('../frontend/live-viewer.js', import.meta.url)).text();
    expect(source).toContain("paintReceive(null, 'no video track')");
    expect(source).toMatch(/receiveNode\.textContent = ''/);
    // Absence is reported as a fault, and still says SD is unaffected.
    expect(source).toContain('`${absent} · SD independent`');
    void doc;
});
test('camera thermal state is reported, and silence reads as never reported', async () => {
    const panel = await Bun.file(new URL('../frontend/camera-panel.js', import.meta.url)).text();
    // The SDK only notifies on change; a blank must never be shown as if it meant "cool".
    expect(panel).toContain("h.temperature ?? 'not reported'");
    expect(panel).toContain('temperatureAgeMs');
    const status = await Bun.file(new URL('../camera-status.ts', import.meta.url)).text();
    expect(status).toContain('temperatureAgeMs');
});
test('every element the console addresses exists in the page', async () => {
    // A removed section once left main.js writing innerHTML to null, which killed the whole console
    // while every other test still passed. Ids are a contract between markup and modules.
    const dir = new URL('../frontend/', import.meta.url);
    const html = await Bun.file(new URL('index.html', dir)).text();
    const present = new Set([...html.matchAll(/id="([^"]+)"/g)].map(m => m[1]));
    const created = new Set();   // ids built at runtime by modules that own their own markup
    const missing = [];
    for (const file of ['entry.js', 'remote.js', 'main.js', 'live-viewer.js', 'camera-panel.js', 'management.js', 'speech-panel.js', 'sensors.js', 'recordings.js', 'device-state.js', 'hold-to-talk.js', 'packed-viewer.js']) {
        const source = await Bun.file(new URL(file, dir)).text();
        for (const m of source.matchAll(/id="([a-z0-9-]+)"/g)) created.add(m[1]);
        for (const m of source.matchAll(/(?:getElementById|\bel)\(\s*'([a-z0-9-]+)'\s*\)/g))
            if (!present.has(m[1]) && !created.has(m[1])) missing.push(`${file}: #${m[1]}`);
    }
    expect(missing).toEqual([]);
});
test('OpenFreeMap attribution stays available in a collapsed MapLibre control', async () => {
    const source = await Bun.file(new URL('../frontend/main.js', import.meta.url)).text();
    const map = source.slice(source.indexOf('const map = new maplibregl.Map({'), source.indexOf("const gpsTrail =", source.indexOf('const map = new maplibregl.Map({')));
    expect(map).toContain("style: 'https://tiles.openfreemap.org/styles/bright'");
    expect(map).toContain('attributionControl: { compact: true }');
    expect(map).toContain("map.on('styledata', collapseMapAttribution)");
    expect(map).toContain("map.on('sourcedata', collapseMapAttribution)");
    expect(map).toContain("querySelector('.maplibregl-ctrl-attrib.maplibregl-compact')");
    expect(map).toContain("if (!credits?.textContent.trim()) return;");
    expect(map).toContain("classList.remove('maplibregl-compact-show')");
    expect(map).toContain("removeAttribute('open')");
    expect(map).toContain("map.off('styledata', collapseMapAttribution)");
    expect(map).toContain("map.off('sourcedata', collapseMapAttribution)");
    expect(map).not.toContain('attributionControl: false');
});
test('paused rendering and stale baselines never masquerade as freezes', async () => {
    const { receiveFault } = await import('../frontend/live-viewer.js');
    const at = 5_000_000;
    const base = { at, hidden: false, framesReceived: 0, totalFreezesDuration: 0, packetsReceived: 0, packetsLost: 0 };
    // Observed on the rig: "Video froze 19.9s of the last 3s" - freeze time accrued while the tab
    // was hidden and rendering was paused by design. A freeze cannot exceed the window that saw it.
    expect(receiveFault(base, { ...base, at: at + 3000, totalFreezesDuration: 19.9, packetsReceived: 3000 })).toBeNull();
    // A hidden sample at either end is not evidence about the stream.
    expect(receiveFault({ ...base, hidden: true }, { ...base, at: at + 3000, totalFreezesDuration: 2, packetsReceived: 100 })).toBeNull();
    expect(receiveFault(base, { ...base, at: at + 3000, hidden: true, totalFreezesDuration: 2, packetsReceived: 100 })).toBeNull();
    // A real freeze inside a visible window is still reported, exactly as measured.
    expect(receiveFault(base, { ...base, at: at + 3000, totalFreezesDuration: 1.2, framesReceived: 40, packetsReceived: 2000 }))
        .toBe('Video froze 1.2s of the last 3s · SD independent');
});
test('a viewer left with no video after a republish rejoins itself, bounded', async () => {
    const source = await Bun.file(new URL('../frontend/live-viewer.js', import.meta.url)).text();
    const { VIDEO_MISSING_MS, REJOIN_INTERVAL_MS } = await import('../frontend/live-viewer.js');
    // Long enough that an ordinary track swap is not disturbed; short enough that nobody stares.
    expect(VIDEO_MISSING_MS).toBeGreaterThanOrEqual(8_000);
    expect(VIDEO_MISSING_MS).toBeLessThanOrEqual(20_000);
    // Rejoining must be rate limited: a rig with no publisher must not be hammered.
    expect(REJOIN_INTERVAL_MS).toBeGreaterThanOrEqual(VIDEO_MISSING_MS * 2);
    // Only when the phone is present: absence of a publisher is reported, never retried at.
    expect(source).toContain('!phonePresent');
    expect(source).toContain('rejoining');
    expect(source).toMatch(/if \(videoWatch\) \{ clearInterval\(videoWatch\); videoWatch = null; \}/);
});
test('status lines and the audio button reserve their space so the video never jumps', async () => {
    const css = await Bun.file(new URL('../frontend/wizard.css', import.meta.url)).text();
    // "Enable sound" appearing used to resize the picture mid-observation.
    expect(css).toMatch(/#viewer-error \{[^}]*min-height: 1\.5em/);
    expect(css).toMatch(/\.viewer-receive \{[^}]*min-height: 1\.5em/);
    expect(css).toMatch(/#listen \{[^}]*min-width: \d+px/);
});
test('the missing-video watchdog only uses state that exists where it runs', async () => {
    // It first referenced a helper scoped inside join(), so it threw every two seconds and the
    // console never healed itself. The server-side fault log is what surfaced it.
    const source = await Bun.file(new URL('../frontend/live-viewer.js', import.meta.url)).text();
    const watchdog = source.slice(source.indexOf('function watchForMissingVideo'), source.indexOf('/** Rendering can pause'));
    expect(watchdog).not.toContain('active()');
    expect(watchdog).toContain('disposed');
    // Names it uses must be declared in the viewer scope, not inside a nested closure.
    for (const name of ['room', 'phonePresent', 'selectedVideo', 'videoMissingSince', 'lastRejoinAt'])
        expect(source).toMatch(new RegExp(`(let|const)[^\\n]*\\b${name}\\b`));
});
test('lens calibration is shown verbatim as evidence, never as a control', async () => {
    const panel = await Bun.file(new URL('../frontend/camera-panel.js', import.meta.url)).text();
    const html = await Bun.file(new URL('../frontend/index.html', import.meta.url)).text();
    // Read-only: the calibration display must not reintroduce the adjustment inputs we removed.
    expect(html).toContain('id="lens-report"');
    expect(html).not.toContain('data-calibration');
    expect(panel).toContain("Last SDK preview report");
    expect(panel).toContain("Explicit camera query (diagnostics only)");
    // Values are printed as received, because their format is the camera's, not ours to interpret.
    expect(panel).toContain("Object.entries(value)");
});
test('the operator hears about a filling card while there is still time to act', async () => {
    const { sessionHint, CARD_WARNING_SECONDS } = await import('../frontend/camera-panel.js');
    const device = { connected: true, stateKnown: true, session: 'active', camera: 'connected' };
    const flags = { fresh: true, idle: false };
    const at = seconds => sessionHint(device, flags, { ownedId: 'x', health: { capture: 'RECORDING', remainingSeconds: seconds } });
    // Plenty of card: nothing to say beyond the state.
    expect(at(3600)).toBe('Recording this session');
    // Inside the warning window the time is stated, because the camera will stop by itself.
    expect(at(540)).toBe('Recording · card full in 9 min');
    expect(at(30)).toBe('Recording · card full in 1 min');
    expect(CARD_WARNING_SECONDS).toBe(600);
    // Unknown remaining time is not a warning: absence of data is not evidence of a full card.
    expect(sessionHint(device, flags, { ownedId: 'x', health: { capture: 'RECORDING' } })).toBe('Recording this session');
});
test('?monitor=1 spares a metered laptop link without changing anything the phone does', async () => {
    const { monitorOnly } = await import('../frontend/live-viewer.js');
    expect(monitorOnly('?monitor=1')).toBe(true);
    expect(monitorOnly('?monitor=0')).toBe(false);
    expect(monitorOnly('')).toBe(false);
    const source = await Bun.file(new URL('../frontend/live-viewer.js', import.meta.url)).text();
    // Video is dropped on the viewer side only: the publication is what gets watched instead.
    expect(source).toContain('publication.setSubscribed(false)');
    expect(source).toContain("'Phone stopped publishing video · SD independent'");
    // The self-healing rejoin must not treat deliberate non-subscription as a fault to repair.
    expect(source).toMatch(/if \(disposed \|\| monitor \|\|/);
    // Nothing in the phone or server changed for this: it is a viewer flag, not a protocol change.
    const server = await Bun.file(new URL('../index.ts', import.meta.url)).text();
    expect(server).not.toContain('monitor');
});
test('acceleration means braking and cornering, not potholes and not a²/2g', async () => {
    const { horizontalAcceleration } = await import('../frontend/sensors.js');
    const g = [0, 0, 9.81];
    // Parked: nothing.
    expect(horizontalAcceleration([0, 0, 9.81], g)).toBeCloseTo(0, 5);
    // A 2 m/s² brake, phone flat: the old |a|-g formula showed 0.20; this shows 2.0.
    expect(horizontalAcceleration([2, 0, 9.81], g)).toBeCloseTo(2, 5);
    expect(Math.hypot(2, 0, 9.81) - 9.81).toBeCloseTo(0.2, 1);
    // A 3 m/s² vertical bump is along gravity and does not read as driving acceleration.
    expect(horizontalAcceleration([0, 0, 12.81], g)).toBeCloseTo(0, 5);
    // A tilted phone (the rig reads gravity as [-0.34, -3.13, 9.26]) still resolves a brake cleanly.
    const tilted = [-0.34, -3.13, 9.26];
    expect(horizontalAcceleration(tilted, tilted)).toBeCloseTo(0, 5);
    expect(horizontalAcceleration([tilted[0] + 2, tilted[1], tilted[2]], tilted)).toBeCloseTo(2, 1);
    // No gravity estimate yet: no number, rather than a wrong one.
    expect(horizontalAcceleration([1, 2, 3], [0, 0, 0])).toBeNull();
});

test('speed from a network fix is marked as such', async () => {
    const { SPEED_TRUST_ACCURACY_M } = await import('../frontend/sensors.js');
    // Observed parked under cover: accuracy 248 m, speed 4e-9. Doppler speed needs a GNSS fix.
    expect(SPEED_TRUST_ACCURACY_M).toBe(50);
    // An untrusted fix shows no number at all, and a reading is held only briefly after the last fix.
    const { SPEED_HOLD_MS } = await import('../frontend/sensors.js');
    expect(SPEED_HOLD_MS).toBeLessThanOrEqual(2000);
    const source = await Bun.file(new URL('../frontend/sensors.js', import.meta.url)).text();
    expect(source).toContain("speedFresh && speedTrusted ? speedUnits.convert");
    expect(source).toContain("fix ±");
    expect(source).toContain("dataset.untrusted");
    const main = await Bun.file(new URL('../frontend/main.js', import.meta.url)).text();
    expect(main).toContain('pushSpeed(now, data.location.speed, data.location.accuracy)');
});
test('format warns and confirms; the serial the phone demands comes from the camera, not a text box', async () => {
    const html = await Bun.file(new URL('../frontend/index.html', import.meta.url)).text();
    const panel = await Bun.file(new URL('../frontend/camera-panel.js', import.meta.url)).text();
    expect(html).not.toContain('format-confirm');
    expect(html).not.toContain('type the camera serial');
    expect(html).not.toContain('Applies to the next session');
    // The phone-side guard is unchanged: format_storage still carries confirm = serial.
    expect(panel).toContain("send('format_storage', { confirm: serial })");
    expect(panel).toContain('Erase the entire card?');
    expect(panel).toContain('This cannot be undone');
});
test('protection warnings reach the operator through the relay', async () => {
    const { rigPhases } = await import('../frontend/management.js');
    const line = rigPhases({ cameraPhase: 'CONNECTED', mediaPhase: 'live', sessionPhase: 'active',
        protections: { wakeLock: true, wifiLock: false, onWifi: true, warnings: ['Wi-Fi may enter power save: Wi-Fi lock not held — expect video to stutter'], thermal: 'MODERATE' } });
    expect(line).toContain('PROTECTION: Wi-Fi may enter power save');
    expect(line).toContain('phone thermal MODERATE');
    expect(rigPhases({ cameraPhase: 'IDLE', mediaPhase: 'idle', sessionPhase: 'idle', protections: { warnings: [], thermal: 'NONE' } })).not.toContain('PROTECTION');
    // The relay itself: six discontinuities were recorded today with no way to read their cause.
    const server = await Bun.file(new URL('../index.ts', import.meta.url)).text();
    expect(server).toContain('safeProtections(d.protections)');
});

test('USB presence is not collapsed into SDK disconnected, and missing telemetry is not readiness', async()=>{
    const {cameraConnectionLabel}=await import('../frontend/camera-panel.js');
    const {emptyDeviceState,reduceDeviceState}=await import('../frontend/device-state.js');
    const {validateDeviceState}=await import('../validation.ts');
    const wire={type:'device_state',camera:'disconnected',stream:'idle',session:'idle',timestamp:100,
        cameraUsb:'present',cameraPhase:'IDLE',cameraAutoConnect:false};
    expect(validateDeviceState(wire)).toBe(true);
    for(const field of ['cameraUsb','cameraPhase','cameraAutoConnect'])expect(validateDeviceState({...wire,[field]:123})).toBe(false);
    let d=reduceDeviceState(emptyDeviceState(),wire);
    expect(cameraConnectionLabel(d)).toBe('Camera detected · connection paused');
    expect(sessionHint(d,{},null)).toContain('connection paused');
    expect(cameraConnectionLabel({...d,cameraPhase:'FAILED'})).toContain('connection failed');
    expect(cameraConnectionLabel({...d,cameraPhase:'RELEASE_FAILED'})).toContain('cleanup unconfirmed');
    expect(cameraConnectionLabel({...d,cameraUsb:'absent'})).toBe('Camera USB not detected');
    expect(cameraConnectionLabel({...d,camera:'connecting',cameraPhase:'CONNECTING'})).toBe('Connecting camera');
    d=reduceDeviceState(d,{type:'control_disconnected'});
    expect(d.cameraUsb).toBe('unknown');expect(d.cameraAutoConnect).toBeNull();
    expect(cameraConnectionLabel(d)).toBe('Phone offline');
    const old=reduceDeviceState(emptyDeviceState(),{type:'device_state',camera:'disconnected',stream:'idle',timestamp:100});
    expect(cameraConnectionLabel(old)).toBe('Camera connection unavailable');
});

test('Connect permits error recovery but never failed release, active transitions or absent control',async()=>{
    const {connectionActions}=await import('../frontend/camera-panel.js');
    const d={connected:true,stateKnown:true,session:'idle',stream:'idle',camera:'disconnected',cameraPhase:'IDLE',cameraUsb:'present'};
    expect(connectionActions(d)).toEqual({connect:true,disconnect:false});
    expect(connectionActions({...d,cameraPhase:'FAILED'}).connect).toBe(true);
    expect(connectionActions({...d,session:'error',stream:'error',cameraPhase:'FAILED'})).toEqual({connect:true,disconnect:false});
    expect(connectionActions({...d,session:'error',stream:'error',cameraPhase:'RELEASE_FAILED'}).connect).toBe(false);
    expect(connectionActions({...d,session:'error',stream:'stopping',cameraPhase:'FAILED'}).connect).toBe(false);
    expect(connectionActions({...d,session:'ending',stream:'error',cameraPhase:'FAILED'}).connect).toBe(false);
    expect(connectionActions({...d,cameraUsb:'absent'}).connect).toBe(true); // Explicit wake remains available.
    expect(connectionActions({...d,camera:'connected',cameraPhase:'CONNECTED'})).toEqual({connect:false,disconnect:true});
    for(const patch of [{connected:false},{stateKnown:false},{session:'active'},{session:'starting'},{stream:'live'},{cameraPhase:'RELEASE_FAILED'},{cameraPhase:'STOPPING'},{cameraUsb:'multiple'}])
        expect(connectionActions({...d,...patch}).connect).toBe(false);
    const source=await Bun.file(new URL('../frontend/camera-panel.js',import.meta.url)).text();
    expect(source).toContain("el('btn-connect-camera').disabled = !connection.connect");
    expect(source).toContain("el('btn-disconnect-camera').disabled = !connection.disconnect");
});

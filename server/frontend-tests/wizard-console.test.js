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
    expect(previewMessage({ ...p, connected: false })).toContain('SD unchanged');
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
test('live modes omit zoom and calibration while saved player retains its own controls', async () => {
    const { projectionControls } = await import('../frontend/packed-viewer.js');
    const live = projectionControls({zoom:false,calibration:false});
    for (const mode of ['raw','front','rear','sphere']) expect(live).toContain(`data-view="${mode}"`);
    expect(live).not.toContain('data-zoom'); expect(live).not.toContain('data-calibration');
    expect(projectionControls()).toContain('data-calibration'); expect(projectionControls()).toContain('data-zoom');
});
test('sensor strips share a time window despite different stream rates or stale GPS', async () => {
    const { sensorWindow } = await import('../frontend/sensors.js');
    expect(sensorWindow([{time:10000}], [{time:10500}])).toEqual([-9500,10500]);
    expect(sensorWindow([{time:10000}], [{time:45000}])).toEqual([25000,45000]);
    expect(sensorWindow([], [{time:50000}])).toEqual([30000,50000]);
    expect(sensorWindow([{time:60000}], [])).toEqual([40000,60000]);
});
test('calibration, unit choice, phrase editing and cumulative counters reside in Setup', async () => {
    const html=await Bun.file(new URL('../frontend/index.html',import.meta.url)).text();
    const setup=html.slice(html.indexOf('<details id="device-details"'),html.indexOf('<main'));
    const main=html.slice(html.indexOf('<main'),html.indexOf('</main>'));
    for(const id of ['view-adjustments','units-toggle','phrases-textarea','sayings','viewer-stats','audio-route']){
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
    const status = { recordTotal: 6, pendingSync: 1, ownedId: null, health: { serial: 'CAM123', capture: 'IDLE' } };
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
    for (const id of ['btn-sync-recordings', 'btn-delete-archived', 'btn-format-storage', 'format-confirm'])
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
    expect(stuck).toContain('SETUP BOUNDARY HELD');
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
test('the stacked view is offered and drives its own projection mode', async () => {
    const { projectionControls } = await import('../frontend/packed-viewer.js');
    expect(projectionControls({ zoom: false, calibration: false })).toContain('data-view="both"');
    const css = await Bun.file(new URL('../frontend/wizard.css', import.meta.url)).text();
    // Status lines keep their space so appearing text cannot shove the console down.
    expect(css).toMatch(/#camera-operation, #camera-ops-error \{[^}]*min-height/);
});

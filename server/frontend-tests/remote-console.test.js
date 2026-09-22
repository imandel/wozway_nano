import { expect, test } from 'bun:test';
import { consoleMode, consoleModeURL } from '../frontend/console-mode.js';
import { sessionActionVisibility } from '../frontend/camera-panel.js';
import { createRemotePreview } from '../frontend/remote-preview.js';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
function previewFixture(load) {
    const disclosure = Object.assign(new EventTarget(), { open: false });
    const calls = [], messages = [], errors = [];
    let time = 10000, key = 'test-key', loads = 0, creates = 0;
    const create = () => {
        creates++;
        return { setKey: key => { calls.push(['join', key]); }, leave: () => { calls.push(['leave']); },
            updateDevice: message => messages.push(message), dispose: () => calls.push(['dispose']) };
    };
    const preview = createRemotePreview({ disclosure, loadViewer: () => { loads++; return load ? load(create) : Promise.resolve(create); },
        getKey: () => key, onError: message => errors.push(message), now: () => time });
    return { preview, calls, messages, errors, counts: () => [loads, creates],
        setTime: value => { time = value; }, setKey: value => { key = value; },
        toggle(open) { disclosure.open = open; disclosure.dispatchEvent(new Event('toggle')); } };
}

test('mobile defaults to the remote; explicit links preserve the rig stream and override screen size', () => {
    expect(consoleMode('', true)).toBe('remote');
    expect(consoleMode('', false)).toBe('console');
    expect(consoleMode('?view=console', true)).toBe('console');
    expect(consoleMode('?view=remote', false)).toBe('remote');
    expect(consoleMode('?view=nonsense', true)).toBe('remote');
    const link = new URL(consoleModeURL('https://example.test/?wsStream=live%2Frig&monitor=1#workspace', 'console'));
    expect(link.searchParams.get('wsStream')).toBe('live/rig');
    expect(link.searchParams.get('monitor')).toBe('1');
    expect(link.searchParams.get('view')).toBe('console');
    expect(link.hash).toBe('');
});

test('only relevant session actions show, including cancel-start, ending and resume-live recovery', () => {
    const idle = { stateKnown: true, camera: 'connected', session: 'idle', stream: 'idle' };
    expect(sessionActionVisibility(idle, false)).toEqual({ connect: false, start: true, stop: false });
    expect(sessionActionVisibility({ ...idle, camera: 'disconnected' }, false).connect).toBe(true);
    expect(sessionActionVisibility({ ...idle, session: 'active', stream: 'live' }, true)).toEqual({ connect: false, start: false, stop: true });
    for (const session of ['starting', 'ending']) expect(sessionActionVisibility({ ...idle, session }, false)).toMatchObject({ start: false, stop: true });
    expect(sessionActionVisibility({ ...idle, session: 'error', stream: 'error' }, true)).toMatchObject({ start: true, stop: true });
    expect(sessionActionVisibility({ stateKnown: false }, false)).toEqual({ connect: true, start: true, stop: false });
});

test('video is not loaded until requested; collapsing leaves only the viewer; reopening reuses it', async () => {
    const f = previewFixture();
    expect(f.counts()).toEqual([0, 0]);
    f.toggle(true); await tick();
    expect(f.counts()).toEqual([1, 1]); expect(f.calls).toEqual([['join', 'test-key']]);
    f.toggle(false); await tick(); expect(f.calls.at(-1)).toEqual(['leave']);
    f.toggle(true); await tick(); expect(f.counts()).toEqual([1, 1]);
    f.preview.dispose(); expect(f.calls.at(-1)).toEqual(['dispose']);
});

test('closing during an import never creates or joins a late viewer', async () => {
    let resolve;
    const f = previewFixture(create => new Promise(done => { resolve = () => done(create); }));
    f.toggle(true); f.toggle(false); resolve(); await tick();
    expect(f.counts()).toEqual([1, 0]); expect(f.calls).toEqual([]);
    f.toggle(true); await tick(); expect(f.counts()).toEqual([1, 1]);
    f.preview.dispose();
});

test('disposal during an import cannot allocate a decoder or join a room', async () => {
    let resolve;
    const f = previewFixture(create => new Promise(done => { resolve = () => done(create); }));
    f.toggle(true); f.preview.dispose(); resolve(); await tick();
    expect(f.calls).toEqual([]); expect(f.counts()).toEqual([1, 0]);
});

test('a key change during loading uses only the latest credential and one viewer', async () => {
    let resolve;
    const f = previewFixture(create => new Promise(done => { resolve = () => done(create); }));
    f.toggle(true); f.setKey('replacement'); void f.preview.keyChanged(); resolve(); await tick();
    expect(f.calls).toEqual([['join', 'replacement']]); expect(f.counts()).toEqual([1, 1]);
    f.toggle(false); f.setKey('third'); await f.preview.keyChanged();
    expect(f.calls.filter(c => c[0] === 'join')).toHaveLength(1);
    f.preview.dispose();
});

test('cached calibration ages while the video is closed and disconnection invalidates it', async () => {
    const f = previewFixture();
    const deviceState = { type: 'device_state', camera: 'connected', stream: 'live' };
    f.preview.updateDevice(deviceState); f.setTime(30000);
    f.toggle(true); await tick();
    expect(f.messages[0]).toMatchObject({ type: 'state_snapshot', deviceState, timestamp: 30000, stateReceivedAt: 10000 });
    f.toggle(false); f.preview.updateDevice({ type: 'control_disconnected' });
    f.toggle(true); await tick(); expect(f.messages.at(-1)).toEqual({ type: 'control_disconnected' });
    f.preview.dispose();
});

test('a server snapshot keeps its original receipt age when replayed', async () => {
    const f = previewFixture();
    f.preview.updateDevice({ type: 'state_snapshot', deviceConnected: true, timestamp: 1000, stateReceivedAt: 500 });
    f.setTime(12000); f.toggle(true); await tick();
    expect(f.messages.at(-1)).toMatchObject({ timestamp: 3000, stateReceivedAt: 500 });
    f.preview.dispose();
});

test('failed lazy loads have a visible retry path', async () => {
    let fail = true;
    const f = previewFixture(create => fail ? Promise.reject(Error('offline')) : Promise.resolve(create));
    f.toggle(true); await tick(); expect(f.errors[0]).toContain('Close and reopen');
    fail = false; f.toggle(false); f.toggle(true); await tick();
    expect(f.counts()).toEqual([2, 1]); f.preview.dispose();
});

test('the remote boots without map, archive, plots or live-media imports', async () => {
    const source = await Bun.file(new URL('../frontend/remote.js', import.meta.url)).text();
    expect(source).not.toMatch(/from ['"].*(maplibre|recordings|sensors|live-viewer)/);
    expect(source).toContain("await import('./live-viewer.js')");
    expect(source).toContain("disclosure.className = 'remote-preview'");
    expect(source).not.toContain('disclosure.open = true');
    const html = await Bun.file(new URL('../frontend/index.html', import.meta.url)).text();
    expect(html).toContain('src="./entry.js"');
    expect(html).toContain('viewport-fit=cover');
});

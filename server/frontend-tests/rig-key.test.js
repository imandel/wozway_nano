import { expect, test } from 'bun:test';
import { readRigKey, saveRigKey } from '../frontend/rig-key.js';
import { consoleModeURL } from '../frontend/console-mode.js';

function storage(initial = '') {
    let value = initial;
    return { getItem: () => value, setItem: (_, key) => { value = key; } };
}

test('a query key overrides the saved key, persists for the tab, and decodes reserved characters', () => {
    const saved = storage('old');
    const key = 'test+/=&?#%';
    expect(readRigKey(`?${new URLSearchParams({ key, wsStream: 'live/rig' })}`, () => saved)).toBe(key);
    expect(saved.getItem()).toBe(key);
    expect(readRigKey('', () => saved)).toBe(key);
});

test('no query uses the saved key; an explicit empty query clears it', () => {
    const saved = storage('old');
    expect(readRigKey('?view=remote', () => saved)).toBe('old');
    expect(readRigKey('?key=', () => saved)).toBe('');
    expect(saved.getItem()).toBe('');
    expect(readRigKey('?key=%20new%20', () => saved)).toBe('new');
});

test('a connected browser keeps its rig key across tabs and restarts, and can switch rigs', () => {
    const local = new Map(), original = { localStorage: globalThis.localStorage, sessionStorage: globalThis.sessionStorage };
    globalThis.localStorage = { getItem: k => (local.has(k) ? local.get(k) : null), setItem: (k, v) => local.set(k, v), removeItem: k => local.delete(k) };
    // A key saved by an older per-tab build is carried forward instead of being asked for again.
    const session = new Map([['wozway-rig-key', 'from-old-tab']]);
    globalThis.sessionStorage = { getItem: k => (session.has(k) ? session.get(k) : null), setItem: (k, v) => session.set(k, v), removeItem: k => session.delete(k) };
    try {
        expect(readRigKey('')).toBe('from-old-tab');
        expect(local.get('wozway-rig-key')).toBe('from-old-tab');
        saveRigKey('second-rig', { href: 'https://example.test/', replaceURL: () => {} });
        expect(local.get('wozway-rig-key')).toBe('second-rig');
        expect(session.has('wozway-rig-key')).toBe(false);
        // A fresh tab reads the same durable key without another connect step.
        expect(readRigKey('?view=console')).toBe('second-rig');
    } finally { Object.assign(globalThis, original); }
});

test('a key change drops the previous rig\u2019s library read session', async () => {
    const source = await Bun.file(new URL('../frontend/main.js', import.meta.url)).text();
    const submit = source.slice(source.indexOf("rig-key-form'"));
    expect(submit).toContain("method: 'DELETE'");
    expect(submit.indexOf('playback-session')).toBeLessThan(submit.indexOf('sensorWs.reconnect()'));
});

test('query links still work when storage is unavailable', () => {
    const blocked = () => { throw Error('Storage blocked'); };
    expect(readRigKey('?key=shared', blocked)).toBe('shared');
    expect(readRigKey('', blocked)).toBe('');
    const original = { localStorage: globalThis.localStorage, sessionStorage: globalThis.sessionStorage };
    try {
        Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw Error('blocked'); } });
        Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, get() { throw Error('blocked'); } });
        expect(readRigKey('?key=shared')).toBe('shared');
        expect(readRigKey('')).toBe('');
    } finally { for (const [name, value] of Object.entries(original)) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value }); }
});

test('editing a shared key updates the copyable URL and mode links, preserving the stream', () => {
    const saved = storage('old'), replaced = [];
    expect(saveRigKey(' new+key ', { getStorage: () => saved,
        href: 'https://example.test/?key=old&wsStream=live%2Fdemo&view=remote', replaceURL: url => replaced.push(url) })).toBe('new+key');
    expect(saved.getItem()).toBe('new+key');
    const url = new URL(replaced[0]);
    expect(url.searchParams.get('key')).toBe('new+key');
    expect(url.searchParams.get('wsStream')).toBe('live/demo');
    const full = new URL(consoleModeURL(url.href, 'console'));
    expect(full.searchParams.get('view')).toBe('console');
    expect(full.searchParams.get('key')).toBe('new+key');
    expect(readRigKey(full.search, () => saved)).toBe('new+key');
});

test('ordinary manual connections do not need a key in their URL', () => {
    const saved = storage(), replaced = [];
    saveRigKey('manual', { getStorage: () => saved, href: 'https://example.test/', replaceURL: url => replaced.push(url) });
    expect(replaced).toEqual([]); expect(saved.getItem()).toBe('manual');
});

test('both interfaces load the query key before making their control connection', async () => {
    for (const file of ['main.js', 'remote.js']) {
        const source = await Bun.file(new URL(`../frontend/${file}`, import.meta.url)).text();
        expect(source.indexOf('readRigKey(location.search)')).toBeLessThan(source.indexOf('new ReconnectingWebSocket'));
        expect(source).toContain('saveRigKey(');
    }
});

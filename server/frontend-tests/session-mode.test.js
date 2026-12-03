import { test, expect } from 'bun:test';
import { liveOnlyRequested, startAction, startLabel } from '../frontend/session-mode.js';

test('only an explicit sd=off starts a live-only session', () => {
    expect(startAction('?key=k&sd=off')).toBe('start_live_only');
    expect(startLabel('?sd=off')).toBe('Start live only (no SD)');
    for (const search of ['', '?key=k', '?sd=on', '?sd=', '?sd=OFF', '?nosd=1']) {
        expect(liveOnlyRequested(search)).toBe(false);
        expect(startAction(search)).toBe('start_stream');
        expect(startLabel(search)).toBe('Start session');
    }
});

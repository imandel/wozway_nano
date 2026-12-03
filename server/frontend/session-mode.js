/**
 * Demo sessions without an SD card: a console link with `sd=off` starts the live view only. Rare and
 * deliberate, so it lives in the link, not in a setting that could be left on by mistake.
 */
export const liveOnlyRequested = (search = globalThis.location?.search ?? '') =>
    new URLSearchParams(search).get('sd') === 'off';
export const startAction = (search) => liveOnlyRequested(search) ? 'start_live_only' : 'start_stream';
export const startLabel = (search) => liveOnlyRequested(search) ? 'Start live only (no SD)' : 'Start session';

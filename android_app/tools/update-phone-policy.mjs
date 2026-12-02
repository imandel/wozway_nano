// Update orchestration has no capture-start/stop callback. A failed readiness check is NOT success.
export function connectionEnabled(preferences) {
    const match = preferences.match(/<boolean\s+name="pref_usb_attach_suppressed"\s+value="(true|false)"\s*\/>/);
    if (!match) throw Error('Connection intent missing; inspect preferences before updating');
    return match[1] === 'false';
}
export function hasLiveUsbDescriptors(listing) {
    if (!/^total \d+/m.test(listing) || /^ls:/m.test(listing)) throw Error('USB descriptor inspection unavailable');
    // Kernel-detached nodes cannot control the current camera. SDKs may retain these dead fds
    // until process replacement; they are not evidence of a live USB owner.
    return listing.split('\n').some(line=>line.includes('/dev/bus/usb/') && !/ \(deleted\)\s*$/.test(line));
}
export function requireIdleState(state) {
    if (!state || state.stream !== 'idle' || state.session !== 'idle') throw Error('Phone media/session not idle');
}
export function requireCameraReady(state, status, expectedSerial, receivedAt, now = Date.now()) {
    requireIdleState(state);
    const h = status?.health;
    const age = h ? now - receivedAt + status.timestamp - h.sampledAt : Infinity;
    // Any X5: with no expected serial, any reported identity will do; with one (the camera seen before an
    // update), it must be the same camera.
    if (state.camera !== 'connected' || !h || !h.serial || (expectedSerial && h.serial !== expectedSerial) || h.capture !== 'IDLE' ||
        status.ownedId != null || status.operation != null || age < 0 || age >= 10_000)
        throw Error('Camera readiness unconfirmed: need connected identity and fresh unowned IDLE health');
}
/** A bare control origin the phone accepts: wss://host[:port], no path, query or credentials. */
export function validServerOrigin(value) {
    let u; try { u = new URL(value); } catch { return false; }
    return u.protocol === 'wss:' && !u.username && !u.password && (u.pathname === '/' || u.pathname === '') && !u.search && !u.hash && value === u.origin.replace(/^https?:/, 'wss:');
}
/** Replace the configured control server, and nothing else, in the phone's preference XML. */
export function withServerUrl(xml, url) {
    if (!validServerOrigin(url)) throw Error('Server must be a bare wss:// origin');
    const pattern = /<string name="pref_wizard_server_url">[^<]*<\/string>/g;
    if ((xml.match(pattern) ?? []).length !== 1) throw Error('Server preference missing or duplicated; not editing');
    return xml.replace(pattern, `<string name="pref_wizard_server_url">${url}</string>`);
}
/** Preferences the app writes while running (cursors, receipts, learned archive) are not configuration. */
const RUNTIME = /^pref_(diagnostic_acked_|synced_masters_|archive_url$|diagnostic_ring$|last_camera_serial$)/;
export function configuration(xml) {
    const entries = [...xml.matchAll(/<(string|boolean|int|long|float|set) name="([^"]+)"(?:[^>]*\/>|[^>]*>[\s\S]*?<\/\1>)/g)];
    if (!entries.length) throw Error('Preferences unreadable');
    return entries.filter(m => !RUNTIME.test(m[2])).map(m => m[0]).sort().join('\n');
}
export async function updateSequence(steps) {
    const restore = await steps.preflight();
    await steps.quiesce();
    await steps.verifyReleased();
    await steps.backupStopped();
    if (steps.repoint) await steps.repoint(); // only while stopped and released, before the new APK starts
    await steps.install();
    await steps.verifyInstalled();
    await steps.startControl();
    if (restore) await steps.restoreConnection();
    await steps.verifyReady(restore);
    return restore;
}

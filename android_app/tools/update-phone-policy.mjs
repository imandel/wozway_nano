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
    if (state.camera !== 'connected' || !h || h.serial !== expectedSerial || h.capture !== 'IDLE' ||
        status.ownedId != null || status.operation != null || age < 0 || age >= 10_000)
        throw Error('Camera readiness unconfirmed: need connected identity and fresh unowned IDLE health');
}
export async function updateSequence(steps) {
    const restore = await steps.preflight();
    await steps.quiesce();
    await steps.verifyReleased();
    await steps.backupStopped();
    await steps.install();
    await steps.verifyInstalled();
    await steps.startControl();
    if (restore) await steps.restoreConnection();
    await steps.verifyReady(restore);
    return restore;
}

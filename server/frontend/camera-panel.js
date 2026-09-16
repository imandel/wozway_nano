// Read-only SD status. Quality and post-session Wi-Fi sync are Android-app controls.
export function cameraFlags(status, device, receivedAt, now = Date.now()) {
    const age = status?.health ? status.timestamp - status.health.sampledAt + now - receivedAt : Infinity;
    const fresh = device.connected && device.camera === 'connected' && age >= 0 && age < 15_000;
    const busy = !!status?.operation;
    return { fresh, busy, idle: fresh && status.health.capture === 'IDLE' && !busy,
        stop: fresh && status.health.capture === 'RECORDING' && !!status.ownedId && !busy,
        mediaIdle: ['idle', 'error'].includes(device.stream) };
}
export function createCameraPanel(root, device) {
    const el = id => root.querySelector(`#${id}`);
    let status = null, receivedAt = 0;
    function render() {
        const d = device(), f = cameraFlags(status, d, receivedAt), h = f.fresh ? status.health : null;
        el('sd-state').textContent = h ? `${h.capture.toLowerCase()}${h.capture === 'RECORDING' ? (status.ownedId ? ' · owned' : ' · unowned') : ''}` : 'unknown / stale';
        el('sd-state').dataset.recording = String(h?.capture === 'RECORDING');
        el('camera-health').textContent = h ? `SD ${h.freeBytes == null ? 'unknown' : `${(h.freeBytes / 1024 ** 3).toFixed(2)} GiB free`}\nBattery ${h.batteryPercent == null ? 'unknown' : `${h.batteryPercent}%`}${h.charging ? ' + charging' : ''}\nCurrent SD profile: ${h.profile ?? 'unknown'}` : 'Camera health unknown.';
        el('camera-operation').textContent = d.connected && d.session === 'unknown' ? 'Update Android before starting an SD-backed session.' : status?.operation ? `${status.operation.replaceAll('_', ' ')}…` : '';
        el('camera-ops-error').textContent = d.error || status?.error || '';
        const starting = ['starting','ending'].includes(d.session);
        el('btn-start-stream').disabled = !d.connected || d.session === 'unknown' || d.camera !== 'connected' || !f.mediaIdle || starting || status?.operation === 'sync_recordings';
        el('btn-start-stream').textContent = status?.ownedId ? 'Resume live' : 'Start session';
        el('btn-stop-stream').textContent = d.session === 'unknown' ? 'Stop live (legacy app)' : 'End session';
        el('btn-stop-stream').disabled = !d.connected || d.session === 'ending' ||
            !(status?.ownedId || ['starting','active','error'].includes(d.session) || ['live','starting','stopping'].includes(d.stream));
        const battery = root.querySelector('#summary-camera-battery .battery-value');
        if (battery) battery.textContent = h?.batteryPercent == null ? '--' : `${h.batteryPercent}%`;
    }
    const timer = setInterval(render, 1000);
    return { render, dispose() { clearInterval(timer); }, receive(value, age = 0) { status = value; receivedAt = Date.now() - Math.max(0, age ?? 0); render(); } };
}

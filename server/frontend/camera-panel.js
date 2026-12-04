import { startLabel } from './session-mode.js';
// USB presence, SDK connection and recording health are deliberately separate.
export function cameraConnectionLabel(device) {
    if (!device.connected) return 'Phone offline';
    if (!device.stateKnown) return 'Camera state pending';
    if (device.cameraPhase === 'RELEASE_FAILED') return 'Camera cleanup unconfirmed';
    if (device.cameraPhase === 'STOPPING') return 'Disconnecting camera';
    if (device.cameraUsb === 'multiple') return 'Multiple USB cameras';
    if (device.camera === 'connected') return 'Camera connected';
    if (device.camera === 'connecting') return 'Connecting camera';
    if (device.camera === 'waking_up') return 'Waking camera';
    if (device.camera === 'shutting_down') return 'Shutting down camera';
    if (device.camera === 'shutdown') return 'Camera shut down';
    if (device.cameraUsb === 'present') {
        if (device.cameraPhase === 'FAILED') return 'Camera detected · connection failed';
        return device.cameraAutoConnect === false ? 'Camera detected · connection paused' : 'Camera detected · not connected';
    }
    if (device.cameraUsb === 'absent') return 'Camera USB not detected';
    return 'Camera connection unavailable';
}
/** One writer for connection controls; never invite overlapping cleanup or interrupt a session. */
export function connectionActions(device) {
    const known = device.connected && device.stateKnown;
    const idle = known && device.session === 'idle' && device.stream === 'idle';
    // A failed session must not hide the manual fallback after automatic retries are exhausted.
    // The phone still verifies native/media release before accepting Connect; this grants no SD authority.
    const reconnectable = known && ['idle', 'error'].includes(device.session) && ['idle', 'error'].includes(device.stream);
    return {
        connect: !!reconnectable && ['disconnected','shutdown'].includes(device.camera) && device.cameraUsb !== 'multiple' &&
            (device.cameraPhase == null || ['IDLE','FAILED','SHUTDOWN'].includes(device.cameraPhase)),
        disconnect: !!idle && ['connecting','waking_up','connected'].includes(device.camera),
    };
}
/** Hide irrelevant actions, without merging camera capture with the independent viewer. */
export function sessionActionVisibility(device, canStop) {
    return {
        connect: !device.stateKnown || ['disconnected', 'shutdown'].includes(device.camera),
        start: !['starting', 'ending'].includes(device.session) && !['live', 'starting', 'stopping'].includes(device.stream),
        stop: canStop || ['starting', 'ending'].includes(device.session),
    };
}
// SD status and guarded idle-only controls.
export function cameraFlags(status, device, receivedAt, now = Date.now()) {
    const age = status?.health ? status.timestamp - status.health.sampledAt + now - receivedAt : Infinity;
    const fresh = device.connected && device.camera === 'connected' && age >= 0 && age < 15_000;
    const busy = !!status?.operation;
    return { fresh, busy, idle: fresh && status.health.capture === 'IDLE' && !busy,
        stop: fresh && status.health.capture === 'RECORDING' && !!status.ownedId && !busy,
        mediaIdle: ['idle', 'error'].includes(device.stream) };
}
/** Below this the operator is told, because the camera will stop by itself when the card fills. */
export const CARD_WARNING_SECONDS = 10 * 60;

export function sessionHint(device, flags, status) {
    if (!device.connected) return 'Phone offline';
    if (!device.stateKnown) return 'State pending';
    if (device.session === 'unknown') return 'SD session state unavailable';
    if (device.session === 'ending') return 'SD finalization';
    if (device.session === 'starting') return 'Starting SD → live';
    if (status?.ownedId) {
        if (!flags.fresh) return 'SD unverified';
        const left = status.health?.remainingSeconds;
        if (Number.isFinite(left) && left < CARD_WARNING_SECONDS)
            return `Recording · card full in ${Math.max(1, Math.round(left / 60))} min`;
        return 'Recording this session';
    }
    if (flags.fresh && status.health.capture === 'RECORDING') return 'External recording · read-only';
    if (device.camera !== 'connected') return cameraConnectionLabel(device);
    return flags.idle ? 'Ready' : 'Health pending';
}
// Storage mutations need a connected phone, a released session and a camera this rig actually owns.
export function storageActions(status, device, flags) {
    const total = status?.recordTotal ?? 0, pending = status?.pendingSync ?? 0;
    const archived = Number.isSafeInteger(status?.archivedCount) ? Math.max(0, Math.min(total, status.archivedCount)) : 0;
    const settled = device.connected && flags.idle && !status?.ownedId && flags.mediaIdle && device.session === 'idle';
    return { total, pending, archived,
        summary: status ? `${total} on card · ${archived} archived · ${pending} unarchived` : '—',
        canSync: settled && pending > 0, canDelete: settled && archived > 0, canFormat: settled,
        serial: flags.fresh ? status.health.serial : null };
}
/** Card headroom in recording time, which is what an operator actually plans against. */
export function cardRemaining(health) {
    const seconds = health?.remainingSeconds;
    if (Number.isFinite(seconds) && seconds >= 0) {
        if (seconds < 90) return `${Math.round(seconds)} s left`;
        const minutes = Math.round(seconds / 60);
        return minutes < 90 ? `${minutes} min left` : `${Math.floor(minutes / 60)} h ${minutes % 60} min left`;
    }
    // No camera estimate: fall back to the profile's own bitrate rather than showing raw bytes.
    const perSecond = { '8k30': 15.6e6, '5.7k30': 10.4e6, '5.7k60': 15.6e6 }[health?.profile] ?? 15.6e6;
    if (!Number.isFinite(health?.freeBytes)) return '—';
    return `~${Math.round(health.freeBytes / perSecond / 60)} min left`;
}
export function createCameraPanel(root, device, controlHint = () => null, send = null) {
    const el = id => root.querySelector(`#${id}`);
    const announce = (id, text) => { const node = el(id); if (node.textContent !== text) node.textContent = text; };
    let status = null, receivedAt = 0;
    function render() {
        const d = device(), f = cameraFlags(status, d, receivedAt), h = f.fresh ? status.health : null;
        el('sd-state').textContent = h ? h.capture === 'RECORDING' ? (status.ownedId ? 'SD recording' : 'SD recording · another app') : h.capture === 'IDLE' ? 'SD idle' : `SD ${h.capture.toLowerCase()}` : 'SD unknown';
        const hint = el('session-hint');
        if (hint) hint.textContent = controlHint() || sessionHint(d, f, status);
        el('sd-state').dataset.recording = String(h?.capture === 'RECORDING');
        el('sd-state').dataset.warning = String(!!status?.ownedId && Number.isFinite(h?.remainingSeconds) && h.remainingSeconds < CARD_WARNING_SECONDS);
        if (el('sd-free')) el('sd-free').textContent = cardRemaining(h);
        if (el('sd-profile')) el('sd-profile').textContent = h?.profile?.toUpperCase() || '—';
        // Live view resolution: any time the phone is connected; it applies at the next live start.
        const resolution = el('live-resolution');
        if (resolution) {
            if (typeof document === 'undefined' || document.activeElement !== resolution) resolution.value = status?.liveResolution ?? 'standard';
            resolution.disabled = d?.connected !== true || !status?.liveResolution;
        }
        const quality = el('recording-profile');
        if (quality) {
            const idle = d?.connected === true && f.idle && f.mediaIdle && d.session === 'idle' && !status?.ownedId;
            // Never yank the control out from under an operator mid-selection.
            if (typeof document === 'undefined' || document.activeElement !== quality) quality.value = status?.configuredProfile ?? h?.profile ?? '';
            quality.disabled = !idle;
            quality.title = idle ? 'Applies to the next session' : 'Change quality only while the camera is idle';
        }
        if (el('camera-imaging')) {
            const idle = d?.connected === true && f.idle && f.mediaIdle && d.session === 'idle' && !status?.ownedId;
            const summary = status?.imagingSummary ? `Camera: ${status.imagingSummary}` : 'Every session start applies the rig camera settings: auto exposure and colour, per-lens exposure, HDR off.';
            announce('camera-imaging', status?.imagingWarning ? `${summary} · ${status.imagingWarning}` : summary);
            for (const id of ['btn-read-imaging', 'btn-camera-auto']) if (el(id)) el(id).disabled = !idle || !!status?.operation;
        }
        const report = (label, value) => label + '\n' + (value
            ? Object.entries(value).map(([k, v]) => `${k}: ${v ?? '—'}`).join('\n') : 'Not reported.');
        if (el('lens-report')) el('lens-report').textContent = [
            report('Last SDK preview report (renderer use is shown in Adjust view)', d.calibration),
            report('Explicit camera query (diagnostics only)', d.connected && d.camera === 'connected' ? status?.calibration : null),
        ].join('\n\n');
        el('camera-health').textContent = h ? `SD ${h.freeBytes == null ? 'unknown' : `${(h.freeBytes / 1024 ** 3).toFixed(2)} GiB free`}\nBattery ${h.batteryPercent == null ? 'unknown' : `${h.batteryPercent}%`}${h.charging ? ' + charging' : ''}\nQuality ${h.profile ?? 'unknown'}${status?.configuredProfile && status.configuredProfile !== h.profile ? ` · next session ${status.configuredProfile}` : ''}\nTemperature ${h.temperature ?? 'not reported'}${h.temperatureAgeMs == null ? '' : ` · ${Math.round(h.temperatureAgeMs / 1000)}s ago`}` : 'Camera health unknown.';
        const noteworthy = ['sync_recordings', 'delete_archived_recordings', 'format_storage', 'start_session', 'end_session', 'shutdown_camera'];
        announce('camera-operation', d.connected && d.session === 'unknown' ? 'SD session state unavailable.'
            : noteworthy.includes(status?.operation) ? `${status.operation.replaceAll('_', ' ')}…` : '');
        announce('camera-ops-error', d.error || status?.error || '');
        const connection = connectionActions(d);
        if (el('btn-connect-camera')) el('btn-connect-camera').disabled = !connection.connect;
        if (el('btn-disconnect-camera')) el('btn-disconnect-camera').disabled = !connection.disconnect;
        const starting = ['starting','ending'].includes(d.session);
        el('btn-start-stream').disabled = !d.connected || d.session === 'unknown' || d.camera !== 'connected' || !f.mediaIdle || starting || status?.operation === 'sync_recordings';
        el('btn-start-stream').textContent = status?.ownedId ? 'Resume live' : startLabel();
        el('btn-stop-stream').textContent = d.session === 'ending' ? 'Ending…' : 'End session';
        el('btn-stop-stream').disabled = !d.connected || d.session === 'ending' ||
            !(status?.ownedId || ['starting','active','error'].includes(d.session) || ['live','starting','stopping'].includes(d.stream));
        const visible = sessionActionVisibility(d, !el('btn-stop-stream').disabled);
        const active = typeof document === 'undefined' ? null : document.activeElement;
        const actions = [['btn-connect-camera', visible.connect], ['btn-start-stream', visible.start], ['btn-stop-stream', visible.stop]];
        for (const [id, show] of actions) {
            const button = el(id);
            if (button) button.hidden = !show;
        }
        // Keep keyboard focus in the action row when Start gives way to End (or back).
        if (active?.hidden && actions.some(([id]) => el(id) === active)) {
            const next = actions.map(([id]) => el(id)).find(button => button && !button.hidden && !button.disabled);
            (next ?? el('show-setup'))?.focus();
        }
        const battery = root.querySelector('#summary-camera-battery .battery-value');
        if (battery) battery.textContent = h?.batteryPercent == null ? '--' : `${h.batteryPercent}%`;
        const storage = storageActions(status, d, f);
        if (el('sd-records')) {
            el('sd-records').textContent = storage.summary;
            el('btn-sync-recordings').disabled = !storage.canSync;
            el('btn-delete-archived').disabled = !storage.canDelete;
            el('btn-delete-archived').textContent = storage.archived ? `Delete ${storage.archived} archived` : 'Delete archived';
            el('btn-format-storage').disabled = !storage.canFormat;
        }
    }
    if (send && el('recording-profile')) {
        // 8K is the reason a long recording runs hot; the operator chooses, the camera must be idle.
        el('recording-profile').onchange = event => {
            const profile = event.target.value;
            if (profile) send('set_recording_profile', { profile });
        };
    }
    if (send && el('live-resolution')) {
        el('live-resolution').onchange = event => {
            const resolution = event.target.value;
            if (['standard', 'full'].includes(resolution)) send('set_live_resolution', { resolution });
        };
    }
    if (send && el('btn-camera-auto')) {
        el('btn-camera-auto').onclick = () => send('apply_camera_auto');
        el('btn-read-imaging').onclick = () => send('read_camera_settings');
    }
    if (send && el('btn-sync-recordings')) {
        el('btn-sync-recordings').onclick = () => send('sync_recordings');
        el('btn-delete-archived').onclick = () => {
            const { archived } = storageActions(status, device(), cameraFlags(status, device(), receivedAt));
            if (confirm(`Delete ${archived} archived recording(s) from the card? Verified copies in this archive are kept.`)) send('delete_archived_recordings');
        };
        el('btn-format-storage').onclick = () => {
            // The phone still demands the serial; the console supplies the one the camera reported.
            const serial = status?.health?.serial;
            if (!serial) { el('camera-ops-error').textContent = 'Camera serial unknown; connect the camera first.'; return; }
            const records = status?.recordTotal ?? 0;
            if (confirm(`Erase the entire card?\n\n${records} recording${records === 1 ? '' : 's'} on it, including anything not archived. This cannot be undone.`)) {
                send('format_storage', { confirm: serial });
            }
        };
    }
    const timer = setInterval(render, 1000);
    return { render, dispose() { clearInterval(timer); }, receive(value, age = 0) { status = value; receivedAt = Date.now() - Math.max(0, age ?? 0); render(); } };
}

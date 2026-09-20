// Phone management remains on the authenticated control channel, never in the media room.

/** One readable line per machine, including the boundary that can silently refuse a start. */
export function rigPhases(d) {
    if (!d || typeof d !== 'object') return '';
    const j = d.journal ?? {};
    const parts = [`camera ${d.cameraPhase ?? '?'}`, `media ${d.mediaPhase ?? '?'}`, `session ${d.sessionPhase ?? '?'}`];
    if (j.available) parts.push(`capture ${j.captureState ?? '?'}`, `${j.records ?? 0} records`,
        j.owned ? 'owned' : 'unowned', `${j.uncertain ?? 0} uncertain`, `${j.pendingSync ?? 0} unarchived`);
    if (d.configurationBoundaryHeld) parts.push('setup reserved by service');
    if (d.diagnosticStorageError) parts.push(`diagnostic persistence failed: ${d.diagnosticStorageError}`);
    // What the system is doing to the rig, in the operator's words; thermal state alongside.
    for (const w of d.protections?.warnings ?? []) parts.push(`PROTECTION: ${w}`);
    if (d.protections?.thermal && d.protections.thermal !== 'NONE') parts.push(`phone thermal ${d.protections.thermal}`);
    for (const [label, value] of [['camera', d.cameraError], ['media', d.mediaError], ['session', d.sessionError]])
        if (value) parts.push(`${label} error: ${String(value).slice(0, 120)}`);
    return parts.join(' · ');
}
export function createManagementPanel(root, send, getDevice) {
    root.innerHTML = `<details class="management"><summary>Phone management</summary><label class="camera-label">Phone media volume <input id="phone-volume" type="range" min="0" max="100" value="50"></label><button id="send-volume">Set volume</button><button id="request-diagnostics">Collect diagnostics</button><div class="device-buttons"><button id="reboot-phone">Reboot phone…</button></div><p id="management-status" role="status" class="camera-note"></p><p id="rig-phases" class="camera-note"></p><pre id="phone-diagnostics"></pre></details>`;
    const el = id => root.querySelector(`#${id}`), events = new AbortController();
    const message = text => { el('management-status').textContent = text; };
    const command = (action, options = {}) => { if (!getDevice().connected) { message('Phone control is not connected.'); return; } message(send(action, options) ? 'Requested; waiting for phone acknowledgement.' : 'Control channel unavailable.'); };
    el('send-volume').addEventListener('click', () => command('set_volume', { percent: Number(el('phone-volume').value) }), { signal: events.signal });
    el('request-diagnostics').addEventListener('click', () => command('collect_diagnostics'), { signal: events.signal });
    el('reboot-phone').addEventListener('click', () => { if (confirm('Reboot the rig phone? This interrupts connectivity. Android will refuse if camera/session ownership is not idle.')) command('reboot_phone'); }, { signal: events.signal });
    return { receive(msg) {
        if (msg.type === 'management_result') message(`${String(msg.action).slice(0,40)} · ${String(msg.status).slice(0,40)} · ${String(msg.code || '').slice(0,100)}`);
        if (msg.type === 'diagnostics') {
            el('phone-diagnostics').textContent = JSON.stringify(msg.diagnostics, null, 2)?.slice(0,12000) || 'No diagnostics returned.';
            el('rig-phases').textContent = rigPhases(msg.diagnostics);
        }
    }, dispose() { events.abort(); } };
}

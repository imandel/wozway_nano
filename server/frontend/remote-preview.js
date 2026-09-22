/** Lazy, viewer-only video check. Closing it never sends a camera/session command. */
export function createRemotePreview({ disclosure, loadViewer, getKey, onError, now = Date.now }) {
    let viewer = null, loading = null, generation = 0, disposed = false, snapshot = null, receivedAt = 0;
    const events = new AbortController();
    function replay() {
        if (!snapshot) return;
        const message = snapshot.type === 'state_snapshot'
            ? { ...snapshot, timestamp: snapshot.timestamp + Math.max(0, now() - receivedAt) }
            : snapshot;
        viewer.updateDevice(message);
    }
    async function sync() {
        const current = ++generation;
        if (!disclosure.open || disposed) { void viewer?.leave(); return; }
        try {
            loading ??= loadViewer();
            const create = await loading;
            if (disposed || current !== generation || !disclosure.open) return;
            viewer ??= create();
            replay();
            await viewer.setKey(getKey());
        } catch {
            loading = null;
            if (!disposed && current === generation) onError('Video check could not load. Close and reopen to retry; recording is independent.');
        }
    }
    disclosure.addEventListener('toggle', sync, { signal: events.signal });
    return {
        keyChanged: sync,
        updateDevice(message) {
            if (['device_state', 'state_snapshot', 'device_connected', 'device_disconnected', 'control_disconnected'].includes(message.type)) {
                receivedAt = now();
                snapshot = message.type === 'device_state'
                    ? { type: 'state_snapshot', deviceConnected: true, deviceState: message, timestamp: receivedAt, stateReceivedAt: receivedAt }
                    : message;
            }
            viewer?.updateDevice(message);
        },
        dispose() { disposed = true; ++generation; events.abort(); viewer?.dispose(); },
    };
}

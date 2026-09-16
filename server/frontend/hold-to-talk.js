// Separable state machine: release cancels pending permission/publish, not just a UI flag.
export function createHoldToTalk({ acquire, publish, unpublish, allowed, onState = () => {} }) {
    let epoch = 0, held = false, track = null;
    function stop(t) {
        // Synchronous media disable precedes async SDK unpublish.
        if (t.mediaStreamTrack) t.mediaStreamTrack.enabled = false;
        try { t.stop(); } catch { /* already stopped */ }
        try { Promise.resolve(unpublish(t)).catch(() => {}); } catch { /* disconnected */ }
    }
    function release() {
        ++epoch; held = false;
        if (track) { const old = track; track = null; stop(old); }
        onState('idle');
    }
    async function press() {
        if (held || !allowed()) return;
        held = true; const current = ++epoch; onState('requesting');
        let local;
        try {
            local = await acquire();
            if (current !== epoch || !held || !allowed()) { stop(local); return; }
            track = local;
            local.mediaStreamTrack?.addEventListener?.('ended', () => { if (track === local) release(); }, { once: true });
            await publish(local);
            if (current !== epoch || !held || !allowed()) { stop(local); return; }
            onState('talking');
        } catch {
            if (local) stop(local);
            if (current === epoch) { ++epoch; held = false; track = null; onState('error'); }
        }
    }
    return { press, release };
}

export function bindHoldToTalk(button, talk, scope = window, doc = document) {
    const controller = new AbortController();
    const on = (target, event, fn) => target.addEventListener(event, fn, { signal: controller.signal });
    let pointer = null, key = null;
    const release = () => { pointer = null; key = null; talk.release(); };
    on(button, 'pointerdown', e => {
        if (e.button !== 0 || button.disabled || pointer !== null || key !== null) return;
        e.preventDefault(); button.focus(); pointer = e.pointerId;
        try { button.setPointerCapture(e.pointerId); } catch { release(); return; }
        void talk.press();
    });
    for (const event of ['pointerup','pointercancel','lostpointercapture']) on(button, event, release);
    on(button, 'keydown', e => { if (![' ','Enter'].includes(e.key)) return; e.preventDefault(); if (e.repeat || pointer !== null || key !== null || button.disabled) return; key=e.key; void talk.press(); });
    on(button, 'keyup', e => { if (e.key === key) { e.preventDefault(); release(); } });
    on(button, 'blur', release); on(scope, 'blur', release); on(scope, 'pagehide', release);
    on(doc, 'visibilitychange', () => { if (doc.hidden) release(); });
    return () => { release(); controller.abort(); };
}

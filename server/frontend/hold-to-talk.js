// Separable state machine: release cancels pending permission/publish, not just a UI flag.
// Locking keeps the microphone published for normal two-way conversation; only an explicit
// unlock, a real failure or losing the phone stops it, never a key release or a hidden tab.
export function createHoldToTalk({ acquire, publish, unpublish, allowed, onState = () => {} }) {
    let epoch = 0, held = false, locked = false, track = null;
    const report = state => onState(state, locked);
    function stop(t) {
        // Synchronous media disable precedes async SDK unpublish.
        if (t.mediaStreamTrack) t.mediaStreamTrack.enabled = false;
        try { t.stop(); } catch { /* already stopped */ }
        try { Promise.resolve(unpublish(t)).catch(() => {}); } catch { /* disconnected */ }
    }
    /** Unconditional stop: failures, departures and explicit unlock all end here. */
    function halt() {
        ++epoch; held = false; locked = false;
        if (track) { const old = track; track = null; stop(old); }
        report('idle');
    }
    function release() { if (!locked) halt(); }
    async function press() {
        if (held || !allowed()) return;
        held = true; const current = ++epoch; report('requesting');
        let local;
        try {
            local = await acquire();
            if (current !== epoch || !held || !allowed()) { stop(local); return; }
            track = local;
            local.mediaStreamTrack?.addEventListener?.('ended', () => { if (track === local) halt(); }, { once: true });
            await publish(local);
            if (current !== epoch || !held || !allowed()) { stop(local); return; }
            report('talking');
        } catch {
            if (local) stop(local);
            if (current === epoch) { ++epoch; held = false; locked = false; track = null; report('error'); }
        }
    }
    function lock(on) {
        if (!on) { if (locked || held || track) halt(); return; }
        if (locked || !allowed()) return;
        locked = true;
        if (track) report('talking'); else void press();
    }
    return { press, release, halt, lock, get locked() { return locked; } };
}

export function bindHoldToTalk(button, talk, scope = window, doc = document, lockButton = null) {
    const controller = new AbortController();
    const on = (target, event, fn) => target.addEventListener(event, fn, { signal: controller.signal });
    let pointer = null, key = null;
    const release = () => { pointer = null; key = null; talk.release(); };
    const halt = () => { pointer = null; key = null; talk.halt(); };
    on(button, 'pointerdown', e => {
        if (e.button !== 0 || button.disabled || pointer !== null || key !== null) return;
        e.preventDefault(); button.focus(); pointer = e.pointerId;
        try { button.setPointerCapture(e.pointerId); } catch { release(); return; }
        void talk.press();
    });
    for (const event of ['pointerup','pointercancel','lostpointercapture']) on(button, event, release);
    on(button, 'keydown', e => { if (![' ','Enter'].includes(e.key)) return; e.preventDefault(); if (e.repeat || pointer !== null || key !== null || button.disabled) return; key=e.key; void talk.press(); });
    on(button, 'keyup', e => { if (e.key === key) { e.preventDefault(); release(); } });
    on(button, 'blur', release); on(scope, 'blur', release);
    // Leaving the page always stops capture; a hidden tab does not end a locked conversation.
    on(scope, 'pagehide', halt);
    on(doc, 'visibilitychange', () => { if (doc.hidden) release(); });
    if (lockButton) on(lockButton, 'click', () => talk.lock(!talk.locked));
    return () => { halt(); controller.abort(); };
}

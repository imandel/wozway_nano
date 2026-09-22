const STORAGE_KEY = 'wozway-rig-key';
const reach = get => { try { return get() ?? null; } catch { return null; } };
/**
 * A browser that has connected to a rig stays connected across tabs and restarts. Entering a
 * different key replaces it, so switching rigs is one field, not a reset.
 */
const browserStorage = () => {
    const local = reach(() => globalThis.localStorage), session = reach(() => globalThis.sessionStorage);
    if (!local) return session ?? { getItem: () => null, setItem: () => {} };
    return {
        getItem(name) {
            const stored = reach(() => local.getItem(name));
            if (stored !== null) return stored;
            // Carry a key saved by an earlier per-tab build forward, once.
            const previous = reach(() => session?.getItem(name));
            if (previous) reach(() => local.setItem(name, previous));
            return previous;
        },
        setItem(name, value) {
            reach(() => local.setItem(name, value));
            reach(() => session?.removeItem(name));
        },
    };
};

/** A shared URL overrides this tab's saved key. Keep it in the URL for normal link sharing. */
export function readRigKey(search, getStorage = browserStorage) {
    const params = new URLSearchParams(search);
    if (params.has('key')) {
        const key = params.get('key').trim();
        try { getStorage().setItem(STORAGE_KEY, key); } catch { /* Memory-only when storage is blocked. */ }
        return key;
    }
    try { return getStorage().getItem(STORAGE_KEY) || ''; } catch { return ''; }
}

export function saveRigKey(value, {
    getStorage = browserStorage, href = location.href,
    replaceURL = url => history.replaceState(history.state, '', url),
} = {}) {
    const key = value.trim();
    try { getStorage().setItem(STORAGE_KEY, key); } catch { /* The caller keeps its in-memory key. */ }
    const url = new URL(href);
    // If a shared link's key is edited, refresh must not restore the old key.
    if (url.searchParams.has('key')) {
        url.searchParams.set('key', key);
        replaceURL(url.href);
    }
    return key;
}

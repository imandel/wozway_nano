export const PART_SIZE = 8 * 1024 * 1024;
export const MAX_FILE = PART_SIZE * 10000;
export function validateFile(file) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_. -]{0,159}\.(insv|lrv|mp4|mov|webm|wav)$/i.test(file.name)) return 'Use an .insv, .lrv, .mp4, .mov, .webm or .wav file with a short filename containing letters, numbers, spaces, dots, dashes or underscores.';
    if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > MAX_FILE) return 'Choose a nonempty file smaller than 78 GiB.';
    return null;
}
export function hashFile(file, signal, onProgress) {
    return new Promise((resolve, reject) => {
        const worker = new Worker(new URL('./upload-hash-worker.js', import.meta.url), { type: 'module' });
        const finish = (value, error) => { worker.terminate(); signal.removeEventListener('abort', cancel); error ? reject(error) : resolve(value); };
        const cancel = () => finish(null, new DOMException('Paused', 'AbortError'));
        signal.addEventListener('abort', cancel, { once: true });
        if (signal.aborted) { cancel(); return; }
        worker.onmessage = ({ data }) => { if (data.error) finish(null, new Error(data.error)); else if (data.sha256) finish(data); else onProgress(data.bytes); };
        worker.onerror = () => finish(null, new Error('Checksum worker could not start. Reload the page and retry.'));
        worker.postMessage({ file, partSize: PART_SIZE });
    });
}
export function createUploadAPI(origin, getKey, transport = fetch) {
    return async (path, { method = 'GET', body, token, signal } = {}) => {
        const response = await transport(`${origin}${path}`, { method, body, redirect: 'error', credentials: 'omit',
            signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(120000)]) : AbortSignal.timeout(120000),
            headers: { Authorization: `Bearer ${token ?? getKey()}`, ...(body ? { 'Content-Type': typeof body === 'string' ? 'application/json' : 'application/octet-stream' } : {}) } });
        const value = await response.json();
        if (!response.ok) throw Object.assign(new Error(value.error || `Upload request failed (${response.status})`), { status: response.status });
        return value;
    };
}
const delay = (ms, signal) => new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(new DOMException('Paused', 'AbortError')); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
    signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort();
});
/** Server receipts are authoritative. Four bounded parts; abort and settle all workers before returning. */
export async function uploadFile(file, manifest, api, signal, onProgress, onPhase) {
    const state = await api('/browser/uploads', { method: 'POST', body: JSON.stringify({ name: file.name, size: file.size, ...manifest }), signal });
    if (state.complete) return state;
    if (state.partSize !== PART_SIZE || !/^[a-f0-9]{64}$/.test(state.id) || !Array.isArray(state.uploaded)) throw new Error('Invalid upload session');
    const base = `/browser/uploads/${state.id}`, saved = new Set(state.uploaded);
    const count = Math.ceil(file.size / PART_SIZE), length = n => Math.min(PART_SIZE, file.size - (n - 1) * PART_SIZE);
    if ([...saved].some(n => !Number.isInteger(n) || n < 1 || n > count)) throw new Error('Invalid resume receipt');
    let acknowledged = [...saved].reduce((sum, n) => sum + length(n), 0), next = 1, token = state.token, refresh;
    onPhase('Uploading directly to R2'); onProgress(acknowledged);
    const controller = new AbortController(), stop = () => controller.abort(); signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    async function request(path, options) {
        for (let attempt = 0; ; attempt++) {
            controller.signal.throwIfAborted();
            try { return await api(path, { ...options, token, signal: controller.signal }); }
            catch (e) {
                if (controller.signal.aborted || attempt >= 3 || e.status && e.status !== 401 && e.status !== 429 && e.status < 500) throw e;
                if (e.status === 401) {
                    refresh ??= api(base, { signal: controller.signal }).finally(() => { refresh = null; });
                    const fresh = await refresh; if (fresh.complete) return fresh; token = fresh.token;
                }
                await delay(1000 * 2 ** attempt, controller.signal);
            }
        }
    }
    let failure;
    try {
        const jobs = Array.from({ length: 4 }, async () => {
            try {
                for (;;) {
                    controller.signal.throwIfAborted(); const n = next++; if (n > count) break;
                    if (saved.has(n)) continue;
                    const reply = await request(`${base}/parts/${n}`, { method: 'PUT', body: file.slice((n - 1) * PART_SIZE, n * PART_SIZE) });
                    if (reply.partNumber !== n && !reply.complete) throw new Error('Part acknowledgement mismatch');
                    acknowledged += length(n); onProgress(acknowledged);
                }
            } catch (e) { failure ??= e; controller.abort(); }
        });
        await Promise.all(jobs); if (failure) throw failure;
        controller.signal.throwIfAborted(); onPhase('Verifying R2 completion');
        const result = await request(`${base}/complete`, { method: 'POST' });
        if (!result.complete || result.receipt?.sha256 !== manifest.sha256 || result.receipt?.size !== file.size) throw new Error('Completion receipt does not match. Keep your file and resume to verify.');
        return result;
    } finally { signal.removeEventListener('abort', stop); }
}

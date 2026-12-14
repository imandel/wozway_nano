import { createPackedViewer, bindProjectionControls, projectionControls } from './packed-viewer.js';
import { savedPreviewCalibration } from './preview-calibration.js';
import { createSavedTimeline } from './timeline.js';

const RECORDING_ID = /^(?:(?:preview|master)-[a-f0-9-]{36}|(?:session|offline-preview)-[a-f0-9]{64})$/;
export function recordingFromURL(value) {
    try {
        const id = new URL(value).searchParams.get('recording');
        return RECORDING_ID.test(id || '') ? id : null;
    } catch { return null; }
}
export function replayFromURL(value) {
    try {
        const id = new URL(value).searchParams.get('replay');
        return RECORDING_ID.test(id || '') ? id : null;
    } catch { return null; }
}
export function recordingTitle(record) {
    return record.kind === 'offline-preview' ? `Offline preview / ${record.status === 'complete' ? 'Ready' : record.status}` : `${record.kind} / ${record.status}`;
}
export function recordingTimingNotice(record) {
    return record.kind === 'offline-preview'
        ? 'Camera proxy with camera audio. No aligned sensor timeline; adjust the view manually.'
        : 'Preview alignment is approximate. Native camera clock units are not calibrated; no frame-exact master/sensor alignment is implied.';
}

// Only server-returned same-origin library routes are eligible media/download URLs.
export function libraryAssetURL(value, origin = window.location.origin) {
    if (typeof value !== 'string') throw new Error('Invalid asset URL');
    const url = new URL(value, origin);
    if (url.origin !== origin || !url.pathname.startsWith('/api/library/') || url.username || url.password || url.hash || [...url.searchParams].some(([k, v]) => k !== 'download' || v !== '1')) throw new Error('Unsafe asset URL');
    return url.pathname + url.search;
}
export function isPlayablePreview(file) {
    return file.kind === 'preview' && file.browserPlayable === true && file.mime?.startsWith('video/') && !/\.insv$/i.test(file.name);
}
export function previewPlaybackError(mediaError, cause) {
    if ([3, 4].includes(mediaError?.code) || cause?.name === 'NotSupportedError') return 'This browser cannot decode the preview format, or the media is damaged. Try a browser with the required video/audio codecs or download the preview. Native SD .insv is download-only.';
    if (cause?.name === 'NotAllowedError') return 'Playback permission blocked. Press Play / unlock audio and check browser playback permissions.';
    return 'Preview unavailable or read session expired. Unlock / refresh to retry, or download the preview. SD .insv is not browser playable.';
}
export function previewCodecType(file) {
    if (file.mime === 'video/mp4') return 'video/mp4; codecs="avc1.42E01F, mp4a.40.2"';
    if (file.mime === 'video/webm') return 'video/webm; codecs="vp8, opus"';
    return file.mime || '';
}
export function supportsPreview(file, probe) {
    return isPlayablePreview(file) && !!probe.canPlayType(previewCodecType(file));
}
function waitForPoll(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal.aborted) { reject(new DOMException('Cancelled', 'AbortError')); return; }
        const stop = () => { clearTimeout(timer); reject(new DOMException('Cancelled', 'AbortError')); };
        const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, ms);
        signal.addEventListener('abort', stop, { once: true });
    });
}
export async function pollPreviewCompatibility(load, { signal, onUpdate, maxPolls = 24, wait = waitForPoll, now = Date.now } = {}) {
    const deadline = now() + 120000;
    for (let count = 0; count < Math.min(24, maxPolls); count++) {
        if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
        if (now() >= deadline) return 'paused';
        await wait(Math.min(5000, deadline - now()), signal);
        if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
        if (now() >= deadline) return 'paused';
        const record = await load(signal, Math.min(10000, deadline - now()));
        if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
        onUpdate(record);
        const state = record.compatibility?.status;
        if (!['queued','running'].includes(state)) return state || 'unknown';
    }
    return 'paused';
}
async function compatibilityRequest(url, method, key, parentSignal, timeout = 10000) {
    const controller = new AbortController(), abort = () => controller.abort();
    parentSignal.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, timeout);
    try {
        if (parentSignal.aborted) throw new DOMException('Cancelled', 'AbortError');
        const response = await fetch(url, { method, headers: { Authorization: `Bearer ${key}` }, credentials: 'same-origin', cache: 'no-store', signal: controller.signal });
        if (!response.ok) throw new Error(response.status === 401 || response.status === 403 ? 'Rig authorization refused. Re-enter the key and refresh.' : `Compatibility request failed (HTTP ${response.status}). Original recording unchanged.`);
        return await response.json();
    } finally { clearTimeout(timer); parentSignal.removeEventListener('abort', abort); }
}
function createCompatibilityPanel(root, initialRecord, key, onDetail) {
    const base = `/api/library/${encodeURIComponent(initialRecord.id)}`;
    root.className = 'preview-compatibility';
    const offered = initialRecord.compatibilityRequests === true;
    root.innerHTML = `<h4>Browser-compatible copy</h4><p>${offered
        ? 'Explicit, bounded server conversion to packed VP8 / Opus WebM. The original MP4 is retained. One saved copy, no live-stream change. Limit: 2 GiB / 1 hour source.'
        : 'Conversion is off: current browsers decode the original H.264 / AAC preview. Copies already prepared stay playable above.'}</p><p data-compat-status role="status"></p>${offered ? '<button data-prepare>Prepare compatible copy</button><button data-refresh>Refresh status</button>' : ''}`;
    const status = root.querySelector('[data-compat-status]');
    const prepare = root.querySelector('[data-prepare]') ?? { onclick: null }, refresh = root.querySelector('[data-refresh]') ?? { onclick: null };
    let record = initialRecord, disposed = false, operation = new AbortController();
    const replaceOperation = () => { operation.abort(); operation = new AbortController(); return operation.signal; };
    function render() {
        const state = record.compatibility?.status;
        if (!offered && !state) { status.textContent = ''; return; }
        status.textContent = state ? `Compatibility copy: ${state}${record.compatibility?.phase ? ` / ${String(record.compatibility.phase).slice(0,40)}` : ''}${record.compatibility?.error ? ` · ${String(record.compatibility.error).slice(0,300)}` : ''}.` : 'Not requested. Prepare only if this browser cannot play the original.';
        if (!offered) return;
        prepare.disabled = ['queued','running','ready'].includes(state);
        prepare.textContent = ['failed','interrupted'].includes(state) ? 'Retry compatible copy' : state === 'ready' ? 'Compatible copy ready' : 'Prepare compatible copy';
    }
    async function watch(signal) {
        if (!['queued','running'].includes(record.compatibility?.status)) return;
        try {
            const outcome = await pollPreviewCompatibility((s,timeout) => compatibilityRequest(base,'GET',key,s,timeout), { signal, onUpdate: fresh => { if (disposed || signal.aborted) return; record = fresh; onDetail(fresh); render(); } });
            if (!disposed && !signal.aborted && outcome === 'paused') status.textContent += ' Automatic checks paused after two minutes. Use Refresh status; conversion may continue on the server.';
        } catch { if (!disposed && !signal.aborted) status.textContent += ' Status checks stopped (network/timeout). Use Refresh status.'; }
    }
    prepare.onclick = async () => {
        const signal = replaceOperation(); prepare.disabled = true; refresh.disabled = true; status.textContent = 'Requesting compatibility conversion…';
        try {
            // POST is always explicit and Bearer-authenticated. The read-only cookie cannot authorize conversion.
            const result = await compatibilityRequest(`${base}/compatibility`,'POST',key,signal);
            if (disposed || signal.aborted) return;
            record = { ...record, compatibility: result.compatibility }; render();
            if (record.compatibility?.status === 'ready') {
                const fresh = await compatibilityRequest(base,'GET',key,signal);
                if (disposed || signal.aborted) return; record = fresh; onDetail(fresh); render();
            } else void watch(signal);
        } catch (error) { if (!disposed && !signal.aborted) { render(); status.textContent = error.name === 'AbortError' ? 'Request timed out; outcome unknown. Refresh status before retrying.' : error.message; } }
        finally { if (!disposed && !signal.aborted) refresh.disabled = false; }
    };
    refresh.onclick = async () => {
        const signal = replaceOperation(); refresh.disabled = true; prepare.disabled = true;
        try {
            const fresh = await compatibilityRequest(base,'GET',key,signal);
            if (disposed || signal.aborted) return; record = fresh; onDetail(fresh); render(); void watch(signal);
        } catch (error) { if (!disposed && !signal.aborted) { render(); status.textContent = error.name === 'AbortError' ? 'Status request timed out. Try Refresh status.' : error.message; } }
        finally { if (!disposed && !signal.aborted) refresh.disabled = false; }
    };
    render(); void watch(operation.signal);
    return { dispose() { disposed = true; operation.abort(); prepare.onclick = null; refresh.onclick = null; prepare.disabled = true; refresh.disabled = true; status.textContent += ' Checks stopped; reopen the recording to resume.'; } };
}

export function createLibraryPanel(root, getKey, { onReplay = null } = {}) {
    const list = root.querySelector('#library-list'), detail = root.querySelector('#library-detail'), status = root.querySelector('#library-status');
    let epoch = 0, request = null, player = null, compatibilityPanel = null, disposed = false, authQueue = Promise.resolve(), sessionKey = '';
    const codecProbe = document.createElement('video'); // Capability query only: no source, attach or playback.
    const events = new AbortController();
    const node = (tag, text, className) => { const n = document.createElement(tag); if (text) n.textContent = text; if (className) n.className = className; return n; };
    function cleanupPlayer() { player?.dispose(); player = null; }
    function reset() {
        ++epoch; request?.abort(); compatibilityPanel?.dispose(); compatibilityPanel = null; cleanupPlayer(); detail.replaceChildren(); list.replaceChildren();
        status.textContent = 'Library locked. Refresh to authorize playback.';
        // Serialize exchange/revocation so a late Set-Cookie cannot resurrect a stale key's session.
        const old = sessionKey; sessionKey = '';
        if (old) authQueue = authQueue.catch(() => {}).then(() => fetch('/api/library/playback-session', { method: 'DELETE', headers: { Authorization: `Bearer ${old}` }, credentials: 'same-origin', cache: 'no-store', keepalive: true })).catch(() => {});
    }
    async function authorize(key, current) {
        sessionKey = key;
        authQueue = authQueue.catch(() => {}).then(async () => {
            if (current !== epoch || disposed) return;
            const res = await fetch('/api/library/playback-session', { method: 'POST', headers: { Authorization: `Bearer ${key}` }, credentials: 'same-origin', cache: 'no-store' });
            if (!res.ok) throw new Error('Library authorization failed. Check rig key and same-origin server configuration.');
        });
        await authQueue;
    }
    async function json(path, signal, key) {
        const res = await fetch(path, { headers: { Authorization: `Bearer ${key}` }, signal, cache: 'no-store', credentials: 'same-origin' });
        if (!res.ok) throw new Error(res.status === 401 ? 'Library access expired or key is incorrect. Unlock / refresh to retry.' : 'Library request failed; originals remain unchanged.');
        return res.json();
    }
    function assetLink(file, text = file.name) {
        const a = node('a', text); a.href = libraryAssetURL(file.downloadUrl || file.url); a.className = 'asset-download'; a.setAttribute('download', ''); return a;
    }
    function showPlayer(file, record) {
        cleanupPlayer(); detail.querySelector('.saved-player')?.remove();
        const section = node('section', null, 'saved-player'), video = node('video'), canvas = node('canvas');
        video.playsInline = true; video.preload = 'metadata'; video.className = 'decoder-source';
        canvas.tabIndex = 0; canvas.setAttribute('aria-label', 'Saved preview projection. Front and Back start level and opposite when camera IMU is available. Drag a view or use arrows to adjust it; Both shares those adjustments. Reset views resumes auto. Sphere: drag or arrows to rotate, plus/minus to zoom, Home to reset. Raw shows the full packed source. Brackets adjust shared mount level.');
        const stage = node('div', null, 'video-stage'); stage.append(video, canvas);
        const controls = node('div', null, 'saved-controls');
        const play = node('button', 'Play / unlock audio'), mute = node('button', 'Mute'), seek = node('input'), time = node('output', '0:00'), error = node('p', '', 'playback-error');
        error.setAttribute('role', 'alert'); seek.type = 'range'; seek.min = '0'; seek.max = '0'; seek.step = '.1'; seek.value = '0'; seek.setAttribute('aria-label', 'Recording position'); seek.disabled = true;
        controls.append(play, mute, seek, time);
        const projectionRoot = node('div'); projectionRoot.innerHTML = projectionControls();
        const timelineRoot = node('section'); timelineRoot.setAttribute('aria-label', 'Saved preview sensor and event timeline');
        section.append(stage, controls, projectionRoot, error, timelineRoot); detail.prepend(section);
        let renderer, unbind = () => {};
        const timeline = record.kind === 'offline-preview' ? null : createSavedTimeline({ root: timelineRoot, video, record, key: getKey(), resolveURL: libraryAssetURL,
            onCameraUp: value => renderer?.applyCameraUp(value) });
        if (!timeline) timelineRoot.remove();
        const controller = new AbortController(), on = (target, event, fn) => target.addEventListener(event, fn, { signal: controller.signal });
        try {
            renderer = createPackedViewer(video, canvas, { mountHeading: false, onError: text => { error.textContent = text; } });
            renderer.applyPreviewCalibration(record.kind === 'offline-preview' ? null : savedPreviewCalibration(record));
            unbind = bindProjectionControls(projectionRoot, renderer);
            if (file.projection !== 'dual-fisheye') { projectionRoot.hidden = true; error.textContent = 'Unknown projection: showing raw video only.'; }
            video.src = libraryAssetURL(file.url);
        } catch { error.textContent = 'Preview projection unavailable; download the preview instead.'; }
        on(play, 'click', async () => { if (!video.paused) video.pause(); else try { await video.play(); error.textContent = ''; } catch (cause) { error.textContent = previewPlaybackError(video.error, cause); } });
        on(video, 'play', () => { play.textContent = 'Pause'; }); on(video, 'pause', () => { play.textContent = 'Play / unlock audio'; });
        on(mute, 'click', () => { video.muted = !video.muted; mute.textContent = video.muted ? 'Unmute' : 'Mute'; });
        const duration = () => { if (Number.isFinite(video.duration)) { seek.max = String(video.duration); seek.disabled = false; } };
        on(video, 'loadedmetadata', duration); on(video, 'durationchange', duration);
        on(video, 'timeupdate', () => { seek.value = String(video.currentTime); time.textContent = `${Math.floor(video.currentTime/60)}:${String(Math.floor(video.currentTime%60)).padStart(2,'0')} / ${Number.isFinite(video.duration) ? `${Math.floor(video.duration/60)}:${String(Math.floor(video.duration%60)).padStart(2,'0')}` : '—'}`; });
        on(seek, 'input', () => {
            const seconds = Number(seek.value);
            if (timeline) timeline.seekTo(seconds);
            else if (Number.isFinite(seconds) && Number.isFinite(video.duration)) video.currentTime = Math.max(0, Math.min(video.duration, seconds));
        });
        on(video, 'error', () => { error.textContent = previewPlaybackError(video.error); });
        player = { dispose() { timeline?.dispose(); controller.abort(); unbind(); renderer?.dispose(); video.pause(); video.removeAttribute('src'); video.load(); section.remove(); } };
    }
    async function select(item) {
        request?.abort(); compatibilityPanel?.dispose(); compatibilityPanel = null;
        request = new AbortController(); const current = ++epoch, key = getKey(); cleanupPlayer(); detail.replaceChildren();
        status.textContent = 'Loading recording…';
        try {
            const record = await json(`/api/library/${encodeURIComponent(item.id)}`, request.signal, key);
            if (current !== epoch || disposed) return;
            detail.append(node('h3', recordingTitle(record)));
            if (record.name) detail.append(node('p', record.name, 'camera-note'));
            if (record.error) { const warning = node('p', `Capture error: ${String(record.error).slice(0, 400)}`, 'playback-error'); warning.setAttribute('role', 'alert'); detail.append(warning); }
            detail.append(node('p', recordingTimingNotice(record), 'camera-note'));
            const files = node('ul', null, 'asset-list');
            const renderFiles = fresh => {
                if (current !== epoch || disposed) return;
                files.replaceChildren();
                const sorted = [...(fresh.files || [])].sort((a,b) => Number(b.id === 'compatibility') - Number(a.id === 'compatibility'));
                for (const file of sorted) {
                    const li = node('li'); li.append(assetLink(file), node('span', ` ${file.kind} · ${(Number(file.size)/1024**2).toFixed(1)} MiB${file.storage === 'r2' ? ' · R2 archive' : ''}`, 'telemetry'));
                    if (isPlayablePreview(file)) {
                        const supported = supportsPreview(file, codecProbe), button = node('button', fresh.kind === 'offline-preview' ? 'Play offline preview' : file.id === 'compatibility' ? 'Play compatible copy' : 'Play original preview');
                        button.disabled = !supported;
                        button.onclick = () => showPlayer(file, fresh); li.append(button);
                        if (onReplay) {
                            const replayBtn = node('button', 'Replay in console', 'primary');
                            replayBtn.disabled = !supported;
                            replayBtn.onclick = () => { root.open = false; onReplay(fresh, file); };
                            li.append(replayBtn);
                        }
                        if (!supported) li.append(node('span', fresh.kind === 'offline-preview'
                            ? 'This browser cannot play H.264 / AAC. Download the preview or open it in a browser with MP4 support.'
                            : 'This browser reports no support for these video/audio codecs. Download the original or prepare a compatible copy below.', 'camera-note'));
                    } else if (file.kind === 'original') li.append(node('span', ' Original only · download for Insta360 / native tools', 'camera-note'));
                    else if (file.kind === 'import') li.append(node('span', ` ${String(file.note || 'Uploaded original.').slice(0, 300)} Download for Insta360 / native tools.`, 'camera-note'));
                    else if (file.kind === 'phone-log') li.append(node('span', ` ${String(file.note || "The phone's own session log.").slice(0, 300)}`, 'camera-note'));
                    files.append(li);
                }
                if (!files.childElementCount) files.append(node('li', 'No finalized files available yet.'));
            };
            renderFiles(record); detail.append(files);
            for (const note of (record.importNotes || []).slice(0, 4)) detail.append(node('p', String(note).slice(0, 300), 'camera-note'));
            if (record.kind === 'preview' && (record.compatibilityRequests === true || record.compatibility) &&
                (record.files || []).some(f => f.id === 'video' && f.mime === 'video/mp4' && isPlayablePreview(f))) {
                const compatibilityRoot = node('section'); detail.append(compatibilityRoot);
                compatibilityPanel = createCompatibilityPanel(compatibilityRoot, record, key, renderFiles);
            }
            if (record.metadataUrl) detail.append(assetLink({ url: record.metadataUrl }, 'Download association / alignment metadata'));
            for (const session of record.sessions || []) {
                if (session.logUrl) { const line = node('p'); line.append(assetLink({ url: `${libraryAssetURL(session.logUrl)}?download=1` }, 'Download associated sensor / event log')); detail.append(line); }
                if (session.analysisUrl) { const line = node('p'); line.append(assetLink({ url: `${libraryAssetURL(session.analysisUrl)}?download=1` }, 'Download analysis overlay log')); detail.append(line); }
            }
            for (const preview of record.previews || []) { if (preview.id === record.id) continue; const b = node('button', preview.kind === 'offline-preview' ? `Offline preview · ${preview.name}` : `Associated preview · ${preview.status}`); b.onclick = () => void select(preview); detail.append(b); }
            status.textContent = `${recordingTitle(record)}. Downloads stream directly to the browser.`;
        } catch (e) { if (current === epoch && !disposed) status.textContent = e.message || 'Recording unavailable.'; }
    }
    async function refresh(offset = 0) {
        request?.abort(); compatibilityPanel?.dispose(); compatibilityPanel = null;
        request = new AbortController(); const current = ++epoch, key = getKey();
        if (!key) { status.textContent = 'Enter a rig key in Device, then unlock the library.'; return; }
        if (!offset) { cleanupPlayer(); detail.replaceChildren(); list.replaceChildren(); }
        status.textContent = 'Authorizing read-only library…';
        try {
            await authorize(key, current);
            if (current !== epoch || disposed) return;
            const page = await json(`/api/library?offset=${offset}`, request.signal, key);
            if (current !== epoch || disposed) return;
            list.querySelector('[data-more]')?.remove();
            for (const item of page.items || []) {
                const b = node('button', null, 'recording-item'); const when = new Date(item.createdAt);
                b.append(node('strong', recordingTitle(item)));
                if (item.kind === 'offline-preview') {
                    b.append(node('span', item.name), node('span', `${Math.floor(item.durationSeconds / 60)}:${String(Math.floor(item.durationSeconds % 60)).padStart(2, '0')} · Added ${when.toLocaleString()}`));
                } else b.append(node('span', `${Number.isNaN(when.valueOf()) ? 'Time unavailable' : when.toLocaleString()} · ${item.streamId || 'stream unknown'}`));
                b.onclick = () => void select(item); list.append(b);
            }
            if (page.nextOffset != null) { const more = node('button', 'Load more'); more.dataset.more = ''; more.onclick = () => void refresh(page.nextOffset); list.append(more); }
            status.textContent = `${list.childElementCount ? 'Select a recording.' : 'No recordings indexed.'} ${page.capture?.configured ? 'Preview recorder configured.' : 'Preview recording is NOT configured.'}${page.capture?.error ? ' Preview capture reports an error; inspect server diagnostics.' : ''}`;
        } catch (e) { if (current === epoch && !disposed) status.textContent = e.message || 'Library unavailable.'; }
    }
    root.querySelector('#library-refresh').addEventListener('click', () => void refresh(), { signal: events.signal });
    return { reset, async open(id) {
        if(!RECORDING_ID.test(id || '') || disposed) return;
        root.open = true;
        const current = ++epoch, key = getKey();
        if(!key) { status.textContent = 'Enter the rig key, then reopen this recording link or refresh the library.'; return; }
        status.textContent = 'Authorizing recording…';
        try {
            await authorize(key,current);
            if(current !== epoch || disposed) return;
            await select({id,kind:id.split('-')[0],status:'loading'});
            if(!disposed) root.scrollIntoView({block:'start'});
        } catch(e) { if(current === epoch && !disposed) status.textContent=e.message || 'Recording unavailable.'; }
    }, async openReplay(id) {
        if (!RECORDING_ID.test(id || '') || !onReplay || disposed) return;
        const current = ++epoch, key = getKey();
        if (!key) return;
        try {
            await authorize(key, current);
            if (current !== epoch || disposed) return;
            const record = await json(`/api/library/${encodeURIComponent(id)}`, new AbortController().signal, key);
            if (current !== epoch || disposed) return;
            const playable = [...(record.files || [])].sort((a, b) => Number(b.id === 'compatibility') - Number(a.id === 'compatibility'))
                .find(f => isPlayablePreview(f) && supportsPreview(f, codecProbe));
            if (playable) onReplay(record, playable);
        } catch (e) { console.error('Replay open failed:', e); }
    }, pause() {
        // Closing the drawer stops local playback/polling, not other tabs' read sessions.
        ++epoch; request?.abort(); compatibilityPanel?.dispose(); compatibilityPanel = null;
        cleanupPlayer(); detail.replaceChildren(); status.textContent = 'Select a recording to open playback.';
    }, dispose() { disposed = true; reset(); events.abort(); } };
}

import './wizard.css';
import './upload.css';
import { readRigKey, saveRigKey } from './rig-key.js';
import { createUploadAPI, hashFile, uploadFile, validateFile } from './upload-client.js';
const origin = import.meta.env.VITE_R2_UPLOAD_ORIGIN || 'https://wozway-recordings.fmzgm.workers.dev';
const $ = id => document.getElementById(id), queue = [];
let key = readRigKey(location.search), authorized = false, running = false, controller, cursor = null, listBusy = false;
const api = createUploadAPI(origin, () => key);
$('rig-key').value = key;
const size = n => n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : `${(n / 1e6).toFixed(1)} MB`;
const eta = seconds => seconds < 60 ? 'under a minute' : seconds < 3600 ? `${Math.ceil(seconds / 60)} min` : `${(seconds / 3600).toFixed(1)} hours`;
function notice(message, error = false) { $('notice').textContent = message; $('notice').dataset.error = String(error); }
function controls() {
    $('files').disabled = !authorized || running; $('recording-id').disabled = running;
    $('start').disabled = !authorized || running || !queue.some(x => !x.complete);
    $('start').textContent = queue.some(x => x.attempted && !x.complete) ? 'Resume upload' : 'Start upload';
    $('pause').disabled = !running; $('clear').disabled = running || !queue.some(x => x.complete);
    $('change-key').disabled = running; $('refresh').disabled = !authorized || listBusy;
    $('rig-key').disabled = running;
}
function receiptDownload(receipt) {
    const url = URL.createObjectURL(new Blob([JSON.stringify(receipt, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a'); a.href = url; a.download = `${receipt.name}.receipt.json`; a.click(); setTimeout(() => URL.revokeObjectURL(url), 10000);
}
function archiveRow(receipt) {
    const li = document.createElement('li'), name = document.createElement('strong'), detail = document.createElement('p'), association = document.createElement('small');
    name.textContent = receipt.name; detail.textContent = `${size(receipt.size)} · Verified upload · ${new Date(receipt.completedAt).toLocaleString()}`;
    association.textContent = receipt.recordingId ? `Recording ${receipt.recordingId} · operator-declared association` : 'No recording association';
    const download = document.createElement('button'); download.textContent = 'Download original';
    download.onclick = async () => {
        download.disabled = true;
        try {
            const status = await api(`/browser/uploads/${receipt.id}`);
            if (!status.complete || !status.downloadToken) throw new Error('Archive not ready');
            // POST a five-minute, file-scoped grant. No rig key or token in a download URL.
            const form = document.createElement('form'), input = document.createElement('input');
            form.method = 'POST'; form.action = `${origin}/browser/uploads/${receipt.id}/download`;
            input.type = 'hidden'; input.name = 'token'; input.value = status.downloadToken; form.append(input); document.body.append(form); form.submit(); form.remove();
        } catch (e) { notice(e.message, true); } finally { download.disabled = false; }
    };
    const receiptButton = document.createElement('button'); receiptButton.textContent = 'Save receipt'; receiptButton.onclick = () => receiptDownload(receipt);
    li.append(name, detail, association, document.createElement('br'), download, receiptButton); return li;
}
async function refresh(append = false) {
    if (listBusy) return; listBusy = true; controls();
    try {
        const data = await api(`/browser/files${append && cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`);
        if (!append) $('archive').replaceChildren();
        for (const file of data.files) $('archive').append(archiveRow(file));
        cursor = data.cursor; $('more').hidden = !cursor;
        $('archive-status').textContent = $('archive').children.length ? '' : 'No browser imports yet.';
        authorized = true; $('unlock').hidden = true; $('change-key').hidden = false;
        return true;
    } catch (e) { notice(e.message, true); if (e.status === 401) { authorized = false; $('unlock').hidden = false; } return false; }
    finally { listBusy = false; controls(); }
}
$('unlock').onsubmit = async event => { event.preventDefault(); key = saveRigKey($('rig-key').value); if (await refresh()) notice('Unlocked. Select files to upload.'); };
$('change-key').onclick = () => { $('unlock').hidden = false; $('rig-key').focus(); };
$('refresh').onclick = () => refresh(); $('more').onclick = () => refresh(true);
function add(files) {
    if (!authorized || running) { notice('Unlock uploads first. Pause an active upload before adding files.', true); return; }
    const recordingId = $('recording-id').value.trim() || null;
    if (recordingId && !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(recordingId)) { notice('Enter a recording UUID, or leave the optional field blank.', true); return; }
    let errors = [];
    for (const file of files) {
        const error = validateFile(file); if (error) { errors.push(`${file.name}: ${error}`); continue; }
        if (queue.length >= 50) { errors.push('Queue limit is 50 files. Clear finished files before adding more.'); break; }
        if (queue.some(x => x.file.name === file.name && x.file.size === file.size && x.file.lastModified === file.lastModified)) continue;
        const li = document.createElement('li'), name = document.createElement('strong'), meta = document.createElement('small'), progress = document.createElement('progress'), status = document.createElement('p');
        name.textContent = file.name; meta.textContent = `${size(file.size)}${recordingId ? ` · Recording ${recordingId}` : ' · No recording association'}`;
        progress.max = file.size; progress.value = 0; progress.setAttribute('aria-label', `Progress for ${file.name}`); status.className = 'upload-state'; status.textContent = 'Queued';
        li.append(name, meta, progress, status); $('queue').append(li); queue.push({ file, recordingId, li, progress, status });
    }
    notice(errors.length ? errors.join(' ') : `${queue.filter(x => !x.complete).length} file(s) ready. Nothing uploads until you press Start.`, !!errors.length); controls();
}
$('files').onchange = () => { add($('files').files); $('files').value = ''; };
// A phone that locks or backgrounds the tab suspends fetch; say so rather than looking stalled.
document.addEventListener('visibilitychange', () => { if (document.hidden && running) notice('Keep this tab visible: a background tab pauses the upload. Resume if it stops.'); });
for (const event of ['dragenter', 'dragover']) $('drop-zone').addEventListener(event, e => { e.preventDefault(); $('drop-zone').dataset.over = 'true'; });
$('drop-zone').addEventListener('dragleave', () => { $('drop-zone').dataset.over = 'false'; });
$('drop-zone').addEventListener('drop', e => { e.preventDefault(); $('drop-zone').dataset.over = 'false'; add(e.dataTransfer.files); });
window.addEventListener('dragover', e => e.preventDefault()); window.addEventListener('drop', e => e.preventDefault());
$('clear').onclick = () => { for (let i = queue.length - 1; i >= 0; i--) if (queue[i].complete) { queue[i].li.remove(); queue.splice(i, 1); } controls(); };
$('pause').onclick = () => { controller?.abort(); notice('Pausing. Acknowledged parts remain in R2.'); };
$('start').onclick = async () => {
    if (running || !authorized) return; running = true; controller = new AbortController(); controls();
    let wake;
    try {
        try { wake = await navigator.wakeLock?.request('screen'); } catch { /* Still tell operator to keep laptop awake. */ }
        for (const item of queue.filter(x => !x.complete)) {
            if (controller.signal.aborted) break;
            item.attempted = true; item.status.dataset.error = 'false';
            try {
                if (!item.manifest) {
                    item.manifest = { ...await hashFile(item.file, controller.signal, bytes => {
                        item.progress.value = bytes; item.status.textContent = `Checking local file · ${size(bytes)} / ${size(item.file.size)} · not uploading yet`;
                    }), recordingId: item.recordingId };
                }
                let baseline, started = performance.now(), phase = 'Preparing upload';
                const result = await uploadFile(item.file, item.manifest, api, controller.signal, bytes => {
                    if (baseline === undefined) { baseline = bytes; started = performance.now(); }
                    const elapsed = (performance.now() - started) / 1000, speed = elapsed > 2 ? (bytes - baseline) / elapsed : 0;
                    item.progress.value = bytes;
                    item.status.textContent = `${phase} · ${size(bytes)} / ${size(item.file.size)}${speed > 0 ? ` · ${(speed / 1e6).toFixed(1)} MB/s · ${eta((item.file.size - bytes) / speed)} remaining` : ''}`;
                }, message => { phase = message; item.status.textContent = message; });
                item.complete = true; item.progress.value = item.file.size; item.status.textContent = 'Verified in R2. Source file unchanged.';
                const receipt = document.createElement('button'); receipt.textContent = 'Save receipt'; receipt.onclick = () => receiptDownload(result.receipt); item.li.append(receipt);
                await refresh();
            } catch (e) {
                item.status.textContent = controller.signal.aborted ? 'Paused. Resume when ready.' : `${e.message} Resume to retry; keep your local file.`;
                item.status.dataset.error = String(!controller.signal.aborted); notice(item.status.textContent, !controller.signal.aborted); break;
            }
        }
        if (queue.length && queue.every(x => x.complete)) notice('All selected files are verified in R2. No source files were deleted.');
    } finally { running = false; await wake?.release().catch(() => {}); controls(); }
};
window.addEventListener('beforeunload', event => { if (running) { event.preventDefault(); event.returnValue = ''; } });
controls(); if (key) void refresh();

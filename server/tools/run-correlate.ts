#!/usr/bin/env bun
// Read-only: which runs have which artifacts, and what is in R2 that no run claims.
// Correlates by recorded identity first, then by the camera's own filename clock. Never writes.
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';

const args = Object.fromEntries(process.argv.slice(2).map(a => { const [k, v] = a.replace(/^--/, '').split('='); return [k, v ?? 'true']; }));
const RECORDINGS = process.env.RECORDINGS_PATH || '/srv/wozway-preview/recordings';
const MASTERS = process.env.MASTER_RECORDINGS_PATH || '/srv/wozway-masters';
const PREVIEWS = process.env.PREVIEW_RECORDINGS_PATH || '/srv/wozway-preview/previews';
// The camera names files in its own local time; the rig logs UTC.
const CAMERA_UTC_OFFSET_HOURS = Number(args.offset ?? -4);
const MATCH_MINUTES = Number(args.window ?? 12);

const iso = (t?: number | null) => (t ? new Date(t).toISOString().replace('T', ' ').slice(0, 19) : '—');
const gb = (n: number) => (n / 1e9).toFixed(2);
/** VID_20260921_170747_00_005.insv -> the instant the camera says it started. */
function cameraFilenameTime(name: string): number | null {
    const m = /^(?:VID|LRV)_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})/.exec(name);
    if (!m) return null;
    const [, y, mo, d, h, mi, s] = m.map(Number) as unknown as number[];
    return Date.UTC(y!, mo! - 1, d!, h!, mi!, s!) - CAMERA_UTC_OFFSET_HOURS * 3600_000;
}
const readJsonFile = async (path: string) => { try { return JSON.parse(await readFile(path, 'utf8')); } catch { return null; } };

// Sessions, with their purpose label and master link.
const purposes = (await readJsonFile(join(RECORDINGS, 'session-purpose.json')))?.sessions ?? {};
interface Run { sessionId: string; startedAt: number | null; masterRecordingId: string | null; purpose: string; previews: string[]; files: string[]; archived: string[]; imported: string[] }
const runs: Run[] = [];
for (const dir of await readdir(RECORDINGS, { withFileTypes: true })) {
    if (!dir.isDirectory() || ['masters', 'previews', 'diagnostics', 'r2-state'].includes(dir.name)) continue;
    for (const entry of await readdir(join(RECORDINGS, dir.name))) {
        if (!entry.endsWith('_events.jsonl')) continue;
        const path = join(RECORDINGS, dir.name, entry);
        // The master link can appear late in a long log, so scan the whole file rather than a head.
        let masterRecordingId: string | null = null, startedAt: number | null = null;
        const handle = await open(path, 'r');
        try {
            let carry = '';
            for await (const chunk of handle.createReadStream({ encoding: 'utf8' })) {
                const lines = (carry + chunk).split('\n');
                carry = lines.pop() ?? '';
                for (const line of lines) {
                    let row: any; try { row = JSON.parse(line); } catch { continue; }
                    startedAt ??= Number(row.server_timestamp) || null;
                    if (row.type === 'stream_lifecycle' && typeof row.master_recording_id === 'string') masterRecordingId ??= row.master_recording_id;
                }
                if (masterRecordingId && startedAt) break;
            }
        } finally { await handle.close(); }
        const sessionId = entry.replace('_events.jsonl', '');
        if ((await stat(path)).size < 4096) continue;   // aborted starts are not runs
        runs.push({ sessionId, startedAt, masterRecordingId, purpose: purposes[sessionId]?.purpose ?? 'unlabelled', previews: [], files: [], archived: [], imported: [] });
    }
}
runs.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));

// Previews, and whether each is mirrored to R2.
const journal = await readJsonFile(join(PREVIEWS, 'journal.json'));
const receipts = new Set<string>();
for (const name of await readdir(join(RECORDINGS, 'r2-state')).catch(() => [] as string[])) {
    const value = await readJsonFile(join(RECORDINGS, 'r2-state', name));
    if (value?.complete && value.ref?.key) receipts.add(value.ref.key);
}
for (const p of journal?.previews ?? []) {
    const run = runs.find(r => r.sessionId === p.sessionId) ?? runs.find(r => r.masterRecordingId && r.masterRecordingId === p.masterRecordingId);
    if (run && p.status === 'complete') run.previews.push(receipts.has(`wozway/previews/${p.id}.mp4`) ? `${p.id} (R2)` : `${p.id} (local)`);
}
// Master records name the camera files each run produced, and their manifests say what reached R2.
for (const entry of await readdir(MASTERS).catch(() => [] as string[])) {
    const record = await readJsonFile(join(MASTERS, entry, 'recording.json'));
    if (!record?.files) continue;
    const manifest = await readJsonFile(join(MASTERS, entry, 'manifest.json'));
    const exact = runs.find(r => r.masterRecordingId === record.id);
    const nearest = exact ? undefined : runs
        .filter(r => !r.masterRecordingId && r.startedAt && record.start?.phoneBeforeMs)
        .sort((a, b) => Math.abs(a.startedAt! - record.start.phoneBeforeMs) - Math.abs(b.startedAt! - record.start.phoneBeforeMs))[0];
    const run = exact ?? (nearest && Math.abs(nearest.startedAt! - record.start.phoneBeforeMs) < MATCH_MINUTES * 60_000 ? nearest : undefined);
    if (!run) continue;
    for (const file of record.files) {
        run.files.push(basename(file));
        const complete = manifest?.files && Object.values<any>(manifest.files).some(f => f.complete && f.remote?.key?.includes(basename(file)));
        if (complete) run.archived.push(basename(file));
    }
}
// Browser imports carry no session, so match them by filename, then by the camera's clock.
const gateway = process.env.R2_ARCHIVE_URL, key = process.env.WIZARD_SHARED_SECRET, origin = process.env.WIZARD_PUBLIC_ORIGIN;
let imports: any[] = [];
if (gateway && key) {
    const response = await fetch(`${gateway}/browser/files`, { headers: { Authorization: `Bearer ${key}`, ...(origin ? { Origin: origin } : {}) } });
    if (response.ok) imports = (await response.json() as any).files ?? [];
}
const orphans: string[] = [];
for (const file of imports) {
    const named = runs.find(r => r.files.includes(file.name));
    const at = cameraFilenameTime(file.name);
    const timed = !named && at ? runs
        .filter(r => r.startedAt && Math.abs(r.startedAt - at) < MATCH_MINUTES * 60_000)
        .sort((a, b) => Math.abs(a.startedAt! - at) - Math.abs(b.startedAt! - at))[0] : undefined;
    const run = named ?? timed;
    if (run) run.imported.push(`${file.name}${named ? '' : ' (by clock)'}`);
    else orphans.push(`${file.name} ${gb(file.size)} GB${at ? ` camera clock ${iso(at)}` : ''}`);
}

console.log(`${runs.length} runs (aborted starts excluded) · camera clock UTC${CAMERA_UTC_OFFSET_HOURS} · ±${MATCH_MINUTES} min match window\n`);
console.log('start (UTC)          purpose      master    preview        SD files                  archived');
for (const r of runs) {
    const preview = r.previews.length ? (r.previews.some(p => p.includes('(R2)')) ? 'R2' : 'local') : '—';
    const archived = [...new Set([...r.archived, ...r.imported])];
    console.log(`${iso(r.startedAt)}  ${r.purpose.padEnd(11)}  ${(r.masterRecordingId?.slice(0, 8) ?? '—').padEnd(8)}  ${preview.padEnd(13)}  ` +
        `${(r.files.join(', ') || '—').slice(0, 24).padEnd(24)}  ${archived.join(', ') || (r.files.length ? 'NOT ARCHIVED' : '—')}`);
}
const field = runs.filter(r => r.purpose === 'field');
const unarchived = field.filter(r => r.files.length && ![...r.archived, ...r.imported].length);
console.log(`\nfield runs: ${field.length}; with a preview: ${field.filter(r => r.previews.length).length}; with an archived original: ${field.length - unarchived.length}`);
if (unarchived.length) console.log(`field runs whose original is NOT in R2: ${unarchived.map(r => iso(r.startedAt)).join(', ')}`);
if (orphans.length) console.log(`\nR2 objects no run claims:\n  ${orphans.join('\n  ')}`);

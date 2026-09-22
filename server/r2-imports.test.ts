import { test, expect } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { BrowserImports, importKey, validReceipt } from './r2-imports';
import { R2Archive } from './r2-archive';
import { RecordingLibrary } from './library';

const PATH = '/DCIM/Camera01/VID_20260921_094538_00_001.insv';
const MASTER = '6dfeef90-8338-4862-88db-415aa80e5ca8';
const bytes = Buffer.from('laptop-uploaded original');
const sha = createHash('sha256').update(bytes).digest('hex');
const receipt = (over: any = {}) => ({ id: 'a'.repeat(64), name: 'VID_20260921_094538_00_001.insv', size: bytes.length, sha256: sha, recordingId: null, completedAt: 5, ...over });
function gateway(files: any[], onRequest?: (url: string, init: any) => void) {
    return (async (url: any, init: any = {}) => {
        onRequest?.(String(url), init);
        const u = new URL(String(url));
        if (u.pathname === '/browser/files') {
            if (init.headers?.Authorization !== 'Bearer rig-key') return new Response('{}', { status: 401 });
            if (init.headers?.Origin && init.headers.Origin !== 'https://rig.example') return new Response('{}', { status: 403 });
            return Response.json({ files, cursor: null });
        }
        const key = decodeURIComponent(u.pathname.replace('/v1/objects/', ''));
        if (key !== importKey(receipt() as any)) return Response.json({ error: 'Not found' }, { status: 404 });
        return new Response(init.method === 'HEAD' ? null : bytes, { headers: { 'Content-Length': String(bytes.length), 'X-Content-SHA256': sha } });
    }) as unknown as typeof fetch;
}
async function libraryWith(files: any[], transport = gateway(files)) {
    const root = await mkdtemp(join(tmpdir(), 'imports-'));
    const masters = join(root, 'masters', MASTER);
    await mkdir(masters, { recursive: true });
    const clock = { phoneBeforeMs: 1000, phoneAfterMs: 1001, cameraMediaTime: '1', cameraTimeUnit: 'sdk-native' };
    await writeFile(join(masters, 'recording.json'), JSON.stringify({ version: 1, id: MASTER, serial: 'IAHEA2501KSJW4', streamId: 'live/stream', profile: '8k30', phase: 'finalized', files: [PATH], start: clock, stop: clock }));
    const preview = { id: 'preview-634ee2bb-096e-49a9-b01f-300a57edf7ff', status: 'complete', output: 'files/preview-634ee2bb-096e-49a9-b01f-300a57edf7ff.mp4', createdAt: 9, streamId: 'live/stream', sessionId: 'session-1', masterRecordingId: MASTER };
    await mkdir(join(root, 'previews'), { recursive: true });
    await writeFile(join(root, 'previews', 'journal.json'), JSON.stringify({ version: 1, previews: [preview] }));
    const imports = new BrowserImports('https://archive.example', 'rig-key', transport, 60_000, Date.now, 'https://rig.example');
    const r2 = new R2Archive('https://archive.example', 'writer-token', join(root, 'state'), transport);
    const library = new RecordingLibrary(join(root, 'logs'), join(root, 'masters'), join(root, 'previews'), null, 'rig-key', 'https://rig.example', undefined, r2, imports);
    const detail = async (id = `master-${MASTER}`) => {
        const r = await library.handle(new Request(`https://rig.example/api/library/${id}`, { headers: { Authorization: 'Bearer rig-key' } }));
        return { status: r.status, body: await r.json() as any };
    };
    return { root, library, detail, cleanup: () => rm(root, { recursive: true, force: true }) };
}
test('receipt validation refuses traversal, bad checksums and malformed associations', () => {
    expect(validReceipt(receipt())).toBe(true);
    for (const bad of [{ name: '../escape.insv' }, { name: 'a/b.insv' }, { sha256: 'zz' }, { size: 0 }, { recordingId: 'nope' }, { id: 'short' }]) expect(validReceipt(receipt(bad))).toBe(false);
});
test('a camera filename match becomes a download-only original with its provenance stated', async () => {
    const ctx = await libraryWith([receipt()]);
    try {
        const { body } = await ctx.detail();
        const file = body.files.find((f: any) => f.kind === 'import');
        expect(file.name).toBe('VID_20260921_094538_00_001.insv');
        expect(file.browserPlayable).toBe(false);
        expect(file.storage).toBe('r2');
        expect(file.note).toContain('matched by camera filename');
        expect(file.note).toContain('did not witness the capture');
        expect(file.downloadUrl).toBe(`/api/library/master-${MASTER}/files/${file.id}?download=1`);
        const download = await ctx.library.handle(new Request(`https://rig.example${file.downloadUrl}`, { headers: { Authorization: 'Bearer rig-key' } }));
        expect(download.status).toBe(200);
        expect(Buffer.from(await download.arrayBuffer())).toEqual(bytes);
        expect((await ctx.library.handle(new Request(`https://rig.example${file.url}`))).status).toBe(401);
        // The preview of the same master offers the full-quality original beside the playable copy.
        const fromPreview = await ctx.detail('preview-634ee2bb-096e-49a9-b01f-300a57edf7ff');
        expect(fromPreview.body.files.find((f: any) => f.kind === 'import')?.size).toBe(bytes.length);
    } finally { await ctx.cleanup(); }
});
test('an upload declared for another recording is withheld; conflicting duplicates are never auto-picked', async () => {
    const other = await libraryWith([receipt({ recordingId: '11111111-1111-4111-8111-111111111111' })]);
    try {
        const { body } = await other.detail();
        expect(body.files.some((f: any) => f.kind === 'import')).toBe(false);
        expect(body.importNotes.join(' ')).toContain('declared for a different recording');
    } finally { await other.cleanup(); }
    const ambiguous = await libraryWith([receipt(), receipt({ id: 'b'.repeat(64), sha256: 'c'.repeat(64) })]);
    try {
        const { body } = await ambiguous.detail();
        expect(body.files.some((f: any) => f.kind === 'import')).toBe(false);
        expect(body.importNotes.join(' ')).toContain('none is attached automatically');
    } finally { await ambiguous.cleanup(); }
});
test('the index is cached, read with the rig key only, and a failed refresh never claims zero uploads', async () => {
    let calls = 0, fail = false;
    const inner = gateway([receipt()]);
    const tokens: string[] = [];
    const transport = (async (url: any, init: any = {}) => {
        if (String(url).includes('/browser/files')) { calls++; tokens.push(init.headers?.Authorization); if (fail) return new Response('{}', { status: 500 }); }
        return inner(url, init);
    }) as unknown as typeof fetch;
    const ctx = await libraryWith([receipt()], transport);
    try {
        await ctx.detail(); await ctx.detail();
        expect(calls).toBe(1);
        expect(tokens.every(t => t === 'Bearer rig-key')).toBe(true);
        const imports = new BrowserImports('https://archive.example', 'rig-key', transport, 0);
        expect((await imports.list()).length).toBe(1);
        fail = true;
        expect((await imports.list()).length).toBe(1);
    } finally { await ctx.cleanup(); }
});
test('an unrelated filename attaches nothing and reports no note', async () => {
    const ctx = await libraryWith([receipt({ name: 'VID_20260101_000000_00_001.insv' })]);
    try {
        const { body } = await ctx.detail();
        expect(body.files.some((f: any) => f.kind === 'import')).toBe(false);
        expect(body.importNotes).toEqual([]);
    } finally { await ctx.cleanup(); }
});
test("the phone's own session logs attach to their recording as downloads; others' never do", async () => {
    const log = (over: any) => receipt({ id: 'c'.repeat(64), uploader: 'phone', recordingId: MASTER, name: `phone-log_${MASTER}_1795880000000.jsonl`, ...over });
    const ctx = await libraryWith([
        log({}), log({ id: 'd'.repeat(64), name: `phone-log_${MASTER}_1795880999999.jsonl` }),
        log({ id: 'e'.repeat(64), recordingId: '11111111-2222-4333-8444-555555555555', name: 'phone-log_11111111-2222-4333-8444-555555555555_1795880000000.jsonl' }),
        log({ id: 'f'.repeat(64), uploader: 'browser' }), // a laptop file merely named like a phone log
    ]);
    try {
        const { body } = await ctx.detail();
        const logs = body.files.filter((f: any) => f.kind === 'phone-log');
        expect(logs.map((f: any) => f.name)).toEqual([`phone-log_${MASTER}_1795880000000.jsonl`, `phone-log_${MASTER}_1795880999999.jsonl`]);
        expect(logs.every((f: any) => f.storage === 'r2' && f.browserPlayable === false && f.mime === 'application/x-ndjson')).toBe(true);
        expect(logs[0].note).toContain("phone's own record");
        const fromPreview = await ctx.detail('preview-634ee2bb-096e-49a9-b01f-300a57edf7ff');
        expect(fromPreview.body.files.filter((f: any) => f.kind === 'phone-log')).toHaveLength(2);
    } finally { await ctx.cleanup(); }
});
test('a phone-uploaded original says so', async () => {
    const ctx = await libraryWith([receipt({ uploader: 'phone', recordingId: MASTER })]);
    try {
        const file = (await ctx.detail()).body.files.find((f: any) => f.kind === 'import');
        expect(file.note).toContain('uploaded by the rig phone');
    } finally { await ctx.cleanup(); }
});

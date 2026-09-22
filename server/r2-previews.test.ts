import { test, expect, afterEach } from 'bun:test';
import { mkdtemp, mkdir, writeFile, readFile, rm, stat, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { pruneLocalPreviews, previewKey } from './r2-previews';
import { R2Archive } from './r2-archive';
import { CompatibilityCopies } from './compatibility';

const roots: string[] = [];
afterEach(async () => { for (const p of roots.splice(0)) await rm(p, { recursive: true, force: true }); });
const ID = 'preview-11111111-2222-4333-8444-555555555555';
const bytes = Buffer.from('packed preview media, pretend this is an mp4');
const sha = createHash('sha256').update(bytes).digest('hex');
const journalEntry = { id: ID, status: 'complete', output: `files/${ID}.mp4`, size: bytes.length, width: 1920, height: 960, egressId: 'EG_1' };

async function fixture({ remote = true } = {}) {
    const root = await mkdtemp(join(tmpdir(), 'preview-')); roots.push(root);
    await mkdir(join(root, 'files'), { recursive: true });
    await writeFile(join(root, 'files', `${ID}.mp4`), bytes);
    await writeFile(join(root, 'journal.json'), JSON.stringify({ version: 1, previews: [journalEntry] }));
    const objects = new Map<string, Buffer>(remote ? [[previewKey(ID), bytes]] : []);
    const transport: any = async (url: string, init: any = {}) => {
        const key = decodeURIComponent(new URL(url).pathname.replace('/v1/objects/', ''));
        const object = objects.get(key);
        if (!object) return Response.json({ error: 'Not found' }, { status: 404 });
        return new Response(init.method === 'HEAD' ? null : object, { headers: { 'Content-Length': String(object.length), 'X-Content-SHA256': createHash('sha256').update(object).digest('hex') } });
    };
    const archive = new R2Archive('https://archive.example', 'writer', join(root, 'state'), transport);
    if (remote) await writeFile(join(root, 'state-seed'), '');
    return { root, archive, objects, path: join(root, 'files', `${ID}.mp4`) };
}
// reference() reads the local receipt journal, so a mirrored object needs one; write it directly.
async function receipt(root: string, archive: R2Archive) {
    const state = join(root, 'state');
    await mkdir(state, { recursive: true });
    const name = createHash('sha256').update(previewKey(ID)).digest('hex');
    await writeFile(join(state, `${name}.json`), JSON.stringify({ ref: { key: previewKey(ID), size: bytes.length, sha256: sha }, complete: true }));
    expect(await archive.reference(previewKey(ID))).not.toBeNull();
}
const aged = async (path: string, hours: number) => { const when = new Date(Date.now() - hours * 3600_000); await utimes(path, when, when); };

test('a local preview is released only after a verified archive copy and the retention window', async () => {
    const { root, archive, path } = await fixture();
    await receipt(root, archive);
    expect(await pruneLocalPreviews(archive, root, [journalEntry], { retentionMs: 3600_000 })).toEqual([]);
    await aged(path, 26);
    expect(await pruneLocalPreviews(archive, root, [journalEntry], { retentionMs: 24 * 3600_000 })).toEqual([ID]);
    await expect(stat(path)).rejects.toThrow();
    // A second pass over an already-released preview is quiet, not an error.
    expect(await pruneLocalPreviews(archive, root, [journalEntry], { retentionMs: 0 })).toEqual([]);
});
test('nothing is released without a receipt, on a size mismatch, while converting, or if incomplete', async () => {
    const { root, archive, path } = await fixture({ remote: false });
    await aged(path, 100);
    expect(await pruneLocalPreviews(archive, root, [journalEntry], { retentionMs: 0 })).toEqual([]);
    await receipt(root, archive);
    expect(await pruneLocalPreviews(archive, root, [journalEntry], { retentionMs: 0, busy: () => true })).toEqual([]);
    expect(await pruneLocalPreviews(archive, root, [{ ...journalEntry, status: 'recording' }], { retentionMs: 0 })).toEqual([]);
    await writeFile(path, Buffer.concat([bytes, Buffer.from('extra')]));
    await aged(path, 100);
    expect(await pruneLocalPreviews(archive, root, [journalEntry], { retentionMs: 0 })).toEqual([]);
    expect((await stat(path)).size).toBeGreaterThan(bytes.length);
});
test('restore returns the exact archived bytes and refuses a corrupted or misdirected object', async () => {
    const { root, archive, objects } = await fixture();
    const ref = { key: previewKey(ID), size: bytes.length, sha256: sha };
    await rm(join(root, 'files', `${ID}.mp4`));
    await archive.download(ref, root, `files/${ID}.mp4`);
    expect(await readFile(join(root, 'files', `${ID}.mp4`))).toEqual(bytes);
    await expect(archive.download(ref, root, '../escape.mp4')).rejects.toThrow('Unsafe restore path');
    // Same length, different bytes: only the checksum catches this.
    const tampered = Buffer.from(bytes); tampered.write('TAMPERED', 0);
    objects.set(previewKey(ID), tampered);
    await expect(archive.download(ref, root, 'files/restored.mp4')).rejects.toThrow('verification');
    await expect(stat(join(root, 'files', 'restored.mp4'))).rejects.toThrow();
    objects.set(previewKey(ID), Buffer.concat([bytes, Buffer.from('trailing')]));
    await expect(archive.download(ref, root, 'files/restored.mp4')).rejects.toThrow('larger than its receipt');
});
test('a conversion of an archived-only preview restores it first instead of failing', async () => {
    const { root, archive } = await fixture();
    await receipt(root, archive);
    await rm(join(root, 'files', `${ID}.mp4`));
    let restored = 0;
    const copies = new CompatibilityCopies(root, {acceptRequests:true,
        ffmpeg: '/nonexistent/ffmpeg', ffprobe: '/nonexistent/ffprobe',
        restore: async (id, output) => {
            restored++;
            const ref = await archive.reference(previewKey(id));
            await archive.download(ref!, root, output);
        },
    });
    await copies.ready;
    const job = await copies.request(ID);
    expect(job.status).toBe('queued');
    expect(restored).toBe(1);
    expect((await stat(join(root, 'files', `${ID}.mp4`))).size).toBe(bytes.length);
    await copies.shutdown();
});

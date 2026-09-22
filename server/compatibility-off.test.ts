import { test, expect, afterEach } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CompatibilityCopies } from './compatibility';
import { RecordingLibrary } from './library';

const roots: string[] = [];
afterEach(async () => { for (const p of roots.splice(0)) await rm(p, { recursive: true, force: true }); });
const ID = 'preview-11111111-2222-4333-8444-555555555555';
const ATTEMPT = '99999999-8888-4777-8666-555555555555';
const original = Buffer.from('packed h264 original preview bytes');
const copy = Buffer.from('previously prepared vp8 copy');

async function fixture() {
    const root = await mkdtemp(join(tmpdir(), 'compat-off-')); roots.push(root);
    await mkdir(join(root, 'files'), { recursive: true });
    await mkdir(join(root, 'compatibility'), { recursive: true });
    await writeFile(join(root, 'files', `${ID}.mp4`), original);
    await writeFile(join(root, 'compatibility', `${ID}-${ATTEMPT}.webm`), copy);
    await writeFile(join(root, 'journal.json'), JSON.stringify({ version: 1,
        previews: [{ id: ID, status: 'complete', output: `files/${ID}.mp4`, size: original.length, width: 1920, height: 960, egressId: 'EG_1', createdAt: 5, streamId: 'live/stream' }] }));
    await writeFile(join(root, 'compatibility-journal.json'), JSON.stringify({ version: 1, jobs: [{ id: ID, attempt: ATTEMPT, status: 'ready',
        createdAt: 1, updatedAt: 2, size: copy.length, output: `compatibility/${ID}-${ATTEMPT}.webm`, temporary: `compatibility/.tmp-${ATTEMPT}` }] }));
    return root;
}
async function detail(root: string, copies: CompatibilityCopies) {
    const library = new RecordingLibrary(join(root, 'logs'), join(root, 'masters'), root, null, 'rig-key', 'https://rig.example', copies);
    const response = await library.handle(new Request(`https://rig.example/api/library/${ID}`, { headers: { Authorization: 'Bearer rig-key' } }));
    return { library, body: await response.json() as any };
}
test('with conversion off, new requests are refused and the retained copy still plays', async () => {
    const root = await fixture();
    const copies = new CompatibilityCopies(root, { ffmpeg: '/nonexistent/ffmpeg', ffprobe: '/nonexistent/ffprobe' });
    await copies.ready;
    expect(copies.accepting).toBe(false);
    await expect(copies.request(ID)).rejects.toThrow('Compatible copies are disabled');
    const { library, body } = await detail(root, copies);
    expect(body.compatibilityRequests).toBe(false);
    expect(body.compatibility.status).toBe('ready');
    const file = body.files.find((f: any) => f.id === 'compatibility');
    expect(file.mime).toBe('video/webm');
    expect(file.browserPlayable).toBe(true);
    const played = await library.handle(new Request(`https://rig.example${file.url}`, { headers: { Authorization: 'Bearer rig-key' } }));
    expect(played.status).toBe(200);
    expect(Buffer.from(await played.arrayBuffer())).toEqual(copy);
    // The HTTP route refuses too, so no client can start a conversion while it is off.
    const posted = await library.handle(new Request(`https://rig.example/api/library/${ID}/compatibility`,
        { method: 'POST', headers: { Authorization: 'Bearer rig-key', Origin: 'https://rig.example' } }));
    expect(posted.status).toBe(409);
});
test('turning conversion on restores the explicit request path', async () => {
    const root = await fixture();
    const copies = new CompatibilityCopies(root, { ffmpeg: '/nonexistent/ffmpeg', ffprobe: '/nonexistent/ffprobe', acceptRequests: true });
    await copies.ready;
    expect(copies.accepting).toBe(true);
    const { body } = await detail(root, copies);
    expect(body.compatibilityRequests).toBe(true);
    // Already ready, so a request returns the existing copy rather than queueing work.
    expect((await copies.request(ID)).status).toBe('ready');
});

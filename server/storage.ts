import { constants } from 'node:fs';
import { open, lstat, mkdir, rename, realpath, unlink } from 'node:fs/promises';
import { resolve, relative, join, dirname } from 'node:path';
import { HttpError } from './masters';

/** Trusted operator roots; reject every untrusted symlink component and hardlinked files. */
export async function safeFile(root: string, relativePath: string) {
    const base = await realpath(root), path = resolve(base, relativePath), rel = relative(base, path);
    if (!rel || rel.startsWith('..') || relativePath.split(/[\\/]/).includes('..')) throw new HttpError(404, 'Unknown file');
    let cursor = base;
    for (const part of rel.split('/')) {
        cursor = join(cursor, part);
        const s = await lstat(cursor);
        if (s.isSymbolicLink()) throw new HttpError(409, 'Unsafe file');
    }
    const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = await fd.stat();
    if (!stat.isFile() || stat.nlink !== 1) { await fd.close(); throw new HttpError(409, 'Unsafe file'); }
    return { fd, stat, path };
}
export async function readJson(root: string, path: string, limit = 8 * 1024 * 1024) {
    const { fd, stat } = await safeFile(root, path);
    try { if (stat.size > limit) throw new HttpError(413, 'Metadata too large'); return JSON.parse(await fd.readFile('utf8')); }
    finally { await fd.close(); }
}
export async function atomicJson(path: string, value: unknown) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    try { const s = await lstat(path); if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1) throw new Error('Unsafe journal'); }
    catch (e: any) { if (e.code !== 'ENOENT') throw e; }
    const temp = `${path}.${crypto.randomUUID()}.tmp`;
    const fd = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    let published = false;
    try {
        try { await fd.writeFile(JSON.stringify(value)); await fd.sync(); } finally { await fd.close(); }
        await rename(temp, path); published = true;
        const dir = await open(dirname(path), constants.O_RDONLY);
        try { await dir.sync(); } finally { await dir.close(); }
    } finally { if (!published) await unlink(temp).catch(() => {}); }
}
/** Single RFC byte range; streaming bounded chunks, no whole-file buffering, close on cancel. */
export async function fileResponse(req: Request, root: string, path: string, name: string, mime: string) {
    const { fd, stat } = await safeFile(root, path);
    const size = stat.size;
    let start = 0, end = size - 1, partial = false;
    const headers = new Headers({ 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes', 'Content-Type': mime, 'X-Content-Type-Options': 'nosniff' });
    const range = req.headers.get('range');
    if (range) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (m && (m[1] || m[2])) {
            start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
            end = m[1] ? (m[2] ? Math.min(size - 1, Number(m[2])) : size - 1) : size - 1;
        } else start = -1;
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= size) {
            await fd.close(); headers.set('Content-Range', `bytes */${size}`); return new Response(null, { status: 416, headers });
        }
        partial = true; headers.set('Content-Range', `bytes ${start}-${end}/${size}`);
    }
    headers.set('Content-Length', String(Math.max(0, end - start + 1)));
    if (new URL(req.url).searchParams.get('download') === '1') headers.set('Content-Disposition', `attachment; filename="${name.replace(/[^a-zA-Z0-9_.-]/g, '_')}"`);
    if (req.method === 'HEAD') { await fd.close(); return new Response(null, { status: partial ? 206 : 200, headers }); }
    let position = start, closed = false;
    const close = async () => { if (!closed) { closed = true; await fd.close(); } };
    const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
            try {
                if (position > end) { await close(); controller.close(); return; }
                const buffer = Buffer.alloc(Math.min(256 * 1024, end - position + 1));
                const { bytesRead } = await fd.read(buffer, 0, buffer.length, position);
                if (!bytesRead) throw new Error('File truncated during read');
                position += bytesRead; controller.enqueue(buffer.subarray(0, bytesRead));
            } catch (e) { await close(); controller.error(e); }
        }, async cancel() { await close(); },
    });
    return new Response(stream, { status: partial ? 206 : 200, headers });
}

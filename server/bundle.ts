import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { withinDirectory } from './validation';

export interface BundleVideo { arcName: string; diskPath: string; startMs: number; durationSec: number }

// Delete only our generated workspace, on EOF, cancellation, abort or read error.
export function streamWithCleanup(source: ReadableStream<Uint8Array>, cleanup: () => Promise<void>, signal: AbortSignal): ReadableStream<Uint8Array> {
    const reader = source.getReader();
    let closed = false, cleaning: Promise<void> | undefined;
    const finish = () => {
        closed = true;
        signal.removeEventListener('abort', abort);
        return cleaning ??= cleanup();
    };
    const abort = () => { void reader.cancel(signal.reason).finally(finish).catch(console.error); };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    return new ReadableStream({
        async pull(controller) {
            try {
                const result = await reader.read();
                if (closed || result.done) { await finish(); controller.close(); }
                else controller.enqueue(result.value);
            } catch (error) { controller.error(error); await finish(); }
        },
        async cancel(reason) { try { await reader.cancel(reason); } finally { await finish(); } },
    });
}

export async function createBundleResponse(options: {
    sessionData: any; jsonlPath?: string; videos: BundleVideo[];
    recordingsPath: string; signal: AbortSignal; tempRoot?: string;
}): Promise<Response> {
    const { sessionData, jsonlPath, videos, signal } = options;
    signal.throwIfAborted();
    const workspace = await mkdtemp(join(options.tempRoot ?? tmpdir(), 'wozway-bundle-'));
    const cleanup = () => rm(workspace, { recursive: true, force: true });
    try {
        const content = join(workspace, 'contents');
        await mkdir(content);
        const root = await realpath(options.recordingsPath);
        async function recording(file: string) {
            const target = await realpath(resolve(file));
            if (!withinDirectory(root, target)) throw Error('Bundle input outside recordings directory');
            return target;
        }
        const manifest = { version: 1, sessionId: sessionData.header.sessionId,
            streamId: sessionData.header.streamId, createdAt: sessionData.header.createdAt,
            videos: videos.map(v => ({ filename: v.arcName, startMs: v.startMs, durationSec: v.durationSec })) };
        await writeFile(join(content, 'manifest.json'), JSON.stringify(manifest, null, 2));
        await writeFile(join(content, 'session.json'), JSON.stringify(sessionData));
        if (jsonlPath) await writeFile(join(content, 'events.jsonl'), await readFile(await recording(jsonlPath)));
        for (const video of videos) {
            if (!/^video_\d+\.mp4$/.test(video.arcName)) throw Error('Invalid archive filename');
            // zip follows these links. Originals are never moved, modified or deleted.
            await symlink(await recording(video.diskPath), join(content, video.arcName));
        }
        signal.throwIfAborted();
        const zipPath = join(workspace, 'bundle.zip');
        const proc = Bun.spawn(['zip', '-r', '-0', zipPath, '.'], { cwd: content, stdout: 'ignore', stderr: 'pipe' });
        const abort = () => proc.kill();
        signal.addEventListener('abort', abort, { once: true });
        try {
            if (signal.aborted) abort();
            const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
            signal.throwIfAborted();
            if (code !== 0) throw Error(`zip failed (${code}): ${stderr.slice(0, 2000)}`);
        } finally { signal.removeEventListener('abort', abort); }
        const file = Bun.file(zipPath);
        const size = file.size;
        if (size === 0) throw Error('Empty bundle');
        const id = String(sessionData.header.sessionId).replace(/[^\w.-]/g, '_');
        return new Response(streamWithCleanup(file.stream(), cleanup, signal), { headers: {
            'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="session_${id}.zip"`,
            'Content-Length': String(size),
        } });
    } catch (error) { await cleanup(); throw error; }
}

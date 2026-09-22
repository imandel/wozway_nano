import type { R2Archive } from './r2-archive';
import { atomicJson } from './storage';
import { join } from 'node:path';
import { stat, unlink } from 'node:fs/promises';

export const previewKey = (id: string) => `wozway/previews/${id}.mp4`;
/**
 * Local previews are a cache once R2 holds a verified copy. Nothing is removed before that receipt
 * exists, before the file has settled, or while a conversion is using it; restore brings it back.
 */
export async function pruneLocalPreviews(archive: R2Archive, root: string, previews: any[],
    { retentionMs = 24 * 3600_000, busy = (_id: string) => false, now = Date.now }: { retentionMs?: number; busy?: (id: string) => boolean; now?: () => number } = {}) {
    const removed: string[] = [];
    for (const p of previews) {
        if (p.status !== 'complete' || !/^preview-[a-f0-9-]{36}$/.test(p.id) || p.output !== `files/${p.id}.mp4` || busy(p.id)) continue;
        const remote = await archive.reference(previewKey(p.id));
        if (!remote) continue;
        const path = join(root, p.output);
        let local;
        try { local = await stat(path); } catch (e: any) { if (e.code === 'ENOENT') continue; throw e; }
        if (local.size !== remote.size || now() - local.mtimeMs < retentionMs) continue;
        await unlink(path);
        removed.push(p.id);
    }
    return removed;
}

/** Mirror only completed previews. A local copy stays until R2 verification plus the retention window. */
export async function mirrorPreviews(archive: R2Archive, root: string, previews: any[]) {
    for (const p of previews) {
        if(p.status!=='complete'||!/^preview-[a-f0-9-]{36}$/.test(p.id)||p.output!==`files/${p.id}.mp4`)continue;
        const key=previewKey(p.id);
        if(!await archive.reference(key)) await archive.upload(root,p.output,key,'video/mp4');
        const metaKey=`wozway/previews/${p.id}.json`;
        if(!await archive.reference(metaKey)) {
            const sidecar=`r2-metadata/${p.id}.json`;
            await atomicJson(join(root,sidecar),p);
            await archive.upload(root,sidecar,metaKey,'application/json');
        }
    }
}

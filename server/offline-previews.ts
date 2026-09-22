import { HttpError } from './masters';
import { readJson } from './storage';
import { validRemote, type RemoteAsset } from './r2-archive';

export interface OfflineSource { id: string; name: string; size: number; sha256: string }
export interface OfflinePreview {
    version: 1;
    provenance: 'offline-camera-proxy-remux';
    createdAt: string;
    masterRecordingId: string | null;
    sourceMaster: OfflineSource;
    sourceProxy: OfflineSource & { key: string };
    output: RemoteAsset & { durationSeconds: number; width: number; height: number; projection: 'dual-fisheye';
        videoCodec: 'h264'; audioCodec: 'aac'; transcoded: false; faststart: true; fullDecodeVerified: true };
}
const hex = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const uuid = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v);
const size = (v: unknown) => Number.isSafeInteger(v) && (v as number) > 0 && (v as number) <= 8 * 1024 * 1024 * 10000;
const source = (v: any) => v && hex(v.id) && hex(v.sha256) && size(v.size) && typeof v.name === 'string';
export const offlinePreviewId = (v: OfflinePreview) => `offline-preview-${v.sourceProxy.sha256}`;
export const offlinePreviewName = (v: OfflinePreview) => v.sourceMaster.name.replace(/\.insv$/, '.preview.mp4');
export const offlineMasterAsset = (v: OfflinePreview): RemoteAsset => ({
    key: `wozway/masters/imports/${v.sourceMaster.id}/${v.sourceMaster.name}`, size: v.sourceMaster.size, sha256: v.sourceMaster.sha256,
});

/** Accept only verified camera-proxy remux receipts, not arbitrary URLs, paths or Egress metadata. */
export function parseOfflinePreview(v: any): OfflinePreview {
    const m = v?.sourceMaster, p = v?.sourceProxy, o = v?.output;
    if (v?.version !== 1 || v.provenance !== 'offline-camera-proxy-remux' || typeof v.createdAt !== 'string' ||
        !Number.isFinite(Date.parse(v.createdAt)) || Date.parse(v.createdAt) <= 0 ||
        !(v.masterRecordingId === null || uuid(v.masterRecordingId)) || !source(m) || !source(p) ||
        !/^VID_\d{8}_\d{6}_00_\d{3}\.insv$/.test(m.name) ||
        p.name !== m.name.replace(/^VID_/, 'LRV_').replace('_00_', '_01_').replace(/\.insv$/, '.lrv') ||
        p.key !== `wozway/masters/imports/${p.id}/${p.name}` || !validRemote({ key: o?.key, size: o?.size, sha256: o?.sha256 }) || !size(o.size) ||
        o.key !== `wozway/previews/offline-backfill/${p.sha256}/${m.name.replace(/\.insv$/, '.preview.mp4')}` ||
        !Number.isFinite(o.durationSeconds) || o.durationSeconds <= 0 || o.durationSeconds > 86400 ||
        !Number.isInteger(o.width) || !Number.isInteger(o.height) || o.width !== 2 * o.height || o.width < 2 || o.width > 4096 || o.height % 2 !== 0 ||
        o.projection !== 'dual-fisheye' || o.videoCodec !== 'h264' || o.audioCodec !== 'aac' ||
        o.transcoded !== false || o.faststart !== true || o.fullDecodeVerified !== true) throw new HttpError(409, 'Invalid offline preview catalog');
    const cleanSource = (s: any): OfflineSource => ({ id: s.id, name: s.name, size: s.size, sha256: s.sha256 });
    // Reconstruct the public contract: never pass through filesystem roots, live clocks or calibration.
    return { version: 1, provenance: 'offline-camera-proxy-remux', createdAt: v.createdAt,
        masterRecordingId: v.masterRecordingId, sourceMaster: cleanSource(m), sourceProxy: { ...cleanSource(p), key: p.key },
        output: { key: o.key, size: o.size, sha256: o.sha256, durationSeconds: o.durationSeconds, width: o.width, height: o.height,
            projection: 'dual-fisheye', videoCodec: 'h264', audioCodec: 'aac', transcoded: false, faststart: true, fullDecodeVerified: true } };
}

/** Operator-managed, read-only sidecar. No startup generation, API writes, or capture-journal changes. */
export async function readOfflinePreviews(recordingsRoot: string): Promise<OfflinePreview[]> {
    let catalog: any;
    try { catalog = await readJson(recordingsRoot, 'offline-previews.json', 1024 * 1024); }
    catch (e: any) { if (e.code === 'ENOENT') return []; throw e; }
    if (catalog?.version !== 1 || !Array.isArray(catalog.previews) || catalog.previews.length > 512) throw new HttpError(409, 'Invalid offline preview catalog');
    const previews = catalog.previews.map(parseOfflinePreview);
    if (new Set(previews.map(offlinePreviewId)).size !== previews.length) throw new HttpError(409, 'Duplicate offline preview');
    return previews;
}

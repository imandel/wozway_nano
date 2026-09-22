import { EgressClient, RoomServiceClient, WebhookReceiver, EncodedFileOutput, EncodedFileType, EncodingOptions, VideoCodec, AudioCodec, TrackSource, TrackType, EgressStatus } from 'livekit-server-sdk';
import { mkdir, statfs } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { atomicJson, readJson, safeFile } from './storage';
import { boundedBody, HttpError } from './masters';
import { validStreamId } from './validation';
import { validPreviewProjection, mergePreviewProjection, type PreviewProjection } from './preview-projection';
import type { LiveKitConfig } from './livekit';

export interface Preview {
    id: string; streamId: string; roomSid: string; participantSid: string;
    videoTrackId: string; audioTrackId: string; width: number; height: number; createdAt: number; updatedAt: number;
    status: 'starting'|'active'|'ending'|'complete'|'failed'|'uncertain';
    egressId?: string; error?: string; output: string;
    startedAt?: string; endedAt?: string; durationNs?: string; size?: number;
    sessionId?: string; masterRecordingId?: string; streamStartTime?: number;
    previewProjection?: PreviewProjection | null;
}
interface Binding { sessionId: string; masterRecordingId?: string; streamStartTime?: number; stopped?: boolean; previewProjection?: PreviewProjection | null }
interface Journal { version: 1; previews: Preview[]; bindings: Record<string, Binding>; seen: string[] }
export interface EgressServices {
    rooms(): Promise<any[]>; participants(room: string): Promise<any[]>;
    list(room: string): Promise<any[]>; start(p: Preview, path: string): Promise<any>; stop(id: string): Promise<any>;
}
const terminal = (p: Preview) => ['complete','failed'].includes(p.status);
const sid = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);
export function validPreview(p: any) {
    return p && /^preview-[a-f0-9-]{36}$/.test(p.id) && p.output === `files/${p.id}.mp4` && validStreamId(p.streamId) &&
        [p.roomSid,p.participantSid,p.videoTrackId,p.audioTrackId].every(sid) &&
        ['starting','active','ending','complete','failed','uncertain'].includes(p.status) &&
        Number.isFinite(p.createdAt) && p.createdAt > 0 && Number.isFinite(p.updatedAt) &&
        Number.isFinite(p.width) && Number.isFinite(p.height) && (!p.egressId || sid(p.egressId)) && validPreviewProjection(p.previewProjection);
}
const text = (v: any) => typeof v === 'string' ? v.slice(0, 1000) : String(v ?? '').slice(0, 1000);
const filePath = (info: any) => info.request?.case === 'trackComposite' ? info.request.value.fileOutputs?.[0]?.filepath : undefined;

export function sdkEgress(config: LiveKitConfig, host = config.url.replace(/^ws/, 'http')): EgressServices {
    const rooms = new RoomServiceClient(host, config.apiKey, config.apiSecret, { requestTimeout: 10 });
    const egress = new EgressClient(host, config.apiKey, config.apiSecret, { requestTimeout: 15 });
    return {
        rooms: () => rooms.listRooms(), participants: r => rooms.listParticipants(r),
        list: r => egress.listEgress({ roomName: r }), stop: id => egress.stopEgress(id),
        // Track composite uses GStreamer, NOT a browser room layout. Egress v1.14.1 encodes
        // composite outputs: explicitly retain source 2:1 geometry; H264 Baseline + AAC in MP4.
        start: (p, path) => egress.startTrackCompositeEgress(p.streamId,
            new EncodedFileOutput({ fileType: EncodedFileType.MP4, filepath: path, disableManifest: true }),
            { videoTrackId: p.videoTrackId, audioTrackId: p.audioTrackId, encodingOptions: new EncodingOptions({
                // 4 Mbps is the measured-safe encode: real sessions already peak near 3.6 of 4 cores
                // at this bitrate, and a frozen pipeline costs the whole preview. Raise only with
                // evidence from a real session, not a synthetic probe.
                width:p.width,height:p.height,framerate:30,videoCodec:VideoCodec.H264_BASELINE,videoBitrate:4000,
                audioCodec:AudioCodec.AAC,audioBitrate:128,audioFrequency:48000 }) }),
    };
}

/** A single backend writer. Atomic fsync snapshots, bounded intents/dedupe/queue; no media deletion.
 * Start RPC is not idempotent. Commit intent BEFORE RPC; unknown outcomes never blindly retry.
 * Reconciliation adopts by our exact requested path + track IDs, never webhook-supplied paths.
 */
export class PreviewCapture {
    private state: Journal = { version: 1, previews: [], bindings: Object.create(null), seen: [] };
    private tail: Promise<any> = Promise.resolve(); private queued = 0;
    readonly ready: Promise<void>; error: string | null = null;
    constructor(readonly root: string, readonly outputRoot: string, private services: EgressServices,
        private onChange: (p: Preview) => Promise<void> = async () => {}, readonly maxRecords = 512) {
        this.root = resolve(root); this.outputRoot = resolve(outputRoot);
        this.ready = this.load();
    }
    private async load() {
        await mkdir(this.root, { recursive: true, mode: 0o700 });
        await mkdir(join(this.root, 'files'), { recursive: true, mode: 0o750 });
        try {
            const state = await readJson(this.root, 'journal.json');
            if (state.version !== 1 || !Array.isArray(state.previews) || state.previews.length > this.maxRecords ||
                !Array.isArray(state.seen) || state.seen.length > 1024 || !state.bindings || Object.keys(state.bindings).length > 64) throw new Error('Invalid preview journal');
            if (!state.previews.every(validPreview) || state.seen.some((id:any) => typeof id !== 'string' || id.length > 200) ||
                Object.entries(state.bindings).some(([stream,b]:[string,any]) => !validStreamId(stream) || !b || typeof b.sessionId !== 'string' || b.sessionId.length > 100 || !validPreviewProjection(b.previewProjection))) throw new Error('Invalid preview journal entries');
            this.state = state;
            this.state.bindings = Object.assign(Object.create(null), state.bindings);
        } catch (e: any) { if (e.code !== 'ENOENT') { this.error = 'Preview journal unavailable; capture disabled'; throw e; } }
    }
    private serial<T>(fn: () => Promise<T>): Promise<T> {
        if (this.queued >= 32) return Promise.reject(new HttpError(503, 'Preview queue full'));
        this.queued++;
        const result = this.tail.then(async () => { await this.ready; return fn(); });
        this.tail = result.catch(e => { this.error = text(e.message); }).finally(() => { this.queued--; });
        return result;
    }
    private save() { return atomicJson(join(this.root, 'journal.json'), this.state); }
    list(): Preview[] { return structuredClone(this.state.previews); }
    bindings() { return structuredClone(this.state.bindings); }
    flush() { return this.tail; }
    async bind(stream: string, binding: Binding) {
        return this.serial(async () => {
            if (!this.state.bindings[stream] && Object.keys(this.state.bindings).length >= 64) throw new Error('Preview stream capacity reached');
            if (!validPreviewProjection(binding.previewProjection)) throw new Error('Invalid preview projection');
            const old = this.state.bindings[stream];
            if (binding.previewProjection) binding.previewProjection = mergePreviewProjection(old?.previewProjection, binding.previewProjection);
            // A stopped generation cannot be reopened by a delayed same-session snapshot.
            if (old?.stopped && (old.sessionId === binding.sessionId ||
                old.streamStartTime !== undefined && old.streamStartTime === binding.streamStartTime)) binding.stopped = true;
            if (old?.sessionId === binding.sessionId) binding = { ...old, ...binding };
            if (JSON.stringify(old) === JSON.stringify(binding)) return;
            this.state.bindings[stream] = binding;
            for (const p of this.state.previews) if (p.streamId === stream && !terminal(p) && (!p.sessionId || p.sessionId === binding.sessionId)) {
                p.sessionId ??= binding.sessionId;
                p.masterRecordingId ??= binding.masterRecordingId;
                p.streamStartTime ??= binding.streamStartTime;
                if (binding.previewProjection?.videoTrackId === p.videoTrackId) {
                    p.previewProjection = mergePreviewProjection(p.previewProjection, binding.previewProjection);
                    // The exact publication wins over a previous attempt's early session binding.
                    p.streamStartTime = p.previewProjection.streamStartTime;
                }
            }
            await this.save();
        });
    }
    async stop(stream: string) {
        return this.serial(async () => {
            if (!this.state.bindings[stream] && Object.keys(this.state.bindings).length >= 64) throw new Error('Preview stream capacity reached');
            const binding = this.state.bindings[stream] ?? {sessionId:''}; binding.stopped = true;
            this.state.bindings[stream] = binding;
            let persistenceFailure: unknown;
            try { await this.save(); } catch (e) { persistenceFailure = e; }
            for (const p of this.state.previews.filter(p => p.streamId === stream && !terminal(p))) await this.stopOne(p);
            if (persistenceFailure) throw persistenceFailure;
        });
    }
    private async stopOne(p: Preview) {
        if (!p.egressId) return; // uncertain intent must first be recovered from official list API
        p.status = 'ending'; p.updatedAt = Date.now();
        // A full disk must not prevent stopping an already identified optional writer.
        let persistenceFailure: unknown;
        try { await this.save(); } catch (e) { persistenceFailure = e; }
        let info: unknown;
        try { info = await this.services.stop(p.egressId); }
        catch { p.error = 'Egress stop unconfirmed; reconciliation will retry'; await this.save(); await this.onChange(p); return; }
        await this.apply(p, info);
        if (persistenceFailure) throw persistenceFailure;
    }
    async webhook(req: Request, receiver: WebhookReceiver) {
        if (req.method !== 'POST') throw new HttpError(405, 'POST required');
        const raw = new TextDecoder().decode(await boundedBody(req, 256 * 1024));
        let event;
        try { event = await receiver.receive(raw, req.headers.get('authorization') ?? undefined); }
        catch { throw new HttpError(401, 'Invalid LiveKit webhook'); }
        // Never use an unverified device metadata event as publication evidence.
        return this.serial(async () => {
            if (event.id && (event.id.length > 200 || /[\u0000-\u001f]/.test(event.id))) throw new HttpError(400,'Invalid webhook event ID');
            if (event.id && this.state.seen.includes(event.id)) return;
            if (event.egressInfo) {
                const p = this.state.previews.find(p => p.egressId === event.egressInfo!.egressId || this.matches(p, event.egressInfo));
                if (p) await this.apply(p, event.egressInfo);
            }
            // Reconcile authoritative room/track snapshot, not potentially out-of-order events.
            await this.reconcileInner();
            if (event.id) this.state.seen = [...this.state.seen, event.id].slice(-1024);
            await this.save();
        });
    }
    reconcile() { return this.serial(() => this.reconcileInner()); }
    private matches(p: Preview, info: any) {
        const request = info.request?.case === 'trackComposite' ? info.request.value : null;
        return info.roomName === p.streamId && request?.videoTrackId === p.videoTrackId && request?.audioTrackId === p.audioTrackId && filePath(info) === join(this.outputRoot, p.output);
    }
    private async apply(p: Preview, info: any) {
        if (terminal(p)) return; // duplicated/delayed updates cannot regress finalized result
        const before = JSON.stringify(p);
        if (typeof info.egressId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(info.egressId) || info.roomName !== p.streamId) return;
        if (p.egressId && p.egressId !== info.egressId) throw new Error('Egress identity conflict');
        p.egressId = info.egressId;
        if (info.startedAt && String(info.startedAt) !== '0') p.startedAt = String(info.startedAt);
        if (info.endedAt && String(info.endedAt) !== '0') p.endedAt = String(info.endedAt);
        const status = info.status;
        if (status === EgressStatus.EGRESS_COMPLETE) {
            // Only our generated path is readable. External result.location/filename is ignored.
            try {
                const { fd, stat } = await safeFile(this.root, p.output); await fd.close();
                if (!stat.size) throw new Error('Empty output');
                p.size = stat.size; p.durationNs = String(info.fileResults?.[0]?.duration ?? '0'); p.status = 'complete'; delete p.error;
            } catch { p.status = 'failed'; p.error = 'Egress reported complete but local output is missing/unsafe/empty'; }
        } else if ([EgressStatus.EGRESS_FAILED, EgressStatus.EGRESS_ABORTED, EgressStatus.EGRESS_LIMIT_REACHED].includes(status)) {
            p.status = 'failed'; p.error = text(info.error) || 'Egress aborted or resource limit reached';
        } else if (status === EgressStatus.EGRESS_ENDING) p.status = 'ending';
        else if (status === EgressStatus.EGRESS_ACTIVE && p.status !== 'ending') { p.status = 'active'; delete p.error; }
        if (JSON.stringify(p) === before) return;
        p.updatedAt = Date.now(); await this.save(); await this.onChange(structuredClone(p));
    }
    private async reconcileInner() {
        let warning: string | null = null;
        const space = await statfs(this.root);
        const storageLow = space.bavail * space.bsize < 1024 ** 3;
        const rooms = (await this.services.rooms()).filter(r => validStreamId(r.name));
        const names = new Set([...rooms.map(r => r.name), ...this.state.previews.filter(p => !terminal(p)).map(p => p.streamId)]);
        if (names.size > 64) throw new Error('Preview room capacity reached');
        for (const name of names) {
            const infos = await this.services.list(name);
            for (const p of this.state.previews.filter(p => p.streamId === name && !terminal(p))) {
                const matches = infos.filter(i => p.egressId ? i.egressId === p.egressId : this.matches(p, i));
                if (matches.length > 1) { p.status = 'uncertain'; p.error = 'Multiple Egress matches; operator review required'; await this.save(); continue; }
                if (matches[0]) await this.apply(p, matches[0]);
                else if (Date.now() - p.createdAt > 60_000) { p.status = 'uncertain'; p.error = 'Egress outcome unavailable; no automatic duplicate start'; await this.save(); }
                if (this.state.bindings[name]?.stopped && !terminal(p)) await this.stopOne(p);
            }
            if (storageLow) {
                warning = 'Preview storage below 1 GiB reserve; SD independent';
                for (const p of this.state.previews.filter(p => p.streamId === name && !terminal(p))) await this.stopOne(p);
                continue;
            }
            if (this.state.bindings[name]?.stopped) continue;
            const room = rooms.find(r => r.name === name); if (!room) continue;
            const phones = (await this.services.participants(name)).filter(p => p.identity === 'phone');
            if (phones.length !== 1) continue;
            const phone = phones[0];
            const videos = phone.tracks.filter((t: any) => t.type === TrackType.VIDEO && t.source === TrackSource.CAMERA && !t.muted);
            const audios = phone.tracks.filter((t: any) => t.type === TrackType.AUDIO && t.source === TrackSource.MICROPHONE && !t.muted);
            if (videos.length !== 1 || audios.length !== 1) {
                if (videos.length || audios.length) warning = 'Waiting for exactly one unmuted phone camera + microphone; preview not recording';
                continue; // never silently capture only video or wizard audio
            }
            const video = videos[0], audio = audios[0];
            if (![room.sid,phone.sid,video.sid,audio.sid].every(sid)) { warning = 'Invalid authoritative publication identity; preview not started'; continue; }
            const same = (p: Preview) => p.streamId === name && p.roomSid === room.sid && p.participantSid === phone.sid && p.videoTrackId === video.sid && p.audioTrackId === audio.sid;
            if (this.state.previews.some(same)) continue; // one attempt per exact publication pair; failures stay visible
            const previous = this.state.previews.filter(p => p.streamId === name && !terminal(p));
            for (const p of previous) await this.stopOne(p); // track replacement closes only preview, never SD/session
            if (previous.some(p => !terminal(p))) continue; // bound concurrent jobs to one per stream
            if (this.state.previews.length >= this.maxRecords) throw new Error('Preview journal capacity reached; operator archival required');
            const id = `preview-${crypto.randomUUID()}`;
            const p: Preview = { id, streamId: name, roomSid: room.sid, participantSid: phone.sid,
                videoTrackId: video.sid, audioTrackId: audio.sid, width: video.width ?? 0, height: video.height ?? 0, createdAt: Date.now(), updatedAt: Date.now(),
                output: `files/${id}.mp4`, status: 'starting', ...this.state.bindings[name] };
            if (p.previewProjection?.videoTrackId !== p.videoTrackId) delete p.previewProjection;
            else if (p.previewProjection) p.streamStartTime = p.previewProjection.streamStartTime;
            this.state.previews.push(p); await this.save();
            if (video.mimeType?.toLowerCase() !== 'video/h264' || audio.mimeType?.toLowerCase() !== 'audio/opus' ||
                !Number.isInteger(p.width) || !Number.isInteger(p.height) || p.width !== p.height * 2 || p.width > 1920 || p.height < 16 || p.height % 2) {
                p.status = 'failed'; p.error = 'Preview requires 2:1 packed H264 camera (<=1920 wide) and Opus phone microphone'; await this.save(); await this.onChange(p); continue;
            }
            const space = await statfs(this.root);
            if (space.bavail * space.bsize < 1024 ** 3) { p.status = 'failed'; p.error = 'Preview storage below 1 GiB reserve'; await this.save(); await this.onChange(p); continue; }
            try { await this.apply(p, await this.services.start(p, join(this.outputRoot, p.output))); }
            catch { p.status = 'uncertain'; p.error = 'Egress start not confirmed; reconciliation required, SD untouched'; await this.save(); await this.onChange(p); }
        }
        this.error = warning;
    }
}

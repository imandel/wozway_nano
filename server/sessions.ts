import { mkdir, writeFile, appendFile, readdir } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { join, resolve, basename } from 'node:path';
import { safeFile } from './storage';
import type { LogEntry, StreamSession, SegmentHookPayload, StreamHookPayload } from './types';

// One writer per session. Capture the entry now, serialize initialization and append,
// and never truncate an existing recording log. Failed writes remain observable.
export function appendSessionLog(session: StreamSession, entry: LogEntry): Promise<void> {
    const line = JSON.stringify(entry) + '\n';
    const operation = session.logQueue.then(async () => {
        if (!session.headerWritten) {
            await mkdir(resolve(session.logFilePath, '..'), { recursive: true });
            const header = { type: 'session_header', server_timestamp: session.startTimestamp,
                session_id: session.sessionId, stream_id: session.streamId, created_at: session.startTime.toISOString() };
            await writeFile(session.logFilePath, JSON.stringify(header) + '\n', { flag: 'wx' });
            session.headerWritten = true;
        }
        await appendFile(session.logFilePath, line);
    });
    // One rejected operation must not leave an unhandled/rejected queue tail.
    session.logQueue = operation.catch(() => {});
    return operation;
}

export function streamForMediaPath(path: string): string {
    // This is the configured derivative, not a fallback to any connected device.
    return path === 'live/stream_web' ? 'live/stream' : path;
}

function segmentTime(path: string): number | null {
    const match = basename(path).match(/_(\d{10})_(\d{1,6})\.mp4$/);
    return match ? Number(match[1]) * 1000 + Math.floor(Number(match[2]) / 1000) : null;
}

export class Sessions {
    readonly active = new Map<string, StreamSession>();
    private recent = new Map<string, StreamSession>();
    private segmentOwners = new Map<string, StreamSession>();
    private sources = new Map<string, StreamSession>();
    constructor(readonly directory: string) {}

    async flush(): Promise<void> {
        await Promise.all([...this.recent.values()].map(session => session.logQueue));
    }

    private remember<T>(map: Map<string, T>, key: string, value: T, limit = 512) {
        map.set(key, value);
        if (map.size > limit) map.delete(map.keys().next().value!);
    }

    /** Restore only the durable preview binding, not a guessed most-recent log. */
    async restore(streamId: string, sessionId: string, streamStartTime?: number): Promise<StreamSession | undefined> {
        if (!/^[A-Za-z0-9_-]{1,100}$/.test(sessionId) || this.active.has(streamId)) return this.active.get(streamId);
        const session = await this.existing(streamId,sessionId); if (!session) return;
        session.endedAt = null; session.streamStartTime = streamStartTime ?? null;
        this.active.set(streamId, session); return session;
    }

    private async existing(streamId: string, sessionId: string): Promise<StreamSession | undefined> {
        const cached = this.recent.get(sessionId); if (cached?.streamId === streamId) return cached;
        if (!/^[A-Za-z0-9_-]{1,100}$/.test(sessionId)) return;
        const relative = join(streamId.replaceAll('/', '_'), `${sessionId}_events.jsonl`);
        try {
            const {fd,path} = await safeFile(this.directory,relative);
            let header:any;
            try { const b=Buffer.alloc(4096); const {bytesRead}=await fd.read(b,0,b.length,0); header=JSON.parse(b.subarray(0,bytesRead).toString().split('\n')[0]!); }
            finally { await fd.close(); }
            if (header.type !== 'session_header' || header.session_id !== sessionId || header.stream_id !== streamId) return;
            const session=this.fromHeader(header,path); this.remember(this.recent,sessionId,session,128); return session;
        } catch(e:any) { if(e.code!=='ENOENT') throw e; }
    }

    /** Late Egress completion appends to its exact durable log, not today's active session. */
    async notePreview(streamId: string, sessionId: string, entry: LogEntry) {
        const session = await this.existing(streamId,sessionId);
        if (!session) throw new Error('Preview session log unavailable');
        await appendSessionLog(session,entry);
    }

    getOrCreate(streamId: string): StreamSession {
        const current = this.active.get(streamId);
        if (current) return current;
        const now = new Date();
        const sessionId = now.toISOString().replace(/[:.]/g, '-') + '-' + crypto.randomUUID().slice(0, 8);
        const session = this.fromHeader({ session_id: sessionId, stream_id: streamId,
            server_timestamp: now.getTime(), created_at: now.toISOString() },
            join(this.directory, streamId.replaceAll('/', '_'), `${sessionId}_events.jsonl`), false);
        this.active.set(streamId, session);
        this.remember(this.recent, sessionId, session, 128);
        return session;
    }

    private fromHeader(header: any, file: string, existing = true): StreamSession {
        return { streamId: header.stream_id, sessionId: header.session_id,
            startTime: new Date(header.created_at), startTimestamp: header.server_timestamp,
            streamStartTime: null, endedAt: existing ? 0 : null, logFilePath: file, logQueue: Promise.resolve(),
            headerWritten: existing, wizards: new Set(), device: null };
    }

    end(session: StreamSession, reason: string): void {
        if (session.endedAt !== null) return;
        session.endedAt = Date.now();
        session.device = null;
        session.wizards = new Set();
        if (this.active.get(session.streamId) === session) this.active.delete(session.streamId);
        // Keep the sync point and segment/source ownership for late completions.
        void appendSessionLog(session, { type: 'session_end', server_timestamp: session.endedAt, reason })
            .catch(error => console.error('Session finalization log failed:', error));
    }

    private segmentKey(payload: SegmentHookPayload): string {
        return JSON.stringify([payload.path, resolve(payload.segmentPath)]);
    }

    private async recordedOwner(payload: SegmentHookPayload): Promise<StreamSession | undefined> {
        // Recover exact segment ownership from existing logs after a backend restart
        // or cache eviction. Never infer a completion's owner from the active session.
        const streamId = streamForMediaPath(payload.path);
        const directory = join(this.directory, streamId.replaceAll('/', '_'));
        let files: string[];
        try { files = await readdir(directory); } catch (e: any) { if (e.code === 'ENOENT') return; throw e; }
        for (const name of files.filter(n => n.endsWith('_events.jsonl'))) {
            const file = join(directory, name);
            const input = createReadStream(file);
            const lines = createInterface({ input, crlfDelay: Infinity });
            let header: any;
            try {
                for await (const line of lines) {
                    let row: any; try { row = JSON.parse(line); } catch { continue; }
                    if (!header) { if (row.type !== 'session_header' || row.stream_id !== streamId || typeof row.session_id !== 'string' || !Number.isFinite(row.server_timestamp)) break; header = row; }
                    if (row.type === 'video_segment' && row.mtx_path === payload.path &&
                        typeof row.segment_path === 'string' && resolve(row.segment_path) === resolve(payload.segmentPath)) {
                        const session = this.recent.get(header.session_id) ?? this.fromHeader(header, file);
                        this.remember(this.recent, session.sessionId, session, 128);
                        return session;
                    }
                }
            } finally { lines.close(); input.destroy(); }
        }
    }

    async segment(payload: SegmentHookPayload): Promise<boolean> {
        const key = this.segmentKey(payload);
        let session = this.segmentOwners.get(key) ?? await this.recordedOwner(payload);
        if (!session && payload.event === 'create') {
            const streamId = streamForMediaPath(payload.path), time = segmentTime(payload.segmentPath);
            const candidates = [...this.recent.values()].filter(s => s.streamId === streamId &&
                (time === null || (s.startTimestamp <= time && (s.endedAt === null || time <= s.endedAt))));
            // Unknown/ambiguous creation is left unassociated, not attached to a newer run.
            if (candidates.length === 1 && (time !== null || candidates[0]!.endedAt === null)) session = candidates[0];
        }
        if (!session) return false;
        this.remember(this.segmentOwners, key, session);
        await appendSessionLog(session, { type: 'video_segment', server_timestamp: Date.now(),
            event: payload.event, segment_path: payload.segmentPath, mtx_path: payload.path,
            ...(payload.duration !== undefined ? { duration: payload.duration } : {}) });
        return true;
    }

    async media(payload: StreamHookPayload): Promise<boolean> {
        const key = JSON.stringify([payload.path, payload.sourceId]);
        let session = this.sources.get(key);
        if (payload.event === 'ready' && !session) {
            session = this.active.get(streamForMediaPath(payload.path));
            if (session) this.remember(this.sources, key, session);
        }
        // sourceId identifies the publishing generation. A stale not_ready must not
        // close/log against a newer publisher. Device idle/error ends the session.
        if (!session || !payload.sourceId) return false;
        await appendSessionLog(session, { type: 'mediamtx_hook', server_timestamp: Date.now(),
            event: payload.event === 'ready' ? 'stream_ready' : 'stream_not_ready',
            mtx_path: payload.path, source_type: payload.sourceType, source_id: payload.sourceId });
        return true;
    }
}

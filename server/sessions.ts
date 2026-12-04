import { mkdir, writeFile, appendFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { safeFile } from './storage';
import type { LogEntry, StreamSession } from './types';

const pendingBytes = new WeakMap<StreamSession, number>();
const MAX_QUEUED_BYTES = 4 * 1024 * 1024;

// One writer per session. Capture the entry now, serialize initialization and append,
// and never truncate an existing recording log. Failed writes remain observable.
export function appendSessionLog(session: StreamSession, entry: LogEntry): Promise<void> {
    const line = JSON.stringify(entry) + '\n';
    const bytes = Buffer.byteLength(line);
    const queued = pendingBytes.get(session) ?? 0;
    if (queued + bytes > MAX_QUEUED_BYTES) return Promise.reject(Error('Session log queue full; event not persisted'));
    pendingBytes.set(session, queued + bytes);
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
    session.logQueue = operation.catch(() => {}).finally(() => { pendingBytes.set(session, (pendingBytes.get(session) ?? bytes) - bytes); });
    return operation;
}

export class Sessions {
    readonly active = new Map<string, StreamSession>();
    private recent = new Map<string, StreamSession>();
    constructor(readonly directory: string) {}

    async flush(): Promise<void> {
        await Promise.all([...this.recent.values()].map(session => session.logQueue));
    }

    private remember<T>(map: Map<string, T>, key: string, value: T, limit = 512) {
        map.set(key, value);
        if (map.size > limit) map.delete(map.keys().next().value!);
    }

    /** Restore only the durable preview binding, not a guessed most-recent log. */
    async restore(streamId: string, sessionId: string, streamStartTime?: number, masterRecordingId?: string): Promise<StreamSession | undefined> {
        if (!/^[A-Za-z0-9_-]{1,100}$/.test(sessionId) || this.active.has(streamId)) return this.active.get(streamId);
        const session = await this.existing(streamId,sessionId); if (!session) return;
        session.endedAt = null; session.streamStartTime = streamStartTime ?? null; session.masterRecordingId = masterRecordingId;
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
        // Keep the sync point for late preview completions.
        void appendSessionLog(session, { type: 'session_end', server_timestamp: session.endedAt, reason })
            .catch(error => console.error('Session finalization log failed:', error));
    }
}

const analysisQueues = new WeakMap<StreamSession, { tail: Promise<void>; bytes: number; sources: Set<string> }>();
/** `<session>_analysis.jsonl`, beside the events log (docs/frame-stamp.md §3). */
export const analysisLogPath = (session: StreamSession) => session.logFilePath.replace(/_events\.jsonl$/, '_analysis.jsonl');

/**
 * Analysis results go to their own file: at 30 per second they would swamp the events log (~108k lines/hour, past the
 * playback timeline's cap). The events log gets one `analysis_source` line the first time each source appears, so a
 * reader knows the file exists. Serialized per session, bounded like the events log; failures stay observable.
 */
export function appendAnalysisLog(session: StreamSession, entry: LogEntry & { source: string }): Promise<void> {
    const state = analysisQueues.get(session) ?? { tail: Promise.resolve(), bytes: 0, sources: new Set<string>() };
    analysisQueues.set(session, state);
    const line = JSON.stringify(entry) + '\n', bytes = Buffer.byteLength(line);
    if (state.bytes + bytes > MAX_QUEUED_BYTES) return Promise.reject(Error('Analysis log queue full; result not persisted'));
    state.bytes += bytes;
    const first = !state.sources.has(entry.source);
    if (first) state.sources.add(entry.source);
    const operation = state.tail.then(async () => {
        if (first) await appendSessionLog(session, { type: 'analysis_source', server_timestamp: entry.server_timestamp,
            source: entry.source, file: analysisLogPath(session).split('/').pop() } as LogEntry);
        await mkdir(resolve(analysisLogPath(session), '..'), { recursive: true });
        await appendFile(analysisLogPath(session), line);
    });
    state.tail = operation.catch(() => {}).finally(() => { state.bytes -= bytes; });
    return operation;
}

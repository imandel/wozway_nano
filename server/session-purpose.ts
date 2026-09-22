import { atomicJson, readJson } from './storage';
import { join, resolve } from 'node:path';
import { stat } from 'node:fs/promises';

export type Purpose = 'field' | 'test';
export interface PurposeRecord { purpose: Purpose; source: 'operator' | 'geofence'; at: number; evidence?: string }
const SESSION = /^[A-Za-z0-9_.-]{1,100}$/;
const LIMIT = 4096;
export const validPurpose = (v: any): v is Purpose => v === 'field' || v === 'test';

/**
 * Whether a session was a real run or a bench test, kept beside the logs rather than inside them:
 * event logs are append-only evidence, and a label is a later judgement that can be corrected.
 *
 * An operator declares before or during a session; a geofence backfill may fill gaps. Declarations
 * win, and nothing here deletes anything: the label only makes the two kinds separable.
 */
export class SessionPurpose {
    private records: Record<string, PurposeRecord> = {};
    private declared = new Map<string, Purpose>();
    private root: string;
    private loadedAt = 0;
    readonly ready: Promise<void>;
    constructor(recordingsPath: string) { this.root = resolve(recordingsPath); this.ready = this.load(); }
    /** The backfill tool writes the same file, so re-read it when it changes rather than restarting. */
    async refresh() {
        try {
            const { mtimeMs } = await stat(join(this.root, 'session-purpose.json'));
            if (mtimeMs === this.loadedAt) return;
            await this.load();
        } catch (e: any) { if (e.code !== 'ENOENT') throw e; }
    }
    private async load() {
        try {
            const saved = await readJson(this.root, 'session-purpose.json', 4 * 1024 * 1024);
            if (saved?.version !== 1 || typeof saved.sessions !== 'object' || !saved.sessions) return;
            this.loadedAt = await stat(join(this.root, 'session-purpose.json')).then(s => s.mtimeMs).catch(() => 0);
            this.records = {};
            for (const [id, value] of Object.entries<any>(saved.sessions)) {
                if (SESSION.test(id) && validPurpose(value?.purpose) && ['operator', 'geofence'].includes(value.source) && Number.isFinite(value.at))
                    this.records[id] = { purpose: value.purpose, source: value.source, at: value.at, ...(typeof value.evidence === 'string' ? { evidence: value.evidence.slice(0, 200) } : {}) };
            }
        } catch (e: any) { if (e.code !== 'ENOENT') throw e; }
    }
    private commit() { return atomicJson(join(this.root, 'session-purpose.json'), { version: 1, sessions: this.records }); }

    /** A console declares the purpose of the session it is about to start, or the one running. */
    declare(streamId: string, purpose: Purpose) {
        if (!validPurpose(purpose) || typeof streamId !== 'string' || !streamId) return;
        this.declared.set(streamId, purpose);
    }
    /** Called when a session exists: the standing declaration becomes that session's record. */
    async attach(streamId: string, sessionId: string) {
        const purpose = this.declared.get(streamId);
        if (!purpose || !SESSION.test(sessionId)) return;
        const existing = this.records[sessionId];
        if (existing?.source === 'operator' && existing.purpose === purpose) return;
        await this.record(sessionId, purpose, 'operator');
    }
    /** A geofence backfill never overrides what an operator said. */
    async record(sessionId: string, purpose: Purpose, source: 'operator' | 'geofence', evidence?: string) {
        if (!SESSION.test(sessionId) || !validPurpose(purpose)) return false;
        if (source === 'geofence' && this.records[sessionId]?.source === 'operator') return false;
        if (!this.records[sessionId] && Object.keys(this.records).length >= LIMIT) return false;
        this.records[sessionId] = { purpose, source, at: Date.now(), ...(evidence ? { evidence: evidence.slice(0, 200) } : {}) };
        await this.commit();
        this.loadedAt = await stat(join(this.root, 'session-purpose.json')).then(s => s.mtimeMs).catch(() => 0);
        return true;
    }
    get(sessionId: string): PurposeRecord | null { return this.records[sessionId] ?? null; }
    pending(streamId: string): Purpose | null { return this.declared.get(streamId) ?? null; }
    all(): Readonly<Record<string, PurposeRecord>> { return this.records; }
}

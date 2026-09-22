import { basename } from 'node:path';
import type { RemoteAsset } from './r2-archive';

/** A laptop-uploaded original. Filename equality is the only link; it is not capture provenance. */
export interface ImportReceipt { id: string; name: string; size: number; sha256: string; recordingId: string | null; completedAt: number; uploader?: 'browser' | 'phone' }
/** The rig phone's own session log: one file per service run within an SD recording. */
export const PHONE_LOG = /^phone-log_([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})_\d{13}\.jsonl$/;
export interface ImportMatch { receipt: ImportReceipt; remote: RemoteAsset; declared: boolean }

export function importKey(receipt: ImportReceipt) { return `wozway/masters/imports/${receipt.id}/${receipt.name.replace(/[^A-Za-z0-9_.-]/g, '_')}`; }
export function validReceipt(v: any): v is ImportReceipt {
    return v && /^[a-f0-9]{64}$/.test(v.id) && typeof v.name === 'string' && /^[A-Za-z0-9][A-Za-z0-9_. -]{0,159}\.[A-Za-z0-9]{2,5}$/.test(v.name) &&
        !v.name.includes('..') && Number.isSafeInteger(v.size) && v.size > 0 && /^[a-f0-9]{64}$/.test(v.sha256) &&
        (v.recordingId == null || /^[a-f0-9-]{36}$/.test(v.recordingId)) && Number.isSafeInteger(v.completedAt);
}
/** Reads the browser-import index with the rig key only; never with the archive write token. */
export class BrowserImports {
    private cached: { at: number; value: ImportReceipt[] } | null = null;
    private inflight: Promise<ImportReceipt[]> | null = null;
    constructor(private endpoint: string, private rigKey: string, private transport: typeof fetch = fetch, private ttl = 60_000, private now = Date.now, private pageOrigin?: string) {
        const u = new URL(endpoint);
        if (u.protocol !== 'https:' || u.pathname !== '/' || u.search || u.username) throw new Error('Import gateway must be an HTTPS origin');
        this.endpoint = u.origin;
    }
    private async fetchAll() {
        const receipts: ImportReceipt[] = []; let cursor: string | null = null;
        for (let page = 0; page < 20; page++) {
            const r = await this.transport(`${this.endpoint}/browser/files${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`, {
                // The gateway pins the upload page's origin; declare this rig's own origin for its server reads.
                headers: { Authorization: `Bearer ${this.rigKey}`, 'Accept-Encoding': 'identity', ...(this.pageOrigin ? { Origin: this.pageOrigin } : {}) },
                redirect: 'error', signal: AbortSignal.timeout(15_000) });
            if (!r.ok) throw new Error(`Import index unavailable (HTTP ${r.status})`);
            const value: any = await r.json();
            if (!Array.isArray(value.files) || value.files.some((f: any) => !validReceipt(f))) throw new Error('Invalid import index');
            receipts.push(...value.files);
            cursor = typeof value.cursor === 'string' ? value.cursor : null;
            if (!cursor) return receipts;
        }
        return receipts;
    }
    /** A failed refresh keeps the previous list rather than silently reporting no uploads. */
    async list(): Promise<ImportReceipt[]> {
        if (this.cached && this.now() - this.cached.at < this.ttl) return this.cached.value;
        this.inflight ??= this.fetchAll().then(value => { this.cached = { at: this.now(), value }; return value; })
            .catch(e => { if (this.cached) return this.cached.value; throw e; })
            .finally(() => { this.inflight = null; });
        return this.inflight;
    }
    /** Phone logs the phone itself declared for this recording, oldest part first. Errors propagate. */
    async phoneLogs(recordingId: string): Promise<ImportReceipt[]> {
        return (await this.list()).filter(r => r.uploader === 'phone' && r.recordingId === recordingId && PHONE_LOG.exec(r.name)?.[1] === recordingId)
            .sort((a, b) => a.name.localeCompare(b.name));
    }
    /**
     * Same camera filename, and no contradicting operator-declared recording. Several distinct
     * uploads of one filename stay ambiguous: the archive picks nothing on the operator's behalf.
     */
    async match(cameraPath: string, recordingId: string): Promise<{ match?: ImportMatch; note?: string }> {
        let receipts: ImportReceipt[];
        try { receipts = await this.list(); } catch { return { note: 'Laptop-upload index unavailable; retry later. Local and phone-archived files are unaffected.' }; }
        const name = basename(cameraPath).toLowerCase();
        const candidates = receipts.filter(r => r.name.toLowerCase() === name);
        if (!candidates.length) return {};
        const contradicting = candidates.filter(r => r.recordingId && r.recordingId !== recordingId);
        const usable = candidates.filter(r => !r.recordingId || r.recordingId === recordingId);
        const distinct = new Set(usable.map(r => r.sha256));
        if (distinct.size > 1) return { note: `${distinct.size} different laptop uploads use the filename ${basename(cameraPath)}. Open Upload recordings to identify the right one; none is attached automatically.` };
        if (!usable.length) return { note: `A laptop upload named ${basename(cameraPath)} is declared for a different recording, so it is not offered here.` };
        const receipt = usable.reduce((a, b) => (a.completedAt <= b.completedAt ? a : b));
        const note = contradicting.length ? `Another upload with this filename is declared for a different recording; the file offered here is the one matching this recording.` : undefined;
        return { match: { receipt, remote: { key: importKey(receipt), size: receipt.size, sha256: receipt.sha256 }, declared: receipt.recordingId === recordingId }, note };
    }
}
export function importsFromEnv(env: Record<string, string | undefined>) {
    return env.R2_ARCHIVE_URL && env.WIZARD_SHARED_SECRET
        ? new BrowserImports(env.R2_ARCHIVE_URL, env.WIZARD_SHARED_SECRET, fetch, 60_000, Date.now, env.WIZARD_PUBLIC_ORIGIN) : null;
}

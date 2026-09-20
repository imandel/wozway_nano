import { join } from 'node:path';
import { atomicJson, readJson } from './storage';

export interface ViewerFault { at: number; fault: string; kind: string; detail: string; stream: string }
/** One bounded on-disk ring; a failed write does not acknowledge or replace committed history. */
export class ViewerFaultLog {
    private faults: ViewerFault[] = [];
    private tail: Promise<unknown> = Promise.resolve();
    private queued = 0;
    readonly ready: Promise<void>;
    constructor(private root: string) {
        this.ready = (async () => {
            try {
                const value = await readJson(root, 'viewer-faults.json', 512 * 1024);
                if (!Array.isArray(value) || value.length > 500 || !value.every(f =>
                    Number.isSafeInteger(f.at) && ['script','reception'].includes(f.kind) &&
                    typeof f.fault === 'string' && f.fault.length <= 200 && typeof f.detail === 'string' && f.detail.length <= 120 &&
                    typeof f.stream === 'string' && f.stream.length <= 64)) throw Error('Invalid viewer fault journal');
                this.faults = value;
            } catch (e: any) { if (e.code !== 'ENOENT') throw e; }
        })();
        // The fault store failing must not prevent control from starting; routes report it explicitly.
        void this.ready.catch(() => {});
    }
    async list() { await this.ready; return structuredClone(this.faults); }
    append(f: ViewerFault) {
        if (this.queued >= 32) return Promise.reject(Error('Viewer fault queue full'));
        this.queued++;
        const operation = this.tail.then(async () => {
            await this.ready;
            const next = [f, ...this.faults].slice(0, 500);
            await atomicJson(join(this.root, 'viewer-faults.json'), next);
            this.faults = next;
            return next.length;
        });
        this.tail = operation.catch(() => {}).finally(() => { this.queued--; });
        return operation;
    }
    flush() { return this.tail; }
}

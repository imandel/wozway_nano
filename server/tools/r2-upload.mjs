#!/usr/bin/env bun
// Operator uploader for originals that are no longer on a mounted card: streams from an adb device
// or a local file into the same resumable, checksum-verified archive path the browser page uses.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const PART = 8 * 1024 * 1024;
const args = {};
for (let i = 2; i < process.argv.length; i++) {
    const m = /^--([a-z-]+)(?:=(.*))?$/.exec(process.argv[i]);
    if (!m) throw new Error(`Unexpected argument ${process.argv[i]}`);
    const next = process.argv[i + 1];
    args[m[1]] = m[2] ?? (next && !next.startsWith('--') ? (i++, next) : 'true');
}
const ORIGIN = args.origin || 'https://wozway-recordings.fmzgm.workers.dev';
const PAGE_ORIGIN = args['page-origin'] || 'https://174.138.77.90.sslip.io';
const CACHE = join(homedir(), '.local/share/wozway-tests/r2-upload');
const size = Number(args.size);
const name = args.name;
if (!name || !Number.isSafeInteger(size) || size <= 0) throw new Error('Pass --name <file.insv> --size <bytes> plus --serial/--remote or --file');
const log = (line) => process.stdout.write(`${new Date().toISOString().slice(11, 19)} ${line}\n`);
const gb = (n) => (n / 1e9).toFixed(2);

/** One sequential pass over the source. adb streams over USB; a local path streams from disk. */
function source() {
    if (args.file) return createReadStream(args.file);
    const child = Bun.spawn(['adb', '-s', args.serial, 'exec-out', `cat ${JSON.stringify(args.remote)}`], { stdout: 'pipe', stderr: 'ignore' });
    return child.stdout;
}
/** Yields exactly PART-sized chunks (the last may be short), whatever the transport hands us. */
async function* parts() {
    let buffer = Buffer.alloc(0), read = 0;
    for await (const chunk of source()) {
        buffer = buffer.length ? Buffer.concat([buffer, Buffer.from(chunk)]) : Buffer.from(chunk);
        while (buffer.length >= PART) { read += PART; yield buffer.subarray(0, PART); buffer = buffer.subarray(PART); }
    }
    if (buffer.length) { read += buffer.length; yield buffer; }
    if (read !== size) throw new Error(`Source produced ${read} bytes, expected ${size}; nothing was completed`);
}
async function manifest() {
    await mkdir(CACHE, { recursive: true });
    const cache = join(CACHE, `${createHash('sha256').update(`${name}:${size}`).digest('hex')}.json`);
    try {
        const saved = JSON.parse(await readFile(cache, 'utf8'));
        if (saved.name === name && saved.size === size && saved.hashes.length === Math.ceil(size / PART)) { log('reusing cached checksums'); return saved; }
    } catch { /* first run */ }
    log(`hashing ${gb(size)} GB (one pass over the source)`);
    const whole = createHash('sha256'), hashes = [];
    let done = 0, started = Date.now(), last = 0;
    for await (const part of parts()) {
        whole.update(part); hashes.push(createHash('sha256').update(part).digest('hex'));
        done += part.length;
        if (Date.now() - last > 15000) { last = Date.now(); log(`hashed ${gb(done)}/${gb(size)} GB (${((done / 1e6) / ((Date.now() - started) / 1000)).toFixed(0)} MB/s)`); }
    }
    const value = { name, size, sha256: whole.digest('hex'), hashes };
    await writeFile(cache, JSON.stringify(value));
    log(`sha256 ${value.sha256}`);
    return value;
}
async function api(path, { method = 'GET', body, token } = {}) {
    const response = await fetch(`${ORIGIN}${path}`, { method, body, redirect: 'error',
        headers: { Authorization: `Bearer ${token ?? process.env.WOZWAY_RIG_KEY}`, Origin: PAGE_ORIGIN, ...(body ? { 'Content-Type': typeof body === 'string' ? 'application/json' : 'application/octet-stream' } : {}) },
        signal: AbortSignal.timeout(300_000) });
    const value = await response.json();
    if (!response.ok) throw Object.assign(new Error(value.error || `HTTP ${response.status}`), { status: response.status });
    return value;
}
const value = await manifest();
let state = await api('/browser/uploads', { method: 'POST', body: JSON.stringify({ ...value, recordingId: args.recording || null }) });
if (state.complete) { log(`already archived and verified: ${state.receipt.sha256}`); process.exit(0); }
const base = `/browser/uploads/${state.id}`;
const acked = new Set(state.uploaded);
log(`resuming: ${acked.size}/${value.hashes.length} parts already in R2`);
let token = state.token, uploaded = acked.size * PART, started = Date.now(), inflight = [];
async function send(number, bytes) {
    for (let attempt = 0; ; attempt++) {
        try { await api(`${base}/parts/${number}`, { method: 'PUT', body: bytes, token }); return; }
        catch (e) {
            if (attempt >= 4 || (e.status && e.status !== 401 && e.status !== 429 && e.status < 500)) throw e;
            if (e.status === 401) token = (await api(base)).token;
            await Bun.sleep(1000 * 2 ** attempt);
        }
    }
}
let number = 0, reported = 0;
for await (const part of parts()) {
    number++;
    if (acked.has(number)) continue;
    const n = number, bytes = Buffer.from(part);
    inflight.push(send(n, bytes).then(() => {
        uploaded += bytes.length;
        if (Date.now() - reported > 10_000) {
            reported = Date.now();
            const rate = (uploaded - acked.size * PART) / 1e6 / ((Date.now() - started) / 1000);
            const left = rate > 0 ? (size - uploaded) / 1e6 / rate : 0;
            log(`uploaded ${gb(uploaded)}/${gb(size)} GB (${(uploaded / size * 100).toFixed(1)}%) ${rate.toFixed(1)} MB/s eta ${Math.round(left / 60)}m`);
        }
    }));
    if (inflight.length >= 4) { await Promise.all(inflight); inflight = []; }
}
await Promise.all(inflight);
log('completing and verifying in R2');
const done = await api(`${base}/complete`, { method: 'POST', token });
if (!done.complete || done.receipt.sha256 !== value.sha256 || done.receipt.size !== size) throw new Error('Completion receipt mismatch; source retained');
log(`verified in R2: ${done.receipt.name} ${gb(done.receipt.size)} GB sha256 ${done.receipt.sha256}`);

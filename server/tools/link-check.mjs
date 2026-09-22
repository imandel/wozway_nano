#!/usr/bin/env bun
// Measures ONE live session over ONE network path from a subscribing browser, then compares runs.
// Read-only: it joins the view, never starts, stops or reconfigures a recording.
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const args = {};
for (let i = 2; i < process.argv.length; i++) {
    const m = /^--([a-z-]+)(?:=(.*))?$/.exec(process.argv[i]);
    if (!m) throw new Error(`Unexpected argument ${process.argv[i]}`);
    const next = process.argv[i + 1];
    args[m[1]] = m[2] ?? (next && !next.startsWith('--') ? (i++, next) : 'true');
}
const ROOT = join(homedir(), '.local/share/wozway-tests/link');
const ORIGIN = args.origin || 'https://174.138.77.90.sslip.io';
// The phone publishes up to 12 Mbps (media/Publisher.kt); the server re-encodes previews at 4 Mbps,
// so roughly 4 Mbps delivered is the point where a viewer sees the full-quality layer.
const PUBLISH_TARGET = 12_000_000, FULL_QUALITY = 4_000_000;
const THRESHOLDS = { medianBitrate: FULL_QUALITY, lowBitrate: 1_500_000, loss: 0.02, rtt: 0.3, freezesPerMinute: 2, stallSeconds: 3 };
const percentile = (values, p) => values.length ? [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(p * values.length))] : null;
const mb = v => v == null ? '—' : `${(v / 1e6).toFixed(2)} Mbps`;

async function cdp() {
    const target = await (await fetch('http://127.0.0.1:9222/json/new?about:blank', { method: 'PUT' })).json();
    const ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise(r => { ws.onopen = r; });
    let seq = 0; const pending = new Map();
    ws.onmessage = e => { const x = JSON.parse(e.data); const p = x.id && pending.get(x.id); if (p) { pending.delete(x.id); clearTimeout(p.timer); x.error ? p.reject(new Error(x.error.message)) : p.resolve(x.result); } };
    const call = (method, params = {}) => new Promise((resolve, reject) => {
        const id = ++seq, timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout ${method}`)); }, 30_000);
        pending.set(id, { resolve, reject, timer }); ws.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async expression => {
        const r = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
        return r.result?.value;
    };
    return { call, evaluate, close: async () => { ws.close(); await fetch(`http://127.0.0.1:9222/json/close/${target.id}`).catch(() => {}); } };
}
async function rigKey() {
    if (process.env.WOZWAY_RIG_KEY) return process.env.WOZWAY_RIG_KEY;
    const p = Bun.spawn(['ssh', args.host || 'root@174.138.77.90', 'set -a; . /etc/wozway-preview/backend.env; set +a; printf %s "$WIZARD_SHARED_SECRET"'], { stdout: 'pipe', stderr: 'ignore' });
    const key = await new Response(p.stdout).text();
    if (await p.exited || !key) throw new Error('Rig key unavailable: set WOZWAY_RIG_KEY or allow SSH to the rig.');
    return key;
}
// Records every peer connection before the app creates one, so no app change is needed.
const RECORDER = `(() => {
  const Original = window.RTCPeerConnection; if (!Original || window.__wozLinkProbe) return;
  window.__wozLinkProbe = { connections: new Set() };
  window.RTCPeerConnection = function (...a) { const pc = new Original(...a); window.__wozLinkProbe.connections.add(pc); return pc; };
  window.RTCPeerConnection.prototype = Original.prototype;
  Object.assign(window.RTCPeerConnection, Original);
})()`;
const SAMPLE = `(async () => {
  const probe = window.__wozLinkProbe; if (!probe) return { error: 'probe missing' };
  const out = { at: Date.now(), video: null, audio: null, rtt: null, connection: null };
  for (const pc of probe.connections) {
    if (['closed', 'failed'].includes(pc.connectionState)) continue;
    out.connection = pc.connectionState;
    const stats = await pc.getStats();
    stats.forEach(s => {
      if (s.type === 'inbound-rtp' && s.kind === 'video' && (!out.video || s.bytesReceived > out.video.bytesReceived)) out.video = {
        bytesReceived: s.bytesReceived, packetsReceived: s.packetsReceived, packetsLost: s.packetsLost, framesDecoded: s.framesDecoded,
        framesDropped: s.framesDropped, frameWidth: s.frameWidth, frameHeight: s.frameHeight, framesPerSecond: s.framesPerSecond,
        freezeCount: s.freezeCount, totalFreezesDuration: s.totalFreezesDuration, jitter: s.jitter, pliCount: s.pliCount, nackCount: s.nackCount };
      if (s.type === 'inbound-rtp' && s.kind === 'audio' && (!out.audio || s.bytesReceived > (out.audio?.bytesReceived ?? -1))) out.audio = {
        bytesReceived: s.bytesReceived, packetsLost: s.packetsLost, jitter: s.jitter, concealedSamples: s.concealedSamples };
      if (s.type === 'candidate-pair' && s.nominated && s.currentRoundTripTime != null) out.rtt = s.currentRoundTripTime;
    });
  }
  return out;
})()`;

async function run() {
    const label = (args.label || '').trim();
    if (!/^[a-z0-9-]{2,24}$/.test(label)) throw new Error('Pass --label with the network under test, e.g. --label hotspot, --label phone-cellular, --label rig-wifi');
    const minutes = Math.min(30, Math.max(1, Number(args.minutes || 8)));
    const key = await rigKey(), page = await cdp();
    const samples = [], notes = [];
    try {
        await page.call('Page.enable');
        // A background tab reports 0 fps while bytes still arrive; measure a visible page.
        await page.call('Page.bringToFront').catch(() => notes.push('page could not be brought to front; frame rate is decode-side only'));
        await page.call('Page.addScriptToEvaluateOnNewDocument', { source: RECORDER });
        await page.call('Page.navigate', { url: `${ORIGIN}/?view=console` });
        await Bun.sleep(2500);
        await page.evaluate(`sessionStorage.setItem('wozway-rig-key', ${JSON.stringify(key)})`);
        await page.call('Page.navigate', { url: `${ORIGIN}/?view=console` });
        await Bun.sleep(4000);
        const joined = await page.evaluate(`(() => { const b = document.getElementById('viewer-toggle'); if (!b || b.disabled) return 'unavailable'; if (/join/i.test(b.textContent)) { b.click(); return 'joining'; } return 'already-joined'; })()`);
        if (joined === 'unavailable') throw new Error('Join view is unavailable. Start the session on the rig first; this tool never starts one.');
        await page.call('Page.bringToFront').catch(() => {});
        await Bun.sleep(6000);
        const started = Date.now(), until = started + minutes * 60_000;
        process.stdout.write(`Measuring ${label} for ${minutes} min. Keep the vehicle session running.\n`);
        while (Date.now() < until) {
            const sample = await page.evaluate(SAMPLE).catch(e => ({ at: Date.now(), error: String(e.message).slice(0, 200) }));
            samples.push(sample);
            const previous = samples.filter(s => s.video).at(-2);
            if (sample.video && previous) {
                const seconds = (sample.at - previous.at) / 1000, rate = (sample.video.bytesReceived - previous.video.bytesReceived) * 8 / seconds;
                process.stdout.write(`\r${new Date(sample.at).toISOString().slice(11, 19)} · ${mb(rate)} · ${sample.video.frameWidth || '?'}×${sample.video.frameHeight || '?'} · ${Math.round(sample.video.framesPerSecond || 0)} fps · rtt ${sample.rtt != null ? `${Math.round(sample.rtt * 1000)} ms` : '—'}   `);
            }
            await Bun.sleep(1000);
        }
        process.stdout.write('\n');
        const view = await page.evaluate(`JSON.stringify({ state: document.getElementById('viewer-state')?.textContent, error: document.getElementById('viewer-error')?.textContent, receive: document.getElementById('viewer-receive')?.textContent })`);
        notes.push(`viewer: ${view}`);
    } finally { await page.close(); }

    const paired = [];
    for (let i = 1; i < samples.length; i++) {
        const a = samples[i - 1], b = samples[i];
        if (!a.video || !b.video || b.at <= a.at) continue;
        const seconds = (b.at - a.at) / 1000;
        paired.push({ at: b.at, seconds, bitrate: (b.video.bytesReceived - a.video.bytesReceived) * 8 / seconds,
            // framesPerSecond is renderer-side and reads 0 when the tab is hidden; decode deltas are not.
            fps: (b.video.framesDecoded - a.video.framesDecoded) / seconds,
            reportedFps: b.video.framesPerSecond ?? null,
            dropped: Math.max(0, (b.video.framesDropped ?? 0) - (a.video.framesDropped ?? 0)),
            lost: Math.max(0, (b.video.packetsLost ?? 0) - (a.video.packetsLost ?? 0)),
            received: Math.max(0, (b.video.packetsReceived ?? 0) - (a.video.packetsReceived ?? 0)),
            freezes: Math.max(0, (b.video.freezeCount ?? 0) - (a.video.freezeCount ?? 0)), rtt: b.rtt, width: b.video.frameWidth, height: b.video.frameHeight });
    }
    const bitrates = paired.map(p => p.bitrate), rtts = paired.map(p => p.rtt).filter(v => typeof v === 'number');
    const lost = paired.reduce((s, p) => s + p.lost, 0), received = paired.reduce((s, p) => s + p.received, 0);
    const stalls = paired.filter(p => p.bitrate < 50_000);
    const durationMinutes = paired.length ? (paired.at(-1).at - paired[0].at) / 60_000 : 0;
    const summary = {
        label, startedAt: samples[0]?.at ?? null, minutesMeasured: Number(durationMinutes.toFixed(2)), samples: paired.length,
        medianBitrate: percentile(bitrates, 0.5), p05Bitrate: percentile(bitrates, 0.05), p95Bitrate: percentile(bitrates, 0.95),
        publishTarget: PUBLISH_TARGET, medianFps: percentile(paired.map(p => p.fps), 0.5),
        packetLossRatio: received + lost ? lost / (received + lost) : null,
        medianRtt: percentile(rtts, 0.5), p95Rtt: percentile(rtts, 0.95),
        // Round trip and inbound loss belong to the observer’s own leg, not the phone’s uplink.
        rttScope: 'observer-to-server', lossScope: 'server-to-observer', framesDropped: paired.reduce((s, p) => s + p.dropped, 0),
        freezes: paired.reduce((s, p) => s + p.freezes, 0),
        stallSeconds: stalls.reduce((s, p) => s + p.seconds, 0), longestStallSeconds: stalls.length ? Math.max(...stalls.map(p => p.seconds)) : 0,
        resolutions: [...new Set(paired.map(p => `${p.width}x${p.height}`))],
    };
    const verdict = [];
    if (summary.medianBitrate != null && summary.medianBitrate < THRESHOLDS.medianBitrate) verdict.push(`Median ${mb(summary.medianBitrate)} is below the ${mb(THRESHOLDS.medianBitrate)} a full-quality layer needs; the phone will publish up to ${mb(PUBLISH_TARGET)}.`);
    if (summary.p05Bitrate != null && summary.p05Bitrate < THRESHOLDS.lowBitrate) verdict.push(`Worst 5% of seconds fall to ${mb(summary.p05Bitrate)}.`);
    if (summary.packetLossRatio > THRESHOLDS.loss) verdict.push(`Packet loss ${(summary.packetLossRatio * 100).toFixed(1)}%.`);
    if (summary.p95Rtt > THRESHOLDS.rtt) verdict.push(`p95 round trip ${Math.round(summary.p95Rtt * 1000)} ms.`);
    if (durationMinutes && summary.freezes / durationMinutes > THRESHOLDS.freezesPerMinute) verdict.push(`${(summary.freezes / durationMinutes).toFixed(1)} video freezes per minute.`);
    if (summary.longestStallSeconds >= THRESHOLDS.stallSeconds) verdict.push(`Longest stall ${summary.longestStallSeconds.toFixed(1)} s with no video bytes.`);
    // A steady ceiling well under the publish target is what a policy cap looks like; congestion is ragged.
    const spread = summary.p95Bitrate && summary.p05Bitrate ? summary.p95Bitrate / Math.max(1, summary.p05Bitrate) : null;
    if (summary.medianBitrate && summary.medianBitrate < FULL_QUALITY && spread && spread < 1.4 && summary.packetLossRatio < 0.01)
        verdict.push(`Flat ceiling near ${mb(summary.medianBitrate)} with little variance and low loss: consistent with a policy cap rather than congestion. Not proof; compare with another path.`);
    summary.findings = verdict;
    summary.notes = notes;
    summary.thresholds = THRESHOLDS;

    await mkdir(ROOT, { recursive: true });
    const file = join(ROOT, `${label}-${new Date(summary.startedAt || Date.now()).toISOString().replace(/[:.]/g, '-')}.json`);
    await writeFile(file, JSON.stringify({ summary, samples: paired }, null, 1));
    report([summary]);
    process.stdout.write(`\nSaved ${file}\n`);
}
function report(summaries) {
    const rows = [['path', 'min', 'median', 'p05', 'p95', 'fps', 'loss*', 'rtt p95*', 'freezes', 'stalled s']];
    for (const s of summaries) rows.push([s.label, String(s.minutesMeasured), mb(s.medianBitrate), mb(s.p05Bitrate), mb(s.p95Bitrate),
        s.medianFps == null ? '—' : s.medianFps.toFixed(0), s.packetLossRatio == null ? '—' : `${(s.packetLossRatio * 100).toFixed(2)}%`,
        s.p95Rtt == null ? '—' : `${Math.round(s.p95Rtt * 1000)} ms`, String(s.freezes), s.stallSeconds.toFixed(1)]);
    const widths = rows[0].map((_, i) => Math.max(...rows.map(r => r[i].length)));
    for (const row of rows) process.stdout.write(row.map((c, i) => c.padEnd(widths[i])).join('  ') + '\n');
    for (const s of summaries) {
        process.stdout.write(`\n${s.label}: ${s.findings.length ? 'concerns' : 'no threshold exceeded'}\n`);
        for (const finding of s.findings) process.stdout.write(`  - ${finding}\n`);
    }
    process.stdout.write('\n* Loss and round trip are the observer\u2019s own leg (server to this laptop), never the phone uplink.\n');
    process.stdout.write('Subscriber-side measurement: it reflects the phone uplink AND this laptop\u2019s downlink. Keep the observer off the path under test where possible.\n');
}
async function compare() {
    const files = (await readdir(ROOT).catch(() => [])).filter(f => f.endsWith('.json')).sort();
    if (!files.length) throw new Error(`No runs in ${ROOT}`);
    const summaries = [];
    for (const f of files) summaries.push(JSON.parse(await readFile(join(ROOT, f), 'utf8')).summary);
    report(summaries);
}
try { await (args.compare ? compare() : run()); } catch (e) { process.stderr.write(`${e.message}\n`); process.exit(1); }

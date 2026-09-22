#!/usr/bin/env bun
// Read-only index of recorded sessions: which were real drives and which were bench tests.
// Classification is by where the rig actually was, never by filename or by when it ran.
import { readdir, stat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { SessionPurpose } from '../session-purpose';

const ROOT = process.env.RECORDINGS_PATH || '/srv/wozway-preview/recordings';
const args = Object.fromEntries(process.argv.slice(2).map(a => { const [k, v] = a.replace(/^--/, '').split('='); return [k, v ?? 'true']; }));
// The study site. Later deployments will add their own; this is a filter, not a definition of truth.
const SITE = { lat: Number(args.lat ?? 40.7348318844525), lng: Number(args.lng ?? -73.86886236085002), km: Number(args.km ?? 1) };
const MOVED_KM = Number(args.moved ?? 0.5);

function km(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
    const R = 6371, rad = (d: number) => d * Math.PI / 180;
    const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}
interface Session {
    file: string; sessionId: string; startedAt: number | null; endedAt: number | null; minutes: number;
    masterRecordingId: string | null; previews: string[]; fixes: number; nearestKm: number | null;
    trackKm: number; spanKm: number; first: { lat: number; lng: number } | null; classification: string; reasons: string[];
}
const sessions: Session[] = [];
for (const dir of await readdir(ROOT, { withFileTypes: true })) {
    if (!dir.isDirectory() || ['masters', 'previews', 'diagnostics', 'r2-state'].includes(dir.name)) continue;
    for (const entry of await readdir(join(ROOT, dir.name))) {
        if (!entry.endsWith('_events.jsonl')) continue;
        const path = join(ROOT, dir.name, entry);
        const size = (await stat(path)).size;
        const handle = await open(path, 'r');
        let session: Session = { file: entry, sessionId: entry.replace('_events.jsonl', ''), startedAt: null, endedAt: null, minutes: 0,
            masterRecordingId: null, previews: [], fixes: 0, nearestKm: null, trackKm: 0, spanKm: 0, first: null, classification: '', reasons: [] };
        let previous: { lat: number; lng: number } | null = null;
        try {
            const stream = handle.createReadStream({ encoding: 'utf8' });
            let carry = '';
            for await (const chunk of stream) {
                const lines = (carry + chunk).split('\n');
                carry = lines.pop() ?? '';
                for (const line of lines) {
                    let row: any; try { row = JSON.parse(line); } catch { continue; }
                    const at = Number(row.server_timestamp);
                    if (Number.isFinite(at)) { session.startedAt ??= at; session.endedAt = at; }
                    if (row.type === 'stream_lifecycle' && typeof row.master_recording_id === 'string') session.masterRecordingId ??= row.master_recording_id;
                    if (row.type === 'preview_capture' && typeof row.preview_id === 'string' && !session.previews.includes(row.preview_id)) session.previews.push(row.preview_id);
                    const location = row?.data?.location;
                    if (location && Number.isFinite(location.lat) && Number.isFinite(location.lng) && (location.accuracy ?? 0) < 200) {
                        const point = { lat: location.lat, lng: location.lng };
                        session.fixes++;
                        session.first ??= point;
                        const near = km(point, SITE);
                        session.nearestKm = session.nearestKm === null ? near : Math.min(session.nearestKm, near);
                        if (previous) { const step = km(previous, point); if (step > 0.005) session.trackKm += step; }
                        if (session.first) session.spanKm = Math.max(session.spanKm, km(session.first, point));
                        previous = point;
                    }
                }
            }
        } finally { await handle.close(); }
        session.minutes = session.startedAt && session.endedAt ? (session.endedAt - session.startedAt) / 60000 : 0;
        if (!session.fixes) session.reasons.push('no GPS fix');
        else {
            if (session.nearestKm !== null && session.nearestKm <= SITE.km) session.reasons.push(`within ${session.nearestKm.toFixed(2)} km of the site`);
            if (session.trackKm >= MOVED_KM) session.reasons.push(`drove ${session.trackKm.toFixed(1)} km`);
        }
        const atSite = session.nearestKm !== null && session.nearestKm <= SITE.km;
        session.classification = atSite ? 'FIELD' : session.trackKm >= MOVED_KM ? 'drive (elsewhere)' : session.fixes ? 'stationary' : 'no fix';
        if (size < 4096) session.reasons.push('log is tiny; likely an aborted start');
        sessions.push(session);
    }
}
sessions.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
if (args.write) {
    // Backfill only: an operator declaration always wins, and nothing is deleted either way.
    const store = new SessionPurpose(ROOT);
    await store.ready;
    let written = 0, kept = 0;
    for (const s of sessions) {
        if (!s.fixes) continue;   // no evidence either way; leave it unlabelled rather than guess
        const purpose = s.classification === 'FIELD' ? 'field' : 'test';
        const evidence = `nearest ${s.nearestKm?.toFixed(2)} km, drove ${s.trackKm.toFixed(1)} km, ${s.fixes} fixes`;
        if (store.get(s.sessionId)?.source === 'operator') { kept++; continue; }
        if (await store.record(s.sessionId, purpose, 'geofence', evidence)) written++;
    }
    console.log(`backfilled ${written} labels, kept ${kept} operator declarations, skipped ${sessions.filter(s => !s.fixes).length} without GPS`);
}
if (args.json) { console.log(JSON.stringify({ site: SITE, sessions }, null, 1)); } else {
    const when = (t: number | null) => t ? new Date(t).toISOString().replace('T', ' ').slice(0, 16) : '—';
    console.log(`site ${SITE.lat},${SITE.lng} · within ${SITE.km} km counts as field · ${sessions.length} sessions\n`);
    console.log('start (UTC)        min   class              nearest  drove   master    preview  evidence');
    for (const s of sessions) console.log(
        `${when(s.startedAt)}  ${s.minutes.toFixed(0).padStart(4)}  ${s.classification.padEnd(17)}  ` +
        `${(s.nearestKm === null ? '—' : s.nearestKm.toFixed(2) + ' km').padStart(8)}  ${(s.trackKm.toFixed(1) + ' km').padStart(7)}  ` +
        `${(s.masterRecordingId?.slice(0, 8) ?? '—').padEnd(9)} ${(s.previews.length ? String(s.previews.length) : '—').padEnd(7)}  ${s.reasons.join('; ')}`);
    const field = sessions.filter(s => s.classification === 'FIELD');
    console.log(`\n${field.length} field sessions, ${field.reduce((m, s) => m + s.minutes, 0).toFixed(0)} minutes, ${field.reduce((m, s) => m + s.trackKm, 0).toFixed(1)} km driven`);
    console.log(`${sessions.length - field.length} other sessions (bench, aborted, or elsewhere)`);
}

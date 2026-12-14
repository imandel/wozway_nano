import { describe, expect, test } from 'bun:test';
import { parseReplayEvents, parseReplayAnalysis, selectReplayAnalysis, replaySliceAt } from '../frontend/console-replay.js';

const T0 = 1797220000000;

describe('console replay parsing & playhead selection', () => {
    test('parseReplayEvents extracts GPS, accel, cameraUp and speech sorted by server_timestamp', () => {
        const lines = [
            JSON.stringify({ type: 'sensor', server_timestamp: T0 + 2000, data: { location: { lat: 35.18, lng: 136.91, speed: 5.5, accuracy: 8 }, imu: { accel: [0.1, 9.8, 0.2] } } }),
            JSON.stringify({ type: 'sensor', server_timestamp: T0 + 1000, data: { location: { lat: 35.17, lng: 136.90, speed: 4.0, accuracy: 6 }, imu: { accel: [0, 9.81, 0] } } }),
            JSON.stringify({ type: 'camera_up', server_timestamp: T0 + 1500, camera_up: { profile: 'x5-fisheye-56-v1', status: 'ready', up: [0, 1, 0], cameraTimeMs: 100, alignmentTimeMs: 100 } }),
            JSON.stringify({ type: 'speech_event', server_timestamp: T0 + 2500, event: 'done', text: 'Is now a good time?' }),
            'malformed json',
        ].join('\n');
        const ev = parseReplayEvents(lines);
        expect(ev.gps.map(p => p.lat)).toEqual([35.17, 35.18]);
        expect(ev.accel).toHaveLength(2);
        expect(ev.cameraUp).toHaveLength(1);
        expect(ev.speech).toEqual([{ at: T0 + 2500, event: 'done', text: 'Is now a good time?' }]);

        const mid = replaySliceAt(ev, T0 + 1600);
        expect(mid.gpsTrail).toHaveLength(1);
        expect(mid.cameraUp?.status).toBe('ready');
        expect(mid.speech).toEqual([]);

        const end = replaySliceAt(ev, T0 + 3000);
        expect(end.gpsTrail).toHaveLength(2);
        expect(end.speech).toHaveLength(1);
    });

    test('selectReplayAnalysis matches spatial shapes by frame stamp, HUD up to 5 s, and events up to 4.5 s', () => {
        const lines = [
            JSON.stringify({ type: 'analysis', server_timestamp: T0 + 1000, source: 'hands', kind: 'frame', frame: 5000, at: T0 + 990, shapes: [{ points: [[0, 0]] }] }),
            JSON.stringify({ type: 'analysis', server_timestamp: T0 + 1033, source: 'hands', kind: 'frame', frame: 5033, at: T0 + 1023, shapes: [{ points: [[10, 0]] }] }),
            JSON.stringify({ type: 'analysis', server_timestamp: T0 + 1200, source: 'decisions-worn', kind: 'frame', frame: 4400, at: T0 + 1200, shapes: [],
                data: { latency_ms: 510, tones: { interruptible: 'good' }, answers: { interruptible: { type: 'noul', noul: 0.85, confidence: 0.85 } } } }),
            JSON.stringify({ type: 'analysis', server_timestamp: T0 + 1300, source: 'decisions-worn', kind: 'event', name: 'trigger.auto_prompt', frame: 5033, at: T0 + 1300, shapes: [],
                data: { prompt: 'Looks like you have a moment.' } }),
        ].join('\n');
        const sources = parseReplayAnalysis(lines);
        // At playhead T0 + 2500 with displayed stamp 5033: exact hand skeleton match + fresh HUD + active event toast.
        const picked = selectReplayAnalysis(sources, T0 + 2500, 5033);
        expect(picked.find(e => e.source === 'hands')?.frame).toBe(5033);
        expect(picked.find(e => e.source === 'decisions-worn' && e.kind === 'frame')?.answers?.[0]?.noul).toBe(0.85);
        expect(picked.find(e => e.kind === 'event')?.detail).toBe('Looks like you have a moment.');
        // Scrubbing backward before T0 + 1200 clears HUD and event cleanly.
        const early = selectReplayAnalysis(sources, T0 + 1000, 5000);
        expect(early.map(e => `${e.source}:${e.frame}`)).toEqual(['hands:5000']);
        // Past EVENT_SHOW_MS (4.5 s) + HUD_MAX_AGE_MS (5 s): neither toast nor stale HUD lingers.
        expect(selectReplayAnalysis(sources, T0 + 8000, 99999)).toEqual([]);
    });
});

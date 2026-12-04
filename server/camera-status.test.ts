import { test, expect } from 'bun:test';

test('v71+ upload phases and v73 camera settings reach the console; malformed settings do not', async () => {
    const { validCameraStatus } = await import('./camera-status');
    const { validCommandAction } = await import('./validation');
    const base = { type: 'camera_status', timestamp: 1, recordings: [], health: { serial: 'IAHEA2511WE4TS', sampledAt: 1, capture: 'IDLE' } };
    for (const phase of ['checksumming', 'uploading'])
        expect(validCameraStatus({ ...base, ingest: { phase, recordingId: null, bytes: 1, total: 2, error: null, auto: true } })).toBe(true);
    expect(validCameraStatus({ ...base, ingest: { phase: 'exfiltrating', bytes: 1, total: 2 } })).toBe(false);
    const imaging = { exposureProgram: 'AUTO', iso: '100', shutter: '1.0/60.0', whiteBalance: '0', colorMode: 'STANDARD', perLensExposure: 'OFF' };
    expect(validCameraStatus({ ...base, imaging, imagingSummary: 'auto exposure, auto WB, standard colour', imagingWarning: null })).toBe(true);
    expect(validCameraStatus({ ...base, imaging: { ...imaging, script: '<b>' } })).toBe(false);
    for (const liveResolution of ['standard', 'full']) expect(validCameraStatus({ ...base, liveResolution })).toBe(true);
    expect(validCameraStatus({ ...base, liveResolution: '8k' })).toBe(false);
    expect(validCameraStatus({ ...base, imaging: { iso: 'x'.repeat(65) } })).toBe(false);
    expect(validCameraStatus({ ...base, imagingWarning: 'x'.repeat(301) })).toBe(false);
    for (const action of ['read_camera_settings', 'apply_camera_auto']) expect(validCommandAction(action)).toBe(true);
});

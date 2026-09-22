import { normalizePreviewCalibration, validTrackId } from './frontend/preview-calibration.js';
import type { DeviceState } from './types';

/** Raw SDK provenance, not a promise that the browser understands the optical model. */
export interface PreviewProjection {
    version: 1;
    videoTrackId: string;
    streamStartTime: number;
    calibration: Record<string, string | number | null> | null;
    changed: boolean;
}
export function reportedProjection(state: DeviceState): PreviewProjection | null {
    if (state.camera !== 'connected' || !['live','starting'].includes(state.stream) || !validTrackId(state.videoTrackId) || !state.streamStartTime) return null;
    return { version: 1, videoTrackId: state.videoTrackId!, streamStartTime: state.streamStartTime,
        calibration: normalizePreviewCalibration(state.calibration), changed: false };
}
export function validPreviewProjection(p: any): boolean {
    return p === null || p === undefined || p.version === 1 && validTrackId(p.videoTrackId) &&
        Number.isFinite(p.streamStartTime) && p.streamStartTime > 0 && typeof p.changed === 'boolean' &&
        (p.calibration === null || normalizePreviewCalibration(p.calibration) !== null);
}
const signature = (value: PreviewProjection['calibration']) => JSON.stringify(value && Object.fromEntries(Object.entries(value).sort(([a],[b]) => a.localeCompare(b))));
/** Changing optics mid-track cannot safely become one global playback calibration. Retain the
 * first report and flag the ambiguity. Full changes remain in the associated session JSONL. */
export function mergePreviewProjection(old: PreviewProjection | null | undefined, next: PreviewProjection): PreviewProjection {
    if (!old || old.videoTrackId !== next.videoTrackId) return structuredClone(next);
    return { ...old, changed: old.changed || next.changed || old.streamStartTime !== next.streamStartTime || signature(old.calibration) !== signature(next.calibration) };
}

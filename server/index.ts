import { normalizeCameraUp } from './frontend/camera-up.js';
import { reportedProjection } from './preview-projection';
import { normalizePreviewCalibration } from './frontend/preview-calibration.js';
import { liveKitFromEnv, mintToken } from './livekit';
import { ViewerFaultLog } from './viewer-faults';
import { WebhookReceiver } from 'livekit-server-sdk';
import { PreviewCapture, sdkEgress } from './egress';
import { RecordingLibrary } from './library';
import { CompatibilityCopies } from './compatibility';
import { deviceRelease } from './device-releases';
import { MasterArchive, MASTER_CHUNK, boundedBody, validRecording, HttpError } from './masters';
import { validCameraStatus } from './camera-status';
import { sharedSecretOk } from './auth';
import type {
    ConnectionInfo,
    WebSocketData,
    OutgoingMessage,
    ServerConfig,
    StreamSession,
    DeviceState,
    SensorData,
    SensorUpdateMessage,
    Command,
    LogEntry,
    SpeechEvent,
} from './types';
import { mkdir, exists, readdir, readFile } from 'fs/promises';
import { Sessions, appendSessionLog, appendAnalysisLog } from './sessions';
import { archiveConfigMessage, r2FromEnv } from './r2-archive';
import { DiagnosticsLog } from './diagnostics';
import { SessionPurpose, validPurpose } from './session-purpose';
import { importsFromEnv } from './r2-imports';
import { mirrorPreviews, previewKey, pruneLocalPreviews } from './r2-previews';
import { StateBackup, backupRootsFromEnv } from './r2-backup';
import { RigLifecycle } from './rig-lifecycle';
import { ANALYSIS_LIMITS, rateLimiter, validCommandAction, validateAnalysis, validateCommand, validateDeviceState, validateSensorData, validateSpeechEvent, validStreamId } from './validation';
import { join, resolve } from 'path';

// =============================================================================
// CONFIGURATION
// =============================================================================

const config: ServerConfig = {
    port: parseInt(Bun.env.WIZARD_SERVER_PORT ?? '3002', 10),
    recordingsPath: Bun.env.RECORDINGS_PATH ?? './recordings',
    heartbeatIntervalMs: parseInt(Bun.env.WIZARD_HEARTBEAT_INTERVAL_MS ?? "5000", 10),
    heartbeatTimeoutMs: parseInt(Bun.env.WIZARD_HEARTBEAT_TIMEOUT_MS ?? "15000", 10),
};

// =============================================================================
// STATE
// =============================================================================

const connections = new Map<any, ConnectionInfo>();
const sessions = new Sessions(config.recordingsPath);
const streamSessions = sessions.active;
/** Session ids whose log already says they are live-only (demo, no SD). */
const liveOnlyLogged = new Set<string>();
const deviceStates = new Map<string, { state: DeviceState; receivedAt: number }>();
const latestSensors = new Map<string, SensorUpdateMessage>();
const latestLocations = new Map<string, SensorUpdateMessage>();
const cameraStatuses = new Map<string, { data: any; receivedAt: number }>();
/** Runtime protections as reported by the phone: booleans, two short enums and bounded warning text. */
function safeProtections(p: any): Record<string, unknown> | null {
    if (!p || typeof p !== 'object') return null;
    const out: Record<string, unknown> = {};
    for (const k of ['wakeLock','wifiLock','onWifi','batteryOptimizationExempt','backgroundDataRestricted']) if (typeof p[k] === 'boolean') out[k] = p[k];
    for (const k of ['standbyBucket','thermal']) if (typeof p[k] === 'string' && /^[A-Z_]{1,16}$/.test(p[k])) out[k] = p[k];
    if (Array.isArray(p.warnings)) out.warnings = p.warnings.filter((w: unknown) => typeof w === 'string' && /^[A-Za-z0-9 :;,.()'\-\u2014]{1,120}$/.test(w)).slice(0, 6);
    return Object.keys(out).length ? out : null;
}

/** Shape of an unparsed camera payload: a type, a few sizes and a short hex prefix. Nothing else. */
function safeFrameShape(f: any): Record<string, unknown> | null {
    if (!f || typeof f !== 'object') return null;
    if (typeof f.type !== 'string' || !/^[A-Z]{1,12}$/.test(f.type)) return null;
    if (!Number.isSafeInteger(f.samples) || f.samples < 0 || f.samples > 1000) return null;
    const sizes = Array.isArray(f.sizes) ? f.sizes.filter((n: unknown) => Number.isSafeInteger(n) && (n as number) >= 0 && (n as number) < 1e7).slice(0, 16) : [];
    const hex = typeof f.firstBytesHex === 'string' && /^[0-9a-f]{0,128}$/.test(f.firstBytesHex) ? f.firstBytesHex : '';
    return { type: f.type, samples: f.samples, sizes, firstBytesHex: hex };
}

const viewerFaults = new ViewerFaultLog(config.recordingsPath);
const r2Archive = r2FromEnv(Bun.env);
const masterArchive = new MasterArchive(Bun.env.MASTER_RECORDINGS_PATH ?? join(config.recordingsPath, 'masters'), r2Archive);
let connectionCounter = 0;

// Track devices and wizards per stream
const deviceConnections = new Map<string, any>(); // streamId -> device ws
const wizardConnections = new Map<string, Set<any>>(); // streamId -> set of wizard ws

const liveKit = liveKitFromEnv(Bun.env);
const sharedSecret = Bun.env.WIZARD_SHARED_SECRET || null;
const previewRoot = Bun.env.PREVIEW_RECORDINGS_PATH ?? join(config.recordingsPath, 'previews');
let capture = liveKit && sharedSecret && Bun.env.LIVEKIT_EGRESS_ENABLED === '1'
    ? new PreviewCapture(previewRoot, Bun.env.EGRESS_OUTPUT_PATH ?? resolve(previewRoot), sdkEgress(liveKit, Bun.env.LIVEKIT_API_URL), async p => {
        broadcastToWizards(p.streamId, { type: 'preview_capture', preview: p, timestamp: Date.now() });
        if (p.sessionId) await sessions.notePreview(p.streamId,p.sessionId, { type: 'preview_capture', server_timestamp: Date.now(),
            preview_id: p.id, status: p.status, error: p.error, egress_id: p.egressId, master_recording_id:p.masterRecordingId,
            stream_start_time:p.streamStartTime, egress_started_at_ns:p.startedAt, egress_ended_at_ns:p.endedAt });
    }) : null;
const webhookReceiver = liveKit ? new WebhookReceiver(liveKit.apiKey, liveKit.apiSecret) : null;
let compatibility: CompatibilityCopies | undefined = new CompatibilityCopies(previewRoot,{ffmpeg:Bun.env.FFMPEG_PATH,ffprobe:Bun.env.FFPROBE_PATH,
    acceptRequests: Bun.env.COMPATIBILITY_COPIES === 'on',
    restore: r2Archive ? async (id,output) => {
        const ref=await r2Archive.reference(previewKey(id));
        if(!ref)throw Object.assign(new Error('Preview is not in the archive'),{code:'ENOENT'});
        await r2Archive.download(ref,previewRoot,output);
    } : undefined});
void compatibility.ready.catch(() => {});
void capture?.ready.catch(() => {});
function previewFailure(error: unknown) { console.error('Preview capture unavailable (SD untouched):', error); }

// Heartbeat tracking
const lastHeartbeat = new Map<any, number>(); // ws -> timestamp

// =============================================================================
// INITIALIZATION
// =============================================================================

async function initializeRecordingsDirectory(): Promise<void> {
    try {
        if (!await exists(config.recordingsPath)) {
            await mkdir(config.recordingsPath, { recursive: true });
            console.log(`Created recordings directory: ${config.recordingsPath}`);
        }
    } catch (error) {
        console.error("Failed to create recordings directory:", error);
    }
}

// =============================================================================
// MESSAGING UTILITIES
// =============================================================================

function sendMessage(ws: any, message: OutgoingMessage): void {
    try {
        ws.send(JSON.stringify(message));
    } catch (error) {
        console.error("Failed to send message:", error);
    }
}

function broadcastToWizards(streamId: string, message: OutgoingMessage): void {
    const wizards = wizardConnections.get(streamId);
    if (!wizards) return;

    const msgStr = JSON.stringify(message);
    wizards.forEach(ws => {
        try {
            ws.send(msgStr);
        } catch (error) {
            console.error("Failed to broadcast to wizard:", error);
        }
    });
}

function sendToDevice(streamId: string, message: OutgoingMessage): boolean {
    const deviceWs = deviceConnections.get(streamId);
    if (!deviceWs) {
        console.warn(`No device connected for stream: ${streamId}`);
        return false;
    }

    try {
        deviceWs.send(JSON.stringify(message));
        return true;
    } catch (error) {
        console.error("Failed to send to device:", error);
        return false;
    }
}

// =============================================================================
// STREAM SESSION MANAGEMENT
// =============================================================================

function getOrCreateSession(streamId: string): StreamSession {
    const session = sessions.getOrCreate(streamId);
    session.device = deviceConnections.get(streamId) ?? null;
    session.wizards = wizardConnections.get(streamId) ?? new Set();
    return session;
}

/** Diagnostics may report journal shape, never its contents. */
function safeJournal(j: any) {
    if (!j || typeof j !== 'object' || j.available !== true) return null;
    const counts = ['records','uncertain','unfinalized','pendingSync'] as const;
    if (!counts.every(k => Number.isSafeInteger(j[k]) && j[k] >= 0 && j[k] <= 100000)) return null;
    if (typeof j.owned !== 'boolean' || typeof j.captureState !== 'string' || !/^[A-Z_]{1,20}$/.test(j.captureState)) return null;
    return { available: true, records: j.records, owned: j.owned, uncertain: j.uncertain,
        unfinalized: j.unfinalized, pendingSync: j.pendingSync, captureState: j.captureState };
}

function writeLogEntry(session: StreamSession, entry: LogEntry): Promise<void> {
    return appendSessionLog(session, entry).catch(error => console.error('Session log write failed:', error));
}

function sendSnapshot(ws: any, streamId: string): void {
    const cached = deviceStates.get(streamId), session = streamSessions.get(streamId);
    sendMessage(ws, {
        type: 'state_snapshot', streamId, deviceConnected: deviceConnections.has(streamId),
        deviceState: cached?.state ?? null, stateReceivedAt: cached?.receivedAt ?? null,
        sensor: latestSensors.get(streamId) ?? null,
        sensorAgeMs: Date.now() - (Number(latestSensors.get(streamId)?.timestamp) || 0),
        locationSensor: latestLocations.get(streamId) ?? null,
        locationSensorAgeMs: Date.now() - (Number(latestLocations.get(streamId)?.timestamp) || 0),
        cameraStatus: cameraStatuses.get(streamId)?.data ?? null,
        cameraStatusAgeMs: cameraStatuses.has(streamId) ? Date.now() - cameraStatuses.get(streamId)!.receivedAt : null,
        session: session ? { sessionId: session.sessionId, streamStartTime: session.streamStartTime } : null,
        timestamp: Date.now(),
    });
}

/**
 * Compute video_ms for a given device timestamp.
 * Returns null if stream hasn't started or timestamp is missing.
 */
function computeVideoMs(session: StreamSession, deviceTimestamp: number | undefined): number | null {
    if (session.streamStartTime === null || deviceTimestamp === undefined) return null;
    return deviceTimestamp - session.streamStartTime;
}

// =============================================================================
// HEARTBEAT
// =============================================================================

function startHeartbeatChecker(): void {
    setInterval(() => {
        const now = Date.now();

        connections.forEach((connInfo, ws) => {
            const lastBeat = lastHeartbeat.get(ws) || connInfo.connectedAt.getTime();
            const elapsed = now - lastBeat;

            if (elapsed > config.heartbeatTimeoutMs) {
                console.log(`Heartbeat timeout: ${connInfo.type} (ID: ${connInfo.connectionId})`);
                try {
                    ws.close(1000, 'Heartbeat timeout');
                } catch (e) {
                    // Already closed
                }
                return;
            }
            // Server-driven heartbeat: a quiet but healthy client (a device with nothing to report)
            // must not be dropped. Clients answer with pong; client-initiated pings still count.
            sendMessage(ws, { type: 'ping', timestamp: now });
        });
    }, config.heartbeatIntervalMs);
}

// =============================================================================
// MESSAGE HANDLERS
// =============================================================================

async function handleDeviceMessage(ws: any, connInfo: ConnectionInfo, data: any): Promise<void> {
    const { streamId } = connInfo;
    if (deviceConnections.get(streamId) !== ws) return; // Ignore replaced connections.

    // Heartbeat
    if (data.type === 'pong') {
        lastHeartbeat.set(ws, Date.now());
        return;
    }

    if (data.type === 'camera_status' && sharedSecret && validCameraStatus(data)) {
        cameraStatuses.set(streamId, { data, receivedAt: Date.now() });
        const session = streamSessions.get(streamId);
        if (session) void writeLogEntry(session, { type: 'camera_status', server_timestamp: Date.now(), data });
        broadcastToWizards(streamId, data);
        return;
    }
    if (data.type === 'recording_manifest' && sharedSecret && validRecording(data.record) && data.record.streamId === streamId) {
        try { await masterArchive.note(data.record); }
        catch { sendMessage(ws, { type: 'error', message: 'Recording metadata persistence failed; phone journal retained', timestamp: Date.now() }); }
        return;
    }

    if (sharedSecret && (data.type === 'diagnostics' || data.type === 'management_result')) {
        const validAction = validCommandAction(data.action);
        let safe: any;
        if (data.type === 'management_result' && validAction && ['accepted','completed','refused','failed'].includes(data.status) && typeof data.code === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(data.code)) {
            safe = { type: data.type, action: data.action, status: data.status, code: data.code };
        } else if (data.type === 'diagnostics' && data.diagnostics && typeof data.diagnostics === 'object') {
            const d = data.diagnostics;
            if (Number.isSafeInteger(d.versionCode) && typeof d.deviceOwner === 'boolean' && ['cameraPhase','mediaPhase','sessionPhase'].every(k => typeof d[k] === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(d[k])) && Array.isArray(d.events) && d.events.length <= 256 && d.events.every((e: any) => Number.isSafeInteger(e.at) && typeof e.event === 'string' && /^[A-Za-z0-9_.:-]{1,120}$/.test(e.event)))
                safe = { type: data.type, diagnostics: { versionCode:d.versionCode, deviceOwner:d.deviceOwner, cameraPhase:d.cameraPhase, mediaPhase:d.mediaPhase, sessionPhase:d.sessionPhase,
                    ...(['present','absent','multiple','unknown'].includes(d.cameraUsb) ? {cameraUsb:d.cameraUsb} : {}),
                    ...(typeof d.cameraAutoConnect === 'boolean' ? {cameraAutoConnect:d.cameraAutoConnect} : {}),
                    ...(['phone','bluetooth','wired','unknown'].includes(d.micRoute) ? {micRoute:d.micRoute} : {}),
                    ...(['auto','phone','bluetooth'].includes(d.configuredAudioRoute) ? {configuredAudioRoute:d.configuredAudioRoute} : {}),
                    ...(typeof d.configurationBoundaryHeld === 'boolean' ? {configurationBoundaryHeld:d.configurationBoundaryHeld} : {}),
                    // Which protection the system removed, in the operator's words. Dropped once by this
                    // very projection; six discontinuities were recorded with no way to read their cause.
                    ...(safeProtections(d.protections) ? {protections:safeProtections(d.protections)} : {}),
                    ...(normalizeCameraUp(d.cameraUp) ? {cameraUp:normalizeCameraUp(d.cameraUp)} : {}),
                    ...(safeFrameShape(d.frameShape) ? {frameShape:safeFrameShape(d.frameShape)} : {}),
                    ...(typeof d.diagnosticStorageError === 'string' && /^[A-Za-z0-9_]{1,100}$/.test(d.diagnosticStorageError) ? {diagnosticStorageError:d.diagnosticStorageError} : {}),
                    // Bounded, identifier-free: counts and phases only, never paths or ids.
                    ...(safeJournal(d.journal) ? {journal:safeJournal(d.journal)} : {}),
                    ...Object.fromEntries((['cameraError','mediaError','sessionError'] as const)
                        .filter(k => typeof d[k] === 'string' && d[k].length <= 200)
                        .map(k => [k, String(d[k]).replace(/[\u0000-\u001f]/g, ' ').slice(0, 200)])),
                    events:d.events.map((e:any)=>({at:e.at,event:e.event})) } };
        }
        if (!safe) { sendMessage(ws,{type:'error',message:'Invalid management event',timestamp:Date.now()}); return; }
        const session = streamSessions.get(streamId);
        if (session) await writeLogEntry(session,{type:'device_management',server_timestamp:Date.now(),data:safe});
        broadcastToWizards(streamId,safe); return;
    }

    // Device state updates
    if (data.type === 'device_state' && validateDeviceState(data)) {
        deviceStates.set(streamId, { state: { ...data }, receivedAt: Date.now() });
        const streamEvent = data.stream;
        const isSessionActive = ['starting','active','ending','error'].includes(data.session ?? '') || !!data.masterRecordingId;

        // SD session identity survives publication retries. A new master, not a new encoder,
        // starts a new log. Log failed media startup too, including before a master is owned.
        let session = streamSessions.get(streamId);
        if (session?.masterRecordingId && data.masterRecordingId && data.masterRecordingId !== session.masterRecordingId) {
            sessions.end(session, 'new_master');
            session = undefined;
        }
        if (!session && isSessionActive) session = getOrCreateSession(streamId);
        if (session && data.masterRecordingId) session.masterRecordingId = data.masterRecordingId;

        if (session) {
            // Capture stream start time for video_ms calculation
            if (data.streamStartTime && !session.streamStartTime) {
                session.streamStartTime = data.streamStartTime;
                console.log(`Stream started at: ${data.streamStartTime}`);
            }

            // Preserve the sync point while late segments finalize.

            // Log stream lifecycle transitions
            const lifecycleEntry: LogEntry = {
                type: 'stream_lifecycle',
                server_timestamp: Date.now(),
                event: streamEvent,
                session_phase: data.session,
                camera_state: data.camera,
                ...(data.masterRecordingId ? { master_recording_id: data.masterRecordingId } : {}),
                ...(data.cameraTimestampMs !== undefined ? { camera_timestamp_native: data.cameraTimestampMs } : {}),
            };

            // Add device-origin fields when available
            if (data.timestamp) {
                (lifecycleEntry as any).timestamp = data.timestamp;
                (lifecycleEntry as any).video_ms = computeVideoMs(session, data.timestamp);
            }

            // On stream going live, record the critical sync point
            if (data.stream === 'live' && data.streamStartTime) {
                lifecycleEntry.stream_start_time = data.streamStartTime;
                // This is an anchor, not a clock-offset measurement. Server-now minus the
                // first-frame phone time includes elapsed publication time and is NOT skew.
            }

            if (data.error) {
                lifecycleEntry.error_message = data.error;
            }

            const calibrationReport = { video_track_id: data.videoTrackId ?? null,
                stream_start_time: data.streamStartTime ?? null, calibration: normalizePreviewCalibration(data.calibration) };
            const calibrationKey = JSON.stringify(calibrationReport);
            if (session.previewCalibrationKey !== calibrationKey) {
                session.previewCalibrationKey = calibrationKey; // reserve before yielding to another WS event
                await appendSessionLog(session, { type: 'preview_calibration', server_timestamp: Date.now(), ...calibrationReport }).catch(error => {
                    if (session!.previewCalibrationKey === calibrationKey) delete session!.previewCalibrationKey;
                    console.error('Preview calibration log write failed:', error);
                });
            }
            // Camera-level heartbeats are not lifecycle transitions (nor thousands of timeline events).
            const lifecycleKey = JSON.stringify([data.camera,data.stream,data.session,data.masterRecordingId,data.streamStartTime,data.videoTrackId,data.error]);
            if (session.lifecycleKey !== lifecycleKey) {
                session.lifecycleKey = lifecycleKey;
                await appendSessionLog(session, lifecycleEntry).catch(error => {
                    if (session!.lifecycleKey === lifecycleKey) delete session!.lifecycleKey;
                    console.error('Session log write failed:', error);
                });
            }
            const upReport = { video_track_id: data.videoTrackId ?? null, stream_start_time: data.streamStartTime ?? null,
                camera_up: ['live','starting'].includes(data.stream) && data.camera === 'connected' ? normalizeCameraUp(data.cameraUp) : null };
            const upKey = JSON.stringify(upReport);
            if (session.cameraUpKey !== upKey) {
                session.cameraUpKey = upKey;
                await appendSessionLog(session, { type: 'camera_up', server_timestamp: Date.now(), ...upReport }).catch(error => {
                    if (session!.cameraUpKey === upKey) delete session!.cameraUpKey;
                    console.error('Camera up log write failed:', error);
                });
            }
            await sessionPurpose.attach(streamId, session.sessionId).catch(() => {});
            // A demo session with no SD recording: say so in its log, once, so it is never taken for one with masters.
            if (data.liveOnly === true && !liveOnlyLogged.has(session.sessionId)) {
                liveOnlyLogged.add(session.sessionId);
                await appendSessionLog(session, { type: 'session_mode', server_timestamp: Date.now(), mode: 'live_only', sd_recording: false })
                    .catch(error => { liveOnlyLogged.delete(session!.sessionId); console.error('Session mode log write failed:', error); });
            }
            if (capture) await capture.bind(streamId, { sessionId: session.sessionId, previewProjection: reportedProjection(data),
                ...(data.masterRecordingId ? { masterRecordingId: data.masterRecordingId } : {}),
                ...(data.streamStartTime ? { streamStartTime: data.streamStartTime } : {}) }).catch(previewFailure);

            // Publishing errors/control loss do not stop SD or finalize preview ownership.
            // Android session=idle is explicit owned finalization.
            if (data.stream === 'idle' && data.session === 'idle') {
                if (capture) await capture.stop(streamId).catch(previewFailure);
                sessions.end(session, 'device_idle');
            }
        }

        // Always broadcast to wizards (live dashboard needs state regardless)
        broadcastToWizards(streamId, {
            ...data,
            server_timestamp: Date.now()
        } as DeviceState);

        console.log(`Device state: camera=${data.camera}, stream=${data.stream}`);
        return;
    }

    // Sensor data
    if (data.type === 'sensor_update' && data.data) {
        const sensorData: SensorData = data.data;
        if (!validateSensorData(sensorData)) {
            console.warn('Invalid sensor data');
            return;
        }

        const session = streamSessions.get(streamId);
        const videoMs = session ? computeVideoMs(session, sensorData.timestamp) : null;

        // Only log to JSONL if a session exists (stream has been started)
        if (session) {
            const sensorEntry: LogEntry = {
                type: 'sensor',
                server_timestamp: Date.now(),
                timestamp: sensorData.timestamp,
                video_ms: videoMs,
                data: sensorData,
            };
            writeLogEntry(session, sensorEntry);
        }

        const update: SensorUpdateMessage = {
            type: 'sensor_update',
            video_ms: videoMs,
            data: sensorData,
            timestamp: Date.now()
        };
        if (sensorData.location) latestLocations.set(streamId, update);
        if (sensorData.imu) latestSensors.set(streamId, update);
        broadcastToWizards(streamId, update);

        return;
    }

    // Speech events from device TTS
    if (validateSpeechEvent(data)) {
        const session = streamSessions.get(streamId);
        const videoMs = session ? computeVideoMs(session, data.timestamp) : null;

        console.log(`Speech ${data.event}: "${data.text}" (video_ms: ${videoMs})`);

        // Only log to JSONL if a session exists (stream has been started)
        if (session) {
            const speechEntry: LogEntry = {
                type: 'speech_event',
                server_timestamp: Date.now(),
                timestamp: data.timestamp,
                video_ms: videoMs,
                event: data.event,
                text: data.text,
            };
            writeLogEntry(session, speechEntry);
        }

        // Broadcast to wizards so dashboard can show feedback
        broadcastToWizards(streamId, {
            type: 'speech_event',
            event: data.event,
            text: data.text,
            video_ms: videoMs,
            timestamp: Date.now(),
        });

        return;
    }

    sendMessage(ws, { type: 'error', message: 'Invalid device message', timestamp: Date.now() });
}

// Analysis (docs/frame-stamp.md §3): per-connection rate limit, at most one error reply per second.
const analysisLimits = new WeakMap<any, { allow: () => boolean; dropped: number; lastErrorAt: number }>();
/** A console falling behind loses analysis frames, not its control connection (backpressure closes it). */
const ANALYSIS_RELAY_BACKLOG = 256 * 1024;
function handleAnalysis(ws: any, connInfo: ConnectionInfo, data: any, bytes: number): void {
    let limit = analysisLimits.get(ws);
    if (!limit) analysisLimits.set(ws, limit = { allow: rateLimiter(ANALYSIS_LIMITS.perSecond), dropped: 0, lastErrorAt: 0 });
    const complain = (message: string) => {
        const now = Date.now();
        if (now - limit!.lastErrorAt < 1000) return;
        limit!.lastErrorAt = now;
        sendMessage(ws, { type: 'error', message, timestamp: now });
    };
    if (!limit.allow()) {
        limit.dropped++;
        complain(`Analysis rate limit: ${ANALYSIS_LIMITS.perSecond} messages/s per connection; ${limit.dropped} dropped`);
        return;
    }
    const result = validateAnalysis(data, bytes);
    if (!result.ok) { complain(`Invalid analysis: ${result.error}`); return; }
    const serverTimestamp = Date.now(), relay = JSON.stringify({ ...result.message, server_timestamp: serverTimestamp });
    for (const other of wizardConnections.get(connInfo.streamId) ?? []) {
        if (other === ws) continue;
        try { if ((other.getBufferedAmount?.() ?? 0) <= ANALYSIS_RELAY_BACKLOG) other.send(relay); }
        catch (error) { console.error('Failed to relay analysis:', error); }
    }
    const session = streamSessions.get(connInfo.streamId);
    if (session) void appendAnalysisLog(session, { ...result.message, type: 'analysis', server_timestamp: serverTimestamp,
        data: result.message.data ?? null } as LogEntry & { source: string }).catch(error => console.error('Analysis log write failed:', error));
}

function handleWizardMessage(ws: any, connInfo: ConnectionInfo, data: any, bytes = 0): void {
    const { streamId } = connInfo;

    // Ping
    if (data.type === 'ping') {
        sendMessage(ws, { type: 'pong', timestamp: Date.now() });
        lastHeartbeat.set(ws, Date.now());
        return;
    }
    // WizBots answer the server's heartbeat pings (wizbots/wozway.py); that is not an invalid command.
    if (data.type === 'pong') { lastHeartbeat.set(ws, Date.now()); return; }

    if (data.type === 'analysis' && sharedSecret) { handleAnalysis(ws, connInfo, data, bytes); return; }

    if (data.type === 'session_purpose' && sharedSecret && validPurpose(data.purpose)) {
        // Declare only. The label is written against a session the device reports, so a console
        // can never create a session log by asserting one exists.
        sessionPurpose.declare(streamId, data.purpose);
        sendMessage(ws, { type: 'session_purpose', purpose: data.purpose });
        return;
    }

    // Commands - forward to device
    if (validateCommand(data)) {
        console.log(`Command: ${data.action}${data.text ? ` "${data.text}"` : ''} (wizard #${connInfo.connectionId}, connected ${Math.round((Date.now() - connInfo.connectedAt.getTime()) / 1000)}s ago)`);
        lifecycle.touch();
        if (['start_stream', 'start_live_only'].includes(data.action) && lifecycle.stopping()) {
            sendMessage(ws, { type: 'error', message: 'This server is being stopped. Start it again from wozway.farlab.me, then start the session.', timestamp: Date.now() });
            return;
        }

        const command: Command = { type: 'command', action: data.action,
            ...(data.action === 'speak' ? { text: data.text } : {}),
            ...(data.action === 'set_recording_profile' ? { profile: data.profile } : {}),
            ...(data.action === 'set_live_resolution' ? { resolution: data.resolution } : {}),
            ...(['list_camera_files','list_recordings'].includes(data.action) ? { offset: data.offset ?? 0 } : {}),
            ...(data.action === 'set_volume' ? { percent: data.percent } : {}),
            ...(data.action === 'update_app' ? { releaseId: data.releaseId } : {}),
            ...(data.action === 'format_storage' ? { confirm: data.confirm } : {}) }; 
        const sent = sendToDevice(streamId, command);
        if (!sent) {
            sendMessage(ws, {
                type: 'error',
                message: 'No device connected',
                timestamp: Date.now()
            });
        }
        return;
    }

    sendMessage(ws, { type: 'error', message: 'Invalid command', timestamp: Date.now() });
}

// =============================================================================
// SERVER
// =============================================================================

await initializeRecordingsDirectory();
try { await compatibility.ready; } catch (e) { previewFailure(e); compatibility = undefined; }
if (capture) {
    try {
        await capture.ready;
        for (const [stream,binding] of Object.entries(capture.bindings())) if (!binding.stopped)
            await sessions.restore(stream,binding.sessionId,binding.streamStartTime, binding.masterRecordingId);
    } catch (e) {
        previewFailure(e);
        capture = null; // Disable optional capture, not authenticated control. Never replace its journal.
    }
}

const diagnostics = new DiagnosticsLog(config.recordingsPath, sharedSecret);
// Labels only: separating real runs from bench tests never deletes or hides either.
const sessionPurpose = new SessionPurpose(config.recordingsPath);
const stateBackup = r2Archive ? new StateBackup(r2Archive, backupRootsFromEnv(Bun.env), Bun.env.R2_ARCHIVE_STATE!) : null;
const library = new RecordingLibrary(config.recordingsPath, Bun.env.MASTER_RECORDINGS_PATH ?? join(config.recordingsPath, 'masters'), previewRoot, capture, sharedSecret, Bun.env.WIZARD_PUBLIC_ORIGIN, compatibility, r2Archive, importsFromEnv(Bun.env), sessionPurpose, stateBackup);
// Durable multipart progress survives restart; active previews are never touched.
// One mirror at a time: the timer and a stop request share this chain.
let mirrorChain: Promise<void> = Promise.resolve();
const mirrorNow = () => mirrorChain = mirrorChain.catch(() => {}).then(async () => {
    if (!r2Archive || !capture) return;
    const previews = capture.list();
    await mirrorPreviews(r2Archive, previewRoot, previews);
    // Local previews become a cache only after a verified archive copy and the retention window.
    const retentionMs = Math.max(0, Number(Bun.env.PREVIEW_LOCAL_RETENTION_HOURS ?? 24)) * 3600_000;
    const removed = await pruneLocalPreviews(r2Archive, previewRoot, previews,
        { retentionMs, busy: id => ['queued', 'running'].includes(compatibility?.status(id)?.status ?? '') });
    if (removed.length) console.log(`Local preview cache released for ${removed.length} archived preview(s)`);
});
const r2MirrorTimer = r2Archive ? setInterval(() => { mirrorNow().catch(() => console.warn('R2 preview mirror pending; local originals retained for retry')); }, 60_000) : null;
r2MirrorTimer?.unref();

// Session logs, diagnostics and records exist only on this disk unless copied off it (2026-11: a
// deleted droplet took every session log with it). Recordings themselves are archived above.
if (!stateBackup) console.warn('R2 archive not configured: session logs, records and recordings are NOT copied off this server');
let backupProblem = '';
const runBackup = async () => {
    if (!stateBackup) return;
    try {
        const { failures } = await stateBackup.run();
        const problem = failures.map(f => `${f.file}: ${f.error}`).join('; ').slice(0, 600);
        if (problem && problem !== backupProblem) console.warn(`R2 backup incomplete; local files kept and retried: ${problem}`);
        if (!problem && backupProblem) console.log('R2 backup caught up');
        backupProblem = problem;
    } catch (error) { console.warn('R2 backup pass failed; retrying next interval:', error); }
};
void runBackup();
setInterval(runBackup, 60_000).unref();

// Servers are created for sessions and deleted afterwards (by the Cloudflare front). Deletion first
// asks here whether everything is in R2; idle time drives automatic stop.
const lifecycle = new RigLifecycle({
    activeSessions: () => streamSessions.size,
    previews: () => capture?.list() ?? [],
    previewRoot,
    previewArchived: async id => !!(await r2Archive?.reference(previewKey(id))),
    mirror: () => mirrorNow(),
    backup: () => stateBackup ? stateBackup.run() : Promise.resolve(null),
    compatibilityBusy: () => compatibility?.busy ?? false,
    mastersActive: () => masterArchive.active,
});

const server = Bun.serve<WebSocketData, {}>({
    hostname: Bun.env.WIZARD_SERVER_HOST ?? '0.0.0.0',
    port: config.port,
    maxRequestBodySize: MASTER_CHUNK,

    async fetch(req, server) {
        const response = await (async () => {
        const url = new URL(req.url);

        // WebSocket upgrade
        if (req.headers.get("upgrade") === "websocket") {
            // Rig control always requires the configured key; HTTP library cookies never authorize it.
            if (!sharedSecretOk(req, sharedSecret, true)) return new Response("Unauthorized", { status: 401 });
            const streamId = url.searchParams.get("stream");
            const type = url.searchParams.get("type") as 'device' | 'wizard' | null;

            if (!validStreamId(streamId)) {
                return new Response("Invalid parameter: stream", { status: 400 });
            }

            if (type !== 'device' && type !== 'wizard') {
                return new Response("Invalid type. Must be 'device' or 'wizard'", { status: 400 });
            }

            console.log(`WS upgrade: stream=${streamId}, type=${type}`);

            const wsData: WebSocketData = {
                streamId,
                type,
                connectionId: ++connectionCounter
            };

            const success = server.upgrade(req, { data: wsData });
            if (success) return undefined;

            return new Response("WebSocket upgrade failed", { status: 400 });
        }

        if (url.pathname === '/hooks/livekit') {
            if (!capture || !webhookReceiver) return Response.json({error:'Egress not configured'}, {status:503,headers:{'Cache-Control':'no-store'}});
            try { await capture.webhook(req,webhookReceiver); return new Response('OK',{headers:{'Cache-Control':'no-store'}}); }
            catch(e:any) { previewFailure(e); return Response.json({error:e instanceof HttpError ? e.message : 'Preview reconciliation failed'}, {status:e instanceof HttpError ? e.status : 503,headers:{'Cache-Control':'no-store'}}); }
        }
        if (url.pathname === '/api/rig/lifecycle' && req.method === 'GET') return Response.json(lifecycle.status());
        if (url.pathname === '/api/rig/drain' && req.method === 'POST') return Response.json(await lifecycle.drain());
        if (url.pathname === '/api/library' || url.pathname.startsWith('/api/library/')) { lifecycle.touch(); return library.handle(req); }
        if (url.pathname === '/api/diagnostics') return diagnostics.handle(req);
        if (url.pathname.startsWith('/api/device/releases/')) return deviceRelease(req,Bun.env.DEVICE_RELEASES_PATH,sharedSecret);

        // Legacy HTTP hooks/status/session/bundles require Bearer, even on loopback: a local
        // reverse proxy is not authentication. Library cookies authorize no administrative route.
        const privateRoute = url.pathname.startsWith('/api/') || url.pathname.startsWith('/hooks/') || url.pathname === '/status';
        if (privateRoute && !sharedSecretOk(req,sharedSecret)) return new Response('Unauthorized',{status:401,headers:{'Cache-Control':'no-store'}});

        // Viewer-side reception faults: bounded, identifier-free, persisted on disk. The console is the
        // only witness to what an operator saw, and a tab reload used to erase it.
        if (url.pathname === '/api/viewer-faults') {
            if (req.method === 'GET') {
                try { return Response.json({ faults: await viewerFaults.list() }); }
                catch { return Response.json({ error: 'Viewer fault journal unavailable' }, {status:503}); }
            }
            if (req.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
            return (async () => {
                const body = await req.json().catch(() => null) as any;
                const fault = typeof body?.fault === 'string' ? body.fault.slice(0, 200) : null;
                if (!fault) return new Response('Bad Request', { status: 400 });
                try { const stored = await viewerFaults.append({
                    at: Date.now(), fault,
                    // 'script' is the console failing at its own job; 'reception' is the stream.
                    kind: body?.kind === 'script' ? 'script' : 'reception',
                    detail: typeof body?.detail === 'string' ? body.detail.slice(0, 120) : '',
                    stream: typeof body?.stream === 'string' ? body.stream.slice(0, 64) : '',
                });
                return Response.json({ stored });
                } catch { return Response.json({ error: 'Viewer fault persistence failed' }, {status:503}); }
            })();
        }

        if (url.pathname.startsWith('/api/masters/')) {
            // Whole-file verification can exceed the ordinary HTTP idle timeout for large masters.
            // Authentication/body limits are enforced by the archive; clients bound this to 30 min.
            if (req.method === 'POST' && url.pathname.endsWith('/complete')) server.timeout(req, 0);
            return masterArchive.handle(req, sharedSecret);
        }

        // =====================================================================
        // EXISTING HTTP ENDPOINTS
        // =====================================================================

        // =====================================================================
        // LIVEKIT CREDENTIALS
        // =====================================================================
        // The phone (publisher) and dashboards (viewer + push-to-talk mic) fetch short-lived
        // room tokens here; the API secret never leaves this server. A shared secret
        // (WIZARD_SHARED_SECRET) is mandatory for media credentials; it is a minimal
        // rig boundary, not an accounts/roles system. Control upgrades use the same key.
        if (url.pathname === "/api/publish-credentials" || url.pathname === "/api/viewer-credentials") {
            if (req.method !== 'GET') return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET' } });
            if (!liveKit || !sharedSecret) return Response.json({ error: "LiveKit and shared secret must be configured" }, { status: 503 });
            if (!sharedSecretOk(req, sharedSecret)) return Response.json({ error: "Unauthorized" }, { status: 401 });
            const stream = url.searchParams.get("stream");
            if (!validStreamId(stream)) return Response.json({ error: "Invalid stream" }, { status: 400 });
            const publisher = url.pathname === "/api/publish-credentials";
            const identity = publisher ? "phone" : `wizard-${crypto.randomUUID()}`;
            const token = await mintToken(liveKit, { identity, room: stream, publish: publisher ? ["camera", "microphone"] : ["microphone"] });
            return Response.json({ url: liveKit.url, token, room: stream, identity }, { headers: { 'Cache-Control': 'no-store' } });
        }

        // Health check
        if (url.pathname === "/health") {
            return Response.json({
                status: "ok",
                timestamp: Date.now()
            });
        }

        // Status
        if (url.pathname === "/status") {
            const status: any = { connections: [], sessions: [], backup: stateBackup?.status() ?? { configured: false } };

            connections.forEach((info) => {
                status.connections.push({
                    id: info.connectionId,
                    type: info.type,
                    streamId: info.streamId,
                    connectedAt: info.connectedAt.toISOString()
                });
            });

            streamSessions.forEach((session) => {
                status.sessions.push({
                    streamId: session.streamId,
                    sessionId: session.sessionId,
                    hasDevice: !!session.device,
                    wizardCount: session.wizards.size,
                    streamStartTime: session.streamStartTime,
                    startTime: session.startTime.toISOString(),
                    logFilePath: session.logFilePath,
                });
            });

            return Response.json(status);
        }

        return new Response("Not Found", { status: 404 });
        })();
        if (response) { response.headers.set('Cache-Control','no-store'); response.headers.set('X-Content-Type-Options','nosniff'); }
        return response;
    },

    websocket: {
        maxPayloadLength: 64 * 1024,
        backpressureLimit: 1024 * 1024,
        closeOnBackpressureLimit: true,
        open(ws) {
            const { streamId, type, connectionId } = ws.data as WebSocketData;

            const connInfo: ConnectionInfo = {
                streamId,
                type,
                connectionId,
                connectedAt: new Date()
            };

            connections.set(ws, connInfo);
            lastHeartbeat.set(ws, Date.now());

            console.log(`Connected: ${type} #${connectionId} (${streamId})`);

            // Don't create a session on device connect — wait for stream to start
            let session = streamSessions.get(streamId);

            if (type === 'device') {
                // Replace existing device
                const existingDevice = deviceConnections.get(streamId);
                if (existingDevice) {
                    console.log(`Replacing existing device for ${streamId}`);
                    try { existingDevice.close(1000, 'Replaced'); } catch (e) { }
                }

                deviceConnections.set(streamId, ws);
                deviceStates.delete(streamId);
                latestSensors.delete(streamId); latestLocations.delete(streamId);
                cameraStatuses.delete(streamId);
                if (session) session.device = ws;

                // Log device connection (only if session already exists)
                if (session) {
                    writeLogEntry(session, {
                        type: 'device_event',
                        server_timestamp: Date.now(),
                        event: 'connected',
                        connection_id: connectionId,
                    });
                }

                // The phone archives its own session logs and SD originals directly to R2.
                const archiveConfig = archiveConfigMessage(Bun.env);
                if (archiveConfig) sendMessage(ws, archiveConfig as any);

                // Notify wizards
                broadcastToWizards(streamId, {
                    type: 'device_connected',
                    streamId,
                    timestamp: Date.now()
                });

            } else if (type === 'wizard') {
                if (!wizardConnections.has(streamId)) {
                    wizardConnections.set(streamId, new Set());
                }
                wizardConnections.get(streamId)!.add(ws);
                if (session) session.wizards.add(ws);

                // Send current device status
                sendMessage(ws, {
                    type: deviceConnections.has(streamId) ? 'device_connected' : 'device_disconnected',
                    streamId,
                    timestamp: Date.now()
                });
                sendSnapshot(ws, streamId);
            }

            // Welcome message
            sendMessage(ws, {
                type: 'connection_established',
                connectionId,
                streamId,
                connectionType: type,
                message: `Connected as ${type}`,
                timestamp: Date.now()
            });

            console.log(`Total connections: ${connections.size}`);
        },

        async message(ws, message) {
            const connInfo = connections.get(ws);
            if (!connInfo) return;

            connInfo.lastMessageAt = new Date();
            lastHeartbeat.set(ws, Date.now());

            let data: any;
            try {
                data = JSON.parse(message.toString());
            } catch {
                sendMessage(ws, { type: 'error', message: 'Invalid JSON', timestamp: Date.now() });
                return;
            }

            if (typeof data !== 'object' || data === null || Array.isArray(data)) {
                sendMessage(ws, { type: 'error', message: 'Message must be an object', timestamp: Date.now() });
                return;
            }

            if (connInfo.type === 'device') {
                await handleDeviceMessage(ws, connInfo, data);
            } else {
                handleWizardMessage(ws, connInfo, data, typeof message === 'string' ? Buffer.byteLength(message) : message.byteLength);
            }
        },

        close(ws) {
            const connInfo = connections.get(ws);
            if (!connInfo) return;

            const { streamId, type, connectionId } = connInfo;
            console.log(`Disconnected: ${type} #${connectionId} (${streamId})`);

            if (type === 'device') {
                if (deviceConnections.get(streamId) === ws) {
                    deviceConnections.delete(streamId);

                    // Log device disconnection
                    const session = streamSessions.get(streamId);
                    if (session) {
                        session.device = null;
                        writeLogEntry(session, {
                            type: 'device_event',
                            server_timestamp: Date.now(),
                            event: 'disconnected',
                            connection_id: connectionId,
                        });
                    }

                    broadcastToWizards(streamId, {
                        type: 'device_disconnected',
                        streamId,
                        timestamp: Date.now()
                    });

                    // Control loss is not media completion. Keep the session/sync point
                    // until an explicit stop or a new streamStartTime is observed.
                    deviceStates.delete(streamId);
                    latestSensors.delete(streamId); latestLocations.delete(streamId);
                    cameraStatuses.delete(streamId);
                }

            } else if (type === 'wizard') {
                const wizards = wizardConnections.get(streamId);
                if (wizards) {
                    wizards.delete(ws);
                    if (wizards.size === 0) wizardConnections.delete(streamId);
                }

                const session = streamSessions.get(streamId);
                if (session) session.wizards.delete(ws);
            }

            connections.delete(ws);
            lastHeartbeat.delete(ws);

            console.log(`Remaining connections: ${connections.size}`);
        }
    }
});

// =============================================================================
// STARTUP
// =============================================================================

startHeartbeatChecker();
if (capture) {
    const reconcile = () => void capture.reconcile().catch(previewFailure);
    reconcile(); setInterval(reconcile, 15_000).unref();
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, async () => {
    const compatibilityStop = compatibility?.shutdown(); // stops only our derivative child; never Egress/SD
    // Bounded: a socket the server closed for heartbeat timeout was observed to make
    // server.stop(true) never resolve. Logs are flushed regardless, then exit.
    await Promise.race([server.stop(true), Bun.sleep(2000)]);
    await Promise.race([compatibilityStop, Bun.sleep(3000)]);
    await Promise.race([capture?.flush(), Bun.sleep(2000)]);
    await Promise.race([viewerFaults.flush(), Bun.sleep(2000)]);
    await Promise.race([sessions.flush(), Bun.sleep(3000)]);
    await Promise.race([masterArchive.flush(), Bun.sleep(2000)]);
    await Promise.race([runBackup(), Bun.sleep(10_000)]); // last log lines, e.g. session_end
    process.exit(0);
});

console.log(`
════════════════════════════════════════
  Wizard Server
════════════════════════════════════════
  Port: ${server.port}
  
  WebSocket: ws://localhost:${server.port}/?stream=STREAM_ID&type=TYPE
  Health:    http://localhost:${server.port}/health
  Status:    http://localhost:${server.port}/status
  
  Types: device | wizard
════════════════════════════════════════
`);
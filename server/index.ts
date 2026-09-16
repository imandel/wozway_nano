import { liveKitFromEnv, mintToken } from './livekit';
import { WebhookReceiver } from 'livekit-server-sdk';
import { PreviewCapture, sdkEgress } from './egress';
import { RecordingLibrary } from './library';
import { CompatibilityCopies } from './compatibility';
import { LegacyLibrary } from './legacy-library';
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
    Command,
    LogEntry,
    SpeechEvent,
} from './types';
import { mkdir, exists, readdir, readFile } from 'fs/promises';
import { Sessions, appendSessionLog } from './sessions';
import { validateCommand, validateDeviceState, validateSensorData, validateSpeechEvent, validateSegmentHook, validateStreamHook, validStreamId } from './validation';
import { createBundleResponse } from './bundle';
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
const deviceStates = new Map<string, { state: DeviceState; receivedAt: number }>();
const latestSensors = new Map<string, OutgoingMessage>();
const cameraStatuses = new Map<string, { data: any; receivedAt: number }>();
const masterArchive = new MasterArchive(Bun.env.MASTER_RECORDINGS_PATH ?? join(config.recordingsPath, 'masters'));
let connectionCounter = 0;

// Track devices and wizards per stream
const deviceConnections = new Map<string, any>(); // streamId -> device ws
const wizardConnections = new Map<string, Set<any>>(); // streamId -> set of wizard ws

const liveKit = liveKitFromEnv(Bun.env);
const sharedSecret = Bun.env.WIZARD_SHARED_SECRET || null;
const previewRoot = Bun.env.PREVIEW_RECORDINGS_PATH ?? join(config.recordingsPath, 'previews');
const capture = liveKit && sharedSecret && Bun.env.LIVEKIT_EGRESS_ENABLED === '1'
    ? new PreviewCapture(previewRoot, Bun.env.EGRESS_OUTPUT_PATH ?? resolve(previewRoot), sdkEgress(liveKit, Bun.env.LIVEKIT_API_URL), async p => {
        broadcastToWizards(p.streamId, { type: 'preview_capture', preview: p, timestamp: Date.now() });
        if (p.sessionId) await sessions.notePreview(p.streamId,p.sessionId, { type: 'preview_capture', server_timestamp: Date.now(),
            preview_id: p.id, status: p.status, error: p.error, egress_id: p.egressId, master_recording_id:p.masterRecordingId,
            stream_start_time:p.streamStartTime, egress_started_at_ns:p.startedAt, egress_ended_at_ns:p.endedAt });
    }) : null;
const webhookReceiver = liveKit ? new WebhookReceiver(liveKit.apiKey, liveKit.apiSecret) : null;
const compatibility = new CompatibilityCopies(previewRoot,{ffmpeg:Bun.env.FFMPEG_PATH,ffprobe:Bun.env.FFPROBE_PATH});
const library = new RecordingLibrary(config.recordingsPath, Bun.env.MASTER_RECORDINGS_PATH ?? join(config.recordingsPath, 'masters'), previewRoot, capture, sharedSecret, Bun.env.WIZARD_PUBLIC_ORIGIN, compatibility);
const legacyLibrary = new LegacyLibrary(config.recordingsPath,library.auth,listSessions,getSessionData,findSessionFiles);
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

function writeLogEntry(session: StreamSession, entry: LogEntry): Promise<void> {
    return appendSessionLog(session, entry).catch(error => console.error('Session log write failed:', error));
}

function sendSnapshot(ws: any, streamId: string): void {
    const cached = deviceStates.get(streamId), session = streamSessions.get(streamId);
    sendMessage(ws, {
        type: 'state_snapshot', streamId, deviceConnected: deviceConnections.has(streamId),
        deviceState: cached?.state ?? null, stateReceivedAt: cached?.receivedAt ?? null,
        sensor: latestSensors.get(streamId) ?? null,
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
        broadcastToWizards(streamId, data);
        return;
    }
    if (data.type === 'recording_manifest' && sharedSecret && validRecording(data.record) && data.record.streamId === streamId) {
        try { await masterArchive.note(data.record); }
        catch { sendMessage(ws, { type: 'error', message: 'Recording metadata persistence failed; phone journal retained', timestamp: Date.now() }); }
        return;
    }

    if (sharedSecret && (data.type === 'diagnostics' || data.type === 'management_result')) {
        const actions = ['reboot_phone','collect_diagnostics','update_app','set_volume'];
        let safe: any;
        if (data.type === 'management_result' && actions.includes(data.action) && ['accepted','completed','refused','failed'].includes(data.status) && typeof data.code === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(data.code)) {
            safe = { type: data.type, action: data.action, status: data.status, code: data.code };
        } else if (data.type === 'diagnostics' && data.diagnostics && typeof data.diagnostics === 'object') {
            const d = data.diagnostics;
            if (Number.isSafeInteger(d.versionCode) && typeof d.deviceOwner === 'boolean' && ['cameraPhase','mediaPhase','sessionPhase'].every(k => typeof d[k] === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(d[k])) && Array.isArray(d.events) && d.events.length <= 256 && d.events.every((e: any) => Number.isSafeInteger(e.at) && typeof e.event === 'string' && /^[A-Za-z0-9_.:-]{1,120}$/.test(e.event)))
                safe = { type: data.type, diagnostics: { versionCode:d.versionCode, deviceOwner:d.deviceOwner, cameraPhase:d.cameraPhase, mediaPhase:d.mediaPhase, sessionPhase:d.sessionPhase,
                    ...(['phone','bluetooth','wired','unknown'].includes(d.micRoute) ? {micRoute:d.micRoute} : {}),
                    ...(['auto','phone','bluetooth'].includes(d.configuredAudioRoute) ? {configuredAudioRoute:d.configuredAudioRoute} : {}),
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
        const isStreamActive = streamEvent === 'starting' || streamEvent === 'live' || streamEvent === 'stopping';

        // Only create a session when the stream starts — JSONL files correspond to video sessions
        let session = streamSessions.get(streamId);
        if (session && isStreamActive && session.streamStartTime !== null &&
            ((data.stream === 'starting' && !data.streamStartTime) || (data.streamStartTime && data.streamStartTime !== session.streamStartTime))) {
            sessions.end(session, 'new_stream_start');
            session = undefined;
        }
        if (!session && isStreamActive) {
            session = getOrCreateSession(streamId);
        }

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

            if (data.stream === 'error' && data.error) {
                lifecycleEntry.error_message = data.error;
            }

            await writeLogEntry(session, lifecycleEntry);
            if (capture) await capture.bind(streamId, { sessionId: session.sessionId,
                ...(data.masterRecordingId ? { masterRecordingId: data.masterRecordingId } : {}),
                ...(session.streamStartTime ? { streamStartTime: session.streamStartTime } : {}) }).catch(previewFailure);

            // Publishing errors/control loss do not stop SD or finalize preview ownership.
            // Android session=idle is explicit owned finalization; legacy idle retains its semantics.
            if (data.stream === 'idle' && (data.session === undefined || data.session === 'idle')) {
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

        const update: OutgoingMessage = {
            type: 'sensor_update',
            video_ms: videoMs,
            data: sensorData,
            timestamp: Date.now()
        };
        latestSensors.set(streamId, update);
        broadcastToWizards(streamId, update);

        if (sensorData.location) {
            console.log(`GPS: ${sensorData.location.lat.toFixed(6)}, ${sensorData.location.lng.toFixed(6)}`);
        }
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

function handleWizardMessage(ws: any, connInfo: ConnectionInfo, data: any): void {
    const { streamId } = connInfo;

    // Ping
    if (data.type === 'ping') {
        sendMessage(ws, { type: 'pong', timestamp: Date.now() });
        lastHeartbeat.set(ws, Date.now());
        return;
    }

    // Commands - forward to device
    if (validateCommand(data)) {
        console.log(`Command: ${data.action}${data.text ? ` "${data.text}"` : ''}`);

        const command: Command = { type: 'command', action: data.action,
            ...(data.action === 'speak' ? { text: data.text } : {}),
            ...(data.action === 'set_recording_profile' ? { profile: data.profile } : {}),
            ...(['list_camera_files','list_recordings'].includes(data.action) ? { offset: data.offset ?? 0 } : {}),
            ...(data.action === 'set_volume' ? { percent: data.percent } : {}),
            ...(data.action === 'update_app' ? { releaseId: data.releaseId } : {}) }; 
        const sent = sendToDevice(streamId, command);
        if (sent && ['stop_stream','stop_service'].includes(data.action) && capture) void capture.stop(streamId).catch(previewFailure);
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
// PLAYBACK API HELPERS
// =============================================================================

const GRAVITY = 9.81;

async function findSessionFiles(): Promise<{ dir: string; file: string; path: string }[]> {
    const results: { dir: string; file: string; path: string }[] = [];

    async function scanDir(dirPath: string) {
        try {
            if (!await exists(dirPath)) return;
            const entries = await readdir(dirPath, { withFileTypes: true });
            for (const entry of entries) {
                const fullPath = join(dirPath, entry.name);
                if (entry.isDirectory()) {
                    await scanDir(fullPath);
                } else if (entry.isFile() && !entry.isSymbolicLink() && entry.name.endsWith('_events.jsonl')) {
                    results.push({ dir: dirPath, file: entry.name, path: fullPath });
                }
            }
        } catch (error) {
            console.error(`Error scanning ${dirPath}:`, error);
        }
    }

    await scanDir(config.recordingsPath);
    return results;
}

async function listSessions(): Promise<any[]> {
    const files = await findSessionFiles();
    const sessions: any[] = [];

    for (const { path: filePath } of files) {
        try {
            const content = await readFile(filePath, 'utf-8');
            const lines = content.trim().split('\n').filter(l => l.length > 0);
            if (lines.length === 0) continue;

            const header = JSON.parse(lines[0]!);
            if (header.type !== 'session_header') continue;

            // Quick stats pass
            let hasGPS = false;
            let hasSpeech = false;
            let hasVideo = false;
            let sensorCount = 0;
            let speechCount = 0;
            let videoSegmentCount = 0;
            let lastTs = header.server_timestamp;

            for (let i = 1; i < lines.length; i++) {
                try {
                    const entry = JSON.parse(lines[i]!);
                    if (entry.server_timestamp > lastTs) lastTs = entry.server_timestamp;

                    switch (entry.type) {
                        case 'sensor':
                            sensorCount++;
                            if (entry.data?.location) hasGPS = true;
                            break;
                        case 'speech_event':
                            if (entry.event === 'started') speechCount++;
                            hasSpeech = hasSpeech || entry.event === 'started';
                            break;
                        case 'video_segment':
                            videoSegmentCount++;
                            hasVideo = true;
                            break;
                    }
                } catch { /* skip malformed lines */ }
            }

            sessions.push({
                id: header.session_id,
                streamId: header.stream_id,
                createdAt: header.created_at,
                startTimestamp: header.server_timestamp,
                endTimestamp: lastTs,
                durationMs: lastTs - header.server_timestamp,
                hasVideo,
                hasGPS,
                hasSpeech,
                sensorCount,
                speechCount,
                videoSegmentCount,
                entryCount: lines.length,
            });
        } catch (error) {
            console.error(`Error parsing ${filePath}:`, error);
        }
    }

    // Sort newest first
    sessions.sort((a, b) => b.startTimestamp - a.startTimestamp);
    return sessions;
}

async function getSessionData(sessionId: string): Promise<any | null> {
    const files = await findSessionFiles();
    const match = files.find(f => f.file === `${sessionId}_events.jsonl`);
    if (!match) return null;

    const content = await readFile(match.path, 'utf-8');
    const lines = content.trim().split('\n').filter(l => l.length > 0);
    if (lines.length === 0) return null;

    const header = JSON.parse(lines[0]!);

    const gpsTrail: any[] = [];
    const imuSamples: any[] = [];
    const speechEvents: any[] = [];
    const deviceEvents: any[] = [];
    const lifecycleEvents: any[] = [];
    const videoSegments: any[] = [];
    const seenVideoEvents = new Set<string>();

    let lastTs = header.server_timestamp;

    for (let i = 1; i < lines.length; i++) {
        try {
            const entry = JSON.parse(lines[i]!);
            if (entry.server_timestamp > lastTs) lastTs = entry.server_timestamp;

            switch (entry.type) {
                case 'sensor':
                    if (entry.data?.location) {
                        gpsTrail.push({
                            ts: entry.server_timestamp,
                            lat: entry.data.location.lat,
                            lng: entry.data.location.lng,
                            speed: entry.data.location.speed ?? null,
                            bearing: entry.data.location.bearing ?? null,
                            accuracy: entry.data.location.accuracy ?? null,
                            altitude: entry.data.location.altitude ?? null,
                        });
                    }
                    if (entry.data?.imu) {
                        const [x, y, z] = entry.data.imu.accel;
                        imuSamples.push({
                            ts: entry.server_timestamp,
                            accelMag: Math.sqrt(x * x + y * y + z * z) - GRAVITY,
                        });
                    }
                    break;

                case 'speech_event':
                    speechEvents.push({
                        ts: entry.server_timestamp,
                        videoMs: entry.video_ms ?? null,
                        event: entry.event,
                        text: entry.text,
                    });
                    break;

                case 'device_event':
                    deviceEvents.push({
                        ts: entry.server_timestamp,
                        event: entry.event,
                        connectionId: entry.connection_id ?? null,
                    });
                    break;

                case 'session_end':
                    lifecycleEvents.push({ ts: entry.server_timestamp, event: 'session_end', reason: entry.reason });
                    break;

                case 'stream_lifecycle':
                    lifecycleEvents.push({
                        ts: entry.server_timestamp,
                        event: entry.event,
                        cameraState: entry.camera_state ?? null,
                        streamStartTime: entry.stream_start_time ?? null,
                        videoMs: entry.video_ms ?? null,
                    });
                    break;

                case 'video_segment': {
                    // Hooks can be delivered more than once; keep the audit entries,
                    // but do not present/export the same clip twice.
                    const key = JSON.stringify([entry.event, entry.mtx_path, resolve(entry.segment_path)]);
                    if (seenVideoEvents.has(key)) break;
                    seenVideoEvents.add(key);
                    videoSegments.push({
                        ts: entry.server_timestamp,
                        event: entry.event,
                        segmentPath: entry.segment_path,
                        mtxPath: entry.mtx_path,
                        duration: entry.duration ? parseFloat(entry.duration) : null,
                    });
                    break;
                }
            }
        } catch { /* skip malformed lines */ }
    }

    // Compute stream segments (live periods)
    const streamSegments: any[] = [];
    let currentSegment: any = null;

    for (const evt of lifecycleEvents) {
        if (evt.event === 'live' && !currentSegment) {
            currentSegment = {
                streamStartTime: evt.streamStartTime,
                startServerTs: evt.ts,
                endServerTs: null,
            };
        } else if (['idle', 'stopping', 'error', 'session_end'].includes(evt.event) && currentSegment && !currentSegment.endServerTs) {
            currentSegment.endServerTs = evt.ts;
            streamSegments.push(currentSegment);
            currentSegment = null;
        }
    }
    // Handle segment still live at session end
    if (currentSegment) {
        currentSegment.endServerTs = lastTs;
        streamSegments.push(currentSegment);
    }

    return {
        header: {
            sessionId: header.session_id,
            streamId: header.stream_id,
            createdAt: header.created_at,
        },
        startTimestamp: header.server_timestamp,
        endTimestamp: lastTs,
        streamSegments,
        lifecycleEvents,
        videoSegments,
        gpsTrail,
        imuSamples,
        speechEvents,
        deviceEvents,
    };
}

// =============================================================================
// SERVER
// =============================================================================

await initializeRecordingsDirectory();
await compatibility.ready;
if (capture) {
    await capture.ready; // corrupt/unreadable journal fails closed, never duplicates captures
    for (const [stream,binding] of Object.entries(capture.bindings())) if (!binding.stopped)
        await sessions.restore(stream,binding.sessionId,binding.streamStartTime);
}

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
        if (url.pathname === '/api/library/legacy/sessions' || url.pathname.startsWith('/api/library/legacy/sessions/')) return legacyLibrary.handle(req);
        if (url.pathname === '/api/library' || url.pathname.startsWith('/api/library/')) return library.handle(req);
        if (url.pathname.startsWith('/api/device/releases/')) return deviceRelease(req,Bun.env.DEVICE_RELEASES_PATH,sharedSecret);

        // Legacy HTTP hooks/status/session/bundles require Bearer, even on loopback: a local
        // reverse proxy is not authentication. Library cookies authorize no administrative route.
        const privateRoute = url.pathname.startsWith('/api/') || url.pathname.startsWith('/hooks/') || url.pathname === '/status';
        if (privateRoute && !sharedSecretOk(req,sharedSecret)) return new Response('Unauthorized',{status:401,headers:{'Cache-Control':'no-store'}});

        if (url.pathname.startsWith('/api/masters/')) {
            // Whole-file verification can exceed the ordinary HTTP idle timeout for large masters.
            // Authentication/body limits are enforced by the archive; clients bound this to 30 min.
            if (req.method === 'POST' && url.pathname.endsWith('/complete')) server.timeout(req, 0);
            return masterArchive.handle(req, sharedSecret);
        }

        // =====================================================================
        // HTTP HOOK ENDPOINTS (called by MediaMTX via curl)
        // =====================================================================

        // Segment hook: POST /hooks/segment
        if (url.pathname === "/hooks/segment" && req.method === "POST") {
            try {
                const payload = JSON.parse(new TextDecoder().decode(await boundedBody(req, 64 * 1024)));
                if (!validateSegmentHook(payload, config.recordingsPath)) {
                    return new Response("Missing required fields", { status: 400 });
                }
                const handled = await sessions.segment(payload);
                return new Response(handled ? "OK" : "No segment owner", { status: handled ? 200 : 409 });
            } catch (error) {
                console.error("Invalid segment hook payload:", error);
                return new Response("Segment hook failed", { status: error instanceof HttpError ? error.status : error instanceof SyntaxError ? 400 : 500 });
            }
        }

        // Stream hook: POST /hooks/stream
        if (url.pathname === "/hooks/stream" && req.method === "POST") {
            try {
                const payload = JSON.parse(new TextDecoder().decode(await boundedBody(req, 64 * 1024)));
                if (!validateStreamHook(payload)) {
                    return new Response("Missing required fields", { status: 400 });
                }
                const handled = await sessions.media(payload);
                return new Response(handled ? "OK" : "No publisher owner", { status: handled ? 200 : 409 });
            } catch (error) {
                console.error("Invalid stream hook payload:", error);
                return new Response("Stream hook failed", { status: error instanceof HttpError ? error.status : error instanceof SyntaxError ? 400 : 500 });
            }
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
            const status: any = { connections: [], sessions: [] };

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

        // =====================================================================
        // PLAYBACK API
        // =====================================================================

        // List all sessions
        if (url.pathname === "/api/sessions" && req.method === "GET") {
            try {
                const sessions = await listSessions();
                return Response.json(sessions);
            } catch (error) {
                console.error("Failed to list sessions:", error);
                return Response.json({ error: "Failed to list sessions" }, { status: 500 });
            }
        }

        // Download session bundle (zip)
        if (url.pathname.match(/^\/api\/sessions\/[^/]+\/bundle$/) && req.method === "GET") {
            const id = url.pathname.replace("/api/sessions/", "").replace("/bundle", "");
            try {
                const sessionData = await getSessionData(id);
                if (!sessionData) {
                    return new Response("Session not found", { status: 404 });
                }

                // Find the JSONL file
                const files = await findSessionFiles();
                const jsonlMatch = files.find(f => f.file === `${id}_events.jsonl`);

                // Resolve video files: prefer faststart, fall back to original
                const videoFiles: { arcName: string; diskPath: string; startMs: number; durationSec: number }[] = [];
                let videoIdx = 0;
                for (const seg of sessionData.videoSegments) {
                    if (seg.event !== 'complete' || !seg.segmentPath || !seg.duration) continue;
                    const origPath = seg.segmentPath.replace(/^\.\//, '');
                    const base = origPath.replace(/\.mp4$/, '');
                    const faststartPath = `${base}_faststart.mp4`;

                    let diskPath: string;
                    if (await exists(faststartPath)) {
                        diskPath = faststartPath;
                    } else if (await exists(origPath)) {
                        diskPath = origPath;
                    } else {
                        continue;
                    }

                    // Parse start timestamp from filename
                    const filename = origPath.split('/').pop()!;
                    const match = filename.match(/(\d{10})_(\d+)\.mp4$/);
                    const startMs = match
                        ? parseInt(match[1]!, 10) * 1000 + Math.floor(parseInt(match[2]!, 10) / 1000)
                        : 0;

                    videoFiles.push({
                        arcName: `video_${String(videoIdx++).padStart(3, '0')}.mp4`,
                        diskPath,
                        startMs,
                        durationSec: seg.duration,
                    });
                }

                return await createBundleResponse({ sessionData, jsonlPath: jsonlMatch?.path,
                    videos: videoFiles, recordingsPath: config.recordingsPath, signal: req.signal });

            } catch (error) {
                console.error("Failed to create bundle:", error);
                return Response.json({ error: "Failed to create bundle" }, { status: 500 });
            }
        }

        // Get full session data
        if (url.pathname.startsWith("/api/sessions/") && req.method === "GET") {
            const id = url.pathname.replace("/api/sessions/", "");
            if (!id || id.includes("/")) {
                return new Response("Invalid session ID", { status: 400 });
            }
            try {
                const session = await getSessionData(id);
                if (!session) {
                    return new Response("Session not found", { status: 404 });
                }
                return Response.json(session);
            } catch (error) {
                console.error("Failed to get session:", error);
                return Response.json({ error: "Failed to get session" }, { status: 500 });
            }
        }

        return new Response("Not Found", { status: 404 });
        })();
        if (response) { response.headers.set('Cache-Control','no-store'); response.headers.set('X-Content-Type-Options','nosniff'); }
        return response;
    },

    websocket: {
        maxPayloadLength: 64 * 1024,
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
                latestSensors.delete(streamId);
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
                handleWizardMessage(ws, connInfo, data);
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
                    latestSensors.delete(streamId);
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
    const compatibilityStop = compatibility.shutdown(); // stops only our derivative child; never Egress/SD
    // Bounded: a socket the server closed for heartbeat timeout was observed to make
    // server.stop(true) never resolve. Logs are flushed regardless, then exit.
    await Promise.race([server.stop(true), Bun.sleep(2000)]);
    await Promise.race([compatibilityStop, Bun.sleep(3000)]);
    await Promise.race([capture?.flush(), Bun.sleep(2000)]);
    await sessions.flush();
    await Promise.race([masterArchive.flush(), Bun.sleep(2000)]);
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
  
  Hooks:
    POST http://localhost:${server.port}/hooks/segment
    POST http://localhost:${server.port}/hooks/stream
  
  Types: device | wizard
════════════════════════════════════════
`);
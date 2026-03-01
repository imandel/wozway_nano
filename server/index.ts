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
    SegmentHookPayload,
    StreamHookPayload,
} from './types';
import { mkdir, exists, appendFile, readdir, readFile } from 'fs/promises';
import { join } from 'path';

// =============================================================================
// CONFIGURATION
// =============================================================================

const config: ServerConfig = {
    port: parseInt(Bun.env.WIZARD_SERVER_PORT ?? '3002', 10),
    recordingsPath: Bun.env.RECORDINGS_PATH ?? './recordings',
    heartbeatIntervalMs: 5000,
    heartbeatTimeoutMs: 15000,
};

// =============================================================================
// STATE
// =============================================================================

const connections = new Map<any, ConnectionInfo>();
const streamSessions = new Map<string, StreamSession>();
let connectionCounter = 0;

// Track devices and wizards per stream
const deviceConnections = new Map<string, any>(); // streamId -> device ws
const wizardConnections = new Map<string, Set<any>>(); // streamId -> set of wizard ws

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

function generateSessionId(): string {
    const now = new Date();
    const pad2 = (n: number) => String(n).padStart(2, '0');
    const pad3 = (n: number) => String(n).padStart(3, '0');

    return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}_${pad2(now.getHours())}-${pad2(now.getMinutes())}-${pad2(now.getSeconds())}-${pad3(now.getMilliseconds())}`;
}

async function createLogFile(streamId: string, sessionId: string): Promise<string | null> {
    const streamDir = join(config.recordingsPath, streamId.replace(/\//g, '_'));
    try {
        if (!await exists(streamDir)) {
            await mkdir(streamDir, { recursive: true });
        }
        const logFilePath = join(streamDir, `${sessionId}_events.jsonl`);
        // Create empty file
        await Bun.write(logFilePath, '');
        return logFilePath;
    } catch (error) {
        console.error(`Failed to create log file:`, error);
        return null;
    }
}

function getOrCreateSession(streamId: string): StreamSession {
    let session = streamSessions.get(streamId);
    if (!session) {
        const sessionId = generateSessionId();
        session = {
            streamId,
            sessionId,
            startTime: new Date(),
            startTimestamp: Date.now(),
            streamStartTime: null,
            logFilePath: null,
            logFileWriter: null,
            headerWritten: false,
            wizards: new Set(),
            device: null,
        };
        streamSessions.set(streamId, session);
        console.log(`Created session: ${streamId} (${sessionId})`);
    }
    return session;
}

function endSession(streamId: string): void {
    const session = streamSessions.get(streamId);
    if (session) {
        const duration = Date.now() - session.startTimestamp;
        console.log(`Ended session: ${streamId} (${Math.floor(duration / 1000)}s)`);
        if (session.logFilePath) {
            console.log(`Event log saved: ${session.logFilePath}`);
        }
        // Writer will be garbage collected; appendFile doesn't hold a handle
        streamSessions.delete(streamId);
    }
}

// =============================================================================
// UNIFIED LOG WRITER
// =============================================================================

/**
 * Append a log entry to the session's JSONL file.
 * Creates the file and writes the session header on first call.
 * Uses appendFile for true append-only writes (no read-then-write).
 */
async function writeLogEntry(session: StreamSession, entry: LogEntry): Promise<void> {
    // Create log file on first write if not exists
    if (!session.logFilePath) {
        session.logFilePath = await createLogFile(session.streamId, session.sessionId);
        if (session.logFilePath) {
            console.log(`Event log: ${session.logFilePath}`);
        }
    }

    if (!session.logFilePath) return;

    // Write session header as first entry
    if (!session.headerWritten) {
        const header: LogEntry = {
            type: 'session_header',
            server_timestamp: session.startTimestamp,
            session_id: session.sessionId,
            stream_id: session.streamId,
            created_at: session.startTime.toISOString(),
        };
        try {
            await appendFile(session.logFilePath, JSON.stringify(header) + '\n');
            session.headerWritten = true;
        } catch (error) {
            console.error('Failed to write session header:', error);
            return;
        }
    }

    // Write the actual entry
    try {
        await appendFile(session.logFilePath, JSON.stringify(entry) + '\n');
    } catch (error) {
        console.error('Failed to write log entry:', error);
    }
}

/**
 * Compute video_ms for a given device timestamp.
 * Returns null if stream hasn't started or timestamp is missing.
 */
function computeVideoMs(session: StreamSession, deviceTimestamp: number | undefined): number | null {
    if (!session.streamStartTime || !deviceTimestamp) return null;
    return deviceTimestamp - session.streamStartTime;
}

// =============================================================================
// VALIDATION
// =============================================================================

function validateSensorData(data: any): data is SensorData {
    if (typeof data !== 'object' || data === null) return false;
    if (typeof data.timestamp !== 'number') return false;

    if (data.location) {
        const loc = data.location;
        if (typeof loc.lat !== 'number' || typeof loc.lng !== 'number') return false;
    }

    if (data.imu) {
        const imu = data.imu;
        if (!Array.isArray(imu.accel) || imu.accel.length !== 3 ||
            !Array.isArray(imu.gyro) || imu.gyro.length !== 3) return false;
    }

    if (data.activity) {
        const validActivities = ['IN_VEHICLE', 'ON_BICYCLE', 'ON_FOOT', 'RUNNING', 'STILL', 'WALKING', 'TILTING', 'UNKNOWN'];
        if (!validActivities.includes(data.activity)) return false;
    }

    return true;
}

function validateCommand(data: any): data is Command {
    if (typeof data !== 'object' || data === null) return false;
    if (data.type !== 'command') return false;

    const validActions = ['connect_camera', 'disconnect_camera', 'start_stream', 'shutdown_camera', 'stop_stream', 'speak'];
    if (!validActions.includes(data.action)) return false;

    if (data.action === 'speak' && typeof data.text !== 'string') return false;

    return true;
}

function validateDeviceState(data: any): data is DeviceState {
    if (typeof data !== 'object' || data === null) return false;
    if (data.type !== 'device_state') return false;

    const validCameraStates = ['disconnected', 'connecting', 'connected', 'waking_up', 'shutting_down'];
    const validStreamStates = ['idle', 'starting', 'live', 'stopping', 'error'];

    if (!validCameraStates.includes(data.camera)) return false;
    if (!validStreamStates.includes(data.stream)) return false;

    return true;
}

function validateSpeechEvent(data: any): data is SpeechEvent {
    if (typeof data !== 'object' || data === null) return false;
    if (data.type !== 'speech_event') return false;
    if (!['started', 'done', 'error'].includes(data.event)) return false;
    if (typeof data.text !== 'string') return false;
    if (typeof data.timestamp !== 'number') return false;
    return true;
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
            }
        });
    }, config.heartbeatIntervalMs);
}

// =============================================================================
// MESSAGE HANDLERS
// =============================================================================

async function handleDeviceMessage(ws: any, connInfo: ConnectionInfo, data: any): Promise<void> {
    const { streamId } = connInfo;

    // Heartbeat
    if (data.type === 'pong') {
        lastHeartbeat.set(ws, Date.now());
        return;
    }

    // Device state updates
    if (data.type === 'device_state' && validateDeviceState(data)) {
        const streamEvent = data.stream as 'starting' | 'live' | 'stopping' | 'idle' | 'error';
        const isStreamActive = streamEvent === 'starting' || streamEvent === 'live' || streamEvent === 'stopping';

        // Only create a session when the stream starts — JSONL files correspond to video sessions
        let session = streamSessions.get(streamId);
        if (!session && isStreamActive) {
            session = getOrCreateSession(streamId);
        }

        if (session) {
            // Capture stream start time for video_ms calculation
            if (data.streamStartTime && !session.streamStartTime) {
                session.streamStartTime = data.streamStartTime;
                console.log(`Stream started at: ${data.streamStartTime}`);
            }

            // Clear stream start time if stream stopped
            if (data.stream === 'idle' || data.stream === 'error') {
                session.streamStartTime = null;
            }

            // Log stream lifecycle transitions
            const lifecycleEntry: LogEntry = {
                type: 'stream_lifecycle',
                server_timestamp: Date.now(),
                event: streamEvent,
                camera_state: data.camera,
            };

            // Add device-origin fields when available
            if (data.timestamp) {
                (lifecycleEntry as any).timestamp = data.timestamp;
                (lifecycleEntry as any).video_ms = computeVideoMs(session, data.timestamp);
            }

            // On stream going live, record the critical sync point
            if (data.stream === 'live' && data.streamStartTime) {
                lifecycleEntry.stream_start_time = data.streamStartTime;
                lifecycleEntry.clock_offset = Date.now() - data.streamStartTime;
            }

            if (data.stream === 'error' && data.error) {
                lifecycleEntry.error_message = data.error;
            }

            writeLogEntry(session, lifecycleEntry);

            // End session when stream stops — JSONL files correspond to video sessions
            if (data.stream === 'idle' || data.stream === 'error') {
                endSession(streamId);
            }
        }

        // Always broadcast to wizards (live dashboard needs state regardless)
        broadcastToWizards(streamId, {
            ...data,
            timestamp: Date.now()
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

        // Always broadcast to wizards (live dashboard needs it regardless)
        broadcastToWizards(streamId, {
            type: 'sensor_update',
            video_ms: videoMs,
            data: sensorData,
            timestamp: Date.now()
        });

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

    console.warn(`Unknown message from device: ${data.type}`);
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

        const sent = sendToDevice(streamId, data);
        if (!sent) {
            sendMessage(ws, {
                type: 'error',
                message: 'No device connected',
                timestamp: Date.now()
            });
        }
        return;
    }

    console.warn(`Unknown message from wizard: ${data.type}`);
}

// =============================================================================
// MEDIAMTX HOOK HANDLERS
// =============================================================================

/**
 * Handle segment create/complete hooks from MediaMTX.
 * Maps the MTX path back to a stream session and logs the segment info.
 */
async function handleSegmentHook(payload: SegmentHookPayload): Promise<void> {
    // Map MTX path to our stream ID
    // MediaMTX records on "live/stream_web", our sessions are keyed on "live/stream"
    // We need to find the active session - typically there's one device streaming
    const streamId = findStreamIdForMtxPath(payload.path);
    if (!streamId) {
        console.warn(`Segment hook: no active session for MTX path "${payload.path}"`);
        return;
    }

    const session = streamSessions.get(streamId);
    if (!session) return;

    const entry: LogEntry = {
        type: 'video_segment',
        server_timestamp: Date.now(),
        event: payload.event,
        segment_path: payload.segmentPath,
        mtx_path: payload.path,
    };

    if (payload.event === 'complete' && payload.duration) {
        entry.duration = payload.duration;
    }

    console.log(`Video segment ${payload.event}: ${payload.segmentPath}`);
    await writeLogEntry(session, entry);
}

/**
 * Handle stream ready/not_ready hooks from MediaMTX.
 */
async function handleStreamHook(payload: StreamHookPayload): Promise<void> {
    const streamId = findStreamIdForMtxPath(payload.path);
    if (!streamId) {
        // For the raw RTMP path, the stream ID matches directly
        // Try the path itself
        const session = streamSessions.get(payload.path);
        if (session) {
            const entry: LogEntry = {
                type: 'mediamtx_hook',
                server_timestamp: Date.now(),
                event: payload.event === 'ready' ? 'stream_ready' : 'stream_not_ready',
                mtx_path: payload.path,
                source_type: payload.sourceType,
                source_id: payload.sourceId,
            };
            console.log(`MediaMTX ${payload.event}: ${payload.path} (${payload.sourceType})`);
            await writeLogEntry(session, entry);
        } else {
            console.log(`MediaMTX ${payload.event}: ${payload.path} (no session)`);
        }
        return;
    }

    const session = streamSessions.get(streamId);
    if (!session) return;

    const entry: LogEntry = {
        type: 'mediamtx_hook',
        server_timestamp: Date.now(),
        event: payload.event === 'ready' ? 'stream_ready' : 'stream_not_ready',
        mtx_path: payload.path,
        source_type: payload.sourceType,
        source_id: payload.sourceId,
    };

    console.log(`MediaMTX ${payload.event}: ${payload.path} (${payload.sourceType})`);
    await writeLogEntry(session, entry);
}

/**
 * Find our internal stream ID that corresponds to a MediaMTX path.
 * MediaMTX records on "live/stream_web" but our sessions are keyed on "live/stream".
 * This also handles direct matches.
 */
function findStreamIdForMtxPath(mtxPath: string): string | null {
    // Direct match
    if (streamSessions.has(mtxPath)) return mtxPath;

    // The transcoded path "live/stream_web" maps to session "live/stream"
    // Strip the "_web" suffix as a convention
    const basePath = mtxPath.replace(/_web$/, '');
    if (streamSessions.has(basePath)) return basePath;

    // Fallback: find any active session with a device connected
    // (handles cases where path naming doesn't follow convention)
    for (const [streamId, session] of streamSessions) {
        if (session.device) return streamId;
    }

    return null;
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
                } else if (entry.name.endsWith('_events.jsonl')) {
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

            const header = JSON.parse(lines[0]);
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
                    const entry = JSON.parse(lines[i]);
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
    const match = files.find(f => f.file.startsWith(sessionId));
    if (!match) return null;

    const content = await readFile(match.path, 'utf-8');
    const lines = content.trim().split('\n').filter(l => l.length > 0);
    if (lines.length === 0) return null;

    const header = JSON.parse(lines[0]);

    const gpsTrail: any[] = [];
    const imuSamples: any[] = [];
    const speechEvents: any[] = [];
    const deviceEvents: any[] = [];
    const lifecycleEvents: any[] = [];
    const videoSegments: any[] = [];

    let lastTs = header.server_timestamp;

    for (let i = 1; i < lines.length; i++) {
        try {
            const entry = JSON.parse(lines[i]);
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

                case 'stream_lifecycle':
                    lifecycleEvents.push({
                        ts: entry.server_timestamp,
                        event: entry.event,
                        cameraState: entry.camera_state ?? null,
                        streamStartTime: entry.stream_start_time ?? null,
                        videoMs: entry.video_ms ?? null,
                    });
                    break;

                case 'video_segment':
                    videoSegments.push({
                        ts: entry.server_timestamp,
                        event: entry.event,
                        segmentPath: entry.segment_path,
                        mtxPath: entry.mtx_path,
                        duration: entry.duration ? parseFloat(entry.duration) : null,
                    });
                    break;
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
        } else if ((evt.event === 'idle' || evt.event === 'stopping') && currentSegment && !currentSegment.endServerTs) {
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

const server = Bun.serve({
    port: config.port,

    async fetch(req, server) {
        const url = new URL(req.url);

        // WebSocket upgrade
        if (req.headers.get("upgrade") === "websocket") {
            const streamId = url.searchParams.get("stream");
            const type = url.searchParams.get("type") as 'device' | 'wizard' | null;

            if (!streamId) {
                return new Response("Missing parameter: stream", { status: 400 });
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

        // =====================================================================
        // HTTP HOOK ENDPOINTS (called by MediaMTX via curl)
        // =====================================================================

        // Segment hook: POST /hooks/segment
        if (url.pathname === "/hooks/segment" && req.method === "POST") {
            try {
                const payload: SegmentHookPayload = await req.json();
                if (!payload.event || !payload.path || !payload.segmentPath) {
                    return new Response("Missing required fields", { status: 400 });
                }
                // Fire and forget - don't block MediaMTX
                handleSegmentHook(payload).catch(err =>
                    console.error('Error handling segment hook:', err)
                );
                return new Response("OK", { status: 200 });
            } catch (error) {
                console.error("Invalid segment hook payload:", error);
                return new Response("Invalid JSON", { status: 400 });
            }
        }

        // Stream hook: POST /hooks/stream
        if (url.pathname === "/hooks/stream" && req.method === "POST") {
            try {
                const payload: StreamHookPayload = await req.json();
                if (!payload.event || !payload.path) {
                    return new Response("Missing required fields", { status: 400 });
                }
                handleStreamHook(payload).catch(err =>
                    console.error('Error handling stream hook:', err)
                );
                return new Response("OK", { status: 200 });
            } catch (error) {
                console.error("Invalid stream hook payload:", error);
                return new Response("Invalid JSON", { status: 400 });
            }
        }

        // =====================================================================
        // EXISTING HTTP ENDPOINTS
        // =====================================================================

        // Health check
        if (url.pathname === "/health") {
            return Response.json({
                status: "ok",
                connections: connections.size,
                devices: deviceConnections.size,
                sessions: streamSessions.size,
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
                const jsonlMatch = files.find(f => f.file.startsWith(id));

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
                        ? parseInt(match[1], 10) * 1000 + Math.floor(parseInt(match[2], 10) / 1000)
                        : 0;

                    videoFiles.push({
                        arcName: `video_${String(videoIdx++).padStart(3, '0')}.mp4`,
                        diskPath,
                        startMs,
                        durationSec: seg.duration,
                    });
                }

                // Build manifest
                const manifest = {
                    version: 1,
                    sessionId: sessionData.header.sessionId,
                    streamId: sessionData.header.streamId,
                    createdAt: sessionData.header.createdAt,
                    videos: videoFiles.map(v => ({
                        filename: v.arcName,
                        startMs: v.startMs,
                        durationSec: v.durationSec,
                    })),
                };

                // Create zip via system `zip` command in a temp directory
                const tmpDir = `/tmp/bundle_${id}_${Date.now()}`;
                await mkdir(tmpDir, { recursive: true });

                // Write manifest
                await Bun.write(join(tmpDir, 'manifest.json'), JSON.stringify(manifest, null, 2));

                // Write session data JSON (pre-computed, so offline viewer doesn't need to parse JSONL)
                await Bun.write(join(tmpDir, 'session.json'), JSON.stringify(sessionData));

                // Copy JSONL
                if (jsonlMatch) {
                    const jsonlContent = await readFile(jsonlMatch.path);
                    await Bun.write(join(tmpDir, 'events.jsonl'), jsonlContent);
                }

                // Symlink video files (avoid copying large files)
                for (const v of videoFiles) {
                    const absPath = join(process.cwd(), v.diskPath);
                    const linkPath = join(tmpDir, v.arcName);
                    try {
                        await Bun.write(linkPath, ''); // create placeholder
                        const { unlinkSync, symlinkSync } = await import('fs');
                        unlinkSync(linkPath);
                        symlinkSync(absPath, linkPath);
                    } catch {
                        // Fall back to referencing directly
                    }
                }

                // Create zip (store-only for mp4s, compress text files)
                const zipPath = `${tmpDir}.zip`;
                const zipProc = Bun.spawn(
                    ['zip', '-r', '-0', zipPath, '.'],
                    { cwd: tmpDir, stdout: 'pipe', stderr: 'pipe' }
                );
                await zipProc.exited;

                // Clean up tmp dir
                Bun.spawn(['rm', '-rf', tmpDir]);

                if (!await exists(zipPath)) {
                    return new Response("Failed to create bundle", { status: 500 });
                }

                const zipFile = Bun.file(zipPath);
                const zipSize = zipFile.size;
                const safeName = `session_${id}.zip`;

                // Stream the zip file, then clean up
                const stream = zipFile.stream();
                return new Response(stream, {
                    headers: {
                        'Content-Type': 'application/zip',
                        'Content-Disposition': `attachment; filename="${safeName}"`,
                        'Content-Length': String(zipSize),
                    },
                });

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
    },

    websocket: {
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

                    // End the session so next connection gets a fresh JSONL file
                    endSession(streamId);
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

await initializeRecordingsDirectory();
startHeartbeatChecker();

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
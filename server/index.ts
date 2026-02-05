import type {
    ConnectionInfo,
    WebSocketData,
    OutgoingMessage,
    ServerConfig,
    StreamSession,
    LoggedSensorData,
    DeviceState,
    SensorData,
    Command,
} from './types';
import { mkdir, exists } from 'fs/promises';
import { join } from 'path';

// =============================================================================
// CONFIGURATION
// =============================================================================

const config: ServerConfig = {
    port: 3002,
    recordingsPath: './recordings',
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
        const logFilePath = join(streamDir, `${sessionId}_sensors.jsonl`);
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
            wizards: new Set(),
            device: null,
        };
        streamSessions.set(streamId, session);
        console.log(`Created session: ${streamId} (${sessionId})`);
    }
    return session;
}

async function logSensorData(session: StreamSession, sensorData: SensorData, videoMs: number | null): Promise<void> {
    // Create log file on first sensor data if not exists
    if (!session.logFilePath) {
        session.logFilePath = await createLogFile(session.streamId, session.sessionId);
        if (session.logFilePath) {
            console.log(`Sensor log: ${session.logFilePath}`);
        }
    }

    if (!session.logFilePath) return;

    const logEntry: LoggedSensorData = {
        video_ms: videoMs,
        timestamp: sensorData.timestamp,
        server_timestamp: Date.now(),
        data: sensorData
    };

    try {
        const logLine = JSON.stringify(logEntry) + '\n';
        const existingContent = await Bun.file(session.logFilePath).text().catch(() => '');
        await Bun.write(session.logFilePath, existingContent + logLine);
    } catch (error) {
        console.error(`Failed to write to log file:`, error);
    }
}

function endSession(streamId: string): void {
    const session = streamSessions.get(streamId);
    if (session) {
        const duration = Date.now() - session.startTimestamp;
        console.log(`Ended session: ${streamId} (${Math.floor(duration / 1000)}s)`);
        if (session.logFilePath) {
            console.log(`Sensor log saved: ${session.logFilePath}`);
        }
        streamSessions.delete(streamId);
    }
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

    const validCameraStates = ['disconnected', 'connecting', 'connected'];
    const validStreamStates = ['idle', 'starting', 'live', 'stopping', 'error'];

    if (!validCameraStates.includes(data.camera)) return false;
    if (!validStreamStates.includes(data.stream)) return false;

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

function handleDeviceMessage(ws: any, connInfo: ConnectionInfo, data: any): void {
    const { streamId } = connInfo;

    // Heartbeat
    if (data.type === 'pong') {
        lastHeartbeat.set(ws, Date.now());
        return;
    }

    // Device state updates
    if (data.type === 'device_state' && validateDeviceState(data)) {
        const session = getOrCreateSession(streamId);

        // Capture stream start time for video_ms calculation
        if (data.streamStartTime && !session.streamStartTime) {
            session.streamStartTime = data.streamStartTime;
            console.log(`Stream started at: ${data.streamStartTime}`);
        }

        // Clear stream start time if stream stopped
        if (data.stream === 'idle' || data.stream === 'error') {
            session.streamStartTime = null;
        }

        // Broadcast to wizards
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

        const session = getOrCreateSession(streamId);

        // Calculate video_ms
        let videoMs: number | null = null;
        if (session.streamStartTime && sensorData.timestamp) {
            videoMs = sensorData.timestamp - session.streamStartTime;
        }

        // Log and broadcast
        logSensorData(session, sensorData, videoMs);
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
// SERVER
// =============================================================================

const server = Bun.serve({
    port: config.port,

    fetch(req, server) {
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
                    startTime: session.startTime.toISOString()
                });
            });

            return Response.json(status);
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

            const session = getOrCreateSession(streamId);

            if (type === 'device') {
                // Replace existing device
                const existingDevice = deviceConnections.get(streamId);
                if (existingDevice) {
                    console.log(`Replacing existing device for ${streamId}`);
                    try { existingDevice.close(1000, 'Replaced'); } catch (e) { }
                }

                deviceConnections.set(streamId, ws);
                session.device = ws;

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
                session.wizards.add(ws);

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

        message(ws, message) {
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
                handleDeviceMessage(ws, connInfo, data);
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

                    broadcastToWizards(streamId, {
                        type: 'device_disconnected',
                        streamId,
                        timestamp: Date.now()
                    });

                    const session = streamSessions.get(streamId);
                    if (session) session.device = null;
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
  
  Types: device | wizard
════════════════════════════════════════
`);
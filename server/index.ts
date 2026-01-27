import type {
    SensorData,
    ConnectionInfo,
    WebSocketData,
    OutgoingMessage,
    ConnectionEstablishedMessage,
    EchoMessage,
    ErrorMessage,
    ServerConfig,
    StreamSession,
    SensorUpdateMessage,
    LoggedSensorData
} from './types';
import { mkdir, exists } from 'fs/promises';
import { join } from 'path';

const connections = new Map<any, ConnectionInfo>();
const streamSessions = new Map<string, StreamSession>();
let connectionCounter = 0;

const config: ServerConfig = {
    port: 3002,
    recordingsPath: './recordings',
};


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


function sendMessage(ws: any, message: OutgoingMessage): void {
    try {
        ws.send(JSON.stringify(message));
    } catch (error) {
        console.error("Failed to send message:", error);
    }
}

function validateSensorData(data: any): data is SensorData {
    if (typeof data !== 'object' || data === null) {
        return false;
    }

    // Required fields
    if (typeof data.streamId !== 'string' || typeof data.timestamp !== 'number') {
        return false;
    }

    // Optional location validation
    if (data.location) {
        const loc = data.location;
        if (typeof loc.lat !== 'number' || typeof loc.lng !== 'number') {
            return false;
        }
    }

    // Optional IMU validation
    if (data.imu) {
        const imu = data.imu;
        if (!Array.isArray(imu.accel) || imu.accel.length !== 3 ||
            !Array.isArray(imu.gyro) || imu.gyro.length !== 3) {
            return false;
        }
    }

    // Optional activity validation
    if (data.activity) {
        const validActivities = ['IN_VEHICLE', 'ON_BICYCLE', 'ON_FOOT', 'RUNNING', 'STILL', 'WALKING', 'TILTING', 'UNKNOWN'];
        if (!validActivities.includes(data.activity)) {
            return false;
        }
    }

    return true;
}

function generateSessionId(): string {
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    const hours = String(now.getHours()).padStart(2, '0');
    const minutes = String(now.getMinutes()).padStart(2, '0');
    const seconds = String(now.getSeconds()).padStart(2, '0');
    const milliseconds = String(now.getMilliseconds()).padStart(3, '0');

    return `${year}-${month}-${day}_${hours}-${minutes}-${seconds}-${milliseconds}`;
}


async function startStreamSession(streamId: string): Promise<StreamSession> {
    const sessionId = generateSessionId();
    const startTime = new Date();
    const startTimestamp = Date.now();

    const streamDir = join(config.recordingsPath, streamId);
    try {
        if (!await exists(streamDir)) {
            await mkdir(streamDir, { recursive: true });
        }
    } catch (error) {
        console.error(`Failed to create stream directory ${streamDir}:`, error);
    }
    const logFileName = `${sessionId}_sensors.jsonl`;
    const logFilePath = join(streamDir, logFileName);

    let logFile;

    try {
        logFile = Bun.file(logFilePath);
        await Bun.write(logFilePath, '');
    } catch (error) {
        console.error(`Failed to create log file ${logFilePath}:`, error);
    }

    const session: StreamSession = {
        streamId,
        startTime,
        startTimestamp,
        sessionId,
        logFile,
        logFilePath,
        viewers: new Set()
    };

    streamSessions.set(streamId, session);

    console.log(`Started stream session: ${streamId}`);
    console.log(`Sensor log file: ${logFilePath}`);
    console.log(`Video files will be: ./recordings/${streamId}/${sessionId}.mp4 (MediaMTX)`);

    return session;
}

async function logSensorData(session: StreamSession, sensorData: SensorData): Promise<void> {
    if (!session.logFilePath) {
        return;
    }
    
    const serverTimestamp = Date.now();
    const videoMs = serverTimestamp - session.startTimestamp;
    
    const logEntry: LoggedSensorData = {
        video_ms: videoMs,
        timestamp: sensorData.timestamp,
        server_timestamp: serverTimestamp,
        data: sensorData
    };
    
    try {
        const logLine = JSON.stringify(logEntry) + '\n';
        
        // Use Bun's file API with append mode
        await Bun.write(Bun.file(session.logFilePath), await Bun.file(session.logFilePath).text() + logLine);
        
        console.log(`Logged sensor data to ${session.logFilePath} (video_ms: ${videoMs})`);
        
    } catch (error) {
        console.error(`Failed to write to log file ${session.logFilePath}:`, error);
    }
}

function endStreamSession(streamId: string): void {
    const session = streamSessions.get(streamId);
    if (session) {
        const duration = Date.now() - session.startTimestamp;
        console.log(`Ended stream session: ${streamId}`);
        console.log(`Duration: ${Math.floor(duration / 1000)}s`);
        console.log(`Sensor data logged to: ${session.logFilePath}`);

        streamSessions.delete(streamId);
    }
}


const server = Bun.serve({
    port: config.port,

    fetch(req, server) {
        const url = new URL(req.url);

        if (req.headers.get("upgrade") === "websocket") {
            const streamId = url.searchParams.get("stream");
            const type = url.searchParams.get("type");

            if (!streamId || !type) {
                return new Response("Missing required parameters: stream and type", { status: 400 });
            }

            if (type !== "publisher" && type !== "viewer") {
                return new Response("Invalid type. Must be 'publisher' or 'viewer'", { status: 400 });
            }

            console.log(`WebSocket connection request: stream=${streamId}, type=${type}`);

            const wsData: WebSocketData = {
                streamId,
                type: type as 'publisher' | 'viewer',
                connectionId: ++connectionCounter
            };

            const success = server.upgrade(req, { data: wsData });

            if (success) {
                return undefined;
            }

            return new Response("WebSocket upgrade failed", { status: 400 });
        }
        if (url.pathname === "/" || url.pathname === "/test") {
            try {
                const file = Bun.file("test.html");
                return new Response(file, {
                    headers: { "Content-Type": "text/html" }
                });
            } catch (error) {
                return new Response("test.html not found", { status: 404 });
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

    console.log(`WebSocket opened: ID=${connectionId}, Stream=${streamId}, Type=${type}`);
    console.log(`Total connections: ${connections.size}`);

    // Start a new stream session if this is a publisher and no session exists
    if (type === 'publisher' && !streamSessions.has(streamId)) {
        startStreamSession(streamId).then(session => {
            // Add any existing viewers to this new session
            connections.forEach((conn, connWs) => {
                if (conn.streamId === streamId && conn.type === 'viewer') {
                    session.viewers.add(connWs);
                    console.log(`Added existing viewer (ID: ${conn.connectionId}) to session`);
                }
            });
        });
    }

    // Add viewer to existing session if it exists
    if (type === 'viewer') {
        const session = streamSessions.get(streamId);
        if (session) {
            session.viewers.add(ws);
            console.log(`Added viewer (ID: ${connectionId}) to existing session`);
        } else {
            console.log(`No active session yet for viewer (ID: ${connectionId}), will be added when publisher connects`);
        }
    }

    const welcomeMessage: ConnectionEstablishedMessage = {
        type: "connection_established",
        connectionId,
        streamId,
        message: "Connected to sensor server",
        timestamp: Date.now()
    };

    sendMessage(ws, welcomeMessage);
},

        message(ws, message) {
            const connInfo = connections.get(ws);
            if (!connInfo) {
                console.error("Message from unknown connection");
                return;
            }

            connInfo.lastMessageAt = new Date();

            try {
                const rawData = JSON.parse(message.toString());

                if (!validateSensorData(rawData)) {
                    console.error(`Invalid sensor data from connection ${connInfo.connectionId}`);

                    const errorMessage: ErrorMessage = {
                        type: "error",
                        message: "Invalid sensor data format",
                        timestamp: Date.now()
                    };

                    sendMessage(ws, errorMessage);
                    return;
                }

                const sensorData: SensorData = rawData;
                sensorData.videoTimestamp = Date.now();

                console.log(`Sensor data from ${connInfo.type} (ID: ${connInfo.connectionId}):`, {
                    timestamp: sensorData.timestamp,
                    streamId: sensorData.streamId,
                    hasLocation: !!sensorData.location,
                    hasIMU: !!sensorData.imu,
                    activity: sensorData.activity || "unknown"
                });

                if (sensorData.location) {
                    console.log(`Location: lat=${sensorData.location.lat.toFixed(6)}, lng=${sensorData.location.lng.toFixed(6)}, speed=${sensorData.location.speed?.toFixed(1)}m/s`);
                }

                if (connInfo.type === 'publisher') {
                    const session = streamSessions.get(sensorData.streamId);
                    if (session) {
                        logSensorData(session, sensorData).catch(error => {
                            console.error('Failed to log sensor data:', error);
                        });
                    } else {
                        console.warn(`No active session found for stream ${sensorData.streamId}`);
                    }
                }

                // Send echo back to sender
                const echoMessage: EchoMessage = {
                    type: "echo",
                    originalMessage: sensorData,
                    serverTimestamp: Date.now(),
                    connectionId: connInfo.connectionId,
                    timestamp: Date.now()
                };

                sendMessage(ws, echoMessage);

                // Forward sensor data to all viewers of this stream
                const session = streamSessions.get(sensorData.streamId);
                if (session) {
                    const sensorUpdateMessage: SensorUpdateMessage = {
                        type: "sensor_update",
                        data: sensorData,
                        timestamp: Date.now()
                    };

                    session.viewers.forEach(viewerWs => {
                        try {
                            sendMessage(viewerWs, sensorUpdateMessage);
                        } catch (error) {
                            console.error('Failed to send to viewer:', error);
                            // Remove dead viewer connections
                            session.viewers.delete(viewerWs);
                        }
                    });
                }

            } catch (error) {
                console.error(`JSON parse error from connection ${connInfo.connectionId}:`, error);

                const errorMessage: ErrorMessage = {
                    type: "error",
                    message: `JSON parse error: ${error instanceof Error ? error.message : 'Unknown error'}`,
                    timestamp: Date.now()
                };

                sendMessage(ws, errorMessage);
            }
        },

        close(ws) {
            const connInfo = connections.get(ws);
            if (connInfo) {
                console.log(`WebSocket closed: ID=${connInfo.connectionId}, Stream=${connInfo.streamId}`);

                // Remove from viewers if it was a viewer
                const session = streamSessions.get(connInfo.streamId);
                if (session) {
                    session.viewers.delete(ws);

                    // End session if it was the publisher and no other publishers exist
                    if (connInfo.type === 'publisher') {
                        // Check if there are any other publishers for this stream
                        const hasOtherPublishers = Array.from(connections.values()).some(
                            conn => conn.streamId === connInfo.streamId &&
                                conn.type === 'publisher' &&
                                conn.connectionId !== connInfo.connectionId
                        );

                        if (!hasOtherPublishers) {
                            endStreamSession(connInfo.streamId);
                        }
                    }
                }

                connections.delete(ws);
                console.log(`Remaining connections: ${connections.size}`);
            }
        }
    }
});

await initializeRecordingsDirectory();

console.log(`Bun Sensor Server running on port ${server.port}`);
console.log(`WebSocket URL: ws://localhost:${server.port}/?stream=YOUR_STREAM_ID&type=publisher`);
console.log(`Test page: http://localhost:${server.port}/`);
console.log("Waiting for connections...");
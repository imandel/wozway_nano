// =============================================================================
// SENSOR DATA TYPES
// =============================================================================

export interface LocationData {
  lat: number;
  lng: number;
  speed?: number;        // m/s
  bearing?: number;      // degrees from north
  accuracy?: number;     // meters
  altitude?: number;     // meters
}

export interface IMUData {
  accel: [number, number, number];  // x, y, z acceleration
  gyro: [number, number, number];   // x, y, z gyroscope
  mag?: [number, number, number];   // x, y, z magnetometer (optional)
}

export type ActivityType = 'IN_VEHICLE' | 'ON_BICYCLE' | 'ON_FOOT' | 'RUNNING' | 'STILL' | 'WALKING' | 'TILTING' | 'UNKNOWN';

export interface SensorData {
  timestamp: number;           // Client timestamp
  location?: LocationData;
  imu?: IMUData;
  activity?: ActivityType;
  confidence?: number;         // Activity confidence 0-100
}

export interface LoggedSensorData {
  video_ms: number | null;    // Milliseconds since stream started (null if not streaming)
  timestamp: number;          // Original client timestamp
  server_timestamp: number;   // Server timestamp when data was received
  data: SensorData;
}

// =============================================================================
// CONNECTION TYPES
// =============================================================================

export type ConnectionType = 'device' | 'wizard';

export interface ConnectionInfo {
  streamId: string;
  type: ConnectionType;
  connectionId: number;
  connectedAt: Date;
  lastMessageAt?: Date;
}

export interface WebSocketData {
  streamId: string;
  type: ConnectionType;
  connectionId: number;
}

// =============================================================================
// DEVICE STATE (from Android app)
// =============================================================================

export type CameraState = 'disconnected' | 'connecting' | 'connected';
export type StreamState = 'idle' | 'starting' | 'live' | 'stopping' | 'error';

export interface DeviceState {
  type: 'device_state';
  camera: CameraState;
  stream: StreamState;
  streamStartTime?: number | null;  // Epoch ms when onLivePushStarted fired
  cameraBattery?: number | null;    // 0-100, null if unknown
  phoneBattery?: number;            // 0-100
  error?: string;                   // Error message if stream state is 'error'
  timestamp: number;
}

// =============================================================================
// COMMANDS (from Wizard to Device)
// =============================================================================

export type CommandAction =
  | 'connect_camera'
  | 'disconnect_camera'
  | 'start_stream'
  | 'stop_stream'
  | 'shutdown_camera'
  | 'speak';

export interface Command {
  type: 'command';
  action: CommandAction;
  text?: string;  // Required for 'speak' action
}

// =============================================================================
// SERVER MESSAGES
// =============================================================================

export interface ConnectionEstablishedMessage {
  type: 'connection_established';
  connectionId: number;
  streamId: string;
  connectionType: ConnectionType;
  message: string;
  timestamp: number;
}

export interface DeviceConnectedMessage {
  type: 'device_connected';
  streamId: string;
  timestamp: number;
}

export interface DeviceDisconnectedMessage {
  type: 'device_disconnected';
  streamId: string;
  timestamp: number;
}

export interface SensorUpdateMessage {
  type: 'sensor_update';
  video_ms: number | null;
  data: SensorData;
  timestamp: number;
}

export interface ErrorMessage {
  type: 'error';
  message: string;
  timestamp: number;
}

export interface PongMessage {
  type: 'pong';
  timestamp: number;
}

export type OutgoingMessage =
  | ConnectionEstablishedMessage
  | DeviceConnectedMessage
  | DeviceDisconnectedMessage
  | DeviceState
  | SensorUpdateMessage
  | ErrorMessage
  | PongMessage
  | Command;

// =============================================================================
// SESSION & SERVER CONFIG
// =============================================================================

export interface StreamSession {
  streamId: string;
  sessionId: string;
  startTime: Date;
  startTimestamp: number;           // Server timestamp when session started
  streamStartTime: number | null;   // Device timestamp when RTMP started (for video_ms)
  logFilePath: string | null;
  wizards: Set<any>;                // Set of wizard WebSocket connections
  device: any | null;               // Device WebSocket connection
}

export interface ServerConfig {
  port: number;
  recordingsPath: string;
  heartbeatIntervalMs: number;
  heartbeatTimeoutMs: number;
}
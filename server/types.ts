// Sensor Data Type Definitions

export interface LocationData {
  lat: number;
  lng: number;
  speed: number;        // m/s
  bearing: number;      // degrees from north
  accuracy: number;     // meters
}

export interface IMUData {
  accel: [number, number, number];  // x, y, z acceleration
  gyro: [number, number, number];   // x, y, z gyroscope
  mag?: [number, number, number];   // x, y, z magnetometer (optional)
}

export type ActivityType = 'IN_VEHICLE' | 'ON_BICYCLE' | 'ON_FOOT' | 'RUNNING' | 'STILL' | 'WALKING' | 'TILTING' | 'UNKNOWN';

export interface SensorData {
  streamId: string;
  timestamp: number;           // Client timestamp
  videoTimestamp?: number;     // Video sync timestamp (added by server)
  location?: LocationData;
  imu?: IMUData;
  activity?: ActivityType;
  confidence?: number;         // Activity confidence 0-100
}

export type ConnectionType = 'publisher' | 'viewer';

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

// Server Message Types
export interface ServerMessage {
  type: string;
  timestamp: number;
}

export interface ConnectionEstablishedMessage extends ServerMessage {
  type: 'connection_established';
  connectionId: number;
  streamId: string;
  message: string;
}

export interface EchoMessage extends ServerMessage {
  type: 'echo';
  originalMessage: SensorData;
  serverTimestamp: number;
  connectionId: number;
}

export interface ErrorMessage extends ServerMessage {
  type: 'error';
  message: string;
}

export interface SensorUpdateMessage extends ServerMessage {
  type: 'sensor_update';
  data: SensorData;
}

export type OutgoingMessage = 
  | ConnectionEstablishedMessage 
  | EchoMessage 
  | ErrorMessage 
  | SensorUpdateMessage;

// Server Status Types
export interface ServerStatus {
  connections: number;
  uptime: number;
  activeStreams: string[];
}

// Configuration
export interface ServerConfig {
  port: number;
  recordingsPath: string;
}

export interface StreamSession {
  streamId: string;
  startTime: Date;
  startTimestamp: number;
  sessionId: string;
  logFile: any; // Bun.BunFile type
  logFilePath: string;
  viewers: Set<any>; // Set of WebSocket connections
}

export interface LoggedSensorData {
  video_ms: number;           // Milliseconds since video recording started
  timestamp: number;          // Original client timestamp
  server_timestamp: number;   // Server timestamp when data was received
  data: SensorData;          // The original sensor data
}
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

// =============================================================================
// UNIFIED LOG ENTRY ENVELOPE
// =============================================================================
//
// Every line in the JSONL file follows this envelope structure.
// `type` discriminates the entry kind. All entries have `server_timestamp`.
// Entries originating from the device also have `timestamp` (phone clock)
// and `video_ms` (offset from stream start, null if not streaming).
//

export type LogEntryType =
  | 'session_header'
  | 'session_end'
  | 'sensor'
  | 'stream_lifecycle'
  | 'speech_event'
  | 'video_segment'
  | 'device_event'
  | 'mediamtx_hook'
  | 'preview_capture'
  | 'device_management';

/** Base fields present on every log entry */
interface LogEntryBase {
  type: LogEntryType;
  server_timestamp: number;
}

/** Fields present on entries that originate from the device */
interface DeviceOriginFields {
  timestamp: number;          // Phone clock (System.currentTimeMillis)
  video_ms: number | null;    // ms since stream start, null if not streaming
}

// --- Concrete log entry types ---

export interface SessionHeaderEntry extends LogEntryBase {
  type: 'session_header';
  session_id: string;
  stream_id: string;
  created_at: string;         // ISO 8601
}

export interface SensorLogEntry extends LogEntryBase, DeviceOriginFields {
  type: 'sensor';
  data: SensorData;
}

export interface StreamLifecycleEntry extends LogEntryBase, Partial<DeviceOriginFields> {
  type: 'stream_lifecycle';
  event: 'starting' | 'live' | 'stopping' | 'idle' | 'error';
  stream_start_time?: number | null;   // Phone's streamStartTime (epoch ms)
  clock_offset?: number | null;        // server_timestamp - stream_start_time
  camera_state?: string;
  master_recording_id?: string;
  camera_timestamp_native?: number;
  error_message?: string;
}

export interface SpeechEventEntry extends LogEntryBase, DeviceOriginFields {
  type: 'speech_event';
  event: 'started' | 'done' | 'error';
  text: string;
}

export interface VideoSegmentEntry extends LogEntryBase {
  type: 'video_segment';
  event: 'create' | 'complete';
  segment_path: string;
  mtx_path: string;
  duration?: string;          // Only on 'complete', from $MTX_SEGMENT_DURATION
}

export interface DeviceEventEntry extends LogEntryBase {
  type: 'device_event';
  event: 'connected' | 'disconnected';
  connection_id?: number;
}

export interface MediaMTXHookEntry extends LogEntryBase {
  type: 'mediamtx_hook';
  event: 'stream_ready' | 'stream_not_ready';
  mtx_path: string;
  source_type?: string;
  source_id?: string;
}

export interface SessionEndEntry extends LogEntryBase {
  type: 'session_end';
  reason: string;
}

export type LogEntry =
  | { type: 'preview_capture' | 'device_management'; server_timestamp: number; [key: string]: any }
  | SessionEndEntry
  | SessionHeaderEntry
  | SensorLogEntry
  | StreamLifecycleEntry
  | SpeechEventEntry
  | VideoSegmentEntry
  | DeviceEventEntry
  | MediaMTXHookEntry;

// Keep the old type as an alias for backward compat in case anything references it
export type LoggedSensorData = SensorLogEntry;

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

export type CameraState = 'disconnected' | 'connecting' | 'connected' | 'waking_up' | 'shutting_down' | 'shutdown';
export type StreamState = 'idle' | 'starting' | 'live' | 'stopping' | 'error';

export interface DeviceState {
  type: 'device_state';
  camera: CameraState;
  stream: StreamState;
  streamStartTime?: number | null;  // Epoch ms for this publication's first delivered camera frame
  cameraTimestampMs?: number;       // Camera clock sync anchor
  micRoute?: 'phone' | 'bluetooth' | 'wired';
  session?: 'idle' | 'starting' | 'active' | 'ending' | 'error';
  masterRecordingId?: string;
  cameraBattery?: number | null;    // 0-100, null if unknown
  phoneBattery?: number | null;            // 0-100
  error?: string;                   // Error message if stream state is 'error'
  timestamp: number;
}

// =============================================================================
// SPEECH EVENT (from Device)
// =============================================================================

export interface SpeechEvent {
  type: 'speech_event';
  event: 'started' | 'done' | 'error';
  text: string;
  timestamp: number;              // Phone clock
}

// =============================================================================
// COMMANDS (from Wizard to Device)
// =============================================================================

export type CommandAction =
  | 'connect_camera'
  | 'disconnect_camera'
  | 'start_stream'
  | 'stop_stream'
  | 'stop_service'
  | 'shutdown_camera'
  | 'refresh_camera'
  | 'read_camera_clock'
  | 'list_camera_files'
  | 'list_recordings'
  | 'set_recording_profile'
  | 'sync_recordings'
  | 'cancel_ingest'
  | 'reboot_phone'
  | 'collect_diagnostics'
  | 'update_app'
  | 'set_volume'
  | 'speak';

export interface Command {
  type: 'command';
  action: CommandAction;
  text?: string;  // Required for 'speak' action
  profile?: '8k30' | '5.7k30' | '5.7k60';
  offset?: number;
  percent?: number;
  releaseId?: string;
}

// =============================================================================
// MEDIAMTX HOOK PAYLOADS (from curl in mediamtx.yml)
// =============================================================================

export interface SegmentHookPayload {
  event: 'create' | 'complete';
  path: string;                   // $MTX_PATH
  segmentPath: string;            // $MTX_SEGMENT_PATH
  duration?: string;              // $MTX_SEGMENT_DURATION (only on complete)
}

export interface StreamHookPayload {
  event: 'ready' | 'not_ready';
  path: string;                   // $MTX_PATH
  sourceType?: string;            // $MTX_SOURCE_TYPE
  sourceId?: string;              // $MTX_SOURCE_ID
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
  | Command
  | { type: string; [key: string]: any };  // For speech_event broadcasts etc.

// =============================================================================
// SESSION & SERVER CONFIG
// =============================================================================

export interface StreamSession {
  streamId: string;
  sessionId: string;
  startTime: Date;
  startTimestamp: number;           // Server timestamp when session started
  streamStartTime: number | null;   // Device timestamp when RTMP started (for video_ms)
  endedAt: number | null;
  logFilePath: string;
  logQueue: Promise<void>;         // Ordered writes, including header initialization
  headerWritten: boolean;           // Whether session_header has been written
  wizards: Set<any>;                // Set of wizard WebSocket connections
  device: any | null;               // Device WebSocket connection
}

export interface ServerConfig {
  port: number;
  recordingsPath: string;
  heartbeatIntervalMs: number;
  heartbeatTimeoutMs: number;
}
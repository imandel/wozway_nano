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
  ageMs?: number;              // Acquisition-to-emission age on the phone
  elapsedRealtimeMs?: number;  // Acquisition clock (phone boot-relative)
  timestamp: number;           // Client acquisition timestamp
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
  | 'device_event'
  | 'preview_capture'
  | 'preview_calibration'
  | 'camera_up'
  | 'device_management'
  | 'session_mode'
  | 'analysis'
  | 'analysis_source';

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
  session_phase?: string;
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

export interface DeviceEventEntry extends LogEntryBase {
  type: 'device_event';
  event: 'connected' | 'disconnected';
  connection_id?: number;
}

export interface SessionEndEntry extends LogEntryBase {
  type: 'session_end';
  reason: string;
}

/** Analyzer result as logged (docs/frame-stamp.md §3). */
export interface AnalysisLogEntry extends LogEntryBase, Omit<AnalysisMessage, 'type'> {
  type: 'analysis';
}

export type LogEntry =
  | AnalysisLogEntry
  | { type: 'preview_capture' | 'device_management' | 'camera_status' | 'preview_calibration' | 'camera_up' | 'session_mode' | 'analysis_source'; server_timestamp: number; [key: string]: any }
  | SessionEndEntry
  | SessionHeaderEntry
  | SensorLogEntry
  | StreamLifecycleEntry
  | SpeechEventEntry
  | DeviceEventEntry;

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
  cameraUsb?: 'present' | 'absent' | 'multiple' | 'unknown';
  cameraPhase?: 'IDLE' | 'WAKING' | 'CONNECTING' | 'CONNECTED' | 'SHUTTING_DOWN' | 'SHUTDOWN' | 'STOPPING' | 'FAILED' | 'RELEASE_FAILED';
  cameraAutoConnect?: boolean;
  stream: StreamState;
  streamStartTime?: number | null;  // Epoch ms for this publication's first delivered camera frame
  cameraTimestampMs?: number;       // Camera clock sync anchor
  micRoute?: 'phone' | 'bluetooth' | 'wired';
  /** Exact LiveKit video publication; calibration must never migrate to a replacement track. */
  videoTrackId?: string;
  /** Camera IMU in the exact packed-preview ray frame; not phone sensors. */
  cameraUp?: { profile: string; status: string; up: number[] | null; cameraTimeMs: number | null; alignmentTimeMs: number | null } | null;
  /** The camera's own per-lens calibration and sensor-to-preview crop, when it reports them. */
  calibration?: {
    offsetV1?: string | null; offsetV2?: string | null; offsetV3?: string | null; offsetV6?: string | null;
    state?: number; detectedType?: number;
    srcWidth?: number; srcHeight?: number; dstWidth?: number; dstHeight?: number;
    cropOffsetX?: number; cropOffsetY?: number;
    stabOffset?: string | null; previewWidth?: number; previewHeight?: number; previewFps?: number;
  };
  session?: 'idle' | 'starting' | 'active' | 'ending' | 'error';
  masterRecordingId?: string;
  /** Demo session started with start_live_only: live view only, no SD recording. */
  liveOnly?: boolean;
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
// ANALYSIS (from an analyzer's wizard connection to the other wizards; docs/frame-stamp.md)
// =============================================================================

/** [yaw, pitch] in degrees, camera frame of frontend/projection-math.js (yaw 0 = front lens axis). */
export type Direction = [number, number];

export type AnalysisShape =
  | { points: Direction[]; color?: string; size?: number }   // 1–64 directions; size 1–20
  | { line: Direction[]; color?: string; width?: number }    // 2–64 directions; width 1–10
  | { label: string; at: Direction; color?: string };        // label ≤ 80 characters

export interface AnalysisMessage {
  type: 'analysis';
  source: string;                 // ^[a-z0-9][a-z0-9._-]{0,39}$
  kind: 'frame' | 'event';
  name?: string;                  // events: what happened (e.g. "picked_up"); same pattern as source
  frame: number | null;           // stamp of the analyzed frame (uint32), null when it had none
  at: number;                     // analyzer epoch ms when the result was produced
  shapes: AnalysisShape[];        // ≤ 64
  data?: Record<string, unknown>; // ≤ 8 KB serialized; logged and relayed, not drawn
}

/** As relayed to the other wizard connections. */
export interface AnalysisRelayMessage extends AnalysisMessage {
  server_timestamp: number;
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
  | 'read_camera_clock' | 'read_camera_calibration'
  | 'list_camera_files'
  | 'list_recordings'
  | 'set_recording_profile'
  | 'set_live_resolution'
  | 'sync_recordings'
  | 'delete_archived_recordings'
  | 'format_storage'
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
  resolution?: 'standard' | 'full';
  offset?: number;
  percent?: number;
  releaseId?: string;
  /** Camera serial retyped by the operator; only for format_storage. */
  confirm?: string;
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
  streamStartTime: number | null;   // First publication anchor within the SD session
  masterRecordingId?: string;
  endedAt: number | null;
  logFilePath: string;
  logQueue: Promise<void>;         // Ordered writes, including header initialization
  previewCalibrationKey?: string;   // dedupe identical SDK reports; absence is a change too
  cameraUpKey?: string;
  lifecycleKey?: string;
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
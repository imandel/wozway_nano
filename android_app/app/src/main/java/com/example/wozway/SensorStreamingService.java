package com.example.wozway;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.os.IBinder;
import android.os.PowerManager;
import android.util.Log;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;

import com.example.wozway.sensor.SensorData;
import com.example.wozway.sensor.SensorDataCollector;
import com.example.wozway.websocket.WebSocketManager;

/**
 * Foreground service for continuous sensor data streaming
 */
public class SensorStreamingService extends Service implements 
        SensorDataCollector.SensorDataCallback,
        WebSocketManager.WebSocketCallback {
    
    private static final String TAG = "SensorStreamingService";
    private static final String CHANNEL_ID = "SENSOR_STREAM_CHANNEL";
    private static final int NOTIFICATION_ID = 1003;

    public static final String ACTION_START_STREAMING = "action_start_streaming";
    public static final String ACTION_STOP_STREAMING = "action_stop_streaming";
    public static final String EXTRA_STREAM_ID = "extra_stream_id";

    private PowerManager.WakeLock wakeLock;
    private boolean isStreaming = false;
    
    // Core components
    private SensorDataCollector sensorCollector;
    private WebSocketManager webSocketManager;
    private String streamId;
    
    // Statistics
    private long startTime;
    private int messagesSent = 0;
    private int errorsCount = 0;

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        Log.d(TAG, "SensorStreamingService created");

        createNotificationChannel();
        acquireWakeLock();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        Log.d(TAG, "SensorStreamingService onStartCommand: " + (intent != null ? intent.getAction() : "null"));

        // CRITICAL: Start foreground immediately to avoid crash
        startForeground(NOTIFICATION_ID, createNotification("Starting sensor streaming...", true).build());

        if (intent != null) {
            String action = intent.getAction();

            if (ACTION_START_STREAMING.equals(action)) {
                String streamId = intent.getStringExtra(EXTRA_STREAM_ID);
                startSensorStreaming(streamId);
            } else if (ACTION_STOP_STREAMING.equals(action)) {
                stopSensorStreaming();
            }
        }

        // Return START_STICKY to restart service if killed by system
        return START_STICKY;
    }

    private void startSensorStreaming(String streamId) {
        if (isStreaming) {
            Log.w(TAG, "Sensor streaming already started");
            return;
        }

        if (streamId == null || streamId.isEmpty()) {
            streamId = generateStreamId();
        }

        this.streamId = streamId;
        this.startTime = System.currentTimeMillis();
        this.messagesSent = 0;
        this.errorsCount = 0;

        Log.d(TAG, "Starting sensor streaming with stream ID: " + streamId);

        try {
            // Initialize WebSocket manager
            webSocketManager = new WebSocketManager(streamId, this);
            webSocketManager.connect();

            // Initialize sensor collector
            sensorCollector = new SensorDataCollector(this, streamId, this);
            sensorCollector.startCollecting();

            isStreaming = true;

            // Update notification
            updateNotification("Connecting to server...", true);

            Log.d(TAG, "Sensor streaming started successfully");

        } catch (Exception e) {
            Log.e(TAG, "Failed to start sensor streaming", e);
            stopSensorStreaming();
        }
    }

    private void stopSensorStreaming() {
        Log.d(TAG, "Stopping sensor streaming");

        isStreaming = false;

        // Stop sensor collection
        if (sensorCollector != null) {
            sensorCollector.stopCollecting();
            sensorCollector = null;
        }

        // Disconnect WebSocket
        if (webSocketManager != null) {
            webSocketManager.disconnect();
            webSocketManager = null;
        }

        // Update notification
        updateNotification("Sensor streaming stopped", false);

        // Stop foreground service after a short delay
        stopForeground(true);
        stopSelf();

        Log.d(TAG, "Sensor streaming stopped");
    }

    private String generateStreamId() {
        return "android-" + System.currentTimeMillis();
    }

    // SensorDataCollector.SensorDataCallback
    @Override
    public void onSensorDataUpdate(SensorData sensorData) {
        if (!isStreaming || webSocketManager == null) {
            return;
        }

        try {
            webSocketManager.sendSensorData(sensorData);
            messagesSent++;
            
            // Update notification periodically
            if (messagesSent % 10 == 0) {
                updateStreamingNotification();
            }
            
        } catch (Exception e) {
            Log.e(TAG, "Error sending sensor data", e);
            errorsCount++;
        }
    }

    @Override
    public void onSensorError(String error) {
        Log.e(TAG, "Sensor error: " + error);
        errorsCount++;
        updateNotification("Sensor error: " + error, true);
    }

    // WebSocketManager.WebSocketCallback
    @Override
    public void onConnected() {
        Log.d(TAG, "WebSocket connected");
        updateNotification("Streaming sensor data", true);
    }

    @Override
    public void onDisconnected() {
        Log.d(TAG, "WebSocket disconnected");
        updateNotification("Connection lost - reconnecting...", true);
    }

    @Override
    public void onError(String error) {
        Log.e(TAG, "WebSocket error: " + error);
        errorsCount++;
        updateNotification("Connection error: " + error, true);
    }

    @Override
    public void onMessageReceived(String message) {
        Log.d(TAG, "Server message: " + message);
        // Could parse server responses here if needed
    }

    private void createNotificationChannel() {
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "Sensor Streaming Service",
                NotificationManager.IMPORTANCE_LOW
        );
        channel.setDescription("Streams sensor data to server in background");
        channel.enableLights(false);
        channel.enableVibration(false);
        channel.setShowBadge(false);

        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager != null) {
            manager.createNotificationChannel(channel);
        }
    }

    private NotificationCompat.Builder createNotification(String content, boolean isActive) {
        Intent intent = new Intent(this, LiveActivity.class);
        intent.setFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent pendingIntent = PendingIntent.getActivity(
                this, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        return new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle("Wozway Sensor Streaming")
                .setContentText(content)
                .setContentIntent(pendingIntent)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setOnlyAlertOnce(true)
                .setCategory(NotificationCompat.CATEGORY_SERVICE)
                .setOngoing(isActive);
    }

    private void updateNotification(String content, boolean isActive) {
        NotificationManager notificationManager = getSystemService(NotificationManager.class);
        if (notificationManager != null) {
            notificationManager.notify(NOTIFICATION_ID, createNotification(content, isActive).build());
        }
    }

    private void updateStreamingNotification() {
        if (!isStreaming) return;

        long duration = (System.currentTimeMillis() - startTime) / 1000;
        String status = String.format("Streaming: %d msgs, %ds", messagesSent, duration);
        
        if (errorsCount > 0) {
            status += String.format(", %d errors", errorsCount);
        }

        updateNotification(status, true);
    }

    private void acquireWakeLock() {
        PowerManager powerManager = (PowerManager) getSystemService(POWER_SERVICE);
        if (powerManager != null) {
            wakeLock = powerManager.newWakeLock(
                    PowerManager.PARTIAL_WAKE_LOCK,
                    "SensorStreamingService::WakeLock"
            );
            wakeLock.acquire(10 * 60 * 1000L); // 10 minutes max
        }
    }

    private void releaseWakeLock() {
        if (wakeLock != null && wakeLock.isHeld()) {
            wakeLock.release();
        }
    }

    @Override
    public void onDestroy() {
        Log.d(TAG, "SensorStreamingService destroyed");

        // Clean up resources
        if (sensorCollector != null) {
            sensorCollector.stopCollecting();
        }
        
        if (webSocketManager != null) {
            webSocketManager.disconnect();
        }

        releaseWakeLock();
        stopForeground(true);

        super.onDestroy();
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        Log.d(TAG, "Task removed");
        super.onTaskRemoved(rootIntent);

        if (isStreaming) {
            // Restart service if streaming is active
            Intent restartService = new Intent(getApplicationContext(), this.getClass());
            restartService.setAction(ACTION_START_STREAMING);
            restartService.putExtra(EXTRA_STREAM_ID, streamId);
            getApplicationContext().startForegroundService(restartService);
        }
    }

    /**
     * Get current streaming status
     */
    public boolean isStreaming() {
        return isStreaming;
    }

    /**
     * Get current stream ID
     */
    public String getStreamId() {
        return streamId;
    }

    /**
     * Get streaming statistics
     */
    public StreamingStats getStats() {
        long duration = isStreaming ? (System.currentTimeMillis() - startTime) / 1000 : 0;
        return new StreamingStats(messagesSent, errorsCount, duration);
    }

    public static class StreamingStats {
        public final int messagesSent;
        public final int errorsCount;
        public final long durationSeconds;

        public StreamingStats(int messagesSent, int errorsCount, long durationSeconds) {
            this.messagesSent = messagesSent;
            this.errorsCount = errorsCount;
            this.durationSeconds = durationSeconds;
        }
    }
}
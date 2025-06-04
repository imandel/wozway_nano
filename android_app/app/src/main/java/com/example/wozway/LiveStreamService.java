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

public class LiveStreamService extends Service {
    private static final String TAG = "LiveStreamService";
    private static final String CHANNEL_ID = "LIVE_STREAM_CHANNEL";
    private static final int NOTIFICATION_ID = 1002;

    public static final String ACTION_START_LIVE = "action_start_live";
    public static final String ACTION_STOP_LIVE = "action_stop_live";

    public static final String EXTRA_RTMP_URL = "extra_rtmp_url";
    public static final String EXTRA_FPS = "extra_fps";
    public static final String EXTRA_BITRATE = "extra_bitrate";

    private PowerManager.WakeLock wakeLock;
    private boolean isStreaming = false;

    // WebRTC Audio Manager
    private WebRTCAudioManager audioManager;

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        Log.d(TAG, "LiveStreamService created");

        createNotificationChannel();
        acquireWakeLock();

        // Initialize WebRTC audio manager
        audioManager = new WebRTCAudioManager(this);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        Log.d(TAG, "LiveStreamService onStartCommand: " + (intent != null ? intent.getAction() : "null"));

        // CRITICAL: Start foreground immediately to avoid crash
        startForeground(NOTIFICATION_ID, createNotification("Starting live stream...", true).build());

        if (intent != null) {
            String action = intent.getAction();

            if (ACTION_START_LIVE.equals(action)) {
                String rtmpUrl = intent.getStringExtra(EXTRA_RTMP_URL);
                int fps = intent.getIntExtra(EXTRA_FPS, 24);
                int bitrate = intent.getIntExtra(EXTRA_BITRATE, 8);
                startLiveStreamService(rtmpUrl, fps, bitrate);
            } else if (ACTION_STOP_LIVE.equals(action)) {
                stopLiveStreamService();
            }
        }

        // Return START_STICKY to restart service if killed by system
        return START_STICKY;
    }

    private void startLiveStreamService(String rtmpUrl, int fps, int bitrate) {
        Log.d(TAG, "Starting live stream service - RTMP: " + rtmpUrl);

        isStreaming = true;

        // Start WebRTC audio reception
        try {
            audioManager.startAudio();
            Log.d(TAG, "WebRTC audio started successfully");
        } catch (Exception e) {
            Log.e(TAG, "Failed to start WebRTC audio", e);
            // Continue with video streaming even if audio fails
        }

        // Update notification to show active streaming
        NotificationManager notificationManager = getSystemService(NotificationManager.class);
        if (notificationManager != null) {
            String message = "Live streaming to: " + getShortUrl(rtmpUrl);
            if (audioManager.isAudioActive()) {
                message += " (with audio)";
            }
            notificationManager.notify(NOTIFICATION_ID, createNotification(message, true).build());
        }

        Log.d(TAG, "Live stream service started successfully");
    }

    private void stopLiveStreamService() {
        Log.d(TAG, "Stopping live stream service");

        isStreaming = false;

        // Stop WebRTC audio
        try {
            if (audioManager != null) {
                audioManager.stopAudio();
                Log.d(TAG, "WebRTC audio stopped successfully");
            }
        } catch (Exception e) {
            Log.e(TAG, "Error stopping WebRTC audio", e);
        }

        // Update notification to show stopped state
        NotificationManager notificationManager = getSystemService(NotificationManager.class);
        if (notificationManager != null) {
            notificationManager.notify(NOTIFICATION_ID, createNotification("Live stream stopped", false).build());
        }

        // Stop foreground service after a short delay
        stopForeground(true);
        stopSelf();

        Log.d(TAG, "Live stream service stopped");
    }

    private void createNotificationChannel() {
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "Live Stream Service",
                NotificationManager.IMPORTANCE_LOW
        );
        channel.setDescription("Keeps live stream and audio active when screen is locked");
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
                .setContentTitle("Wozway Live Stream")
                .setContentText(content)
                .setContentIntent(pendingIntent)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setOnlyAlertOnce(true)
                .setCategory(NotificationCompat.CATEGORY_SERVICE)
                .setOngoing(isActive);
    }

    private String getShortUrl(String url) {
        if (url == null) return "Unknown";
        try {
            if (url.startsWith("rtmp://")) {
                String withoutProtocol = url.substring(7);
                int slashIndex = withoutProtocol.indexOf('/');
                if (slashIndex > 0) {
                    return withoutProtocol.substring(0, slashIndex);
                }
                return withoutProtocol;
            }
            return url;
        } catch (Exception e) {
            return "Stream Server";
        }
    }

    private void acquireWakeLock() {
        PowerManager powerManager = (PowerManager) getSystemService(POWER_SERVICE);
        if (powerManager != null) {
            wakeLock = powerManager.newWakeLock(
                    PowerManager.PARTIAL_WAKE_LOCK,
                    "LiveStreamService::WakeLock"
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
        Log.d(TAG, "LiveStreamService destroyed");

        // Clean up audio manager
        if (audioManager != null) {
            audioManager.stopAudio();
            audioManager = null;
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
            restartService.setAction(ACTION_START_LIVE);
            getApplicationContext().startForegroundService(restartService);
        }
    }

    /**
     * Get audio manager for status checking
     */
    public WebRTCAudioManager getAudioManager() {
        return audioManager;
    }
}
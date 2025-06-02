package com.example.wozway;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.os.IBinder;
import android.os.PowerManager;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import com.example.wozway.LiveActivity;


public class LiveStreamService extends Service {

    private static final String CHANNEL_ID = "LIVE_STREAM_CHANNEL";
    private static final int NOTIFICATION_ID = 1002;

    public static final String ACTION_START_LIVE = "action_start_live";
    public static final String ACTION_STOP_LIVE = "action_stop_live";

    public static final String EXTRA_RTMP_URL = "extra_rtmp_url";
    public static final String EXTRA_FPS = "extra_fps";
    public static final String EXTRA_BITRATE = "extra_bitrate";

    private PowerManager.WakeLock wakeLock;
    private boolean isStreaming = false;

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        createNotificationChannel();
        acquireWakeLock();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        // CRITICAL: Start foreground immediately to avoid crash
        startForeground(NOTIFICATION_ID, createNotification("Starting live stream...", true).build());

        if (intent != null) {
            String action = intent.getAction();

            if (ACTION_START_LIVE.equals(action)) {

                startLiveStreamService();
            } else if (ACTION_STOP_LIVE.equals(action)) {
                stopLiveStreamService();
            }
        }

        // Return START_STICKY to restart service if killed by system
        return START_STICKY;
    }

    private void startLiveStreamService() {
        isStreaming = true;

        // Update notification to show active streaming
        NotificationManager notificationManager = getSystemService(NotificationManager.class);
        notificationManager.notify(NOTIFICATION_ID, createNotification("Live streaming active", true).build());

        // Keep camera connection alive
        // The actual streaming is handled by the LiveActivity,
        // this service just maintains the app lifecycle
    }

    private void stopLiveStreamService() {
        isStreaming = false;

        // Update notification to show stopped state
        NotificationManager notificationManager = getSystemService(NotificationManager.class);
        notificationManager.notify(NOTIFICATION_ID, createNotification("Live stream stopped", false).build());

        // Stop foreground service after a short delay
        stopForeground(true);
        stopSelf();
    }

    private void createNotificationChannel() {
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "Live Stream Service",
                NotificationManager.IMPORTANCE_LOW
        );
        channel.setDescription("Keeps live stream active when screen is locked");
        channel.enableLights(false);
        channel.enableVibration(false);
        channel.setShowBadge(false);

        NotificationManager manager = getSystemService(NotificationManager.class);
        manager.createNotificationChannel(channel);
    }

    private NotificationCompat.Builder createNotification(String content, boolean isActive) {
        Intent intent = new Intent(this, LiveActivity.class);
        intent.setFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent pendingIntent = PendingIntent.getActivity(
                this, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        NotificationCompat.Builder builder = new NotificationCompat.Builder(this, CHANNEL_ID)
//                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle("Live Stream")
                .setContentText(content)
                .setContentIntent(pendingIntent)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setOnlyAlertOnce(true)
                .setCategory(NotificationCompat.CATEGORY_SERVICE)
                .setOngoing(isActive);

        if (isActive) {
            // Add stop action for active streams
            Intent stopIntent = new Intent(this, LiveStreamService.class);
            stopIntent.setAction(ACTION_STOP_LIVE);


//            builder.addAction(R.drawable.ic_stop, "Stop Stream", stopPendingIntent);
        }

        return builder;
    }

    private void acquireWakeLock() {
        PowerManager powerManager = (PowerManager) getSystemService(POWER_SERVICE);
        wakeLock = powerManager.newWakeLock(
                PowerManager.PARTIAL_WAKE_LOCK,
                "LiveStreamService::WakeLock"
        );
        wakeLock.acquire(10 * 60 * 1000L); // 10 minutes max
    }

    private void releaseWakeLock() {
        if (wakeLock != null && wakeLock.isHeld()) {
            wakeLock.release();
        }
    }

    @Override
    public void onDestroy() {
        super.onDestroy();
        releaseWakeLock();

        // Ensure we stop foreground service
        stopForeground(true);
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        super.onTaskRemoved(rootIntent);

        // If the task is removed and we're streaming, try to maintain connection
        if (isStreaming) {
            // Restart the service to keep it running
            Intent restartService = new Intent(getApplicationContext(), this.getClass());
            restartService.setAction(ACTION_START_LIVE);
            getApplicationContext().startForegroundService(restartService);
        }
    }
}
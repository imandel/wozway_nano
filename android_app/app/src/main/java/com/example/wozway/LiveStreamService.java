package com.example.wozway;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.os.IBinder;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;

public class LiveStreamService extends Service {

    private static final String CHANNEL_ID = "LIVE_STREAM_CHANNEL";
    private static final int NOTIFICATION_ID = 2001;

    // Intent actions
    public static final String ACTION_START_LIVE = "com.example.wozway.START_LIVE";
    public static final String ACTION_STOP_LIVE = "com.example.wozway.STOP_LIVE";

    // Intent extras
    public static final String EXTRA_RTMP_URL = "rtmp_url";
    public static final String EXTRA_FPS = "fps";
    public static final String EXTRA_BITRATE = "bitrate";

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        createNotificationChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null) {
            String action = intent.getAction();

            if (ACTION_START_LIVE.equals(action)) {
                String rtmpUrl = intent.getStringExtra(EXTRA_RTMP_URL);
                int fps = intent.getIntExtra(EXTRA_FPS, 24);
                int bitrate = intent.getIntExtra(EXTRA_BITRATE, 8);

                startForegroundService(rtmpUrl, fps, bitrate);

            } else if (ACTION_STOP_LIVE.equals(action)) {
                stopForeground(true);
                stopSelf();
            }
        }

        // Restart service if killed by system
        return START_STICKY;
    }

    private void createNotificationChannel() {
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "Live Streaming Service",
                NotificationManager.IMPORTANCE_LOW
        );
        channel.setDescription("Keeps live streaming active in background");
        channel.enableLights(false);
        channel.enableVibration(false);

        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager != null) {
            manager.createNotificationChannel(channel);
        }
    }

    private void startForegroundService(String rtmpUrl, int fps, int bitrate) {
        Intent intent = new Intent(this, LiveActivity.class);
        PendingIntent pendingIntent = PendingIntent.getActivity(
                this, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        Notification notification = new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.mipmap.ic_launcher) // You might want to create a custom icon
                .setContentTitle("Wozway Live Streaming")
                .setContentText("Streaming to: " + getShortUrl(rtmpUrl))
                .setSubText(fps + "fps • " + bitrate + "Mbps")
                .setContentIntent(pendingIntent)
                .setAutoCancel(false)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setOnlyAlertOnce(true)
                .setCategory(NotificationCompat.CATEGORY_SERVICE)
                .setOngoing(true)
                .build();

        startForeground(NOTIFICATION_ID, notification);
    }

    private String getShortUrl(String url) {
        if (url == null) return "Unknown";

        // Extract just the domain/host part for display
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

    @Override
    public void onDestroy() {
        super.onDestroy();
        stopForeground(true);
    }
}
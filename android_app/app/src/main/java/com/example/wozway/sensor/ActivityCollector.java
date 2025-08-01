package com.example.wozway.sensor;

import android.Manifest;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.util.Log;

import androidx.core.app.ActivityCompat;

import com.google.android.gms.location.ActivityRecognition;
import com.google.android.gms.location.ActivityRecognitionClient;
import com.google.android.gms.location.ActivityTransition;
import com.google.android.gms.location.ActivityTransitionRequest;
import com.google.android.gms.location.DetectedActivity;

import java.util.ArrayList;
import java.util.List;

/**
 * Collects activity recognition data using Google Play Services
 */
public class ActivityCollector {
    private static final String TAG = "ActivityCollector";
    
    // Activity recognition settings
    private static final long UPDATE_INTERVAL_MS = 5000; // 5 seconds
    private static final String ACTION_ACTIVITY_UPDATE = "com.example.wozway.ACTIVITY_UPDATE";
    
    private Context context;
    private ActivityRecognitionClient activityRecognitionClient;
    private PendingIntent activityPendingIntent;
    private ActivityDataCallback dataCallback;
    private boolean isCollecting = false;
    
    // Current activity state
    private ActivityType currentActivity = ActivityType.UNKNOWN;
    private int currentConfidence = 0;
    
    // Broadcast receiver for activity updates
    private BroadcastReceiver activityReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (ACTION_ACTIVITY_UPDATE.equals(intent.getAction())) {
                handleActivityUpdate(intent);
            }
        }
    };

    public interface ActivityDataCallback {
        void onActivityUpdate(ActivityType activity, int confidence);
        void onActivityError(String error);
    }

    public ActivityCollector(Context context, ActivityDataCallback callback) {
        this.context = context;
        this.dataCallback = callback;
        this.activityRecognitionClient = ActivityRecognition.getClient(context);
        
        setupPendingIntent();
    }

    private void setupPendingIntent() {
        Intent intent = new Intent(ACTION_ACTIVITY_UPDATE);
        activityPendingIntent = PendingIntent.getBroadcast(
                context, 
                0, 
                intent, 
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_MUTABLE
        );
    }

    public void startCollecting() {
        if (isCollecting) {
            Log.w(TAG, "Activity recognition already started");
            return;
        }

        if (!hasActivityRecognitionPermission()) {
            String error = "Activity recognition permission not granted";
            Log.e(TAG, error);
            if (dataCallback != null) {
                dataCallback.onActivityError(error);
            }
            return;
        }

        // Register broadcast receiver
        IntentFilter filter = new IntentFilter(ACTION_ACTIVITY_UPDATE);
        context.registerReceiver(activityReceiver, filter, Context.RECEIVER_NOT_EXPORTED);

        // Start activity recognition
        activityRecognitionClient.requestActivityUpdates(UPDATE_INTERVAL_MS, activityPendingIntent)
                .addOnSuccessListener(aVoid -> {
                    isCollecting = true;
                    Log.d(TAG, "Activity recognition started successfully");
                })
                .addOnFailureListener(e -> {
                    String error = "Failed to start activity recognition: " + e.getMessage();
                    Log.e(TAG, error, e);
                    if (dataCallback != null) {
                        dataCallback.onActivityError(error);
                    }
                });
    }

    public void stopCollecting() {
        if (!isCollecting) {
            Log.w(TAG, "Activity recognition not started");
            return;
        }

        // Stop activity recognition
        activityRecognitionClient.removeActivityUpdates(activityPendingIntent)
                .addOnSuccessListener(aVoid -> {
                    isCollecting = false;
                    Log.d(TAG, "Activity recognition stopped successfully");
                })
                .addOnFailureListener(e -> {
                    Log.e(TAG, "Failed to stop activity recognition", e);
                });

        // Unregister broadcast receiver
        try {
            context.unregisterReceiver(activityReceiver);
        } catch (IllegalArgumentException e) {
            Log.w(TAG, "Receiver not registered", e);
        }
    }

    public boolean isCollecting() {
        return isCollecting;
    }

    public ActivityType getCurrentActivity() {
        return currentActivity;
    }

    public int getCurrentConfidence() {
        return currentConfidence;
    }

    private void handleActivityUpdate(Intent intent) {
        if (com.google.android.gms.location.ActivityRecognitionResult.hasResult(intent)) {
            com.google.android.gms.location.ActivityRecognitionResult result = 
                    com.google.android.gms.location.ActivityRecognitionResult.extractResult(intent);
            
            if (result != null) {
                DetectedActivity mostProbableActivity = result.getMostProbableActivity();
                
                if (mostProbableActivity != null) {
                    ActivityType activityType = ActivityType.fromDetectedActivity(mostProbableActivity.getType());
                    int confidence = mostProbableActivity.getConfidence();
                    
                    Log.d(TAG, "Activity detected: " + activityType + " (confidence: " + confidence + "%)");
                    
                    // Update current state
                    currentActivity = activityType;
                    currentConfidence = confidence;
                    
                    // Notify callback
                    if (dataCallback != null) {
                        dataCallback.onActivityUpdate(activityType, confidence);
                    }
                    
                    // Log all probable activities for debugging
                    List<DetectedActivity> probableActivities = result.getProbableActivities();
                    for (DetectedActivity activity : probableActivities) {
                        ActivityType type = ActivityType.fromDetectedActivity(activity.getType());
                        Log.d(TAG, "  - " + type + ": " + activity.getConfidence() + "%");
                    }
                }
            }
        }
    }

    private boolean hasActivityRecognitionPermission() {
        // For Android 10 (API 29) and above, we need ACTIVITY_RECOGNITION permission
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.Q) {
            return ActivityCompat.checkSelfPermission(context, Manifest.permission.ACTIVITY_RECOGNITION) 
                    == PackageManager.PERMISSION_GRANTED;
        }
        // For older versions, no special permission needed
        return true;
    }

    /**
     * Request a one-time activity recognition update
     */
    public void requestSingleUpdate() {
        if (!hasActivityRecognitionPermission()) {
            if (dataCallback != null) {
                dataCallback.onActivityError("Activity recognition permission not granted");
            }
            return;
        }

        // Create a one-time pending intent
        Intent intent = new Intent(ACTION_ACTIVITY_UPDATE + "_SINGLE");
        PendingIntent singlePendingIntent = PendingIntent.getBroadcast(
                context, 
                1, 
                intent, 
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_MUTABLE
        );

        // Register temporary receiver
        BroadcastReceiver singleReceiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                handleActivityUpdate(intent);
                context.unregisterReceiver(this);
            }
        };

        IntentFilter filter = new IntentFilter(ACTION_ACTIVITY_UPDATE + "_SINGLE");
        context.registerReceiver(singleReceiver, filter, Context.RECEIVER_NOT_EXPORTED);

        // Request single update
        activityRecognitionClient.requestActivityUpdates(0, singlePendingIntent)
                .addOnSuccessListener(aVoid -> {
                    Log.d(TAG, "Single activity update requested");
                    // Remove the update request after a short delay
                    new android.os.Handler().postDelayed(() -> {
                        activityRecognitionClient.removeActivityUpdates(singlePendingIntent);
                    }, 2000);
                })
                .addOnFailureListener(e -> {
                    Log.e(TAG, "Failed to request single activity update", e);
                    try {
                        context.unregisterReceiver(singleReceiver);
                    } catch (IllegalArgumentException ignored) {}
                });
    }
}
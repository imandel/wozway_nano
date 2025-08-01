package com.example.wozway.sensor;

import android.content.Context;
import android.util.Log;

/**
 * Aggregates sensor data from location, IMU, and activity recognition
 */
public class SensorDataCollector implements 
        LocationCollector.LocationDataCallback,
        IMUCollector.IMUDataCallback,
        ActivityCollector.ActivityDataCallback {
    
    private static final String TAG = "SensorDataCollector";
    
    // Data collection frequency
    private static final long DATA_SEND_INTERVAL_MS = 1000; // 1 second
    
    private Context context;
    private String streamId;
    private SensorDataCallback dataCallback;
    
    // Sensor collectors
    private LocationCollector locationCollector;
    private IMUCollector imuCollector;
    private ActivityCollector activityCollector;
    
    // Current sensor data
    private LocationData currentLocation;
    private IMUData currentIMU;
    private ActivityType currentActivity = ActivityType.UNKNOWN;
    private Integer currentConfidence = 0;
    
    // Data sending control
    private long lastSendTime = 0;
    private boolean isCollecting = false;

    public interface SensorDataCallback {
        void onSensorDataUpdate(SensorData sensorData);
        void onSensorError(String error);
    }

    public SensorDataCollector(Context context, String streamId, SensorDataCallback callback) {
        this.context = context;
        this.streamId = streamId;
        this.dataCallback = callback;
        
        initializeCollectors();
    }

    private void initializeCollectors() {
        // Initialize location collector
        locationCollector = new LocationCollector(context, this);
        
        // Initialize IMU collector
        imuCollector = new IMUCollector(context, this);
        
        // Initialize activity collector
        activityCollector = new ActivityCollector(context, this);
        
        Log.d(TAG, "Sensor collectors initialized");
    }

    public void startCollecting() {
        if (isCollecting) {
            Log.w(TAG, "Sensor collection already started");
            return;
        }

        Log.d(TAG, "Starting sensor data collection");
        
        // Start all collectors
        locationCollector.startCollecting();
        imuCollector.startCollecting();
        activityCollector.startCollecting();
        
        isCollecting = true;
        Log.d(TAG, "Sensor data collection started");
    }

    public void stopCollecting() {
        if (!isCollecting) {
            Log.w(TAG, "Sensor collection not started");
            return;
        }

        Log.d(TAG, "Stopping sensor data collection");
        
        // Stop all collectors
        locationCollector.stopCollecting();
        imuCollector.stopCollecting();
        activityCollector.stopCollecting();
        
        isCollecting = false;
        Log.d(TAG, "Sensor data collection stopped");
    }

    public boolean isCollecting() {
        return isCollecting;
    }

    // LocationCollector.LocationDataCallback
    @Override
    public void onLocationUpdate(LocationData locationData) {
        currentLocation = locationData;
        Log.d(TAG, "Location updated: " + locationData.toString());
        checkAndSendData();
    }

    @Override
    public void onLocationError(String error) {
        Log.e(TAG, "Location error: " + error);
        if (dataCallback != null) {
            dataCallback.onSensorError("Location: " + error);
        }
    }

    // IMUCollector.IMUDataCallback
    @Override
    public void onIMUUpdate(IMUData imuData) {
        currentIMU = imuData;
        Log.d(TAG, "IMU updated: " + imuData.toString());
        checkAndSendData();
    }

    @Override
    public void onIMUError(String error) {
        Log.e(TAG, "IMU error: " + error);
        if (dataCallback != null) {
            dataCallback.onSensorError("IMU: " + error);
        }
    }

    // ActivityCollector.ActivityDataCallback
    @Override
    public void onActivityUpdate(ActivityType activity, int confidence) {
        currentActivity = activity;
        currentConfidence = confidence;
        Log.d(TAG, "Activity updated: " + activity + " (" + confidence + "%)");
        checkAndSendData();
    }

    @Override
    public void onActivityError(String error) {
        Log.e(TAG, "Activity error: " + error);
        if (dataCallback != null) {
            dataCallback.onSensorError("Activity: " + error);
        }
    }

    private void checkAndSendData() {
        long currentTime = System.currentTimeMillis();
        
        // Send data at regular intervals or when we have new data
        if (currentTime - lastSendTime >= DATA_SEND_INTERVAL_MS) {
            sendCurrentSensorData();
            lastSendTime = currentTime;
        }
    }

    private void sendCurrentSensorData() {
        if (!isCollecting || dataCallback == null) {
            return;
        }

        try {
            // Create sensor data with current timestamp
            SensorData sensorData = new SensorData(streamId, System.currentTimeMillis());
            
            // Add location data if available
            if (currentLocation != null) {
                sensorData.setLocation(currentLocation);
            }
            
            // Add IMU data if available
            if (currentIMU != null) {
                sensorData.setImu(currentIMU);
            }
            
            // Add activity data
            sensorData.setActivity(currentActivity);
            sensorData.setConfidence(currentConfidence);
            
            // Send the aggregated data
            dataCallback.onSensorDataUpdate(sensorData);
            
            Log.d(TAG, "Sensor data sent: " + sensorData.toString());
            
        } catch (Exception e) {
            Log.e(TAG, "Error creating sensor data", e);
            if (dataCallback != null) {
                dataCallback.onSensorError("Error aggregating sensor data: " + e.getMessage());
            }
        }
    }

    /**
     * Force send current sensor data immediately
     */
    public void forceSendData() {
        sendCurrentSensorData();
    }

    /**
     * Get current sensor status
     */
    public SensorStatus getSensorStatus() {
        return new SensorStatus(
                locationCollector.isCollecting(),
                imuCollector.isCollecting(),
                activityCollector.isCollecting(),
                currentLocation != null,
                currentIMU != null,
                currentActivity != ActivityType.UNKNOWN
        );
    }

    /**
     * Sensor status information
     */
    public static class SensorStatus {
        public final boolean locationCollecting;
        public final boolean imuCollecting;
        public final boolean activityCollecting;
        public final boolean hasLocationData;
        public final boolean hasIMUData;
        public final boolean hasActivityData;

        public SensorStatus(boolean locationCollecting, boolean imuCollecting, boolean activityCollecting,
                          boolean hasLocationData, boolean hasIMUData, boolean hasActivityData) {
            this.locationCollecting = locationCollecting;
            this.imuCollecting = imuCollecting;
            this.activityCollecting = activityCollecting;
            this.hasLocationData = hasLocationData;
            this.hasIMUData = hasIMUData;
            this.hasActivityData = hasActivityData;
        }

        @Override
        public String toString() {
            return String.format("SensorStatus{loc:%s/%s, imu:%s/%s, act:%s/%s}",
                    locationCollecting ? "ON" : "OFF", hasLocationData ? "DATA" : "NO_DATA",
                    imuCollecting ? "ON" : "OFF", hasIMUData ? "DATA" : "NO_DATA",
                    activityCollecting ? "ON" : "OFF", hasActivityData ? "DATA" : "NO_DATA");
        }
    }
}
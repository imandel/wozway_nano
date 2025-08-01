package com.example.wozway.sensor;

import android.content.Context;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.util.Log;

/**
 * Collects IMU data (accelerometer, gyroscope, magnetometer) from device sensors
 */
public class IMUCollector implements SensorEventListener {
    private static final String TAG = "IMUCollector";
    
    // Sensor sampling rate
    private static final int SENSOR_DELAY = SensorManager.SENSOR_DELAY_GAME; // ~50Hz
    
    private SensorManager sensorManager;
    private Sensor accelerometer;
    private Sensor gyroscope;
    private Sensor magnetometer;
    
    private IMUDataCallback dataCallback;
    private boolean isCollecting = false;
    
    // Latest sensor values
    private float[] accelValues = new float[3];
    private float[] gyroValues = new float[3];
    private float[] magValues = null; // Optional
    
    // Timestamps for sensor fusion
    private long lastAccelTimestamp = 0;
    private long lastGyroTimestamp = 0;
    private long lastMagTimestamp = 0;
    
    // Data update frequency control
    private static final long UPDATE_INTERVAL_NS = 50_000_000; // 50ms = 20Hz
    private long lastUpdateTime = 0;

    public interface IMUDataCallback {
        void onIMUUpdate(IMUData imuData);
        void onIMUError(String error);
    }

    public IMUCollector(Context context, IMUDataCallback callback) {
        this.dataCallback = callback;
        this.sensorManager = (SensorManager) context.getSystemService(Context.SENSOR_SERVICE);
        
        initializeSensors();
    }

    private void initializeSensors() {
        if (sensorManager == null) {
            Log.e(TAG, "SensorManager not available");
            return;
        }

        // Initialize accelerometer
        accelerometer = sensorManager.getDefaultSensor(Sensor.TYPE_ACCELEROMETER);
        if (accelerometer == null) {
            Log.w(TAG, "Accelerometer not available");
        } else {
            Log.d(TAG, "Accelerometer initialized: " + accelerometer.getName());
        }

        // Initialize gyroscope
        gyroscope = sensorManager.getDefaultSensor(Sensor.TYPE_GYROSCOPE);
        if (gyroscope == null) {
            Log.w(TAG, "Gyroscope not available");
        } else {
            Log.d(TAG, "Gyroscope initialized: " + gyroscope.getName());
        }

        // Initialize magnetometer (optional)
        magnetometer = sensorManager.getDefaultSensor(Sensor.TYPE_MAGNETIC_FIELD);
        if (magnetometer == null) {
            Log.w(TAG, "Magnetometer not available");
        } else {
            Log.d(TAG, "Magnetometer initialized: " + magnetometer.getName());
        }
    }

    public void startCollecting() {
        if (isCollecting) {
            Log.w(TAG, "IMU collection already started");
            return;
        }

        if (sensorManager == null) {
            String error = "SensorManager not available";
            Log.e(TAG, error);
            if (dataCallback != null) {
                dataCallback.onIMUError(error);
            }
            return;
        }

        boolean hasAnySensor = false;

        // Register accelerometer
        if (accelerometer != null) {
            boolean registered = sensorManager.registerListener(this, accelerometer, SENSOR_DELAY);
            if (registered) {
                Log.d(TAG, "Accelerometer listener registered");
                hasAnySensor = true;
            } else {
                Log.e(TAG, "Failed to register accelerometer listener");
            }
        }

        // Register gyroscope
        if (gyroscope != null) {
            boolean registered = sensorManager.registerListener(this, gyroscope, SENSOR_DELAY);
            if (registered) {
                Log.d(TAG, "Gyroscope listener registered");
                hasAnySensor = true;
            } else {
                Log.e(TAG, "Failed to register gyroscope listener");
            }
        }

        // Register magnetometer (optional)
        if (magnetometer != null) {
            boolean registered = sensorManager.registerListener(this, magnetometer, SENSOR_DELAY);
            if (registered) {
                Log.d(TAG, "Magnetometer listener registered");
            } else {
                Log.w(TAG, "Failed to register magnetometer listener");
            }
        }

        if (!hasAnySensor) {
            String error = "No IMU sensors available (accelerometer or gyroscope required)";
            Log.e(TAG, error);
            if (dataCallback != null) {
                dataCallback.onIMUError(error);
            }
            return;
        }

        isCollecting = true;
        Log.d(TAG, "IMU collection started");
    }

    public void stopCollecting() {
        if (!isCollecting) {
            Log.w(TAG, "IMU collection not started");
            return;
        }

        if (sensorManager != null) {
            sensorManager.unregisterListener(this);
            Log.d(TAG, "IMU sensors unregistered");
        }

        isCollecting = false;
        Log.d(TAG, "IMU collection stopped");
    }

    public boolean isCollecting() {
        return isCollecting;
    }

    @Override
    public void onSensorChanged(SensorEvent event) {
        if (!isCollecting) {
            return;
        }

        long currentTime = System.nanoTime();
        
        switch (event.sensor.getType()) {
            case Sensor.TYPE_ACCELEROMETER:
                System.arraycopy(event.values, 0, accelValues, 0, 3);
                lastAccelTimestamp = currentTime;
                break;
                
            case Sensor.TYPE_GYROSCOPE:
                System.arraycopy(event.values, 0, gyroValues, 0, 3);
                lastGyroTimestamp = currentTime;
                break;
                
            case Sensor.TYPE_MAGNETIC_FIELD:
                if (magValues == null) {
                    magValues = new float[3];
                }
                System.arraycopy(event.values, 0, magValues, 0, 3);
                lastMagTimestamp = currentTime;
                break;
        }

        // Send update if enough time has passed and we have both accel and gyro data
        if (currentTime - lastUpdateTime >= UPDATE_INTERVAL_NS && 
            lastAccelTimestamp > 0 && lastGyroTimestamp > 0) {
            
            sendIMUUpdate();
            lastUpdateTime = currentTime;
        }
    }

    @Override
    public void onAccuracyChanged(Sensor sensor, int accuracy) {
        Log.d(TAG, "Sensor accuracy changed: " + sensor.getName() + " accuracy=" + accuracy);
    }

    private void sendIMUUpdate() {
        try {
            // Create copies of the arrays to avoid concurrent modification
            float[] accel = new float[3];
            float[] gyro = new float[3];
            float[] mag = null;
            
            System.arraycopy(accelValues, 0, accel, 0, 3);
            System.arraycopy(gyroValues, 0, gyro, 0, 3);
            
            if (magValues != null) {
                mag = new float[3];
                System.arraycopy(magValues, 0, mag, 0, 3);
            }

            IMUData imuData = new IMUData(accel, gyro, mag);
            
            if (dataCallback != null) {
                dataCallback.onIMUUpdate(imuData);
            }
            
        } catch (Exception e) {
            Log.e(TAG, "Error creating IMU data", e);
            if (dataCallback != null) {
                dataCallback.onIMUError("Error processing IMU data: " + e.getMessage());
            }
        }
    }

    public boolean hasAccelerometer() {
        return accelerometer != null;
    }

    public boolean hasGyroscope() {
        return gyroscope != null;
    }

    public boolean hasMagnetometer() {
        return magnetometer != null;
    }
}
package com.example.wozway.sensor;

import java.util.Arrays;

/**
 * IMU data model matching server TypeScript interface
 */
public class IMUData {
    private float[] accel = new float[3];  // x, y, z acceleration
    private float[] gyro = new float[3];   // x, y, z gyroscope
    private float[] mag;                   // x, y, z magnetometer (optional)

    public IMUData() {}

    public IMUData(float[] accel, float[] gyro) {
        this.accel = Arrays.copyOf(accel, 3);
        this.gyro = Arrays.copyOf(gyro, 3);
    }

    public IMUData(float[] accel, float[] gyro, float[] mag) {
        this.accel = Arrays.copyOf(accel, 3);
        this.gyro = Arrays.copyOf(gyro, 3);
        if (mag != null) {
            this.mag = Arrays.copyOf(mag, 3);
        }
    }

    // Getters and setters
    public float[] getAccel() { return accel; }
    public void setAccel(float[] accel) { 
        this.accel = Arrays.copyOf(accel, 3); 
    }

    public float[] getGyro() { return gyro; }
    public void setGyro(float[] gyro) { 
        this.gyro = Arrays.copyOf(gyro, 3); 
    }

    public float[] getMag() { return mag; }
    public void setMag(float[] mag) { 
        this.mag = mag != null ? Arrays.copyOf(mag, 3) : null; 
    }

    @Override
    public String toString() {
        return String.format("IMUData{accel=%s, gyro=%s, mag=%s}",
                Arrays.toString(accel), Arrays.toString(gyro), 
                mag != null ? Arrays.toString(mag) : "null");
    }
}
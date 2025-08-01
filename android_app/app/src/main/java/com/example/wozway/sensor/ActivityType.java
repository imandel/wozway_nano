package com.example.wozway.sensor;

import com.google.android.gms.location.DetectedActivity;

/**
 * Activity type enum matching Android's DetectedActivity and server TypeScript interface
 */
public enum ActivityType {
    IN_VEHICLE("IN_VEHICLE", DetectedActivity.IN_VEHICLE),
    ON_BICYCLE("ON_BICYCLE", DetectedActivity.ON_BICYCLE),
    ON_FOOT("ON_FOOT", DetectedActivity.ON_FOOT),
    RUNNING("RUNNING", DetectedActivity.RUNNING),
    STILL("STILL", DetectedActivity.STILL),
    WALKING("WALKING", DetectedActivity.WALKING),
    TILTING("TILTING", DetectedActivity.TILTING),
    UNKNOWN("UNKNOWN", DetectedActivity.UNKNOWN);

    private final String value;
    private final int detectedActivityType;

    ActivityType(String value, int detectedActivityType) {
        this.value = value;
        this.detectedActivityType = detectedActivityType;
    }

    public String getValue() {
        return value;
    }

    public int getDetectedActivityType() {
        return detectedActivityType;
    }

    public static ActivityType fromDetectedActivity(int detectedActivityType) {
        for (ActivityType type : ActivityType.values()) {
            if (type.detectedActivityType == detectedActivityType) {
                return type;
            }
        }
        return UNKNOWN;
    }

    public static ActivityType fromValue(String value) {
        for (ActivityType type : ActivityType.values()) {
            if (type.value.equals(value)) {
                return type;
            }
        }
        return UNKNOWN;
    }

    @Override
    public String toString() {
        return value;
    }
}
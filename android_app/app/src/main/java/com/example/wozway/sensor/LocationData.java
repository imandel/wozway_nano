package com.example.wozway.sensor;

/**
 * Location data model matching server TypeScript interface
 */
public class LocationData {
    private double lat;
    private double lng;
    private double speed;        // m/s
    private double bearing;      // degrees from north
    private double accuracy;     // meters

    public LocationData() {}

    public LocationData(double lat, double lng, double speed, double bearing, double accuracy) {
        this.lat = lat;
        this.lng = lng;
        this.speed = speed;
        this.bearing = bearing;
        this.accuracy = accuracy;
    }

    // Getters and setters
    public double getLat() { return lat; }
    public void setLat(double lat) { this.lat = lat; }

    public double getLng() { return lng; }
    public void setLng(double lng) { this.lng = lng; }

    public double getSpeed() { return speed; }
    public void setSpeed(double speed) { this.speed = speed; }

    public double getBearing() { return bearing; }
    public void setBearing(double bearing) { this.bearing = bearing; }

    public double getAccuracy() { return accuracy; }
    public void setAccuracy(double accuracy) { this.accuracy = accuracy; }

    @Override
    public String toString() {
        return String.format("LocationData{lat=%.6f, lng=%.6f, speed=%.1f, bearing=%.1f, accuracy=%.1f}",
                lat, lng, speed, bearing, accuracy);
    }
}
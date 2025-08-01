package com.example.wozway.sensor;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.location.Location;
import android.os.Looper;
import android.util.Log;

import androidx.core.app.ActivityCompat;

import com.google.android.gms.location.FusedLocationProviderClient;
import com.google.android.gms.location.LocationCallback;
import com.google.android.gms.location.LocationRequest;
import com.google.android.gms.location.LocationResult;
import com.google.android.gms.location.LocationServices;
import com.google.android.gms.location.Priority;

/**
 * Collects GPS location data using Google Play Services
 */
public class LocationCollector {
    private static final String TAG = "LocationCollector";
    
    // Location update settings
    private static final long UPDATE_INTERVAL_MS = 1000; // 1 second
    private static final long FASTEST_INTERVAL_MS = 500; // 0.5 seconds
    private static final float MIN_DISPLACEMENT_METERS = 0.5f; // 0.5 meters
    
    private Context context;
    private FusedLocationProviderClient fusedLocationClient;
    private LocationCallback locationCallback;
    private LocationDataCallback dataCallback;
    private boolean isCollecting = false;

    public interface LocationDataCallback {
        void onLocationUpdate(LocationData locationData);
        void onLocationError(String error);
    }

    public LocationCollector(Context context, LocationDataCallback callback) {
        this.context = context;
        this.dataCallback = callback;
        this.fusedLocationClient = LocationServices.getFusedLocationProviderClient(context);
        
        setupLocationCallback();
    }

    private void setupLocationCallback() {
        locationCallback = new LocationCallback() {
            @Override
            public void onLocationResult(LocationResult locationResult) {
                if (locationResult == null) {
                    return;
                }

                for (Location location : locationResult.getLocations()) {
                    if (location != null) {
                        LocationData locationData = convertToLocationData(location);
                        Log.d(TAG, "Location update: " + locationData.toString());
                        
                        if (dataCallback != null) {
                            dataCallback.onLocationUpdate(locationData);
                        }
                    }
                }
            }
        };
    }

    public void startCollecting() {
        if (isCollecting) {
            Log.w(TAG, "Location collection already started");
            return;
        }

        if (!hasLocationPermission()) {
            String error = "Location permission not granted";
            Log.e(TAG, error);
            if (dataCallback != null) {
                dataCallback.onLocationError(error);
            }
            return;
        }

        try {
            LocationRequest locationRequest = new LocationRequest.Builder(Priority.PRIORITY_HIGH_ACCURACY, UPDATE_INTERVAL_MS)
                    .setWaitForAccurateLocation(false)
                    .setMinUpdateIntervalMillis(FASTEST_INTERVAL_MS)
                    .setMinUpdateDistanceMeters(MIN_DISPLACEMENT_METERS)
                    .build();

            fusedLocationClient.requestLocationUpdates(locationRequest, locationCallback, Looper.getMainLooper())
                    .addOnSuccessListener(aVoid -> {
                        isCollecting = true;
                        Log.d(TAG, "Location updates started successfully");
                    })
                    .addOnFailureListener(e -> {
                        String error = "Failed to start location updates: " + e.getMessage();
                        Log.e(TAG, error, e);
                        if (dataCallback != null) {
                            dataCallback.onLocationError(error);
                        }
                    });

        } catch (SecurityException e) {
            String error = "Location permission denied: " + e.getMessage();
            Log.e(TAG, error, e);
            if (dataCallback != null) {
                dataCallback.onLocationError(error);
            }
        }
    }

    public void stopCollecting() {
        if (!isCollecting) {
            Log.w(TAG, "Location collection not started");
            return;
        }

        fusedLocationClient.removeLocationUpdates(locationCallback)
                .addOnSuccessListener(aVoid -> {
                    isCollecting = false;
                    Log.d(TAG, "Location updates stopped successfully");
                })
                .addOnFailureListener(e -> {
                    Log.e(TAG, "Failed to stop location updates", e);
                });
    }

    public boolean isCollecting() {
        return isCollecting;
    }

    private boolean hasLocationPermission() {
        return ActivityCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED ||
               ActivityCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    private LocationData convertToLocationData(Location location) {
        double lat = location.getLatitude();
        double lng = location.getLongitude();
        double speed = location.hasSpeed() ? location.getSpeed() : 0.0; // m/s
        double bearing = location.hasBearing() ? location.getBearing() : 0.0; // degrees
        double accuracy = location.hasAccuracy() ? location.getAccuracy() : 0.0; // meters

        return new LocationData(lat, lng, speed, bearing, accuracy);
    }

    public void getLastKnownLocation(LocationDataCallback callback) {
        if (!hasLocationPermission()) {
            callback.onLocationError("Location permission not granted");
            return;
        }

        try {
            fusedLocationClient.getLastLocation()
                    .addOnSuccessListener(location -> {
                        if (location != null) {
                            LocationData locationData = convertToLocationData(location);
                            callback.onLocationUpdate(locationData);
                        } else {
                            callback.onLocationError("No last known location available");
                        }
                    })
                    .addOnFailureListener(e -> {
                        callback.onLocationError("Failed to get last location: " + e.getMessage());
                    });
        } catch (SecurityException e) {
            callback.onLocationError("Location permission denied: " + e.getMessage());
        }
    }
}
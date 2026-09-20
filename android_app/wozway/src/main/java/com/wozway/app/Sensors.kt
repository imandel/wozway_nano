package com.wozway.app

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import android.os.Looper
import android.util.Log
import com.google.android.gms.location.FusedLocationProviderClient
import com.google.android.gms.location.LocationCallback
import com.google.android.gms.location.LocationRequest
import com.google.android.gms.location.LocationResult
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority
import org.json.JSONArray
import org.json.JSONObject

/**
 * IMU at ~50 Hz sampling, emitted at most [imuHz] times per second with the latest values;
 * GPS at 1 Hz when location permission is granted. Emits the existing `sensor_update` shape.
 * Runs on its own handler thread; [send] must be cheap and thread-safe.
 */
class Sensors(private val context: Context, private val send: (JSONObject) -> Unit, private val imuHz: Int = 20) {
    private val epoch = java.util.concurrent.atomic.AtomicLong()
    private var thread: HandlerThread? = null
    private var handler: Handler? = null
    private var sensorManager: SensorManager? = null
    private var imuListener: SensorEventListener? = null
    private var fused: FusedLocationProviderClient? = null
    private var locationCallback: LocationCallback? = null

    val locationEnabled: Boolean
        get() = context.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED

    /** "Allow all the time": GPS works regardless of the foreground-service type. */
    val backgroundLocation: Boolean
        get() = locationEnabled && context.checkSelfPermission(Manifest.permission.ACCESS_BACKGROUND_LOCATION) == PackageManager.PERMISSION_GRANTED

    /** Idempotent; a later call with location=true adds GPS to an already running IMU stream. */
    fun start(location: Boolean) {
        val looper = thread?.looper ?: HandlerThread("wozway-sensors").also { it.start(); thread = it }.looper
        if (imuListener == null) startImu(Handler(looper).also { handler = it })
        if (location && locationCallback == null) {
            if (locationEnabled) startLocation(looper) else Log.w(TAG, "location permission not granted; GPS disabled")
        }
    }

    fun stop() {
        epoch.incrementAndGet()
        imuListener?.let { sensorManager?.unregisterListener(it) }; imuListener = null
        locationCallback?.let { fused?.removeLocationUpdates(it) }; locationCallback = null; fused = null
        thread?.quitSafely(); thread = null; handler = null
    }

    private fun startImu(h: Handler) {
        val generation = epoch.get()
        val sm = context.getSystemService(SensorManager::class.java).also { sensorManager = it }
        val accel = FloatArray(3); val gyro = FloatArray(3); val mag = FloatArray(3)
        var hasAccel = false; var hasGyro = false; var hasMag = false
        var lastEmit = 0L
        val minInterval = 1_000_000_000L / imuHz
        val listener = object : SensorEventListener {
            override fun onSensorChanged(event: SensorEvent) {
                if (generation != epoch.get()) return
                when (event.sensor.type) {
                    Sensor.TYPE_ACCELEROMETER -> { System.arraycopy(event.values, 0, accel, 0, 3); hasAccel = true }
                    Sensor.TYPE_GYROSCOPE -> { System.arraycopy(event.values, 0, gyro, 0, 3); hasGyro = true }
                    Sensor.TYPE_MAGNETIC_FIELD -> { System.arraycopy(event.values, 0, mag, 0, 3); hasMag = true }
                }
                if (!hasAccel || !hasGyro || event.timestamp - lastEmit < minInterval) return
                lastEmit = event.timestamp
                val imu = JSONObject().put("accel", JSONArray(accel.toList())).put("gyro", JSONArray(gyro.toList()))
                if (hasMag) imu.put("mag", JSONArray(mag.toList()))
                send(JSONObject().put("type", "sensor_update").put("data", sample(event.timestamp).put("imu", imu)))
            }
            override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) {}
        }
        imuListener = listener
        for (type in listOf(Sensor.TYPE_ACCELEROMETER, Sensor.TYPE_GYROSCOPE, Sensor.TYPE_MAGNETIC_FIELD)) {
            val sensor = sm.getDefaultSensor(type) ?: run { Log.w(TAG, "sensor $type unavailable"); continue }
            sm.registerListener(listener, sensor, SensorManager.SENSOR_DELAY_GAME, h)
        }
    }

    private fun startLocation(looper: Looper) {
        val generation = epoch.get()
        val client = LocationServices.getFusedLocationProviderClient(context).also { fused = it }
        val request = LocationRequest.Builder(Priority.PRIORITY_HIGH_ACCURACY, 1000L).setMinUpdateIntervalMillis(500L).setWaitForAccurateLocation(false).build()
        val callback = object : LocationCallback() {
            override fun onLocationResult(result: LocationResult) {
                if (generation != epoch.get()) return
                val l = result.lastLocation ?: return
                val location = JSONObject().put("lat", l.latitude).put("lng", l.longitude)
                if (l.hasSpeed()) location.put("speed", l.speed)
                if (l.hasBearing()) location.put("bearing", l.bearing)
                if (l.hasAltitude()) location.put("altitude", l.altitude)
                if (l.hasAccuracy()) location.put("accuracy", l.accuracy)
                send(JSONObject().put("type", "sensor_update").put("data", sample(l.elapsedRealtimeNanos).put("location", location)))
            }
        }
        locationCallback = callback
        try { client.requestLocationUpdates(request, callback, looper) } catch (e: SecurityException) { Log.e(TAG, "location denied: ${e.message}") }
    }

    private fun sample(acquiredNs: Long): JSONObject {
        val ageMs = ((SystemClock.elapsedRealtimeNanos() - acquiredNs) / 1_000_000L).coerceAtLeast(0)
        return JSONObject().put("timestamp", System.currentTimeMillis() - ageMs)
            .put("ageMs", ageMs).put("elapsedRealtimeMs", acquiredNs / 1_000_000L)
    }
    companion object { private const val TAG = "Sensors" }
}

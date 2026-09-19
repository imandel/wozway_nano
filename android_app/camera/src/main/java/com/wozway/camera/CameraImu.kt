package com.wozway.camera

import java.nio.ByteBuffer
import java.nio.ByteOrder

/** One inertial sample from the camera's own IMU. Units follow the SDK: m/s² and rad/s. */
data class ImuSample(
    val accelX: Double, val accelY: Double, val accelZ: Double,
    val rotationX: Double, val rotationY: Double, val rotationZ: Double,
    val timestampMs: Long,
) {
    val accelMagnitude: Double get() = Math.sqrt(accelX * accelX + accelY * accelY + accelZ * accelZ)
}

/**
 * Decode the camera's inertial frames.
 *
 * The documented file format is `GyroData(accelerate X/Y/Z m/s², rotation X/Y/Z rad/s, timestamp ms)`,
 * but the live preview stream's GYRO payload is not documented and need not match it. Rather than
 * trust one guess, every plausible packing is tried and the result is checked against physics: a
 * camera at rest or in a car reads about one gravity, and no camera rotates at forty radians a
 * second. A layout that cannot produce that is not the layout, and we report nothing rather than
 * feed a confident wrong horizon into the projection.
 */
object CameraImu {
    /** Gravity is 9.81; allow for motion, vibration and a camera being handled. */
    private const val MIN_ACCEL = 3.0
    private const val MAX_ACCEL = 40.0
    /** Well beyond a vehicle or a hand; a misread layout usually lands far outside this. */
    private const val MAX_ROTATION = 35.0

    private data class Layout(val name: String, val recordBytes: Int, val order: ByteOrder, val doubles: Boolean, val timestampBytes: Int)

    private val LAYOUTS = listOf(
        Layout("6d+i64le", 56, ByteOrder.LITTLE_ENDIAN, true, 8),
        Layout("6d+i64be", 56, ByteOrder.BIG_ENDIAN, true, 8),
        Layout("6d", 48, ByteOrder.LITTLE_ENDIAN, true, 0),
        Layout("6f+i64le", 32, ByteOrder.LITTLE_ENDIAN, false, 8),
        Layout("6f+i32le", 28, ByteOrder.LITTLE_ENDIAN, false, 4),
        Layout("6f+i32be", 28, ByteOrder.BIG_ENDIAN, false, 4),
        Layout("6f", 24, ByteOrder.LITTLE_ENDIAN, false, 0),
    )

    /** The layout that last decoded successfully, for diagnostics. Null until one is identified. */
    @Volatile var identifiedLayout: String? = null
        private set

    /**
     * Decode a GYRO payload, or return an empty list when no layout explains it.
     * [fallbackTimestampMs] is used when the packing carries no timestamp of its own.
     */
    fun decode(payload: ByteArray, fallbackTimestampMs: Long = 0L): List<ImuSample> {
        if (payload.size < 24) return emptyList()
        // Prefer a layout already proven on this camera; only then search the rest.
        val ordered = LAYOUTS.sortedByDescending { it.name == identifiedLayout }
        for (layout in ordered) {
            if (payload.size % layout.recordBytes != 0) continue
            val samples = read(payload, layout, fallbackTimestampMs) ?: continue
            identifiedLayout = layout.name
            return samples
        }
        return emptyList()
    }

    private fun read(payload: ByteArray, layout: Layout, fallbackTimestampMs: Long): List<ImuSample>? {
        val buffer = ByteBuffer.wrap(payload).order(layout.order)
        val count = payload.size / layout.recordBytes
        if (count == 0 || count > 4096) return null
        val samples = ArrayList<ImuSample>(count)
        repeat(count) {
            val values = DoubleArray(6) { if (layout.doubles) buffer.double else buffer.float.toDouble() }
            val timestamp = when (layout.timestampBytes) {
                8 -> buffer.long
                4 -> buffer.int.toLong()
                else -> fallbackTimestampMs
            }
            if (values.any { !it.isFinite() }) return null
            val magnitude = Math.sqrt(values[0] * values[0] + values[1] * values[1] + values[2] * values[2])
            if (magnitude < MIN_ACCEL || magnitude > MAX_ACCEL) return null
            if ((3..5).any { Math.abs(values[it]) > MAX_ROTATION }) return null
            if (timestamp < 0) return null
            samples.add(ImuSample(values[0], values[1], values[2], values[3], values[4], values[5], timestamp))
        }
        return samples
    }

    /** Reset the remembered layout; a different camera or firmware must prove itself again. */
    fun forget() { identifiedLayout = null }
}

/**
 * Running estimate of which way is down, in the camera's own frame.
 *
 * Gravity is the part of acceleration that does not change: a slow low-pass separates it from
 * braking, cornering and road noise. From it the horizon follows, which is what the operator
 * would otherwise have to set by eye for each lens.
 */
class CameraOrientation(private val tauSeconds: Double = 3.0) {
    private var gravity: DoubleArray? = null
    private var lastTimestampMs = 0L
    @Volatile var samples: Long = 0L
        private set

    /** Feed a sample; returns the current gravity estimate, or null until one is established. */
    fun accept(sample: ImuSample): DoubleArray? {
        val dt = if (lastTimestampMs > 0 && sample.timestampMs > lastTimestampMs)
            (sample.timestampMs - lastTimestampMs) / 1000.0 else 0.005
        lastTimestampMs = sample.timestampMs
        samples++
        val current = gravity
        if (current == null) {
            gravity = doubleArrayOf(sample.accelX, sample.accelY, sample.accelZ)
            return gravity
        }
        val alpha = dt / (tauSeconds + dt)
        current[0] += alpha * (sample.accelX - current[0])
        current[1] += alpha * (sample.accelY - current[1])
        current[2] += alpha * (sample.accelZ - current[2])
        return current
    }

    fun gravity(): DoubleArray? = gravity?.copyOf()

    /**
     * Roll and pitch of the camera in degrees, derived from gravity. Null until enough samples:
     * a horizon from two readings would swing with every pothole.
     */
    fun rollPitchDegrees(minimumSamples: Long = 50): Pair<Double, Double>? {
        val g = gravity ?: return null
        if (samples < minimumSamples) return null
        val magnitude = Math.sqrt(g[0] * g[0] + g[1] * g[1] + g[2] * g[2])
        if (magnitude < 1.0) return null
        val roll = Math.toDegrees(Math.atan2(g[0], g[1]))
        val pitch = Math.toDegrees(Math.asin((g[2] / magnitude).coerceIn(-1.0, 1.0)))
        return roll to pitch
    }
}

package com.wozway.camera

import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.*

/** Qualified by vendor GyroInfo byte round-trips and the X5 rotation/native-file check.
 * Not the 20-byte RAW gyro records stored in .insv files. No layout guessing. */
const val X5_GYRO_PROFILE = "x5-fisheye-56-v1"
fun cameraGyroProfile(model: String?, firmware: String?, panoramic: Boolean, normalVideo: Boolean): String? =
    if (model == "X5" && firmware?.substringBefore('_') == "v1.11.10" && panoramic && normalVideo) X5_GYRO_PROFILE else null

data class CameraVector(val x: Double, val y: Double, val z: Double) {
    fun norm() = sqrt(x*x + y*y + z*z)
    operator fun plus(b: CameraVector) = CameraVector(x+b.x,y+b.y,z+b.z)
    operator fun minus(b: CameraVector) = CameraVector(x-b.x,y-b.y,z-b.z)
    operator fun times(k: Double) = CameraVector(x*k,y*k,z*k)
    fun dot(b: CameraVector) = x*b.x+y*b.y+z*b.z
    fun cross(b: CameraVector) = CameraVector(y*b.z-z*b.y,z*b.x-x*b.z,x*b.y-y*b.x)
    fun unit() = this * (1.0/norm())
    fun angle(b: CameraVector) = acos((dot(b)/(norm()*b.norm())).coerceIn(-1.0,1.0))
}
data class CameraGyroSample(val timeMs: Long, val accelerationG: CameraVector, val rotationRad: CameraVector)
object X5GyroDecoder {
    const val RECORD_BYTES = 56
    const val MAX_PACKET_BYTES = RECORD_BYTES * 512
    fun decode(bytes: ByteArray): List<CameraGyroSample>? {
        if (bytes.isEmpty() || bytes.size > MAX_PACKET_BYTES || bytes.size % RECORD_BYTES != 0) return null
        val b = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
        val result = ArrayList<CameraGyroSample>(bytes.size / RECORD_BYTES)
        while (b.hasRemaining()) {
            val t = b.long
            val v = DoubleArray(6) { b.double }
            if (t < 0 || t > 9_007_199_254_740_991L || v.any { !it.isFinite() } ||
                v.take(3).any { abs(it) > 32 } || v.drop(3).any { abs(it) > 40 } ||
                result.lastOrNull()?.let { t <= it.timeMs } == true) return null
            result.add(CameraGyroSample(t, CameraVector(v[0],v[1],v[2]), CameraVector(v[3],v[4],v[5])))
        }
        return result
    }
}

/** Setup alignment, NOT a continuous motion stabilizer or a stationary-vehicle detector.
 * A quiet-window estimate is held until gyro evidence supports a real tilt and another quiet
 * window agrees. Translation alone cannot change an established alignment. Startup during
 * sustained acceleration is inherently ambiguous; do not label this as a calibrated horizon.
 * Call on one worker, never on an SDK callback thread. State is bounded to 50 decimated samples. */
class CameraLevelEstimator {
    data class Report(val profile: String = X5_GYRO_PROFILE, val status: String,
        val up: CameraVector? = null, val cameraTimeMs: Long? = null, val alignmentTimeMs: Long? = null)
    private data class Quiet(val at: Long, val a: CameraVector, val w: CameraVector)
    private val quiet = ArrayDeque<Quiet>()
    private var previous: CameraGyroSample? = null
    private var predicted: CameraVector? = null
    private var aligned: CameraVector? = null
    private var alignedAt: Long? = null
    private var bias = CameraVector(0.0,0.0,0.0)
    private var status = "waiting"
    private var lastArrival: Long? = null
    private var blocked = false
    private var highWaterTime = -1L
    private var highWaterArrival: Long? = null
    private var lastQuiet: Long? = null

    fun reset(reason: String = "waiting") {
        previous = null; predicted = null; aligned = null; alignedAt = null; quiet.clear()
        bias = CameraVector(0.0,0.0,0.0); lastArrival = null; lastQuiet = null; status = reason
    }
    /** Timestamp rollback fails closed for this preview attempt; a fresh attempt resets it. */
    fun accept(bytes: ByteArray, arrivalMs: Long) {
        if (blocked) return
        val samples = X5GyroDecoder.decode(bytes)
        if (samples == null) { reset("invalid"); return }
        if (samples.first().timeMs <= highWaterTime) {
            reset("invalid"); blocked = true; return
        }
        if (highWaterArrival != null && arrivalMs < highWaterArrival!!) { reset("invalid"); blocked = true; return }
        for (s in samples) {
            val old = previous
            if (old != null) {
                val dtMs = s.timeMs - old.timeMs
                if (dtMs > 100) reset("waiting")
                else predicted?.let { up ->
                    // Passive body-frame gravity propagation: negative angular velocity.
                    val w = (old.rotationRad + s.rotationRad)*0.5 - bias
                    val speed = w.norm(); val theta = -speed * dtMs / 1000.0
                    if (speed > 1e-10) {
                        val axis = w * (1.0/speed)
                        predicted = (up*cos(theta) + axis.cross(up)*sin(theta) + axis*(axis.dot(up)*(1-cos(theta)))).unit()
                    }
                }
                if (dtMs > 20) { quiet.clear(); lastQuiet = null }
            }
            previous = s
            val a = s.accelerationG; val w = s.rotationRad
            if (a.norm() !in 0.75..1.25 || (w-bias).norm() > 0.4) {
                quiet.clear(); lastQuiet = null; status = if (aligned == null) "waiting" else "moving"
                continue
            }
            if (lastQuiet != null && s.timeMs - lastQuiet!! < 20) continue
            lastQuiet = s.timeMs; quiet.addLast(Quiet(s.timeMs,a,w))
            while (quiet.isNotEmpty() && s.timeMs - quiet.first().at > 800) quiet.removeFirst()
            if (quiet.size < 30 || s.timeMs - quiet.first().at < 750) continue
            val mean = quiet.fold(CameraVector(0.0,0.0,0.0)) { sum,p -> sum+p.a } * (1.0/quiet.size)
            val accelRms = sqrt(quiet.sumOf { (it.a-mean).norm().pow(2) } / quiet.size)
            val gyroRms = sqrt(quiet.sumOf { (it.w-bias).norm().pow(2) } / quiet.size)
            if (mean.norm() !in 0.97..1.03 || accelRms > 0.025 || gyroRms > 0.07 || quiet.any { (it.a-mean).norm() > 0.09 }) {
                status = if (aligned == null) "waiting" else "moving"; continue
            }
            val candidate = mean.unit()
            val prediction = predicted
            // Once initialized, gravity observations must agree with independent gyro evidence.
            if (prediction != null && prediction.angle(candidate) > Math.toRadians(5.0)) { status = "moving"; continue }
            val tilt = aligned?.angle(prediction ?: candidate) ?: Double.POSITIVE_INFINITY
            if (aligned == null || tilt >= Math.toRadians(3.0)) {
                aligned = candidate; predicted = candidate; alignedAt = s.timeMs
            } else if (aligned!!.angle(candidate) < Math.toRadians(2.0) && tilt < Math.toRadians(2.0)) {
                // Bound drift during a quiet unchanged mount, without feeding acceleration into up.
                predicted = aligned
            }
            val measuredBias = quiet.fold(CameraVector(0.0,0.0,0.0)) { sum,p -> sum+p.w } * (1.0/quiet.size)
            if (measuredBias.norm() < 0.015 && accelRms < 0.01) bias = measuredBias
            status = "ready"
        }
        highWaterTime = samples.last().timeMs
        highWaterArrival = arrivalMs
        lastArrival = arrivalMs
    }
    fun report(nowMs: Long): Report {
        val age = lastArrival?.let { nowMs-it }
        if (age != null && (age < 0 || age > 1500)) { reset("stale") }
        // Actual packed preview reverses the native file's lens order. This mapping is for
        // the current generic/V1-circle ray convention, NOT an additional factory lens roll.
        val up = aligned?.let { CameraVector(-it.z,-it.x,-it.y) }
        return Report(status = status, up = up, cameraTimeMs = previous?.timeMs, alignmentTimeMs = alignedAt)
    }
}

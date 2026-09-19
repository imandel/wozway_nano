package com.wozway.camera

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.nio.ByteBuffer
import java.nio.ByteOrder

class CameraImuTest {
    @Before fun reset() = CameraImu.forget()

    private fun packDoubles(samples: List<DoubleArray>, withTimestamp: Boolean = true, order: ByteOrder = ByteOrder.LITTLE_ENDIAN): ByteArray {
        val record = if (withTimestamp) 56 else 48
        val b = ByteBuffer.allocate(record * samples.size).order(order)
        samples.forEachIndexed { i, s ->
            repeat(6) { k -> b.putDouble(s[k]) }
            if (withTimestamp) b.putLong(1000L + i)
        }
        return b.array()
    }

    private fun packFloats(samples: List<DoubleArray>): ByteArray {
        val b = ByteBuffer.allocate(28 * samples.size).order(ByteOrder.LITTLE_ENDIAN)
        samples.forEachIndexed { i, s ->
            repeat(6) { k -> b.putFloat(s[k].toFloat()) }
            b.putInt(1000 + i)
        }
        return b.array()
    }

    /** The documented file layout: six doubles then a millisecond timestamp. */
    @Test fun decodesTheDocumentedPacking() {
        val payload = packDoubles(listOf(doubleArrayOf(0.1, -0.2, 9.79, 0.01, -0.02, 0.003)))
        val out = CameraImu.decode(payload)
        assertEquals(1, out.size)
        assertEquals(9.79, out[0].accelZ, 1e-9)
        assertEquals(0.003, out[0].rotationZ, 1e-9)
        assertEquals(1000L, out[0].timestampMs)
        assertEquals("6d+i64le", CameraImu.identifiedLayout)
    }

    @Test fun decodesAlternativePackingsTheStreamMightUse() {
        CameraImu.forget()
        assertEquals(2, CameraImu.decode(packFloats(listOf(
            doubleArrayOf(0.0, 0.0, 9.81, 0.0, 0.0, 0.0), doubleArrayOf(1.0, 0.0, 9.7, 0.1, 0.0, 0.0)))).size)
        assertEquals("6f+i32le", CameraImu.identifiedLayout)
        CameraImu.forget()
        val noTimestamp = packDoubles(listOf(doubleArrayOf(0.0, 9.81, 0.0, 0.0, 0.0, 0.0)), withTimestamp = false)
        val out = CameraImu.decode(noTimestamp, fallbackTimestampMs = 4242)
        assertEquals(4242L, out.single().timestampMs)
    }

    /**
     * The point of the exercise: a layout that cannot produce one gravity is not the layout.
     * Reporting nothing is correct; feeding a confident wrong horizon into the projection is not.
     */
    @Test fun refusesPayloadsThatCannotBeInertialData() {
        assertTrue(CameraImu.decode(ByteArray(56)).isEmpty())                       // all zero: no gravity
        assertTrue(CameraImu.decode(ByteArray(56) { 0xff.toByte() }).isEmpty())     // NaN soup
        assertTrue(CameraImu.decode(ByteArray(7)).isEmpty())                        // too short for anything
        // Right size, impossible physics: 100 m/s² is not a camera in a car.
        assertTrue(CameraImu.decode(packDoubles(listOf(doubleArrayOf(0.0, 0.0, 100.0, 0.0, 0.0, 0.0)))).isEmpty())
        // Plausible acceleration, impossible rotation.
        assertTrue(CameraImu.decode(packDoubles(listOf(doubleArrayOf(0.0, 0.0, 9.8, 0.0, 0.0, 500.0)))).isEmpty())
        // One bad sample in a buffer rejects the buffer rather than half-decoding it.
        assertTrue(CameraImu.decode(packDoubles(listOf(
            doubleArrayOf(0.0, 0.0, 9.8, 0.0, 0.0, 0.0), doubleArrayOf(0.0, 0.0, 900.0, 0.0, 0.0, 0.0)))).isEmpty())
    }

    @Test fun aProvenLayoutIsTriedFirstButNeverForced() {
        CameraImu.decode(packDoubles(listOf(doubleArrayOf(0.0, 0.0, 9.8, 0.0, 0.0, 0.0))))
        assertEquals("6d+i64le", CameraImu.identifiedLayout)
        // A camera that changes packing is still decoded, not refused because of what came before.
        assertEquals(1, CameraImu.decode(packFloats(listOf(doubleArrayOf(0.0, 0.0, 9.8, 0.0, 0.0, 0.0)))).size)
        assertEquals("6f+i32le", CameraImu.identifiedLayout)
    }
}

class CameraOrientationTest {
    private fun sample(x: Double, y: Double, z: Double, t: Long) = ImuSample(x, y, z, 0.0, 0.0, 0.0, t)

    /** A horizon from two readings would swing with every pothole, so it is withheld until settled. */
    @Test fun withholdsAHorizonUntilEnoughSamples() {
        val o = CameraOrientation()
        o.accept(sample(0.0, 9.81, 0.0, 1000))
        assertNull(o.rollPitchDegrees())
        repeat(60) { o.accept(sample(0.0, 9.81, 0.0, 1001L + it * 5)) }
        assertNotNull(o.rollPitchDegrees())
    }

    @Test fun levelCameraReadsLevelAndASidewaysMountReadsSideways() {
        val level = CameraOrientation()
        repeat(80) { level.accept(sample(0.0, 9.81, 0.0, 1000L + it * 5)) }
        val (roll, _) = level.rollPitchDegrees()!!
        assertEquals(0.0, roll, 0.5)

        // The rig's actual complaint: a camera bolted on its side. Gravity moves to the x axis.
        val sideways = CameraOrientation()
        repeat(80) { sideways.accept(sample(9.81, 0.0, 0.0, 1000L + it * 5)) }
        assertEquals(90.0, sideways.rollPitchDegrees()!!.first, 0.5)
    }

    /** Braking and potholes are transient; the horizon must not chase them. */
    @Test fun gravitySurvivesDrivingAcceleration() {
        val o = CameraOrientation()
        repeat(200) { o.accept(sample(0.0, 9.81, 0.0, 1000L + it * 5)) }
        val before = o.rollPitchDegrees()!!.first
        repeat(20) { o.accept(sample(3.0, 9.81, 0.0, 2000L + it * 5)) }   // ~0.1 s of hard braking
        assertEquals(before, o.rollPitchDegrees()!!.first, 3.0)
    }
}

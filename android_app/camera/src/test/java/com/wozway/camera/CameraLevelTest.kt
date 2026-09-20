package com.wozway.camera

import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.*
import org.junit.Assert.*
import org.junit.Test

class CameraLevelTest {
    private val zero = CameraVector(0.0,0.0,0.0)
    private fun packet(time: Long, a: CameraVector = CameraVector(0.0,0.0,1.0), w: CameraVector = zero) =
        ByteBuffer.allocate(56).order(ByteOrder.LITTLE_ENDIAN).putLong(time)
            .putDouble(a.x).putDouble(a.y).putDouble(a.z).putDouble(w.x).putDouble(w.y).putDouble(w.z).array()
    private fun hold(e: CameraLevelEstimator, from: Long, a: CameraVector = CameraVector(0.0,0.0,1.0), duration: Long = 1200) {
        for (t in from..from+duration step 2) e.accept(packet(t,a),t)
    }
    private fun vector(actual: CameraVector?, expected: CameraVector) {
        assertNotNull(actual); assertEquals(expected.x,actual!!.x,1e-6); assertEquals(expected.y,actual.y,1e-6); assertEquals(expected.z,actual.z,1e-6)
    }
    @Test fun knownFormatOnlyAndAllChannelsAreFiniteBounded() {
        val bytes = packet(71251,CameraVector(.1,-.2,.9),CameraVector(-1.8,.03,.1))
        val d = X5GyroDecoder.decode(bytes)!!.single()
        assertEquals(71251,d.timeMs); vector(d.accelerationG,CameraVector(.1,-.2,.9)); vector(d.rotationRad,CameraVector(-1.8,.03,.1))
        for (bad in listOf(ByteArray(0),bytes.copyOf(48),ByteArray(20),ByteArray(56*513),packet(-1),packet(1,CameraVector(Double.NaN,0.0,1.0)),packet(1,w=CameraVector(Double.POSITIVE_INFINITY,0.0,0.0)),packet(1,CameraVector(33.0,0.0,0.0)),packet(1,w=CameraVector(41.0,0.0,0.0)),bytes+bytes)) assertNull(X5GyroDecoder.decode(bad))
        assertEquals(2,X5GyroDecoder.decode(packet(1)+packet(3))!!.size)
    }
    @Test fun profileGateIsNotAUniversalGyroDecoder() {
        assertEquals(X5_GYRO_PROFILE,cameraGyroProfile("X5","v1.11.10_build1",true,true))
        for (m in listOf("X4",null)) assertNull(cameraGyroProfile(m,"v1.11.10",true,true))
        for (f in listOf("v1.12.0",null)) assertNull(cameraGyroProfile("X5",f,true,true))
        assertNull(cameraGyroProfile("X5","v1.11.10",false,true)); assertNull(cameraGyroProfile("X5","v1.11.10",true,false))
    }
    @Test fun allSixGravityAxesMapToActualPreviewPacking() {
        for (a in listOf(CameraVector(1.0,0.0,0.0),CameraVector(-1.0,0.0,0.0),CameraVector(0.0,1.0,0.0),CameraVector(0.0,-1.0,0.0),CameraVector(0.0,0.0,1.0),CameraVector(0.0,0.0,-1.0))) {
            val e = CameraLevelEstimator(); hold(e,1000,a)
            val r=e.report(2200); assertEquals("ready",r.status); vector(r.up,CameraVector(-a.z,-a.x,-a.y))
        }
    }
    @Test fun needsElapsedQuietWindowNotJustSampleCount() {
        val e=CameraLevelEstimator(); hold(e,1000,duration=100)
        assertNull(e.report(1100).up)
        hold(e,1102,duration=1100); assertEquals("ready",e.report(2202).status)
    }
    @Test fun rotationNeedsGyroEvidenceAndAQuietHoldThenLevelsAgain() {
        val e=CameraLevelEstimator(); hold(e,1000); val old=e.report(2200).up
        for(t in 2202L..3202L step 2) {
            val angle=(t-2202)*PI/2000
            e.accept(packet(t,CameraVector(0.0,sin(angle),cos(angle)),CameraVector(PI/2,0.0,0.0)),t)
        }
        assertEquals(old,e.report(3202).up); assertEquals("moving",e.report(3202).status)
        hold(e,3204,CameraVector(0.0,1.0,0.0)); vector(e.report(4404).up,CameraVector(0.0,0.0,-1.0))
        assertEquals("ready",e.report(4404).status)
    }
    @Test fun translationCannotTiltAnEstablishedViewEvenWhenNormLooksLikeGravity() {
        val e=CameraLevelEstimator(); hold(e,1000); val old=e.report(2200).up
        // 0.2g lateral acceleration: norm 1.020 passes magnitude gate, direction is not gravity.
        hold(e,2202,CameraVector(.2,0.0,1.0),10000)
        assertEquals(old,e.report(12202).up); assertEquals("moving",e.report(12202).status)
        hold(e,12204); assertEquals(old,e.report(13404).up); assertEquals("ready",e.report(13404).status)
    }
    @Test fun rotatingAboutGravityDoesNotWorldLockHeadingOrChangeUp() {
        val e=CameraLevelEstimator(); hold(e,1000); val old=e.report(2200).up
        for(t in 2202L..4202L step 2) e.accept(packet(t,w=CameraVector(0.0,0.0,PI/2)),t)
        hold(e,4204); assertEquals(old,e.report(5404).up)
    }
    @Test fun malformedGapSilenceAndClockRollbackCannotPreserveApparentlyFreshAlignment() {
        val e=CameraLevelEstimator(); hold(e,1000)
        e.accept(ByteArray(48),2202); assertNull(e.report(2202).up); assertEquals("invalid",e.report(2202).status)
        hold(e,2204); assertNotNull(e.report(3404).up)
        assertNull(e.report(5000).up); assertEquals("stale",e.report(5000).status)
        hold(e,6000); assertNotNull(e.report(7200).up)
        e.accept(packet(10),7202); assertEquals("invalid",e.report(7202).status)
        hold(e,8000); assertNull(e.report(9200).up) // latched until a new preview attempt
        val gap=CameraLevelEstimator(); hold(gap,1000); gap.accept(packet(2500),2500)
        assertNull(gap.report(2500).up)
        val malformed=CameraLevelEstimator(); hold(malformed,1000); malformed.accept(ByteArray(48),2202)
        malformed.accept(packet(10),2204); hold(malformed,3000); assertNull(malformed.report(4200).up)
        val stale=CameraLevelEstimator(); hold(stale,1000); stale.report(5000)
        stale.accept(packet(10),5002); hold(stale,6000); assertNull(stale.report(7200).up)
    }
    @Test fun vibratingAndHighAccelerationStartupDoesNotClaimAQuietEstimate() {
        val e=CameraLevelEstimator()
        for(t in 1000L..4000L step 2) e.accept(packet(t,CameraVector(if((t/20)%2==0L) .1 else -.1,0.0,1.0)),t)
        assertNull(e.report(4000).up)
        hold(e,4002,CameraVector(.5,0.0,1.0)); assertNull(e.report(5202).up)
    }
}

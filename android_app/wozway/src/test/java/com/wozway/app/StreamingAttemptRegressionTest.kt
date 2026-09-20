package com.wozway.app

import com.wozway.camera.*
import com.wozway.media.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.*
import org.junit.Assert.*
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class StreamingAttemptRegressionTest {
    private val calibration = PreviewCalibration("1",null,null,null,0,0,1920,960,1920,960,0,0)
    private class Camera : CameraSession {
        lateinit var sink: PreviewSink
        var opened: () -> Unit = {}
        override fun onDisconnected(listener: ((Throwable?) -> Unit)?) {}
        override suspend fun connect() = CameraInfo("test-camera")
        override suspend fun release() {}
        override suspend fun openPreview(sink: PreviewSink): PreviewStream {
            this.sink = sink; opened()
            return object : PreviewStream { override fun requestKeyframe() {}; override suspend fun close() {} }
        }
    }
    private class Pub : Publisher {
        override val state = MutableStateFlow(PublishState(PublishPhase.IDLE))
        override suspend fun start(credentials: PublishCredentials, config: PublishConfig, requestKeyframe: () -> Unit) {
            state.value = PublishState(PublishPhase.PUBLISHING, firstFrameCameraMs=100, firstFrameWallMs=200)
        }
        override fun onVideoFrame(frame: PreviewFrame) {}
        override suspend fun stop() { state.value = PublishState(PublishPhase.IDLE) }
    }
    private fun TestScope.stream(c: Camera, p: Pub) = Streaming(backgroundScope, {c}, {PublishCredentials("ws://test","test")}, {p}, {}, recordingFailure={null})
    @Test fun enteringLivePreservesCalibrationReceivedDuringOpen() = runTest {
        val c=Camera(); val p=Pub(); val s=stream(c,p)
        c.opened={c.sink.onCalibration(calibration)}
        s.start(); runCurrent()
        assertEquals("live",s.state.value.stream)
        assertEquals(calibration,s.state.value.calibration)
        s.stop(); runCurrent()
    }
    @Test fun staleCalibrationCallbackCannotMutateNewAttempt() = runTest {
        val c=Camera(); val p=Pub(); val s=stream(c,p)
        s.start(); runCurrent(); val old=c.sink
        s.stop(); runCurrent(); s.start(); runCurrent()
        old.onCalibration(calibration)
        assertNull(s.state.value.calibration)
        s.stop(); runCurrent()
    }
    @Test fun gyroProbeIsAttemptScopedAndSurvivesStopForDiagnostics() = runTest {
        val c=Camera(); val p=Pub(); val s=stream(c,p)
        s.start(); runCurrent(); val retired=c.sink
        val frame=PreviewFrame(PreviewFrameType.GYRO, ByteArray(56), 0, 0)
        repeat(8) { retired.onFrame(frame) }
        assertEquals(8,s.state.value.frameShape?.samples)
        s.stop(); runCurrent()
        assertEquals(8,s.state.value.frameShape?.samples)
        s.start(); runCurrent()
        assertNull(s.state.value.frameShape)
        repeat(8) { retired.onFrame(frame) }
        assertNull(s.state.value.frameShape)
        repeat(8) { c.sink.onFrame(frame) }
        assertEquals(8,s.state.value.frameShape?.samples)
        s.stop(); runCurrent()
    }
}

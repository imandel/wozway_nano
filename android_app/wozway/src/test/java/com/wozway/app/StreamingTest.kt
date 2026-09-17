package com.wozway.app

import com.wozway.camera.*
import com.wozway.media.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.*
import org.junit.Assert.*
import org.junit.Test
import kotlin.coroutines.resume
import kotlin.coroutines.suspendCoroutine

@OptIn(ExperimentalCoroutinesApi::class)
class StreamingTest {
    private val credential = PublishCredentials("ws://test", "test-token")
    private class Camera : CameraSession {
        var opens = 0; var closes = 0
        lateinit var sink: PreviewSink
        var open: suspend () -> Unit = {}
        var closeAction: suspend () -> Unit = {}
        override fun onDisconnected(listener: ((Throwable?) -> Unit)?) {}
        override suspend fun connect() = CameraInfo("fake")
        override suspend fun release() = Unit
        override suspend fun openPreview(sink: PreviewSink): PreviewStream {
            opens++; this.sink = sink; open()
            return object : PreviewStream {
                override fun requestKeyframe() {}
                override suspend fun close() { closes++; closeAction() }
            }
        }
    }
    private class Pub : Publisher {
        override val state = MutableStateFlow(PublishState(PublishPhase.IDLE))
        var starts = 0; var stops = 0
        var startAction: suspend () -> Unit = { live() }
        var stopAction: suspend () -> Unit = {}
        fun live() { state.value = PublishState(PublishPhase.PUBLISHING, firstFrameCameraMs = 100, firstFrameWallMs = 200, micRoute = "phone", audioCapturing = true) }
        override suspend fun start(credentials: PublishCredentials, config: PublishConfig, requestKeyframe: () -> Unit) { starts++; startAction() }
        override fun onVideoFrame(frame: PreviewFrame) {}
        override suspend fun stop() { stops++; stopAction(); state.value = PublishState(PublishPhase.IDLE) }
    }
    private fun TestScope.controller(camera: Camera, pub: Pub, credentials: suspend () -> PublishCredentials = { credential }, mic: () -> Unit = {}) =
        Streaming(backgroundScope, { camera }, credentials, { pub }, mic, startupTimeoutMs = 1000, recordingFailure = { null })

    @Test fun sdNotConfirmedRefusesPublicationBeforeCredentialsOrPreview() = runTest {
        val c = Camera(); val p = Pub(); var fetched = false
        val s = Streaming(backgroundScope, { c }, { fetched = true; credential }, { p }, {}, recordingFailure = { "SD recording stopped on the camera" })
        assertFalse(s.start()); runCurrent(); assertFalse(fetched); assertEquals(0, c.opens); assertEquals(0, p.starts)
    }

    @Test fun lostSdConfirmationStopsPublicationWithoutWaitingForAnotherVideoFrame() = runTest {
        val c = Camera(); val p = Pub(); var confirmed = true
        val s = Streaming(backgroundScope, { c }, { credential }, { p }, {}, recordingFailure = { if (confirmed) null else "SD recording stopped on the camera" })
        s.start(); runCurrent(); assertEquals("live", s.state.value.stream)
        confirmed = false; advanceTimeBy(251); runCurrent()
        assertEquals(1, p.stops); assertEquals(1, c.closes); assertEquals("error", s.state.value.stream)
    }

    @Test fun throwingSdConfirmationIsUnknownNotAnUnsupervisedGuardFailure() = runTest {
        val c = Camera(); val p = Pub(); var failed = false
        val s = Streaming(backgroundScope, { c }, { credential }, { p }, {}, recordingFailure = { if (failed) error("released SDK handle") else null })
        s.start(); runCurrent(); failed = true; advanceTimeBy(251); runCurrent()
        assertEquals("error", s.state.value.stream); assertEquals(1, p.stops); assertFalse(s.start())
    }

    @Test fun startStopAndReopen() = runTest {
        val camera = Camera(); val pub = Pub(); val s = controller(camera, pub)
        repeat(3) {
            assertTrue(s.start()); assertFalse(s.start()); runCurrent()
            assertEquals("live", s.state.value.stream)
            assertEquals(100L, s.state.value.firstFrameCameraMs)
            s.stop(); s.stop(); runCurrent()
            assertEquals("idle", s.state.value.stream)
        }
        assertEquals(3, pub.stops); assertEquals(3, camera.closes)
    }

    @Test fun stopBeforeDispatchAllocatesNothing() = runTest {
        val camera = Camera(); val pub = Pub(); val s = controller(camera, pub)
        s.start(); s.stop(); runCurrent()
        assertEquals(0, camera.opens); assertEquals(0, pub.starts)
        assertEquals("idle", s.state.value.stream)
    }

    @Test fun stopWhileFetchingCredentialsNeverOpensPreview() = runTest {
        var cancelled = false
        val camera = Camera(); val pub = Pub()
        val s = controller(camera, pub, credentials = { try { awaitCancellation() } finally { cancelled = true } })
        s.start(); runCurrent(); s.stop(); runCurrent()
        assertTrue(cancelled); assertEquals(0, camera.opens); assertEquals(0, pub.stops)
        assertEquals("idle", s.state.value.stream)
    }

    @Test fun latePreviewOpenIsClosedBeforeRestartAndNeverPublished() = runTest {
        val camera = Camera(); val pub = Pub(); lateinit var finish: () -> Unit
        camera.open = { suspendCoroutine { c -> finish = { c.resume(Unit) } } }
        val s = controller(camera, pub)
        s.start(); runCurrent(); s.stop(); runCurrent()
        assertFalse(s.start()); assertEquals(0, pub.stops)
        finish(); runCurrent()
        assertEquals(0, pub.starts); assertEquals(1, pub.stops); assertEquals(1, camera.closes)
        assertEquals("idle", s.state.value.stream)
    }

    @Test fun stopWaitsForStartupBeforeReleasing() = runTest {
        val camera = Camera(); val pub = Pub(); lateinit var finish: () -> Unit
        pub.startAction = { suspendCoroutine { c -> finish = { c.resume(Unit) } }; pub.live() }
        val s = controller(camera, pub)
        s.start(); runCurrent(); val stopped = s.stop()!!; runCurrent()
        assertFalse(stopped.isCompleted); assertFalse(s.start()); assertEquals(0, pub.stops)
        finish(); runCurrent()
        assertTrue(stopped.isCompleted); assertEquals("idle", s.state.value.stream)
        assertEquals(1, pub.stops); assertEquals(1, camera.closes)
    }

    @Test fun missingMicrophoneFailsBeforeAnyMediaOrHttp() = runTest {
        var fetched = false
        val camera = Camera(); val pub = Pub()
        val s = controller(camera, pub, credentials = { fetched = true; credential }, mic = { error("microphone denied") })
        assertFalse(s.start()); runCurrent()
        assertEquals("microphone denied", s.state.value.error); assertFalse(fetched)
        assertEquals(0, camera.opens); assertEquals(0, pub.starts)
    }

    @Test fun noFirstDecodedFrameTimesOutAndCleansUp() = runTest {
        val camera = Camera(); val pub = Pub()
        pub.startAction = { pub.state.value = PublishState(PublishPhase.PUBLISHING) }
        val s = controller(camera, pub)
        s.start(); runCurrent(); assertEquals("starting", s.state.value.stream)
        advanceTimeBy(1001); runCurrent()
        assertEquals("error", s.state.value.stream)
        assertEquals(1, pub.stops); assertEquals(1, camera.closes)
    }

    @Test fun publishingFailureCleansBothResourcesOnce() = runTest {
        val camera = Camera(); val pub = Pub(); val s = controller(camera, pub)
        s.start(); runCurrent()
        pub.state.value = PublishState(PublishPhase.FAILED, error = "microphone failed"); runCurrent()
        assertEquals("microphone failed", s.state.value.error)
        assertEquals(1, pub.stops); assertEquals(1, camera.closes)
    }

    @Test fun stalePreviewCallbackCannotCancelTheNextAttempt() = runTest {
        val camera = Camera(); val pub = Pub(); val s = controller(camera, pub)
        s.start(); runCurrent(); val oldSink = camera.sink
        s.stop(); runCurrent(); s.start(); runCurrent()
        oldSink.onEnded(IllegalStateException("old preview")); runCurrent()
        assertEquals("live", s.state.value.stream); assertEquals(1, pub.stops)
        s.stop(); runCurrent()
    }

    @Test fun releaseFailureBlocksRestartButStillClosesPreview() = runTest {
        val camera = Camera(); val pub = Pub(); pub.stopAction = { error("codec stuck") }
        val s = controller(camera, pub)
        s.start(); runCurrent(); s.stop(); runCurrent()
        assertEquals("error", s.state.value.stream); assertFalse(s.start())
        assertEquals(1, camera.closes); s.stop(); runCurrent(); assertEquals(1, pub.stops)
    }

    @Test fun shutdownBarrierRejectsUnresolvedMediaCleanup() = runTest {
        val camera = Camera(); val pub = Pub(); pub.stopAction = { error("codec stuck") }
        val s = controller(camera, pub); s.start(); runCurrent()
        assertTrue(runCatching { s.stopAndRequireReleased() }.isFailure)
        assertFalse(s.start()); assertEquals(1, camera.closes)
    }

    @Test fun shutdownBarrierAllowsFullyReleasedMedia() = runTest {
        val camera = Camera(); val pub = Pub(); val s = controller(camera, pub)
        s.start(); runCurrent(); s.stopAndRequireReleased()
        assertEquals("idle", s.state.value.stream); assertEquals(1, camera.closes)
    }

    @Test fun parentCancellationReleasesLiveResources() = runTest {
        val parent = CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler))
        val camera = Camera(); val pub = Pub()
        val s = Streaming(parent, { camera }, { credential }, { pub }, {}, recordingFailure = { null })
        s.start(); runCurrent(); parent.cancel(); runCurrent()
        assertEquals(1, pub.stops); assertEquals(1, camera.closes); assertFalse(s.start())
    }

    @Test fun reconnectKeepsTheExistingSyncAnchor() = runTest {
        val camera = Camera(); val pub = Pub(); val s = controller(camera, pub)
        s.start(); runCurrent()
        pub.state.value = pub.state.value.copy(phase = PublishPhase.RECONNECTING); runCurrent()
        assertEquals("starting", s.state.value.stream); assertEquals(200L, s.state.value.startedAt)
        pub.live(); runCurrent(); assertEquals(200L, s.state.value.startedAt)
        s.stop(); runCurrent()
    }

    /** The reason an operator reads must be the one that tripped the guard, not a later re-check. */
    @Test fun refusalKeepsTheReasonThatTrippedItEvenIfSdConfirmsAgain() = runTest {
        val c = Camera(); val p = Pub(); var reads = 0
        val s = Streaming(backgroundScope, { c }, { credential }, { p }, {},
            recordingFailure = { reads++; if (reads == 1) "SD state unverified: camera health is 21s old" else null })
        assertFalse(s.start())
        assertEquals("SD state unverified: camera health is 21s old", s.state.value.error)
        assertEquals(1, reads)   // one evaluation decides and explains
    }
}

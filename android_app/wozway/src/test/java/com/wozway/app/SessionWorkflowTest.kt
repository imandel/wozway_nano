package com.wozway.app

import kotlinx.coroutines.*
import kotlinx.coroutines.test.*
import org.junit.Assert.*
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class SessionWorkflowTest {
    private class Rig {
        val events = mutableListOf<String>()
        var sd = false; var media = false; var starts = 0
        var preflight: () -> Unit = {}
        var prepare: suspend () -> Unit = { if (!sd) { starts++; sd = true }; events += "sd-confirmed" }
        var publish = true
        var cleanup: suspend () -> Unit = { media = false; events += "media-released" }
        fun workflow(scope: CoroutineScope) = SessionWorkflow(scope, { preflight(); events += "preflight" }, { prepare() },
            { check(sd); events += "publish"; media = publish; publish }, { events += "stop-media" },
            { cleanup() }, { check(!media); events += "finalize-sd"; sd = false }, { media })
    }
    @Test fun sdStartsBeforeMediaAndExplicitEndFinalizesAfterMediaRelease() = runTest {
        val r = Rig(); val s = r.workflow(backgroundScope)
        assertTrue(s.start()); assertFalse(s.start()); runCurrent()
        assertEquals(listOf("preflight", "sd-confirmed", "publish"), r.events)
        assertTrue(r.sd); assertTrue(r.media)
        assertTrue(s.end()); assertFalse(s.end()); assertFalse(s.start()); runCurrent()
        assertEquals(listOf("stop-media", "media-released", "finalize-sd"), r.events.takeLast(3))
        assertFalse(r.sd); assertEquals("idle", s.state.value.phase)
    }
    @Test fun sdFailurePreventsPublishingAndDoesNotAttemptStop() = runTest {
        val r = Rig().apply { prepare = { error("SD full") } }; val s = r.workflow(backgroundScope)
        s.start(); runCurrent()
        assertFalse(r.media); assertFalse(r.events.contains("publish")); assertFalse(r.events.contains("finalize-sd"))
        assertEquals("error", s.state.value.phase)
    }
    @Test fun missingMicrophoneFailsBeforeSdStart() = runTest {
        val r = Rig().apply { preflight = { error("microphone permission") } }; val s = r.workflow(backgroundScope)
        s.start(); runCurrent(); assertEquals(0, r.starts); assertFalse(r.media)
    }
    @Test fun failedPublishAndExplicitRetryKeepSameMaster() = runTest {
        val r = Rig().apply { publish = false }; val s = r.workflow(backgroundScope)
        s.start(); runCurrent(); assertTrue(r.sd); assertEquals("error", s.state.value.phase)
        r.publish = true; s.start(); runCurrent(); assertEquals(1, r.starts); assertTrue(r.sd); assertTrue(r.media)
        s.end(); runCurrent(); assertFalse(r.sd)
    }
    @Test fun networkOrMediaLossNeverImplicitlyEndsMaster() = runTest {
        val r = Rig(); val s = r.workflow(backgroundScope); s.start(); runCurrent()
        r.media = false // Transport failure/disconnection is deliberately NOT an End command.
        advanceTimeBy(60_000); runCurrent(); assertTrue(r.sd); assertFalse(r.events.contains("finalize-sd"))
        s.end(); runCurrent(); assertFalse(r.sd)
    }
    @Test fun endDuringStartupWaitsSdkCancellationBarrierAndNeverStartsMedia() = runTest {
        val r = Rig().apply { prepare = {
            sd = true
            try { awaitCancellation() } finally { withContext(NonCancellable) { delay(100); events += "start-cleaned" } }
        } }
        val s = r.workflow(backgroundScope); s.start(); runCurrent(); s.end(); runCurrent()
        assertTrue(r.sd); assertFalse(r.events.contains("finalize-sd"))
        advanceTimeBy(101); runCurrent()
        assertFalse(r.events.contains("publish")); assertFalse(r.sd)
        assertTrue(r.events.indexOf("start-cleaned") < r.events.indexOf("finalize-sd"))
    }
    @Test fun failedMediaCleanupRefusesToFinalizeSdUntilRetrySucceeds() = runTest {
        val r = Rig(); val s = r.workflow(backgroundScope); s.start(); runCurrent()
        r.cleanup = { error("publisher cleanup unresolved") }
        s.end(); runCurrent(); assertTrue(r.sd); assertEquals("error", s.state.value.phase)
        r.cleanup = { r.media = false }; s.end(); runCurrent(); assertFalse(r.sd)
    }
    @Test fun emergencyCancellationDoesNotFinalizeCapture() = runTest {
        val r = Rig(); val s = r.workflow(backgroundScope); s.start(); runCurrent(); s.cancelAndJoin()
        assertTrue(r.sd); assertFalse(r.events.contains("finalize-sd"))
    }
}

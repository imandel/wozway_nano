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
        var failed = false   // publication released after a failure, ready for a bounded retry
        var continuityError: String? = null
        fun workflow(scope: CoroutineScope) = SessionWorkflow(scope, { preflight(); events += "preflight" }, { prepare() },
            { check(sd); events += "publish"; media = publish; failed = !publish; publish }, { events += "stop-media" },
            { cleanup() }, { check(!media); events += "finalize-sd"; sd = false }, { media }, { failed },
            continuityFailure = { continuityError })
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
    @Test fun aLiveOnlySessionNeverTouchesSdAndTheNextNormalStartDoes() = runTest {
        val events = mutableListOf<String>(); var media = false
        val s = SessionWorkflow(backgroundScope, { events += "preflight" }, { events += "sd-start" },
            { events += "publish"; media = true; true }, { events += "stop-media" }, { media = false; events += "media-released" },
            { events += "finalize-sd" }, { media }, continuityFailure = { null }, prepareLive = { events += "live-prepare" })
        assertTrue(s.start(liveOnly = true)); runCurrent()
        assertTrue(s.liveOnly); assertEquals("active", s.state.value.phase)
        assertEquals(listOf("preflight", "live-prepare", "publish"), events)
        assertTrue(s.end()); runCurrent()
        assertEquals(listOf("stop-media", "media-released"), events.takeLast(2)); assertFalse("finalize-sd" in events)
        assertFalse(s.liveOnly); assertEquals("idle", s.state.value.phase)
        events.clear(); assertTrue(s.start()); runCurrent()
        assertFalse(s.liveOnly); assertEquals(listOf("preflight", "sd-start"), events.take(2))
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
        // The start window is uninterruptible; a start that never resolves is cancelled on a bound.
        advanceTimeBy(100_101); runCurrent()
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

    @Test fun lostCameraLeaseEndsPublicationRetriesWithoutTouchingSdOrClaimingItContinues() = runTest {
        val r = Rig(); val s = r.workflow(backgroundScope); s.start(); runCurrent()
        r.media = false; r.failed = true; r.continuityError = "Camera interrupted; recording state needs checking"
        advanceTimeBy(1_001); runCurrent()
        assertEquals("error", s.state.value.phase)
        assertEquals(r.continuityError, s.state.value.error)
        r.continuityError = null // USB returns, but there is no implicit Start or SD adoption.
        advanceTimeBy(120_000); runCurrent()
        assertEquals(1, r.events.count { it == "publish" }); assertEquals(1, r.starts)
        assertTrue(r.sd); assertFalse(r.events.contains("finalize-sd"))
    }

    @Test fun continuityLostDuringBackoffCannotRepublishAfterReconnect() = runTest {
        val r = Rig(); val s = r.workflow(backgroundScope); s.start(); runCurrent()
        r.media = false; r.failed = true; advanceTimeBy(1_001); runCurrent()
        r.continuityError = "capture ownership lost"
        advanceTimeBy(6_000); runCurrent()
        assertEquals("error", s.state.value.phase); assertEquals(1, r.events.count { it == "publish" })
        assertTrue(r.sd)
    }

    /** A Wi-Fi/cellular handover drops publication; the rig retries its own, never the master. */
    @Test fun handoverFailureIsRepublishedWithinTheSameOwnedSession() = runTest {
        val r = Rig(); val s = r.workflow(backgroundScope)
        s.start(); runCurrent()
        assertEquals("active", s.state.value.phase); assertEquals(1, r.starts)
        r.media = false; r.failed = true                       // the SDK dropped the publication
        advanceTimeBy(7_000); runCurrent()
        assertTrue(r.media); assertEquals(1, r.starts)          // republished, SD never restarted
        assertEquals("active", s.state.value.phase)
        assertTrue(r.sd); assertFalse(r.events.contains("finalize-sd"))
        s.end(); runCurrent(); assertEquals("idle", s.state.value.phase)
    }
    /**
     * Publication is best effort and must keep trying: a fixed retry budget left an operator
     * watching a frozen picture that one manual Start restored immediately.
     */
    @Test fun republishingContinuesForAsLongAsTheSessionIsActiveAndEndAlwaysWins() = runTest {
        val r = Rig(); val s = r.workflow(backgroundScope)
        s.start(); runCurrent()
        r.publish = false; r.media = false; r.failed = true
        advanceTimeBy(120_000); runCurrent()
        val early = r.events.count { it == "publish" }
        assertTrue("retries in the first two minutes, got $early", early in 2..6)
        // An hour later it is still trying, and still says so without claiming the SD master is lost.
        advanceTimeBy(60 * 60_000); runCurrent()
        val later = r.events.count { it == "publish" }
        assertTrue("still retrying after an hour, got $later", later > early + 30)
        assertEquals("active", s.state.value.phase)
        assertTrue(s.state.value.error!!, s.state.value.error!!.contains("retrying"))
        assertTrue(s.state.value.error!!, s.state.value.error!!.contains("SD recording continues"))
        assertTrue(r.sd)                                        // the master is still owned and untouched
        s.end(); runCurrent()
        assertEquals("idle", s.state.value.phase); assertFalse(r.sd)
    }
    /** End must win the race: no publication may be created after the master is being finalized. */
    @Test fun aRetryCannotStartPublishingOnceEndingHasBegun() = runTest {
        val r = Rig(); val s = r.workflow(backgroundScope)
        s.start(); runCurrent()
        r.media = false; r.failed = true
        // End takes the workflow lock first; the pending retry must observe it and give up.
        s.end()
        advanceTimeBy(60_000); runCurrent()
        assertEquals(1, r.events.count { it == "publish" })
        assertFalse(r.media)
        assertEquals("idle", s.state.value.phase)
        assertFalse(r.sd)
        assertEquals(listOf("stop-media", "media-released", "finalize-sd"), r.events.takeLast(3))
    }
    @Test fun endDuringRepublishStopsRetryingImmediately() = runTest {
        val r = Rig(); val s = r.workflow(backgroundScope)
        s.start(); runCurrent()
        r.publish = false; r.media = false; r.failed = true
        advanceTimeBy(3_000)
        s.end(); runCurrent()
        val after = r.events.count { it == "publish" }
        advanceTimeBy(120_000); runCurrent()
        assertEquals(after, r.events.count { it == "publish" })
        assertEquals("idle", s.state.value.phase)
    }

    /** End during the SD-start window waits for it instead of cancelling into an orphan. */
    @Test fun endDuringStartWaitsForTheStartToResolveThenFinalizes() = runTest {
        val r = Rig(); val gate = CompletableDeferred<Unit>()
        r.prepare = { gate.await(); if (!r.sd) { r.starts++; r.sd = true }; r.events += "sd-confirmed" }
        val s = r.workflow(backgroundScope)
        s.start(); runCurrent()
        assertEquals("starting", s.state.value.phase)
        s.end(); runCurrent()
        assertEquals("ending", s.state.value.phase)
        assertFalse(r.events.contains("finalize-sd"))   // nothing finalized while the start is open
        gate.complete(Unit); runCurrent()
        // The master was started and then finalized; no publication is created while ending.
        assertFalse(r.events.contains("publish"))
        assertEquals(listOf("sd-confirmed", "media-released", "finalize-sd"), r.events.takeLast(3))
        assertFalse(r.sd); assertFalse(r.media)
        assertEquals("idle", s.state.value.phase)
    }

    @Test fun aStartThatNeverResolvesIsBoundedAndStillReleasesMedia() = runTest {
        val r = Rig(); r.prepare = { kotlinx.coroutines.awaitCancellation() }
        val s = r.workflow(backgroundScope)
        s.start(); runCurrent()
        s.end()
        advanceTimeBy(101_000); runCurrent()
        assertTrue(r.events.contains("media-released"))
        assertEquals("idle", s.state.value.phase)
    }
}
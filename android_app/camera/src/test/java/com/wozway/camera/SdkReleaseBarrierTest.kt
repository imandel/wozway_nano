package com.wozway.camera

import kotlinx.coroutines.*
import kotlinx.coroutines.test.*
import org.junit.Assert.*
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class SdkReleaseBarrierTest {
    @Test fun pinned215LayoutSupportsReadOnlyReleaseProof() { SdkReleaseBarrier.validateLayout() }

    @Test fun everyPreliminaryFailureStillReleasesAndVerifiesTheDevice() = runTest {
        for (failAt in 0..1) {
            val calls = mutableListOf<Int>()
            fun step(i: Int) { calls += i; check(i != failAt) { "step $i failed" } }
            val warning = releaseCameraResources({ step(0) }, { step(1) }, { step(2) }, { step(3) })
            assertNotNull(warning)
            assertEquals(listOf(0, 1, 2, 3), calls)
        }
    }

    @Test fun ordinaryReleaseNeedsNoWarning() = runTest {
        val calls = mutableListOf<Int>()
        assertNull(releaseCameraResources({ calls += 0 }, { calls += 1 }, { calls += 2 }, { calls += 3 }))
        assertEquals(listOf(0, 1, 2, 3), calls)
    }

    @Test fun fullReleaseOrVerificationFailureNeverBecomesSuccessAndRetainsInitialEvidence() = runTest {
        for (failAt in 2..3) {
            val initial = IllegalStateException("preview ACK missing")
            val full = IllegalStateException("full release unconfirmed")
            val calls = mutableListOf<Int>()
            fun step(i: Int) { calls += i; if (i == failAt) throw full }
            val outcome = runCatching { releaseCameraResources({ throw initial }, {}, { step(2) }, { step(3) }) }
            assertSame(full, outcome.exceptionOrNull())
            assertTrue(full.suppressed.contains(initial))
            assertEquals(if (failAt == 2) listOf(2) else listOf(2, 3), calls)
        }
    }

    @Test fun missingIdleAckIsNotRetiredBeforeFullDestructionProof() = runTest {
        val completed = CompletableDeferred<Unit>()
        var leased = true
        val task = launch {
            releaseCameraResources({ error("preview idle timeout") }, {}, {}, { completed.await() })
            leased = false
        }
        runCurrent(); assertTrue(leased)
        completed.complete(Unit); task.join(); assertFalse(leased)
    }

    @Test fun asynchronousDestructionIsBoundedAndMustPositivelyComplete() = runTest {
        var destroyed = false
        val task = async { awaitSdkRelease(100) { destroyed } }
        runCurrent(); advanceTimeBy(50); runCurrent(); assertFalse(task.isCompleted)
        destroyed = true; advanceTimeBy(25); runCurrent(); task.await()
        assertTrue(runCatching { awaitSdkRelease(100) { false } }.isFailure)
        assertTrue(runCatching { awaitSdkRelease(100) { error("inspection unavailable") } }.isFailure)
    }
}

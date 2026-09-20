package com.wozway.camera

import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test

class PreviewCleanupTest {
    @Test fun everyFailedReleaseStepFailsTheBarrierAndStillAttemptsTheOthers() = runTest {
        for (failAt in 0..2) {
            val calls = mutableListOf<Int>()
            fun step(i: Int) { calls += i; check(i != failAt) { "native failure" } }
            val outcome = runCatching { verifyPreviewCleanup({ step(0) }, { step(1) }, { step(2) }) }
            assertTrue(outcome.exceptionOrNull() is PreviewException)
            assertEquals(listOf(0,1,2), calls)
        }
    }
    @Test fun confirmedCleanupCompletesOnlyAfterIdleAndListenerRelease() = runTest {
        val calls = mutableListOf<Int>()
        verifyPreviewCleanup({ calls += 0 }, { calls += 1 }, { calls += 2 })
        assertEquals(listOf(0,1,2), calls)
    }
    @Test fun probeHasNoDecoderAndObservesOnlyEightBoundedPayloads() {
        val p = GyroShapeProbe()
        repeat(7) { assertNull(p.accept(ByteArray(1024))) }
        val shape = p.accept(ByteArray(1024) { -1 })!!
        assertEquals(8, shape.samples)
        assertEquals(8, shape.sizes.size)
        assertEquals(96, shape.firstBytesHex.length)
        repeat(20) { assertNull(p.accept(ByteArray(24))) }
        assertNull(GyroShapeProbe().accept(ByteArray(56)))
    }
}

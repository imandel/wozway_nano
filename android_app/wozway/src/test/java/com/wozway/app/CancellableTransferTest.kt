package com.wozway.app

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class CancellableTransferTest {
    @Test fun cancellationAbortsSocketButJoinsWriterBeforeReleasingReservation() = runBlocking {
        val reading = CountDownLatch(1)
        val socketClosed = CountDownLatch(1)
        val cleanupAllowed = CountDownLatch(1)
        val boundary = ExclusiveBoundary()
        assertTrue(boundary.enter())
        var acted = false
        val job = launch(Dispatchers.Default) {
            try {
                cancellableTransfer(abort = { socketClosed.countDown() }) {
                    reading.countDown()
                    check(socketClosed.await(5, TimeUnit.SECONDS))
                    // Simulate a cancelled response/file writer still unwinding.
                    check(cleanupAllowed.await(5, TimeUnit.SECONDS))
                }
                acted = true
            } finally { boundary.leave() }
        }
        assertTrue(reading.await(5, TimeUnit.SECONDS))
        job.cancel()
        assertTrue(socketClosed.await(5, TimeUnit.SECONDS))
        assertFalse(job.isCompleted)
        assertFalse(boundary.enter())
        cleanupAllowed.countDown()
        withTimeout(5000) { job.join() }
        assertFalse(acted)
        assertTrue(boundary.enter())
    }
    @Test fun boundedUnknownLengthMetadataCannotGrowMemoryIndefinitely() {
        assertEquals(8192, AppUpdater.readBounded(ByteArray(8192).inputStream(), 8192).size)
        assertTrue(runCatching { AppUpdater.readBounded(ByteArray(8193).inputStream(), 8192) }.isFailure)
    }
}

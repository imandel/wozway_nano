package com.wozway.camera

import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test

/** A journal intent or lost native acknowledgement never grants capture ownership. */
class CaptureRefusalRegressionTest {
    @Test fun interruptedStartCannotAdoptALaterForeignCapture() = runTest {
        val store = MemoryRecords(); val camera = FakeControls()
        val book = MasterRecordingController(store, "test-camera")
        camera.startAction = { error("ack lost") }
        assertTrue(runCatching { book.start(camera, "live/test", null) }.isFailure)
        camera.h = camera.h.copy(captureGeneration = 99, capture = CaptureState.RECORDING)
        book.refresh(camera)
        assertNull(book.state.value.ownedId)
        assertTrue(runCatching { book.stop(camera) }.isFailure)
        assertEquals(0, camera.stops)
    }
    @Test fun foreignCaptureBeforeNativeStartRemainsUnowned() = runTest {
        val store = MemoryRecords(); val camera = FakeControls()
        val book = MasterRecordingController(store, "test-camera")
        var polls = 0
        camera.healthAction = {
            polls++
            if (polls == 2) camera.h = camera.h.copy(capture = CaptureState.RECORDING, captureGeneration = 99)
        }
        assertTrue(runCatching { book.start(camera, "live/test", null) }.isFailure)
        assertEquals(0, camera.starts)
        book.refresh(camera)
        assertNull(book.state.value.ownedId)
        assertTrue(runCatching { book.stop(camera) }.isFailure)
        assertEquals(0, camera.stops)
    }
}

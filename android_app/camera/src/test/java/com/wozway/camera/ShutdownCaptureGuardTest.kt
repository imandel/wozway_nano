package com.wozway.camera

import com.arashivision.sdk.camera.core.event.TransportEvent
import insta360.messages.CameraCaptureState
import insta360.messages.CameraCaptureStatus
import insta360.messages.CaptureStateSubmode
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.test.*
import org.junit.Assert.*
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class ShutdownCaptureGuardTest {
    @Test fun pinnedSdkLayoutStillExposesTheExpectedTransportContext() {
        val loader = javaClass.classLoader
        val internalDevice = Class.forName("com.arashivision.sdk.camera.service.CameraDeviceInternal", false, loader)
        assertEquals("com.arashivision.sdk.camera.core.DeviceCore",
            internalDevice.getMethod("getDeviceCore\$verticalCamera_release").returnType.name)
        val core = Class.forName("com.arashivision.sdk.camera.core.DeviceCoreImpl", false, loader)
        assertEquals("com.arashivision.sdk.camera.core.DeviceContext", core.getDeclaredField("context").type.name)
    }

    @Test fun onlyExplicitIdleStateAndSubmodeAreAllowed() {
        for (state in CameraCaptureState.entries) {
            for (submode in CaptureStateSubmode.entries) {
                val allowed = runCatching { ShutdownCaptureGuard.requireIdle(CameraCaptureStatus(state = state, capture_submode = submode)) }.isSuccess
                assertEquals("$state/$submode", state == CameraCaptureState.NOT_CAPTURE && submode == CaptureStateSubmode.get_capture_state_submod_null, allowed)
            }
        }
    }

    @Test fun unknownWireEnumCannotSilentlyBecomeIdle() {
        // Field 1 (capture state), future/unknown enum value 999. Wire retains it in unknownFields.
        val status = CameraCaptureStatus.ADAPTER.decode(byteArrayOf(8, 0xe7.toByte(), 7))
        assertEquals(CameraCaptureState.NOT_CAPTURE, status.state) // This fallback must NOT authorize power-off.
        assertTrue(status.unknownFields.size > 0)
        assertTrue(runCatching { ShutdownCaptureGuard.requireIdle(status) }.isFailure)
    }

    @Test fun subscribesBeforeRequestAndMatchesIdInsteadOfStaleIdleReply() = runTest {
        val events = MutableSharedFlow<TransportEvent>(extraBufferCapacity = 8)
        val result = async {
            ShutdownCaptureGuard.fetch(events) {
                assertEquals(1, events.subscriptionCount.value)
                events.tryEmit(TransportEvent.GetCaptureStatusEvent.Success(40, CameraCaptureStatus()))
                events.tryEmit(TransportEvent.GetCaptureStatusEvent.Success(41, CameraCaptureStatus(state = CameraCaptureState.NORMAL_CAPTURE)))
                41
            }
        }
        runCurrent()
        assertEquals(CameraCaptureState.NORMAL_CAPTURE, result.await().state)
        assertEquals(0, events.subscriptionCount.value)
    }

    @Test fun requestFailureNeverBecomesIdle() = runTest {
        val events = MutableSharedFlow<TransportEvent>(extraBufferCapacity = 8)
        val result = async {
            runCatching { ShutdownCaptureGuard.fetch(events) {
                events.tryEmit(TransportEvent.GetCaptureStatusEvent.Failed(2, IllegalStateException("read failed"))); 2
            } }
        }
        runCurrent(); assertEquals("read failed", result.await().exceptionOrNull()!!.message)
        assertEquals(0, events.subscriptionCount.value)
    }

    @Test fun timeoutUnsubscribesAndNeverReturnsDefaultIdle() = runTest {
        val events = MutableSharedFlow<TransportEvent>()
        val result = async { runCatching { ShutdownCaptureGuard.fetch(events) { 1 } } }
        runCurrent(); advanceTimeBy(5001); runCurrent()
        assertTrue(result.await().exceptionOrNull() is TimeoutCancellationException)
        assertEquals(0, events.subscriptionCount.value)
    }

    @Test fun cancellationUnsubscribesAndLateReplyCannotIssueAnything() = runTest {
        val events = MutableSharedFlow<TransportEvent>(extraBufferCapacity = 8)
        val result = launch { ShutdownCaptureGuard.fetch(events) { 1 }; error("must not proceed") }
        runCurrent(); result.cancel(); runCurrent()
        assertEquals(0, events.subscriptionCount.value)
        events.tryEmit(TransportEvent.GetCaptureStatusEvent.Success(1, CameraCaptureStatus())); runCurrent()
    }
}

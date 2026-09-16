package com.wozway.camera

import com.arashivision.sdk.camera.api.CameraDevice
import com.arashivision.sdk.camera.core.event.TransportEvent
import insta360.messages.CameraCaptureState
import insta360.messages.CameraCaptureStatus
import insta360.messages.CaptureStateSubmode
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout

/** Request-matched SDK response, NOT capture.isWorking() or its unknown-to-idle enum mapping. */
internal object ShutdownCaptureGuard {
    suspend fun requireIdle(device: CameraDevice) {
        val transport = SdkCaptureTransport.contextFrom(device).transport
        requireIdle(fetch(transport.events, transport::fetchCaptureState))
    }

    suspend fun fetch(events: Flow<TransportEvent>, request: () -> Long): CameraCaptureStatus = coroutineScope {
        val replies = Channel<TransportEvent.GetCaptureStatusEvent>(8)
        // Subscribe before sending: retain even a synchronous reply until its request ID is known.
        val observer = launch(start = CoroutineStart.UNDISPATCHED) {
            events.collect {
                if (it is TransportEvent.GetCaptureStatusEvent && !replies.trySend(it).isSuccess) {
                    replies.close(IllegalStateException("Capture status response overflow"))
                }
            }
        }
        try {
            withTimeout(5_000) {
                val id = request()
                var status: CameraCaptureStatus? = null
                while (status == null) {
                    when (val reply = replies.receive()) {
                        is TransportEvent.GetCaptureStatusEvent.Success -> if (reply.requestId == id) status = reply.status
                        is TransportEvent.GetCaptureStatusEvent.Failed -> if (reply.requestId == id) throw reply.throwable
                    }
                }
                status
            }
        } finally { observer.cancel(); replies.cancel() }
    }

    fun requireIdle(status: CameraCaptureStatus) {
        check(status.unknownFields.size == 0) { "Unknown capture status fields" }
        check(status.state == CameraCaptureState.NOT_CAPTURE &&
            status.capture_submode == CaptureStateSubmode.get_capture_state_submod_null) {
            "Camera capture active or saving (${status.state}/${status.capture_submode})"
        }
    }
}

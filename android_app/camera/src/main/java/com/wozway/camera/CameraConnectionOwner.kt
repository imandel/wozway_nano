package com.wozway.camera

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.yield
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout

data class CameraInfo(
    val serial: String,
    val firmware: String? = null,
    val recording: Boolean = false,
    val sdFreeBytes: Long? = null,
    val batteryPercent: Int? = null,
)

/** Connection, record-compatible preview and guarded idle-camera power-off. Never mutates SD media. */
interface CameraSession {
    val controls: CameraControls get() = throw UnsupportedOperationException("Camera controls unavailable")
    fun onDisconnected(listener: ((Throwable?) -> Unit)?)
    /** Optional, cancellable preparation (e.g. BLE wake). Resources remain owned until release. */
    suspend fun prepare(onWaking: () -> Unit) {}
    suspend fun connect(): CameraInfo
    /**
     * Opens the raw preview. At most one stream per session; [release] closes it.
     * Never changes camera mode while the camera is recording.
     */
    suspend fun openPreview(sink: PreviewSink): PreviewStream = throw UnsupportedOperationException("Preview not supported")
    /** Fresh identity, power/storage and explicit capture-idle checks. Failure must refuse shutdown. */
    suspend fun checkCanShutdown(expectedSerial: String): CameraInfo = throw UnsupportedOperationException("Shutdown not supported")
    /** Recheck idle after media cleanup; call onIssuing immediately before the irreversible command.
     * Return only after the camera USB interface disappears; not merely SDK command submission. */
    suspend fun shutdown(expectedSerial: String, onIssuing: () -> Unit): Unit = throw UnsupportedOperationException("Shutdown not supported")
    suspend fun release()
}

/**
 * One caller-independent owner for the pending and established connection.
 * Supply an application/service scope on a background dispatcher, not a ViewModel scope.
 * UI and remote commands must share this instance. No implicit reconnect is performed.
 */
class CameraConnectionOwner(
    private val scope: CoroutineScope,
    private val factory: () -> CameraSession,
    private val expectedSerial: String? = null,
    private val startupTimeoutMs: Long = 45_000,
    private val shutdownTimeoutMs: Long = 45_000,
) {
    enum class Phase { IDLE, WAKING, CONNECTING, CONNECTED, SHUTTING_DOWN, SHUTDOWN, STOPPING, FAILED, RELEASE_FAILED }
    data class State(val phase: Phase, val camera: CameraInfo? = null, val error: String? = null, val operation: String? = null)

    private class Operation(val name: String, val timeoutMs: Long, val action: suspend (CameraSession) -> Unit) {
        var job: Job? = null
        var cancelled = false
        val done = CompletableDeferred<Result<Unit>>()
    }
    private class Request(val shutdown: (suspend () -> Unit)? = null, val operation: Operation? = null)

    private class Attempt(val factory: () -> CameraSession) {
        lateinit var job: Job
        var session: CameraSession? = null
        var stopping = false
        var failure: Throwable? = null
        val shutdownRequests = Channel<Request>(1)
        var operation: Operation? = null
        var powerOffIssued = false
        var shutdownComplete = false
    }

    private val lock = Any()
    private var active: Attempt? = null
    private val mutableState = MutableStateFlow(State(Phase.IDLE))
    val state = mutableState.asStateFlow()

    /**
     * The established session, or null unless the owner is CONNECTED and not stopping.
     * The owner's cleanup releases the session and ends any preview; callers must treat
     * [PreviewSink.onEnded] as authoritative rather than caching this reference.
     */
    fun connectedSession(): CameraSession? = synchronized(lock) {
        val attempt = active ?: return@synchronized null
        if (attempt.stopping || mutableState.value.phase != Phase.CONNECTED) null else attempt.session
    }

    /** False means busy, unresolved release, or a terminated owning scope. Never queues a start. */
    fun start(sessionFactory: () -> CameraSession = factory): Boolean = synchronized(lock) {
        if (active != null || !scope.isActive) return false
        val attempt = Attempt(sessionFactory)
        active = attempt
        mutableState.value = State(Phase.CONNECTING)
        val job = scope.launch(start = CoroutineStart.LAZY) { runAttempt(attempt) }
        attempt.job = job
        // Also handles cancellation before the coroutine body ever executes.
        job.invokeOnCompletion { cause ->
            synchronized(lock) {
                if (active === attempt) {
                    if (attempt.session != null) {
                        mutableState.value = State(Phase.RELEASE_FAILED, error = attempt.failure?.message ?: "Release unresolved")
                    } else {
                        active = null
                        val failure = attempt.failure ?: cause?.takeUnless { it is CancellationException }
                        mutableState.value = when {
                            failure != null -> State(Phase.FAILED, error = failure.message ?: failure.javaClass.simpleName)
                            attempt.shutdownComplete -> State(Phase.SHUTDOWN)
                            else -> State(Phase.IDLE)
                        }
                    }
                }
            }
        }
        job.start()
        true
    }

    /**
     * Cancels startup too. Returns the phase interrupted under the same lock as the
     * state transition (null if nothing could be stopped). Cleanup is still asynchronous.
     */
    fun stop(): Phase? = synchronized(lock) {
        val attempt = active ?: return@synchronized null
        if (attempt.job.isCompleted) return@synchronized null // Preserve failed-release ownership.
        val interrupted = mutableState.value.phase
        attempt.stopping = true
        mutableState.value = State(Phase.STOPPING, mutableState.value.camera)
        attempt.job.cancel()
        interrupted
    }

    /** Reserve the existing attempt; never wake/reconnect solely to shut down. No separate SDK job. */
    fun shutdown(stopMedia: suspend () -> Unit): Boolean = synchronized(lock) {
        val attempt = active
        if (attempt == null || attempt.stopping || attempt.operation != null || mutableState.value.phase != Phase.CONNECTED) {
            if (mutableState.value.phase !in setOf(Phase.SHUTTING_DOWN, Phase.SHUTDOWN)) {
                mutableState.value = mutableState.value.copy(error = "Shutdown requires a connected, idle camera")
            }
            return false
        }
        mutableState.value = mutableState.value.copy(phase = Phase.SHUTTING_DOWN, error = null)
        check(attempt.shutdownRequests.trySend(Request(shutdown = stopMedia)).isSuccess)
        true
    }

    /** One reserved operation on the connection coroutine: SDK commands never race release. */
    fun execute(name: String, timeoutMs: Long = 30_000, action: suspend (CameraSession) -> Unit): Boolean =
        submit(name, timeoutMs, action) != null

    private fun submit(name: String, timeoutMs: Long, action: suspend (CameraSession) -> Unit): Operation? = synchronized(lock) {
        val attempt = active ?: return null
        if (attempt.stopping || attempt.operation != null || mutableState.value.phase != Phase.CONNECTED) return null
        val operation = Operation(name, timeoutMs, action)
        attempt.operation = operation
        mutableState.value = mutableState.value.copy(operation = name, error = null)
        check(attempt.shutdownRequests.trySend(Request(operation = operation)).isSuccess)
        operation
    }

    /** Await a serialized operation, including cancellation cleanup; never run SDK work off-owner. */
    suspend fun perform(name: String, timeoutMs: Long = 45_000, action: suspend (CameraSession) -> Unit) {
        var operation: Operation? = null
        try {
            withTimeout(20_000) {
                while (operation == null) {
                    currentCoroutineContext().ensureActive()
                    check(state.value.phase == Phase.CONNECTED) { "Camera not connected" }
                    operation = submit(name, timeoutMs, action)
                    if (operation == null) { state.first { it.phase != Phase.CONNECTED || it.operation == null }; yield() }
                }
            }
            checkNotNull(operation).done.await().getOrThrow()
        } catch (e: CancellationException) {
            // Includes cancellation at the reservation timeout boundary, after submit succeeded.
            operation?.let { op ->
                synchronized(lock) { op.cancelled = true; op.job?.cancel(e) }
                withContext(NonCancellable) { op.done.await() }
            }
            throw e
        }
    }

    fun cancelOperation(name: String): Boolean = synchronized(lock) {
        val operation = active?.operation?.takeIf { it.name == name } ?: return false
        operation.cancelled = true
        operation.job?.cancel(CancellationException("Operation cancelled"))
        true
    }

    private suspend fun runOperation(attempt: Attempt, session: CameraSession, operation: Operation) {
        var failure: String? = null
        var result: Result<Unit> = Result.success(Unit)
        try {
            withTimeout(operation.timeoutMs) {
                val job = currentCoroutineContext()[Job]
                synchronized(lock) {
                    if (operation.cancelled) throw CancellationException("Operation cancelled")
                    operation.job = job
                }
                operation.action(session)
            }
        } catch (error: Exception) {
            result = Result.failure(error)
            currentCoroutineContext().ensureActive()
            failure = error.message ?: error.javaClass.simpleName
        } finally {
            synchronized(lock) {
                attempt.operation = null
                if (!attempt.stopping) mutableState.value = mutableState.value.copy(operation = null, error = failure)
            }
            operation.done.complete(result)
        }
    }

    private suspend fun runAttempt(attempt: Attempt) {
        try {
            currentCoroutineContext().ensureActive()
            val session = attempt.factory()
            synchronized(lock) { attempt.session = session }
            session.onDisconnected { error ->
                synchronized(lock) {
                    if (active === attempt && !attempt.stopping && !attempt.powerOffIssued) {
                        attempt.failure = error ?: IllegalStateException("Camera disconnected")
                        mutableState.value = State(Phase.STOPPING, error = attempt.failure?.message)
                        attempt.job.cancel()
                    }
                }
            }
            val info = withTimeout(startupTimeoutMs) {
                session.prepare {
                    synchronized(lock) {
                        if (active === attempt && !attempt.stopping) mutableState.value = State(Phase.WAKING)
                    }
                }
                currentCoroutineContext().ensureActive()
                synchronized(lock) {
                    if (active === attempt && !attempt.stopping) mutableState.value = State(Phase.CONNECTING)
                }
                session.connect()
            }
            currentCoroutineContext().ensureActive()
            check(info.serial.isNotBlank()) { "Camera identity missing" }
            check(expectedSerial == null || info.serial == expectedSerial) { "Unexpected camera identity" }
            synchronized(lock) {
                if (!attempt.stopping && active === attempt) mutableState.value = State(Phase.CONNECTED, info)
            }
            // Best effort: a wake leaves the camera's Wi-Fi searching for a phone that never comes.
            // Losing this radio never affects USB control or SD capture, so failure is not fatal.
            // A camera that refuses (or a session without controls) simply keeps its radio on.
            runCatching { withContext(NonCancellable) { session.controls.disableCameraWifi() } }
            while (true) {
                val request = attempt.shutdownRequests.receive()
                request.operation?.let { runOperation(attempt, session, it) }
                val stopMedia = request.shutdown ?: continue
                try {
                    withTimeout(shutdownTimeoutMs) {
                        val fresh = session.checkCanShutdown(info.serial)
                        currentCoroutineContext().ensureActive()
                        synchronized(lock) {
                            if (!attempt.stopping) mutableState.value = State(Phase.SHUTTING_DOWN, fresh)
                        }
                        stopMedia() // Includes pending publisher startup and both media cleanup barriers.
                        currentCoroutineContext().ensureActive()
                        session.shutdown(info.serial) {
                            synchronized(lock) {
                                if (attempt.stopping || active !== attempt) throw CancellationException("Shutdown cancelled")
                                attempt.powerOffIssued = true
                            }
                        }
                    }
                    currentCoroutineContext().ensureActive()
                    synchronized(lock) { attempt.shutdownComplete = true }
                    break
                } catch (error: Exception) {
                    currentCoroutineContext().ensureActive() // Stop/scope cancellation cannot become a refusal/retry.
                    synchronized(lock) {
                        if (attempt.powerOffIssued) throw IllegalStateException("Camera shutdown unconfirmed: ${error.message}", error) // Release; never retry.
                        if (!attempt.stopping) mutableState.value = State(Phase.CONNECTED, info,
                            "Shutdown refused: ${error.message ?: error.javaClass.simpleName}")
                    }
                }
            }
        } catch (error: CancellationException) {
            synchronized(lock) {
                if (!attempt.stopping && scope.isActive && attempt.failure == null) attempt.failure = error
            }
        } catch (error: Exception) {
            synchronized(lock) { if (!attempt.stopping) attempt.failure = error }
        } finally {
            synchronized(lock) {
                attempt.stopping = true
                mutableState.value = State(if (attempt.shutdownComplete) Phase.SHUTTING_DOWN else Phase.STOPPING,
                    mutableState.value.camera, error = attempt.failure?.message)
            }
            attempt.shutdownRequests.close()
            attempt.operation?.done?.complete(Result.failure(CancellationException("Camera disconnected")))
            val session = synchronized(lock) { attempt.session }
            if (session != null) withContext(NonCancellable) {
                // Listener removal failure must not skip the release attempt.
                try { session.onDisconnected(null) } catch (_: Exception) { }
                try {
                    session.release()
                    synchronized(lock) { attempt.session = null }
                } catch (error: Exception) {
                    synchronized(lock) {
                        val original = attempt.failure
                        attempt.failure = if (original == null || original === error) error
                        else IllegalStateException("${original.message}; cleanup failed: ${error.message}", original).apply { addSuppressed(error) }
                    }
                    // Keep the session and prevent creating a competing owner.
                }
            }
        }
    }
}

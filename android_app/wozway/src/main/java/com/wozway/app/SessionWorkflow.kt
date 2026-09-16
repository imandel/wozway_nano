package com.wozway.app

import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

/** SD covers the whole published interval. Only an explicit End finalizes the master. */
class SessionWorkflow(
    private val scope: CoroutineScope,
    private val preflight: () -> Unit,
    private val prepareMaster: suspend () -> Unit,
    private val startMedia: () -> Boolean,
    private val stopMediaNow: () -> Unit,
    private val stopMedia: suspend () -> Unit,
    private val finishMaster: suspend () -> Unit,
    private val mediaBusy: () -> Boolean,
) {
    data class State(val phase: String = "idle", val error: String? = null)
    private val mutable = MutableStateFlow(State())
    val state = mutable.asStateFlow()
    private var job: Job? = null
    private var ending = false

    @Synchronized fun start(): Boolean {
        if (!scope.isActive || job?.isActive == true || ending || mediaBusy()) return false
        mutable.value = State("starting")
        job = scope.launch(start = CoroutineStart.LAZY) {
            try {
                preflight() // Microphone/FGS and media-cleanup checks before SD mutation.
                withTimeout(90_000) { prepareMaster() }
                currentCoroutineContext().ensureActive()
                check(startMedia()) { "Publishing could not start; SD retained until End session" }
                synchronized(this@SessionWorkflow) { if (!ending) mutable.value = State("active") }
            } catch (e: Exception) {
                // Never stop the SD master as cleanup for failed signalling, audio or preview.
                synchronized(this@SessionWorkflow) { if (!ending) mutable.value = State("error", e.message) }
            }
        }.also { it.start() }
        return true
    }

    @Synchronized fun end(): Boolean {
        if (!scope.isActive || ending) return false
        ending = true
        mutable.value = State("ending")
        val starting = job
        starting?.cancel()
        stopMediaNow()
        job = scope.launch(start = CoroutineStart.LAZY) {
            try {
                starting?.join() // Also waits any in-flight SD-start command's cancellation barrier.
                stopMedia() // Failed media cleanup must not create a live-without-SD interval.
                withTimeout(110_000) { finishMaster() }
                mutable.value = State()
            } catch (e: Exception) {
                mutable.value = State("error", "Session end unconfirmed: ${e.message}")
            } finally { synchronized(this@SessionWorkflow) { ending = false } }
        }.also { it.start() }
        return true
    }

    /** Emergency disconnect/service stop releases resources, never guesses at capture ownership. */
    suspend fun cancelAndJoin() {
        val active = synchronized(this) { job?.also { it.cancel() } }
        active?.join()
    }
}

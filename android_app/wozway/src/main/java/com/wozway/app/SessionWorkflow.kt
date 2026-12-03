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
    /** Publication failed and is fully released, so a retry cannot overlap a live attempt. */
    private val mediaFailed: () -> Boolean = { false },
    private val delayFor: suspend (Long) -> Unit = { delay(it) },
    /** A lost connection/capture lease cannot be repaired by publication retries. No SD mutation. */
    private val continuityFailure: () -> String? = { null },
    /** Live-only start: no SD recording is started, owned or finalized. */
    private val prepareLive: suspend () -> Unit = {},
) {
    /**
     * A live-only session (demo, no card): publication runs without an SD master. Fixed for the
     * session when a start is accepted, cleared once its media is stopped.
     */
    @Volatile var liveOnly = false
        private set
    data class State(val phase: String = "idle", val error: String? = null)
    private val mutable = MutableStateFlow(State())
    val state = mutable.asStateFlow()
    private var job: Job? = null
    private var ending = false

    @Synchronized fun start(liveOnly: Boolean = false): Boolean {
        if (!scope.isActive || job?.isActive == true || ending || mediaBusy()) return false
        this.liveOnly = liveOnly
        mutable.value = State("starting")
        job = scope.launch(start = CoroutineStart.LAZY) {
            try {
                preflight() // Microphone/FGS and media-cleanup checks before SD mutation.
                withTimeout(90_000) { if (liveOnly) prepareLive() else prepareMaster() }
                currentCoroutineContext().ensureActive()
                // An End that arrived during the start window must not be followed by a brief
                // publication: the master is started, and End finalizes it.
                if (synchronized(this@SessionWorkflow) { ending }) return@launch
                check(startMedia()) { "Publishing could not start; SD retained until End session" }
                synchronized(this@SessionWorkflow) { if (!ending) mutable.value = State("active") }
                republish()
            } catch (e: Exception) {
                // Never stop the SD master as cleanup for failed signalling, audio or preview.
                synchronized(this@SessionWorkflow) { if (!ending) mutable.value = State("error", e.message) }
            }
        }.also { it.start() }
        return true
    }

    @Synchronized fun end(): Boolean {
        if (!scope.isActive || ending) return false
        // Only the SD-start window is uninterruptible; an active session stops at once.
        val startInFlight = mutable.value.phase == "starting"
        ending = true
        mutable.value = State("ending")
        val starting = job
        if (!startInFlight) starting?.cancel()
        // Never cancel an in-flight SD start: a cancelled start can leave the camera recording with
        // no owner. Let it resolve, then stop media and finalize the master it produced.
        stopMediaNow()
        job = scope.launch(start = CoroutineStart.LAZY) {
            try {
                // Bounded: a start that never resolves must not block finalization forever.
                if (startInFlight) withTimeoutOrNull(START_RESOLVE_TIMEOUT_MS) { starting?.join() } ?: starting?.cancelAndJoin()
                else starting?.join()
                stopMedia() // Failed media cleanup must not create a live-without-SD interval.
                if (!liveOnly) withTimeout(110_000) { finishMaster() }
                liveOnly = false
                mutable.value = State()
            } catch (e: Exception) {
                mutable.value = State("error", "Session end unconfirmed: ${e.message}")
            } finally { synchronized(this@SessionWorkflow) { ending = false } }
        }.also { it.start() }
        return true
    }

    private companion object {
        const val START_RESOLVE_TIMEOUT_MS = 100_000L
        /** Quick at first for handovers, then steady: an unattended rig should recover unaided. */
        val BACKOFF_MS = listOf(5_000L, 15_000L, 30_000L, 60_000L)
    }

    /**
     * A network handover drops the publication but never the SD master. Publication is best effort,
     * so retry it for as long as the session is active rather than a fixed number of times: giving
     * up left an operator watching a frozen picture that one manual Start immediately restored.
     * The master is untouched, each attempt re-checks confirmed SD recording, and End cancels this job.
     */
    private suspend fun republish() {
        var attempts = 0
        fun requireContinuity() { continuityFailure()?.let { throw IllegalStateException(it) } }
        while (true) {
            requireContinuity()
            val backoff = BACKOFF_MS.getOrElse(attempts) { BACKOFF_MS.last() }
            while (!mediaFailed()) {
                requireContinuity()
                currentCoroutineContext().ensureActive()
                if (synchronized(this@SessionWorkflow) { ending } || mutable.value.phase != "active") return
                delayFor(1_000)
            }
            // Notice revoked capture authority even during the longest network-retry backoff.
            var remaining = backoff
            while (remaining > 0) {
                requireContinuity()
                val step = minOf(remaining, 1_000L)
                delayFor(step)
                remaining -= step
            }
            currentCoroutineContext().ensureActive()
            // Decide and publish under the workflow lock: End must never race a retry into a
            // publication that outlives the master it was checked against.
            attempts++
            synchronized(this@SessionWorkflow) {
                if (ending || mutable.value.phase != "active") return
                requireContinuity()
                if (!mediaFailed() || mediaBusy()) null else startMedia()
            } ?: continue
            // Still failing: say how long this has been going on, and that SD is unaffected.
            synchronized(this@SessionWorkflow) {
                if (!ending && mutable.value.phase == "active" && mediaFailed())
                    mutable.value = State("active",
                        "Publishing unavailable after $attempts attempts; retrying · SD recording continues")
            }
        }
    }

    /** Emergency disconnect/service stop releases resources, never guesses at capture ownership. */
    suspend fun cancelAndJoin() {
        val active = synchronized(this) { job?.also { it.cancel() } }
        active?.join()
    }
}

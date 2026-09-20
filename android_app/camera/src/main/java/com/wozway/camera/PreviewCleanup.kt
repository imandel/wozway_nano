package com.wozway.camera

/** Attempt every native release step, but never turn a timeout/error into a successful barrier. */
internal suspend fun verifyPreviewCleanup(stop: () -> Unit, awaitIdle: suspend () -> Unit, unregister: () -> Unit) {
    var failure: Throwable? = null
    suspend fun attempt(action: suspend () -> Unit) {
        try { action() } catch (e: Exception) {
            if (failure == null) failure = e else failure!!.addSuppressed(e)
        }
    }
    attempt { stop() }
    attempt { awaitIdle() }
    attempt { unregister() }
    failure?.let { throw PreviewException("Native preview cleanup unconfirmed", it) }
}

package com.wozway.app

import android.content.Context
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeout
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/** Result-only authenticated connection. No service, camera, media, sensors or command dispatch. */
object UpdateReporter {
    private val lock = kotlinx.coroutines.sync.Mutex()
    suspend fun report(context: Context, missingIntent: Boolean = false) {
        if (!lock.tryLock()) return
        try { reportOnce(context, missingIntent) } finally { lock.unlock() }
    }
    private suspend fun reportOnce(context: Context, missingIntent: Boolean) {
        if (WozwayService.running.value) { WozwayService.reportPendingUpdate(); return }
        val url = Prefs.controlUrl(context) ?: return
        val key = Prefs.sharedSecret(context) ?: return
        val uri = java.net.URI(url)
        val debug = context.applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE != 0
        require(uri.rawUserInfo == null && uri.host != null && uri.scheme in if (debug) listOf("ws", "wss") else listOf("wss"))
        val outcome = PendingUpdates.reserveReport(context) ?: if (missingIntent && PendingUpdates.load(context) == null)
            UpdateOutcome("accepted", "install_outcome_unknown_no_intent") else return
        val client = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
            .connectTimeout(4, TimeUnit.SECONDS).readTimeout(4, TimeUnit.SECONDS).build()
        try {
            withTimeout(7000) {
                suspendCancellableCoroutine { continuation ->
                    val socket = client.newWebSocket(Request.Builder().url(url).header("Authorization", "Bearer $key").build(), object : WebSocketListener() {
                        override fun onOpen(webSocket: WebSocket, response: Response) {
                            webSocket.send(PendingUpdates.message(outcome).toString())
                            webSocket.close(1000, "update report sent")
                        }
                        override fun onMessage(webSocket: WebSocket, text: String) {
                            // Even an authenticated queued command is ignored. This receiver is not
                            // a service-restart path and cannot replay an old Start/Reboot/Update.
                            if (text.length <= 1024 && runCatching { JSONObject(text).optString("type") }.getOrNull() == "ping")
                                webSocket.send(JSONObject().put("type", "pong").toString())
                        }
                        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) { continuation.resume(Unit) }
                        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) { continuation.resumeWithException(IllegalStateException("Update report unavailable")) }
                    })
                    continuation.invokeOnCancellation { socket.cancel() }
                }
            }
        } finally {
            client.dispatcher.cancelAll()
            client.connectionPool.evictAll()
            client.dispatcher.executorService.shutdown()
        }
        // The existing protocol has no per-message ACK. Do not erase durable evidence based on
        // send()/close success; the next explicit service/control reconnect can repeat it (max 3).
    }
}

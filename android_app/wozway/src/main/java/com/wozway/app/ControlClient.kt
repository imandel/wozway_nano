package com.wozway.app

import android.util.Log
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.concurrent.TimeUnit
import kotlin.math.min

/**
 * Control WebSocket to the Bun server, speaking the existing protocol (`device_state`,
 * `sensor_update`, `speech_event`, `pong`; inbound `command`, `ping`).
 *
 * Reconnects with bounded backoff while [start]ed; [stop] is final. Exactly one socket at a
 * time: a new attempt is only made after the previous socket has reported closed/failed.
 * Commands are delivered synchronously on the socket thread to [onCommand]; the receiver must
 * be quick and must not block on camera work.
 */
class ControlClient(
    private val scope: CoroutineScope,
    private val url: String,
    private val onCommand: (Command) -> Unit,
    private val onConnected: () -> Unit,
    private val sharedSecret: String? = null,
    /** The server announces its R2 gateway so the phone can archive directly, even when the server is gone. */
    private val onArchiveConfig: (String) -> Unit = {},
) {
    enum class State { STOPPED, CONNECTING, CONNECTED, WAITING }

    private val mutableState = MutableStateFlow(State.STOPPED)
    val state: StateFlow<State> = mutableState.asStateFlow()

    private val http = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .pingInterval(20, TimeUnit.SECONDS)
        .build()

    private val lock = Any()
    private var socket: WebSocket? = null
    private var generation = 0
    private var attempts = 0
    private var reconnect: Job? = null
    @Volatile private var running = false

    fun start() {
        synchronized(lock) {
            if (running) return
            running = true
            attempts = 0
        }
        connect()
    }

    fun stop() {
        val current: WebSocket?
        synchronized(lock) {
            running = false
            generation++
            reconnect?.cancel(); reconnect = null
            current = socket; socket = null
        }
        current?.close(1000, "stopped")
        mutableState.value = State.STOPPED
    }

    private fun connect() {
        val gen: Int
        synchronized(lock) {
            if (!running || socket != null) return
            gen = ++generation
            mutableState.value = State.CONNECTING
        }
        val listener = object : WebSocketListener() {
            private fun mine() = synchronized(lock) { gen == generation }
            override fun onOpen(webSocket: WebSocket, response: Response) {
                if (!mine()) { webSocket.close(1000, "stale"); return }
                synchronized(lock) { attempts = 0 }
                mutableState.value = State.CONNECTED
                Log.i(TAG, "control connected")
                try { onConnected() } catch (e: Exception) { Log.e(TAG, "Control snapshot failed: ${e.javaClass.simpleName}"); webSocket.cancel() }
            }
            override fun onMessage(webSocket: WebSocket, text: String) {
                if (!mine() || text.length > 64 * 1024) return
                val json = try { JSONObject(text) } catch (_: Exception) { return }
                when (json.optString("type")) {
                    "ping" -> webSocket.send(JSONObject().put("type", "pong").put("timestamp", System.currentTimeMillis()).toString())
                    "command" -> try { Command.parse(json)?.let(onCommand) ?: Log.w(TAG, "invalid command") }
                        catch (e: Exception) { Log.e(TAG, "Command handler failed: ${e.javaClass.simpleName}") }
                    "archive_config" -> (json.opt("url") as? String)?.let {
                        try { onArchiveConfig(it) } catch (e: Exception) { Log.w(TAG, "archive config rejected: ${e.javaClass.simpleName}") }
                    }
                    "error" -> Log.w(TAG, "server reported error")
                    else -> {}
                }
            }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { webSocket.close(code, null) }
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = ended(webSocket, "closed")
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = ended(webSocket, "failure")
            private fun ended(webSocket: WebSocket, why: String) {
                synchronized(lock) {
                    if (gen != generation) return
                    if (socket === webSocket) socket = null
                }
                Log.i(TAG, "control $why")
                scheduleReconnect()
            }
        }
        val request = Request.Builder().url(url).apply {
            sharedSecret?.let { header("Authorization", "Bearer $it") }
        }.build()
        val ws = http.newWebSocket(request, listener)
        synchronized(lock) {
            if (gen == generation && running) socket = ws else ws.cancel()
        }
    }

    private fun scheduleReconnect() {
        val delayMs: Long
        synchronized(lock) {
            if (!running) { mutableState.value = State.STOPPED; return }
            delayMs = min(30_000L, 1_000L shl min(attempts, 5))
            attempts++
            mutableState.value = State.WAITING
            reconnect = scope.launch { delay(delayMs); connect() }
        }
    }

    fun send(message: JSONObject): Boolean = synchronized(lock) { socket }?.send(message.toString()) ?: false

    companion object { private const val TAG = "ControlClient" }
}

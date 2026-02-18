package com.arashivision.sdk.demo.wizard

import com.elvishew.xlog.Logger
import com.elvishew.xlog.XLog
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import okhttp3.*
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/**
 * WebSocket client for communicating with the Wizard server.
 * Handles connection, reconnection, and message parsing.
 */
class WizardClient(
    private val serverUrl: String,
    private val streamPath: String
) {
    private val logger: Logger = XLog.tag("WizardClient").build()

    private val scope = CoroutineScope(Dispatchers.IO + SupervisorJob())

    private var webSocket: WebSocket? = null
    private var isConnecting = false
    private var shouldReconnect = true
    private var reconnectAttempt = 0

    private val okHttpClient = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .writeTimeout(10, TimeUnit.SECONDS)
        .pingInterval(15, TimeUnit.SECONDS)
        .build()

    // Connection state
    private val _connectionState = MutableStateFlow(ConnectionState.DISCONNECTED)
    val connectionState: StateFlow<ConnectionState> = _connectionState

    // Incoming commands from server
    private val _commands = MutableSharedFlow<Command>(extraBufferCapacity = 16)
    val commands: SharedFlow<Command> = _commands

    // Build WebSocket URL from server base URL
    private val wsUrl: String
        get() {
            val baseUrl = serverUrl.trimEnd('/')
            val host = baseUrl
                .removePrefix("http://")
                .removePrefix("https://")
                .split(":")[0]
            return "wss://$host/?stream=$streamPath&type=device"
        }

    fun connect() {
        if (isConnecting || webSocket != null) {
            logger.d("Already connected or connecting")
            return
        }

        shouldReconnect = true
        doConnect()
    }

    private fun doConnect() {
        if (isConnecting) return
        isConnecting = true

        _connectionState.value = ConnectionState.CONNECTING
        logger.d("Connecting to: $wsUrl")

        val request = Request.Builder()
            .url(wsUrl)
            .build()

        webSocket = okHttpClient.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                logger.d("WebSocket connected")
                isConnecting = false
                reconnectAttempt = 0
                _connectionState.value = ConnectionState.CONNECTED
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                handleMessage(text)
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                logger.d("WebSocket closing: $code $reason")
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                logger.d("WebSocket closed: $code $reason")
                handleDisconnect()
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                logger.e("WebSocket failure: ${t.message}")
                isConnecting = false
                handleDisconnect()
            }
        })
    }

    private fun handleMessage(text: String) {
        try {
            val json = JSONObject(text)
            val type = json.optString("type")

            when (type) {
                "connection_established" -> {
                    val connectionId = json.optInt("connectionId")
                    logger.d("Connected with ID: $connectionId")
                }

                "command" -> {
                    val action = json.optString("action")
                    val command = when (action) {
                        "connect_camera" -> Command.ConnectCamera
                        "disconnect_camera" -> Command.DisconnectCamera
                        "start_stream" -> Command.StartStream
                        "stop_stream" -> Command.StopStream
                        "shutdown_camera" -> Command.ShutdownCamera
                        "speak" -> Command.Speak(json.optString("text", ""))
                        else -> {
                            logger.w("Unknown command action: $action")
                            null
                        }
                    }

                    if (command != null) {
                        logger.d("Received command: $action")
                        scope.launch {
                            _commands.emit(command)
                        }
                    }
                }

                "ping" -> {
                    // Server ping, respond with pong
                    sendPong()
                }

                "error" -> {
                    val message = json.optString("message")
                    logger.e("Server error: $message")
                }

                else -> {
                    logger.d("Received message type: $type")
                }
            }
        } catch (e: Exception) {
            logger.e("Failed to parse message: ${e.message}")
        }
    }

    private fun handleDisconnect() {
        webSocket = null
        _connectionState.value = ConnectionState.DISCONNECTED

        if (shouldReconnect) {
            scheduleReconnect()
        }
    }

    private fun scheduleReconnect() {
        reconnectAttempt++
        val delayMs = calculateReconnectDelay()

        logger.d("Scheduling reconnect attempt $reconnectAttempt in ${delayMs}ms")

        scope.launch {
            delay(delayMs)
            if (shouldReconnect && webSocket == null) {
                doConnect()
            }
        }
    }

    private fun calculateReconnectDelay(): Long {
        // Exponential backoff: 1s, 2s, 4s, 8s, max 30s
        val baseDelay = 1000L
        val maxDelay = 30000L
        val delay = baseDelay * (1 shl minOf(reconnectAttempt - 1, 5))
        return minOf(delay, maxDelay)
    }

    fun disconnect() {
        shouldReconnect = false
        webSocket?.close(1000, "Client disconnect")
        webSocket = null
        _connectionState.value = ConnectionState.DISCONNECTED
    }

    fun destroy() {
        disconnect()
        scope.cancel()
    }

    // =========================================================================
    // Send methods
    // =========================================================================

    fun sendDeviceState(
        cameraState: String,
        streamState: String,
        streamStartTime: Long? = null,
        cameraBattery: Int? = null,
        phoneBattery: Int? = null,
        error: String? = null
    ) {
        val json = JSONObject().apply {
            put("type", "device_state")
            put("camera", cameraState)
            put("stream", streamState)
            streamStartTime?.let { put("streamStartTime", it) }
            cameraBattery?.let { put("cameraBattery", it) }
            phoneBattery?.let { put("phoneBattery", it) }
            error?.let { put("error", it) }
            put("timestamp", System.currentTimeMillis())
        }
        send(json.toString())
    }

    fun sendSensorUpdate(
        lat: Double? = null,
        lng: Double? = null,
        speed: Float? = null,
        bearing: Float? = null,
        altitude: Double? = null,
        accuracy: Float? = null,
        accel: FloatArray? = null,
        gyro: FloatArray? = null,
        mag: FloatArray? = null
    ) {
        val data = JSONObject().apply {
            put("timestamp", System.currentTimeMillis())

            // Location (optional now — IMU-only updates won't have it)
            if (lat != null && lng != null) {
                val location = JSONObject().apply {
                    put("lat", lat)
                    put("lng", lng)
                    speed?.let { put("speed", it) }
                    bearing?.let { put("bearing", it) }
                    altitude?.let { put("altitude", it) }
                    accuracy?.let { put("accuracy", it) }
                }
                put("location", location)
            }

            // IMU (optional — GPS-only updates won't have it)
            if (accel != null || gyro != null || mag != null) {
                val imu = JSONObject().apply {
                    accel?.let { put("accel", org.json.JSONArray(it.toList())) }
                    gyro?.let { put("gyro", org.json.JSONArray(it.toList())) }
                    mag?.let { put("mag", org.json.JSONArray(it.toList())) }
                }
                put("imu", imu)
            }
        }

        val json = JSONObject().apply {
            put("type", "sensor_update")
            put("data", data)
        }

        send(json.toString())
    }

    fun sendSpeechEvent(event: String, text: String) {
        val json = JSONObject().apply {
            put("type", "speech_event")
            put("event", event)
            put("text", text)
            put("timestamp", System.currentTimeMillis())
        }
        send(json.toString())
    }

    private fun sendPong() {
        val json = JSONObject().apply {
            put("type", "pong")
            put("timestamp", System.currentTimeMillis())
        }
        send(json.toString())
    }

    private fun send(message: String): Boolean {
        return webSocket?.send(message) ?: false
    }

    // =========================================================================
    // Types
    // =========================================================================

    enum class ConnectionState {
        DISCONNECTED,
        CONNECTING,
        CONNECTED
    }

    sealed class Command {
        object ConnectCamera : Command()
        object DisconnectCamera : Command()
        object StartStream : Command()
        object StopStream : Command()
        object ShutdownCamera : Command()
        data class Speak(val text: String) : Command()
    }
}
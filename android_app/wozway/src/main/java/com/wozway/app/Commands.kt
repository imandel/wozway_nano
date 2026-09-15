package com.wozway.app

import org.json.JSONObject

/**
 * The single command vocabulary. The dashboard (control WebSocket), the local activity and the
 * debug broadcast all produce these; only [WozwayService.handle] consumes them.
 */
sealed class Command(val action: String) {
    object ConnectCamera : Command("connect_camera")
    object DisconnectCamera : Command("disconnect_camera")
    object StartStream : Command("start_stream")
    object StopStream : Command("stop_stream")
    object ShutdownCamera : Command("shutdown_camera")
    object StopService : Command("stop_service")
    data class Speak(val text: String) : Command("speak")

    companion object {
        /** Parses a dashboard `command` message or a debug broadcast; null for unknown/invalid input. */
        fun parse(action: String?, text: String? = null): Command? = when (action) {
            "connect_camera" -> ConnectCamera
            "disconnect_camera" -> DisconnectCamera
            "start_stream" -> StartStream
            "stop_stream" -> StopStream
            "shutdown_camera" -> ShutdownCamera
            "stop_service" -> StopService
            "speak" -> text?.takeIf { it.isNotBlank() && it.length <= 2000 }?.let { Speak(it) }
            else -> null
        }

        fun parse(json: JSONObject): Command? =
            if (json.optString("type") != "command") null
            else parse(json.optString("action"), json.optString("text", null))
    }
}

/** Source of a command, for logging and for rules that depend on who asked (none yet). */
enum class CommandSource { DASHBOARD, LOCAL_UI, USB_ATTACH, DEBUG }

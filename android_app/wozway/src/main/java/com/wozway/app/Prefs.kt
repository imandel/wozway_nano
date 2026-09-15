package com.wozway.app

import android.content.Context

/**
 * Reads the legacy app's default SharedPreferences (same application ID, same file), so
 * server/stream settings survive the shell rebuild. Keys mirror the old preference names.
 */
object Prefs {
    private const val AUTO_START = "pref_wizard_auto_start"
    private const val SERVER_URL = "pref_wizard_server_url"
    private const val STREAM_PATH = "pref_wizard_stream_path"
    private const val CAMERA_SERIAL = "pref_camera_serial"

    private fun prefs(context: Context) =
        context.getSharedPreferences("${context.packageName}_preferences", Context.MODE_PRIVATE)

    fun autoStart(context: Context) = prefs(context).getBoolean(AUTO_START, false)
    fun setAutoStart(context: Context, enabled: Boolean) = prefs(context).edit().putBoolean(AUTO_START, enabled).apply()
    fun serverUrl(context: Context): String = prefs(context).getString(SERVER_URL, "") ?: ""
    fun setServerUrl(context: Context, url: String) = prefs(context).edit().putString(SERVER_URL, url).apply()
    fun streamPath(context: Context): String = prefs(context).getString(STREAM_PATH, "live/stream") ?: "live/stream"
    fun setStreamPath(context: Context, path: String) = prefs(context).edit().putString(STREAM_PATH, path).apply()

    /**
     * Control WebSocket URL. Legacy preference holds a bare host (WSS/443 assumed); an explicit
     * ws:// or wss:// value is used verbatim, so a direct Bun port can be configured.
     */
    fun controlUrl(context: Context): String? {
        val raw = serverUrl(context).trim().ifBlank { return null }
        val path = java.net.URLEncoder.encode(streamPath(context), "UTF-8")
        val base = when {
            raw.startsWith("ws://") || raw.startsWith("wss://") -> raw.trimEnd('/')
            raw.startsWith("http://") -> "ws://" + raw.removePrefix("http://").trimEnd('/')
            raw.startsWith("https://") -> "wss://" + raw.removePrefix("https://").trimEnd('/')
            else -> "wss://" + raw.trimEnd('/')
        }
        return "$base/?stream=$path&type=device"
    }

    /** Expected camera identity; null accepts any single Insta360 camera. Set once the rig is known. */
    fun expectedCameraSerial(context: Context): String? = prefs(context).getString(CAMERA_SERIAL, null)?.takeIf { it.isNotBlank() }
    fun setExpectedCameraSerial(context: Context, serial: String?) = prefs(context).edit().putString(CAMERA_SERIAL, serial).apply()
}

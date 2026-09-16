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
    private const val SHARED_SECRET = "pref_shared_secret"
    private const val USB_ATTACH_SUPPRESSED = "pref_usb_attach_suppressed"

    private fun prefs(context: Context) =
        context.getSharedPreferences("${context.packageName}_preferences", Context.MODE_PRIVATE)

    fun autoStart(context: Context) = prefs(context).getBoolean(AUTO_START, false)
    fun setAutoStart(context: Context, enabled: Boolean) = prefs(context).edit().putBoolean(AUTO_START, enabled).apply()
    fun serverUrl(context: Context): String = prefs(context).getString(SERVER_URL, "") ?: ""
    fun setServerUrl(context: Context, url: String) = prefs(context).edit().putString(SERVER_URL, url).apply()
    fun streamPath(context: Context): String = prefs(context).getString(STREAM_PATH, "live/stream") ?: "live/stream"
    fun setStreamPath(context: Context, path: String) = prefs(context).edit().putString(STREAM_PATH, path).apply()

    /** HTTP(S) base of the control server, derived from the same preference as [controlUrl]. */
    fun httpBase(context: Context): String? {
        val raw = serverUrl(context).trim().ifBlank { return null }.trimEnd('/')
        return when {
            raw.startsWith("ws://") -> "http://" + raw.removePrefix("ws://")
            raw.startsWith("wss://") -> "https://" + raw.removePrefix("wss://")
            raw.startsWith("http://") || raw.startsWith("https://") -> raw
            else -> "https://$raw"
        }
    }

    fun sharedSecret(context: Context): String? = prefs(context).getString(SHARED_SECRET, null)?.takeIf { it.isNotBlank() }
    fun setSharedSecret(context: Context, secret: String?) = prefs(context).edit().putString(SHARED_SECRET, secret).apply()

    /** Control WebSocket URL; bare legacy hosts assume WSS, explicit schemes allow a local Bun port. */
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

    /** Stop may race the physical boot caused by BLE. Do not let its later attach undo Stop. */
    fun usbAttachSuppressed(context: Context) = prefs(context).getBoolean(USB_ATTACH_SUPPRESSED, false)
    fun suppressUsbAttach(context: Context, suppressed: Boolean) = prefs(context).edit().putBoolean(USB_ATTACH_SUPPRESSED, suppressed).commit()

    /** Expected camera identity; null accepts any single Insta360 camera. Set once the rig is known. */
    fun expectedCameraSerial(context: Context): String? = prefs(context).getString(CAMERA_SERIAL, null)?.takeIf { it.isNotBlank() }
    fun setExpectedCameraSerial(context: Context, serial: String?) = prefs(context).edit().putString(CAMERA_SERIAL, serial).apply()
}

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
    fun streamPath(context: Context): String = prefs(context).getString(STREAM_PATH, "live/stream") ?: "live/stream"

    /** Expected camera identity; null accepts any single Insta360 camera. Set once the rig is known. */
    fun expectedCameraSerial(context: Context): String? = prefs(context).getString(CAMERA_SERIAL, null)?.takeIf { it.isNotBlank() }
    fun setExpectedCameraSerial(context: Context, serial: String?) = prefs(context).edit().putString(CAMERA_SERIAL, serial).apply()
}

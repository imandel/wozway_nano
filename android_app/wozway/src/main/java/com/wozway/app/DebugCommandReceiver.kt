package com.wozway.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Debug-build-only entry for ADB, using the same [Command] vocabulary as the dashboard:
 *   adb shell am broadcast -n com.wozway.app/.DebugCommandReceiver -a com.wozway.app.DEBUG_COMMAND --es action connect_camera
 * Configuration (debug only): --es server_url ws://host:3002 [--es stream_path live/stream] [--es camera_serial X]
 * Exported only in the debug manifest; release builds do not declare it.
 */
class DebugCommandReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        var configured = false
        intent.getStringExtra("server_url")?.let { Prefs.setServerUrl(context, it); configured = true }
        intent.getStringExtra("stream_path")?.let { Prefs.setStreamPath(context, it); configured = true }
        if (intent.hasExtra("shared_secret")) { Prefs.setSharedSecret(context, intent.getStringExtra("shared_secret")); configured = true }
        if (intent.hasExtra("camera_serial")) { Prefs.setExpectedCameraSerial(context, intent.getStringExtra("camera_serial")); configured = true }
        if (configured) WozwayService.send(context, Command.StopService, CommandSource.DEBUG)
        val command = Command.parse(intent.getStringExtra("action"), intent.getStringExtra("text")) ?: return
        WozwayService.send(context, command, CommandSource.DEBUG)
    }
}

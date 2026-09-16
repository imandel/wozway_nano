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
        if (listOf("server_url", "stream_path", "shared_secret", "camera_serial").any(intent::hasExtra)) {
            val config = RigConfiguration(intent.getStringExtra("server_url") ?: Prefs.serverUrl(context),
                intent.getStringExtra("shared_secret") ?: Prefs.sharedSecret(context).orEmpty(),
                intent.getStringExtra("camera_serial") ?: Prefs.expectedCameraSerial(context).orEmpty(),
                intent.getStringExtra("stream_path") ?: Prefs.streamPath(context))
            if (runCatching { WozwayService.configure(context, config) }.isFailure) {
                android.util.Log.w("DebugCommandReceiver", "Configuration refused: invalid or service not fully released")
                return
            }
        }
        val command = Command.parse(intent.getStringExtra("action"), intent.getStringExtra("text"), intent.getStringExtra("profile"),
            intent.getIntExtra("offset", 0)) ?: return
        WozwayService.send(context, command, CommandSource.DEBUG)
    }
}

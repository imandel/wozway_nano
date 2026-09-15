package com.wozway.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Starts the service after boot when auto-start is enabled. Connecting waits for the USB attach event. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED) return
        if (Prefs.autoStart(context)) WozwayService.send(context, WozwayService.ACTION_START)
    }
}

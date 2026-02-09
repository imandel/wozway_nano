package com.arashivision.sdk.demo.wizard

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.arashivision.sdk.demo.pref.Pref
import com.elvishew.xlog.XLog

/**
 * Starts WizardService when device boots.
 * Requires RECEIVE_BOOT_COMPLETED permission.
 */
class BootReceiver : BroadcastReceiver() {
    
    private val logger = XLog.tag("BootReceiver").build()
    
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == Intent.ACTION_BOOT_COMPLETED) {
            logger.d("Boot completed, checking if wizard should auto-start")
            
            if (Pref.getWizardAutoStart()) {
                logger.d("Auto-start enabled, starting WizardService")
                WizardService.start(context)
            } else {
                logger.d("Auto-start disabled, not starting WizardService")
            }
        }
    }
}

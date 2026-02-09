package com.arashivision.sdk.demo.wizard

import android.accessibilityservice.AccessibilityService
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.view.accessibility.AccessibilityEvent
import com.arashivision.sdk.demo.pref.Pref
import com.arashivision.sdk.demo.ui.capture.CaptureActivity
import com.elvishew.xlog.XLog

/**
 * Accessibility service that enables launching activities from background.
 *
 * User must enable this service in:
 * Settings > Accessibility > Installed Services > Insta360 Remote Control
 *
 * Once enabled, WizardService can request this service to launch CaptureActivity
 * even when the app is in the background.
 */
class WizardAccessibilityService : AccessibilityService() {

    private val logger = XLog.tag("WizardAccessibility").build()

    private val launchReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            when (intent.action) {
                ACTION_LAUNCH_CAPTURE -> {
                    val autoStartStream = intent.getBooleanExtra(EXTRA_AUTO_START_STREAM, false)
                    logger.d("Received launch request (autoStartStream=$autoStartStream)")
                    launchCaptureActivity(autoStartStream)
                }
            }
        }
    }

    override fun onServiceConnected() {
        super.onServiceConnected()
        logger.d("Accessibility service connected")

        // Register for launch requests from WizardService
        val filter = IntentFilter(ACTION_LAUNCH_CAPTURE)
        registerReceiver(launchReceiver, filter, Context.RECEIVER_NOT_EXPORTED)

        isServiceEnabled = true
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        // We don't need to observe accessibility events
        // This service is only used to launch activities from background
    }

    override fun onUnbind(intent: Intent?): Boolean {
        logger.d("Accessibility service unbound")
        isServiceEnabled = false
        return super.onUnbind(intent)
    }

    override fun onInterrupt() {
        logger.d("Accessibility service interrupted")
    }

    override fun onDestroy() {
        super.onDestroy()
        logger.d("Accessibility service destroyed")

        try {
            unregisterReceiver(launchReceiver)
        } catch (e: Exception) {
            // Already unregistered
        }

        isServiceEnabled = false
    }

    private fun launchCaptureActivity(autoStartStream: Boolean) {
        logger.d("Launching CaptureActivity from accessibility service")

        val intent = Intent(this, CaptureActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or
                    Intent.FLAG_ACTIVITY_CLEAR_TOP or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra("auto_start_stream", autoStartStream)
        }

        startActivity(intent)
    }

    companion object {
        const val ACTION_LAUNCH_CAPTURE = "com.arashivision.sdk.demo.wizard.LAUNCH_CAPTURE"
        const val EXTRA_AUTO_START_STREAM = "auto_start_stream"

        // Track if service is enabled
        @Volatile
        var isServiceEnabled = false
            private set

        /**
         * Request the accessibility service to launch CaptureActivity.
         * Returns true if the request was sent, false if service is not enabled
         * or if wizard auto-start is disabled in preferences.
         */
        fun requestLaunchCapture(context: Context, autoStartStream: Boolean = false): Boolean {
            // Check if wizard is enabled in app preferences
            if (!Pref.getWizardAutoStart()) {
                XLog.tag("WizardAccessibility").build()
                    .d("Wizard disabled in preferences, ignoring launch request")
                return false
            }

            if (!isServiceEnabled) {
                XLog.tag("WizardAccessibility").build()
                    .w("Accessibility service not enabled, cannot launch from background")
                return false
            }

            val intent = Intent(ACTION_LAUNCH_CAPTURE).apply {
                setPackage(context.packageName)
                putExtra(EXTRA_AUTO_START_STREAM, autoStartStream)
            }
            context.sendBroadcast(intent)
            return true
        }
    }
}
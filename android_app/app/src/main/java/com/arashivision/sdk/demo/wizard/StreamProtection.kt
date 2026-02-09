package com.arashivision.sdk.demo.wizard

import android.content.Context
import android.content.Intent
import android.net.wifi.WifiManager
import android.os.PowerManager
import android.provider.Settings
import androidx.core.net.toUri
import com.elvishew.xlog.XLog

/**
 * Utility class to protect the stream from being interrupted by Android.
 *
 * Acquires:
 * - Partial Wake Lock: Keeps CPU running
 * - WiFi Lock: Keeps WiFi radio active (important for streaming over WiFi)
 *
 * Also provides helper to request disabling battery optimization.
 */
object StreamProtection {

    private val logger = XLog.tag("StreamProtection").build()

    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null

    /**
     * Acquire locks to keep the stream alive.
     * Call this when streaming starts.
     */
    fun acquire(context: Context) {
        acquireWakeLock(context)
        acquireWifiLock(context)
    }

    /**
     * Release all locks.
     * Call this when streaming stops.
     */
    fun release() {
        releaseWakeLock()
        releaseWifiLock()
    }

    private fun acquireWakeLock(context: Context) {
        if (wakeLock?.isHeld == true) {
            logger.d("Wake lock already held")
            return
        }

        try {
            val powerManager = context.getSystemService(Context.POWER_SERVICE) as PowerManager
            wakeLock = powerManager.newWakeLock(
                PowerManager.PARTIAL_WAKE_LOCK,
                "WizardService::StreamWakeLock"
            ).apply {
                // Acquire with timeout of 4 hours (safety limit)
                acquire(4 * 60 * 60 * 1000L)
            }
            logger.d("Wake lock acquired")
        } catch (e: Exception) {
            logger.e("Failed to acquire wake lock: ${e.message}")
        }
    }

    private fun releaseWakeLock() {
        try {
            wakeLock?.let {
                if (it.isHeld) {
                    it.release()
                    logger.d("Wake lock released")
                }
            }
            wakeLock = null
        } catch (e: Exception) {
            logger.e("Failed to release wake lock: ${e.message}")
        }
    }

    private fun acquireWifiLock(context: Context) {
        if (wifiLock?.isHeld == true) {
            logger.d("WiFi lock already held")
            return
        }

        try {
            val wifiManager = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
            @Suppress("DEPRECATION")
            val lockMode = if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.Q) {
                // On Android 10+, use LOW_LATENCY for streaming (replaces HIGH_PERF)
                WifiManager.WIFI_MODE_FULL_LOW_LATENCY
            } else {
                // On older versions, use HIGH_PERF
                WifiManager.WIFI_MODE_FULL_HIGH_PERF
            }
            wifiLock = wifiManager.createWifiLock(lockMode, "WizardService::StreamWifiLock").apply {
                acquire()
            }
            logger.d("WiFi lock acquired (mode=$lockMode)")
        } catch (e: Exception) {
            logger.e("Failed to acquire WiFi lock: ${e.message}")
        }
    }

    private fun releaseWifiLock() {
        try {
            wifiLock?.let {
                if (it.isHeld) {
                    it.release()
                    logger.d("WiFi lock released")
                }
            }
            wifiLock = null
        } catch (e: Exception) {
            logger.e("Failed to release WiFi lock: ${e.message}")
        }
    }

    /**
     * Check if battery optimization is disabled for this app.
     */
    fun isBatteryOptimizationDisabled(context: Context): Boolean {
        val powerManager = context.getSystemService(Context.POWER_SERVICE) as PowerManager
        return powerManager.isIgnoringBatteryOptimizations(context.packageName)
    }

    /**
     * Open system settings to request disabling battery optimization.
     * Returns true if intent was launched, false if failed.
     */
    fun requestDisableBatteryOptimization(context: Context): Boolean {
        logger.d("requestDisableBatteryOptimization called")
        return try {
            val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                data = "package:${context.packageName}".toUri()
                flags = Intent.FLAG_ACTIVITY_NEW_TASK
            }
            logger.d("Starting battery optimization intent")
            context.startActivity(intent)
            true
        } catch (e: Exception) {
            logger.e("Failed to open battery optimization settings: ${e.message}")
            // Fallback to general battery settings
            try {
                val intent = Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS).apply {
                    flags = Intent.FLAG_ACTIVITY_NEW_TASK
                }
                context.startActivity(intent)
                true
            } catch (e2: Exception) {
                logger.e("Failed to open battery settings: ${e2.message}")
                false
            }
        }
    }
}
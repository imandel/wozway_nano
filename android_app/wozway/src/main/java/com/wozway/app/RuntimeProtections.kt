package com.wozway.app

/**
 * What a headless rig needs the system to stop doing to it, stated once and checked.
 *
 * A missing Wi-Fi lock cost an afternoon: the screen went off, the radio entered power save, and the
 * operator saw video freeze several times a minute with every phase reporting healthy. Nothing in the
 * rig was wrong, and nothing in the rig said so. Protections are therefore not only acquired but
 * inspected, and anything missing is reported in the operator's own words rather than remembered.
 */
data class RuntimeProtections(
    val wakeLockHeld: Boolean,
    val wifiLockHeld: Boolean,
    val onWifi: Boolean,
    val batteryOptimizationExempt: Boolean,
    val backgroundDataRestricted: Boolean,
    /** Android's standby bucket: ACTIVE/WORKING_SET are fine, RARE/RESTRICTED defer our work. */
    val standbyBucket: String,
    /** Thermal headroom: NONE..SHUTDOWN. Throttling explains frame loss no code change will fix. */
    val thermal: String,
    /** Whether the rig is working (camera connected or session active); locks are owed only then. */
    val working: Boolean = true,
) {
    /** Operator-facing warnings, most consequential first. Empty means the rig is unobstructed. */
    fun warnings(): List<String> = buildList {
        if (working && !wakeLockHeld) add("CPU may sleep: wake lock not held")
        if (working && onWifi && !wifiLockHeld) add("Wi-Fi may enter power save: Wi-Fi lock not held — expect video to stutter")
        if (!batteryOptimizationExempt) add("Battery optimization is on: the system may defer this app")
        if (backgroundDataRestricted) add("Data Saver restricts background data: cellular sessions may stall")
        if (standbyBucket in RESTRICTIVE_BUCKETS) add("App standby bucket is $standbyBucket: work will be deferred")
        if (thermal in HOT) add("Device is thermally throttled ($thermal): frame rate will suffer")
    }

    fun summary(): String = warnings().firstOrNull() ?: "protections held"

    companion object {
        val RESTRICTIVE_BUCKETS = setOf("RARE", "RESTRICTED", "NEVER")
        val HOT = setOf("SEVERE", "CRITICAL", "EMERGENCY", "SHUTDOWN")

        fun thermalName(status: Int): String = when (status) {
            0 -> "NONE"; 1 -> "LIGHT"; 2 -> "MODERATE"; 3 -> "SEVERE"
            4 -> "CRITICAL"; 5 -> "EMERGENCY"; 6 -> "SHUTDOWN"; else -> "UNKNOWN"
        }

        fun bucketName(bucket: Int): String = when (bucket) {
            10 -> "ACTIVE"; 20 -> "WORKING_SET"; 30 -> "FREQUENT"
            40 -> "RARE"; 45 -> "RESTRICTED"; 50 -> "NEVER"; else -> "UNKNOWN"
        }
    }
}

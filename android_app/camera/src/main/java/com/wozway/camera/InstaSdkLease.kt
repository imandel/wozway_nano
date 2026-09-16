package com.wozway.camera

import android.app.Application
import com.arashivision.sdk.camera.InstaCameraSDK
import com.arashivision.sdk.common.log.LogLevel

/** One SDK resource owner per process, including the transient BLE wake device. */
internal object InstaSdkLease {
    private var initialized = false
    private var active: AutoCloseable? = null

    @Synchronized
    fun acquire(application: Application): AutoCloseable {
        check(active == null) { "Another SDK session still owns the connection" }
        if (!initialized) {
            InstaCameraSDK.init(application) {
                cacheDir = application.cacheDir.absolutePath
                // Info/debug option dumps contain camera Wi-Fi credentials.
                logLevel = LogLevel.WARN
            }
            initialized = true
        }
        val lease = object : AutoCloseable {
            override fun close() = synchronized(this@InstaSdkLease) {
                if (active === this) active = null
            }
        }
        active = lease
        return lease
    }
}

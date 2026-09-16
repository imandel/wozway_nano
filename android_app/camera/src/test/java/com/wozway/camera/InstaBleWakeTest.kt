package com.wozway.camera

import com.arashivision.sdk.camera.api.CameraDevice
import com.arashivision.sdk.camera.api.param.listener.BleWakeUpListener
import com.arashivision.sdk.camera.core.model.CameraType
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test
import java.lang.reflect.Proxy

class InstaBleWakeTest {
    private fun device(call: (String, Array<out Any?>) -> Any?) = Proxy.newProxyInstance(
        CameraDevice::class.java.classLoader, arrayOf(CameraDevice::class.java),
    ) { _, method, args -> call(method.name, args ?: emptyArray()) } as CameraDevice

    @Test fun explicitlyStopsAdvertiserBeforeSdkReleaseAndLeaseRelease() = runBlocking {
        val events = mutableListOf<String>()
        val sdk = device { name, args ->
            when (name) {
                "bleWakeUp" -> {
                    assertEquals(CameraType.X5, args[0]); assertEquals("123456", args[1])
                    events.add("start"); (args[2] as BleWakeUpListener).onWakeUpSuccess()
                }
                "release" -> events.add("sdk-release")
                else -> error("Unexpected SDK call $name") // Including isConnected after release.
            }
            null
        }
        val wake = InstaBleWake(sdk, "123456", { events.add("stop-advertising") }, AutoCloseable { events.add("lease-release") })
        wake.start(); wake.release(); wake.release()
        assertEquals(listOf("start", "stop-advertising", "sdk-release", "lease-release"), events)
    }

    @Test fun failedAdvertisingStillHasExplicitCleanup() = runBlocking {
        var stops = 0; var releases = 0
        val sdk = device { name, args ->
            when (name) {
                "bleWakeUp" -> (args[2] as BleWakeUpListener).onWakeUpError(7)
                "release" -> releases++
                else -> error(name)
            }; null
        }
        val wake = InstaBleWake(sdk, "123456", { stops++ }, AutoCloseable {})
        assertTrue(runCatching { wake.start() }.isFailure)
        wake.release()
        assertEquals(1, stops); assertEquals(1, releases)
    }

    @Test fun failedAdvertiserStopRetainsLeaseForCleanup() = runBlocking {
        var stops = 0; var releasedLease = false
        val sdk = device { name, args ->
            if (name == "bleWakeUp") (args[2] as BleWakeUpListener).onWakeUpSuccess()
            null
        }
        val wake = InstaBleWake(sdk, "123456", { if (++stops == 1) error("stop failed") }, AutoCloseable { releasedLease = true })
        wake.start(); assertTrue(runCatching { wake.release() }.isFailure); assertFalse(releasedLease)
        wake.release(); assertTrue(releasedLease)
    }
}

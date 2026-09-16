package com.wozway.camera

import com.arashivision.sdk.camera.api.CameraDevice
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Test
import java.lang.reflect.Proxy

class InstaUsbSessionTest {
    @Test fun invalidSdkBatteryScaleIsUnknownNotAFabricatedPercentage() {
        assertEquals(null, InstaUsbSession.verifiedBatteryPercent(80, 0))
        assertEquals(null, InstaUsbSession.verifiedBatteryPercent(-1, 100))
        assertEquals(null, InstaUsbSession.verifiedBatteryPercent(101, 100))
        assertEquals(40, InstaUsbSession.verifiedBatteryPercent(80, 200))
        assertEquals(100, InstaUsbSession.verifiedBatteryPercent(Int.MAX_VALUE, Int.MAX_VALUE))
    }

    @Test fun releaseIsIdempotentAndNeverPollsADisposedSdkObject() = runBlocking {
        var releases = 0
        val device = Proxy.newProxyInstance(
            CameraDevice::class.java.classLoader,
            arrayOf(CameraDevice::class.java),
        ) { _, method, _ ->
            when (method.name) {
                "release" -> { releases++; null }
                "isConnected" -> error("The SDK's disposed object retains a stale connected flag")
                else -> error("Unexpected SDK call: ${method.name}")
            }
        } as CameraDevice
        val session = InstaUsbSession(device)
        session.release()
        session.release()
        assertEquals(1, releases)
    }
}

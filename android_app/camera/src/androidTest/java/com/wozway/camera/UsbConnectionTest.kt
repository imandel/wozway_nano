package com.wozway.camera

import android.app.Application
import android.hardware.usb.UsbManager
import android.net.ConnectivityManager
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import android.util.Log
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/** Opt-in tests: an idle USB camera must be present; never start/stop recording or preview. */
@RunWith(AndroidJUnit4::class)
class UsbConnectionTest {
    private fun preflight(): Pair<Application, String> {
        val args = InstrumentationRegistry.getArguments()
        assumeTrue("Hardware tests require explicit opt-in", args.getString("allowHardware") == "true")
        val serial = requireNotNull(args.getString("expectedCameraSerial")) { "Expected camera identity is required" }
        require(serial.isNotBlank())
        val app = InstrumentationRegistry.getInstrumentation().targetContext.applicationContext as Application
        assertEquals("Test APK must match the app's target SDK", 35, app.applicationInfo.targetSdkVersion)
        val usb = app.getSystemService(UsbManager::class.java)
        val devices = usb.deviceList.values.filter { it.vendorId == 0x2e1a || it.vendorId == 0x4255 }
        assertEquals("Attach exactly one Insta360 USB camera", 1, devices.size)
        if (usb.hasPermission(devices.single())) assertEquals("Unexpected USB camera identity", serial, devices.single().serialNumber)
        return app to serial
    }

    private suspend fun awaitReady(owner: CameraConnectionOwner): CameraInfo = withTimeout(55_000) {
        val state = owner.state.first {
            it.phase != CameraConnectionOwner.Phase.CONNECTING && it.phase != CameraConnectionOwner.Phase.STOPPING
        }
        assertEquals(state.error, CameraConnectionOwner.Phase.CONNECTED, state.phase)
        requireNotNull(state.camera).also { assertFalse("Refusing lifecycle tests on an already recording camera", it.recording) }
    }

    private fun usbDescriptorCount(): Int = checkNotNull(File("/proc/self/fd").listFiles()).count { fd ->
        try {
            Os.readlink(fd.absolutePath).startsWith("/dev/bus/usb/")
        } catch (error: ErrnoException) {
            // Another thread may close an fd between listing and readlink. Other errors
            // must fail the check, not be misreported as zero open USB descriptors.
            if (error.errno != OsConstants.ENOENT) throw error
            false
        }
    }

    private suspend fun awaitUsbReleased(): Unit = withTimeout(5_000) {
        while (usbDescriptorCount() != 0) delay(50)
        Log.i("CameraOwnerTest", "Process USB descriptors returned to zero")
    }

    private suspend fun stop(owner: CameraConnectionOwner): CameraConnectionOwner.Phase? {
        val interrupted = owner.stop()
        withTimeout(15_000) {
            val state = owner.state.first { it.phase != CameraConnectionOwner.Phase.STOPPING }
            assertEquals(state.error, CameraConnectionOwner.Phase.IDLE, state.phase)
        }
        return interrupted
    }

    @Test fun usbConnectStopAndReopen(): Unit = runBlocking {
        val (app, serial) = preflight()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val owner = CameraConnectionOwner(scope, { InstaUsbSession.create(app) }, serial)
        val network = app.getSystemService(ConnectivityManager::class.java)
        val binding = network.boundNetworkForProcess
        assertEquals("Competing USB connection in this process", 0, usbDescriptorCount())
        try {
            repeat(3) { cycle ->
                assertTrue(owner.start())
                val info = awaitReady(owner)
                assertEquals(binding, network.boundNetworkForProcess)
                assertTrue("Connected SDK must have an actual USB handle", usbDescriptorCount() > 0)
                Log.i("CameraOwnerTest", "USB cycle ${cycle + 1} ready; firmware=${info.firmware}; SD free bytes=${info.sdFreeBytes}")
                stop(owner)
                // No sleep/barrier between cycles: exercise immediate re-open.
            }
            awaitUsbReleased()
        } finally {
            owner.stop()
            try { withTimeout(15_000) { owner.state.first { it.phase != CameraConnectionOwner.Phase.STOPPING } } }
            finally { scope.cancel() }
        }
    }

    @Test fun stopDuringUsbStartup(): Unit = runBlocking {
        val (app, serial) = preflight()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val owner = CameraConnectionOwner(scope, { InstaUsbSession.create(app) }, serial)
        assertEquals("Competing USB connection in this process", 0, usbDescriptorCount())
        try {
            assertTrue(owner.start())
            withTimeout(10_000) {
                while (usbDescriptorCount() == 0) {
                    assertEquals("USB startup ended before the gate was exercised", CameraConnectionOwner.Phase.CONNECTING, owner.state.value.phase)
                    delay(5)
                }
            }
            assertEquals("Startup already completed; cancellation gate was not exercised", CameraConnectionOwner.Phase.CONNECTING, owner.state.value.phase)
            Log.i("CameraOwnerTest", "Cancellation gate: USB fd open while SDK startup is pending")
            assertEquals("Stop raced with completed startup; do not count this as startup cancellation", CameraConnectionOwner.Phase.CONNECTING, stop(owner))
            Log.i("CameraOwnerTest", "Stop interrupted CONNECTING, not an already connected session")
            awaitUsbReleased()
            delay(2_000)
            assertEquals(CameraConnectionOwner.Phase.IDLE, owner.state.value.phase)
            assertEquals(0, usbDescriptorCount())
            assertTrue(owner.start())
            awaitReady(owner)
            stop(owner)
            awaitUsbReleased()
        } finally {
            owner.stop()
            try { withTimeout(15_000) { owner.state.first { it.phase != CameraConnectionOwner.Phase.STOPPING } } }
            finally { scope.cancel() }
        }
    }
}

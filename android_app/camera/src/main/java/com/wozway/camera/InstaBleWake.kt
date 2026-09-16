package com.wozway.camera

import android.Manifest
import android.app.Application
import android.bluetooth.BluetoothManager
import android.content.pm.PackageManager
import android.os.Build
import com.arashivision.inskmp.insble.BleManagerCore
import com.arashivision.sdk.camera.api.CameraDevice
import com.arashivision.sdk.camera.api.param.listener.BleWakeUpListener
import com.arashivision.sdk.camera.core.model.CameraType
import com.arashivision.sdk.camera.core.model.ConnectType
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout

/** X5 wake only: no BLE camera connection, Wi-Fi routing or capture commands. */
internal class InstaBleWake(
    private val device: CameraDevice,
    private val name: String,
    private val stopAdvertising: () -> Unit,
    private val sdkLease: AutoCloseable,
) : WakeBroadcast {
    private var requested = false
    private var stoppedAdvertising = false
    private var released = false

    override suspend fun start() {
        check(!requested && !released)
        val started = CompletableDeferred<Unit>()
        requested = true
        // bleWakeUp synchronously dispatches its vendor command; never release its transport
        // concurrently with that call, even when the owner is cancelled during it.
        withContext(Dispatchers.IO) {
            device.bleWakeUp(CameraType.X5, name, object : BleWakeUpListener {
                override fun onWakeUpSuccess() { started.complete(Unit) }
                override fun onWakeUpError(errCode: Int) { started.completeExceptionally(IllegalStateException("Bluetooth wake advertising failed ($errCode)")) }
            })
        }
        withTimeout(5_000) { started.await() }
    }

    override suspend fun release() {
        if (released) return
        // SDK 2.1.5 CameraDevice.release() does NOT stop wake advertising. The public wrapper
        // has no stop-wake method, so use its bundled BLE module's stop API, not a custom
        // payload. Its stop callback is not a reliable barrier (Android's legacy advertise
        // callback has no onStop); the synchronous stopAdvertising call is the platform API.
        if (requested && !stoppedAdvertising) { stopAdvertising(); stoppedAdvertising = true }
        device.release()
        sdkLease.close()
        released = true
    }

    companion object {
        fun create(application: Application, serial: String): InstaBleWake {
            val name = WakeThenUsbSession.wakeName(serial)
            if (Build.VERSION.SDK_INT >= 31) {
                for (permission in listOf(Manifest.permission.BLUETOOTH_CONNECT, Manifest.permission.BLUETOOTH_ADVERTISE)) {
                    check(application.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED) { "Nearby devices permission required for camera wake" }
                }
            }
            val adapter = application.getSystemService(BluetoothManager::class.java)?.adapter
            check(adapter?.isEnabled == true) { "Enable phone Bluetooth for camera wake" }
            check(adapter.isMultipleAdvertisementSupported) { "Phone does not support Bluetooth wake advertising" }
            val lease = InstaSdkLease.acquire(application)
            try {
                return InstaBleWake(CameraDevice.get(ConnectType.BLE), name,
                    { BleManagerCore.stopWakeupAdvertise(null) }, lease)
            } catch (error: Throwable) {
                lease.close()
                throw error
            }
        }
    }
}

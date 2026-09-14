package com.wozway.camera

import android.app.Application
import android.hardware.usb.UsbManager
import com.arashivision.sdk.camera.InstaCameraSDK
import com.arashivision.sdk.camera.api.CameraDevice
import com.arashivision.sdk.camera.api.param.listener.DisconnectListener
import com.arashivision.sdk.camera.core.model.ConnectType
import com.arashivision.sdk.camera.core.model.option.StorageData
import com.arashivision.sdk.common.log.LogLevel
import java.util.concurrent.atomic.AtomicBoolean

/** SDK 2.1.5 adapter. It never starts/stops recording or changes process-wide routing. */
class InstaUsbSession internal constructor(private val device: CameraDevice) : CameraSession {
    private var disconnectListener: DisconnectListener? = null
    private var released = false

    override fun onDisconnected(listener: ((Throwable?) -> Unit)?) {
        disconnectListener?.let { device.unregisterDisconnectListener(it) }
        disconnectListener = listener?.let { callback ->
            object : DisconnectListener {
                override fun onDisconnect(throwable: Throwable?) = callback(throwable)
            }
        }
        disconnectListener?.let { device.registerDisconnectListener(it) }
    }

    override suspend fun connect(): CameraInfo {
        device.connectUsb().getOrThrow()
        val serial = device.system.getSerialNumber().getOrThrow()
        val storage = device.system.getStorageDataList().getOrNull()?.firstOrNull {
            it.fileLocation == StorageData.FileLocation.SD || it.fileLocation == StorageData.FileLocation.CAMERA
        }
        return CameraInfo(
            serial = serial,
            firmware = device.system.getFirmwareRevision().getOrNull(),
            recording = device.capture.isWorking(),
            sdFreeBytes = storage?.free,
        )
    }

    override suspend fun release() {
        if (released) return
        // release() includes disconnect; do not send a second disconnect command.
        // isConnected() reads a cached flag which can remain true after release destroys
        // the SDK's event collector. Never use that dead object as a teardown barrier.
        // Hardware tests check rapid reopen and eventual closure of process USB fds;
        // this API return alone is not proof that every private SDK worker has joined.
        device.release()
        released = true
        leased.set(false)
    }

    companion object {
        private val leased = AtomicBoolean(false)
        private var initialized = false

        @Synchronized
        fun create(application: Application): InstaUsbSession {
            val usb = application.getSystemService(UsbManager::class.java)
            check(usb.deviceList.values.count { it.vendorId == 0x2e1a || it.vendorId == 0x4255 } == 1) {
                "Exactly one Insta360 USB camera must be attached"
            }
            check(leased.compareAndSet(false, true)) { "Another SDK USB session still owns the connection" }
            try {
                if (!initialized) {
                    InstaCameraSDK.init(application) {
                        cacheDir = application.cacheDir.absolutePath
                        // SDK info/debug option dumps include camera Wi-Fi credentials.
                        logLevel = LogLevel.WARN
                    }
                    initialized = true
                }
                return InstaUsbSession(CameraDevice.get(ConnectType.USB))
            } catch (error: Throwable) {
                leased.set(false)
                throw error
            }
        }
    }
}

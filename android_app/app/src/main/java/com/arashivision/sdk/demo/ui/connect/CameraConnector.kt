package com.arashivision.sdk.demo.ui.connect

import android.os.Handler
import android.os.Looper
import com.arashivision.sdk.demo.util.SPUtils
import com.arashivision.sdkcamera.camera.InstaCameraManager
import com.arashivision.sdkcamera.camera.callback.IScanBleListener
import com.clj.fastble.data.BleDevice
import com.elvishew.xlog.Logger
import com.elvishew.xlog.XLog
import kotlinx.coroutines.*
import kotlin.coroutines.resume
import android.content.Context
import android.os.PowerManager

/**
 * Shared camera connection utility with BLE wakeup support.
 * Used by both ConnectViewModel and WizardService.
 */
class CameraConnector(
    private val context: Context,
    private val instaCameraManager: InstaCameraManager,
    private val onStateChanged: (ConnectionState) -> Unit
) {
    private val logger: Logger = XLog.tag("CameraConnector").build()
    private val mainHandler = Handler(Looper.getMainLooper())
    private val scope = CoroutineScope(Dispatchers.Main + SupervisorJob())

    private var connectJob: Job? = null
    private var isConnecting = false

    companion object {
        private const val SP_LAST_DEVICE_TYPE = "last_device_type"
        private const val SP_LAST_DEVICE_SERIAL = "last_device_serial"

        private const val MAX_WAKEUP_ATTEMPTS = 3
        private const val WAKEUP_SCAN_TIMEOUT_MS = 3000L
        private const val USB_INIT_DELAY_MS = 5000L
    }

    enum class ConnectionState {
        IDLE,
        WAKING_UP,
        CONNECTING,
        CONNECTED,
        FAILED
    }

    fun connect() {
        if (isConnecting) {
            logger.d("Already connecting, ignoring")
            return
        }

        // Check if already connected
        if (instaCameraManager.cameraConnectedType != InstaCameraManager.CONNECT_TYPE_NONE) {
            logger.d("Camera already connected")
            onStateChanged(ConnectionState.CONNECTED)
            return
        }

        connectJob?.cancel()
        connectJob = scope.launch {
            doConnect()
        }
    }

    private suspend fun doConnect() {
        isConnecting = true
        val powerManager = context.getSystemService(Context.POWER_SERVICE) as PowerManager
        val wakeLock = powerManager.newWakeLock(
            PowerManager.PARTIAL_WAKE_LOCK,
            "wozway:CameraConnector"
        ).apply {
            acquire(60_000) // 60 second timeout max
        }

        try {
            // Step 1: Try quick BLE scan to see if camera is already awake
            logger.d("Step 1: Checking if camera is awake...")
            onStateChanged(ConnectionState.CONNECTING)

            var cameraAwake = doQuickBleScan()

            // Step 2: If not awake, try wakeup flow
            if (!cameraAwake) {
                val deviceType = SPUtils.getString(SP_LAST_DEVICE_TYPE, "")
                val deviceSerial = SPUtils.getString(SP_LAST_DEVICE_SERIAL, "")

                if (deviceType.isNotEmpty() && deviceSerial.isNotEmpty()) {
                    logger.d("Step 2: Starting wakeup flow...")
                    onStateChanged(ConnectionState.WAKING_UP)
                    cameraAwake = doWakeupFlow(deviceType, deviceSerial)
                } else {
                    logger.e("No saved device info for wakeup")
                }
            }

            if (!cameraAwake) {
                // BLE scanning failed (likely screen off) - try direct USB as fallback
                logger.d("BLE wakeup failed, trying direct USB connection as fallback...")
                onStateChanged(ConnectionState.CONNECTING)

                withContext(Dispatchers.Main) {
                    instaCameraManager.openCamera(InstaCameraManager.CONNECT_TYPE_USB)
                }

                // Wait up to 8 seconds for USB to connect
                var waited = 0L
                while (waited < 8000) {
                    delay(500)
                    waited += 500
                    if (instaCameraManager.cameraConnectedType == InstaCameraManager.CONNECT_TYPE_USB) {
                        logger.d("Direct USB fallback succeeded!")
                        onStateChanged(ConnectionState.CONNECTED)
                        return
                    }
                }

                logger.e("Camera failed to wake and direct USB also failed")
                onStateChanged(ConnectionState.FAILED)
                return
            }

            // Step 3: Wait for USB to initialize
            logger.d("Step 3: Waiting for USB init...")
            delay(USB_INIT_DELAY_MS)

            // Step 4: Open camera connection
            logger.d("Step 4: Opening camera...")
            onStateChanged(ConnectionState.CONNECTING)

            withContext(Dispatchers.Main) {
                instaCameraManager.openCamera(InstaCameraManager.CONNECT_TYPE_USB)
            }

            // Note: actual connection result comes via ICameraChangedCallback

        } catch (e: CancellationException) {
            logger.d("Connection cancelled")
            throw e
        } catch (e: Exception) {
            logger.e("Connection error: ${e.message}")
            onStateChanged(ConnectionState.FAILED)
        } finally {
            isConnecting = false
            if (wakeLock.isHeld) {
                wakeLock.release()
            }
        }
    }

    private suspend fun doWakeupFlow(deviceType: String, deviceSerial: String): Boolean {
        logger.d("Starting wakeup broadcast: type=$deviceType, serial=$deviceSerial")

        instaCameraManager.stopWakeUpBle()
        instaCameraManager.startWakeUpBle(deviceType, deviceSerial)

        var cameraAwake = false
        var attempts = 0

        while (attempts < MAX_WAKEUP_ATTEMPTS && !cameraAwake) {
            attempts++
            logger.d("Wakeup scan attempt $attempts/$MAX_WAKEUP_ATTEMPTS")

            // Check if connected during wakeup
            if (instaCameraManager.cameraConnectedType == InstaCameraManager.CONNECT_TYPE_USB) {
                logger.d("Camera connected during wakeup!")
                cameraAwake = true
                break
            }

            cameraAwake = doQuickBleScan()

            if (!cameraAwake && attempts < MAX_WAKEUP_ATTEMPTS) {
                delay(WAKEUP_SCAN_TIMEOUT_MS)
            }
        }

        instaCameraManager.stopWakeUpBle()
        logger.d("Wakeup flow complete, camera awake: $cameraAwake")

        return cameraAwake
    }

    private suspend fun doQuickBleScan(): Boolean = suspendCancellableCoroutine { cont ->
        var resumed = false

        val listener = object : IScanBleListener {
            override fun onScanStartSuccess() {
                logger.d("BLE scan started")
            }

            override fun onScanStartFail() {
                logger.e("BLE scan start failed")
                if (!resumed) {
                    resumed = true
                    cont.resume(false)
                }
            }

            override fun onScanning(bleDevice: BleDevice?) {
                if (bleDevice != null && !resumed) {
                    logger.d("Found camera: ${bleDevice.name}")
                    resumed = true
                    instaCameraManager.stopBleScan()
                    cont.resume(true)
                }
            }

            override fun onScanFinish(bleDeviceList: MutableList<BleDevice>?) {
                logger.d("BLE scan finished, found ${bleDeviceList?.size ?: 0} devices")
                if (!resumed) {
                    resumed = true
                    cont.resume(false)
                }
            }
        }

        instaCameraManager.setScanBleListener(listener)
        instaCameraManager.startBleScan()

        // Timeout
        scope.launch {
            delay(WAKEUP_SCAN_TIMEOUT_MS)
            if (!resumed) {
                logger.d("BLE scan timeout")
                resumed = true
                instaCameraManager.stopBleScan()
                cont.resume(false)
            }
        }

        cont.invokeOnCancellation {
            logger.d("BLE scan cancelled")
            instaCameraManager.stopBleScan()
        }
    }

    fun cancel() {
        connectJob?.cancel()
        connectJob = null
        isConnecting = false
        instaCameraManager.stopWakeUpBle()
        instaCameraManager.stopBleScan()
    }

    fun destroy() {
        cancel()
        scope.cancel()
    }
}
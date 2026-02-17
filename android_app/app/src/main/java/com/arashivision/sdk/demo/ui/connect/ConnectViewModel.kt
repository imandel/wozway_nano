package com.arashivision.sdk.demo.ui.connect

import android.annotation.SuppressLint
import android.content.Intent
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.wifi.WifiNetworkSpecifier
import androidx.lifecycle.viewModelScope
import com.arashivision.insta360.basecamera.camera.CameraType
import com.arashivision.insta360.basecamera.camera.CameraWifiPrefix
import com.arashivision.sdk.demo.InstaApp
import com.arashivision.sdk.demo.base.BaseViewModel
import com.arashivision.sdk.demo.base.EventStatus
import com.arashivision.sdk.demo.ext.connectedWiFiSsid
import com.arashivision.sdk.demo.ext.connectivityManager
import com.arashivision.sdk.demo.ext.instaCameraManager
import com.arashivision.sdk.demo.ext.wifiManager
import com.arashivision.sdk.demo.service.ConnectService
import com.arashivision.sdk.demo.util.NetworkManager
import com.arashivision.sdk.demo.util.SPUtils
import com.arashivision.sdk.demo.wizard.WizardService
import com.arashivision.sdkcamera.camera.InstaCameraManager
import com.arashivision.sdkcamera.camera.callback.ICaptureSupportConfigCallback
import com.arashivision.sdkcamera.camera.callback.ICameraOperateCallback
import com.arashivision.sdkcamera.camera.callback.IScanBleListener
import com.clj.fastble.data.BleDevice
import com.elvishew.xlog.Logger
import com.elvishew.xlog.XLog
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.coroutines.resume

class ConnectViewModel : BaseViewModel() {

    companion object {
        private const val SYSTEM_WIFI_CONNECT_FAILED = 6051
        private const val SYSTEM_WIFI_BIND_NETWORK_FAILED = 6052
        private const val ERROR_CODE_CAMERA_WIFI_NOT_CONNECTED = 11001
        private const val ERROR_CODE_CAMERA_NOT_SUPPORT = 11002

        private const val INSTA_SP_WIFI_INFO_SPLIT_TAG = "#insta_split_tag_#"
        private const val SP_LAST_DEVICE_TYPE = "last_device_type"
        private const val SP_LAST_DEVICE_SERIAL = "last_device_serial"

        // TESTING: Hardcoded device info
        private const val TEST_DEVICE_TYPE = "Insta360 X5"
        private const val TEST_DEVICE_SERIAL = "1KSJW4"

        // Timeout constants (in milliseconds)
        private const val WAKEUP_TIMEOUT_MS = 3000L      // Delay between scan attempts during wakeup
        private const val USB_INIT_DELAY_MS = 5000L     // Time for USB to initialize after wake (camera needs time!)
        private const val QUICK_SCAN_TIMEOUT_MS = 12000L // Timeout for quick BLE scan (longer to catch slow wakeups)
        private const val MAX_WAKEUP_ATTEMPTS = 5        // More attempts since scans are now faster
        private const val AUTO_RECONNECT_DELAY_MS = 2000L // Delay before auto-reconnect after unexpected disconnect
    }

    private val logger: Logger = XLog.tag(ConnectViewModel::class.java.simpleName).build()

    private var connectingBleDevice: BleDevice? = null

    var onlyConnectBle: Boolean = false
        private set

    private var isAutoConnecting = false
    private var autoConnectScanListener: IScanBleListener? = null
    private var isAutoConnectingUsb = false
    private var isConnectingWiFi = false
    private var isConnectingUsb = false

    // Track the auto-connect coroutine job so we can cancel it
    private var autoConnectJob: Job? = null

    val isConnected: Boolean
        get() = instaCameraManager.cameraConnectedType == InstaCameraManager.CONNECT_TYPE_BLE ||
                instaCameraManager.cameraConnectedType == InstaCameraManager.CONNECT_TYPE_WIFI ||
                instaCameraManager.cameraConnectedType == InstaCameraManager.CONNECT_TYPE_USB

    init {
        instaCameraManager.setScanBleListener(object : IScanBleListener {
            override fun onScanStartSuccess() {
                logger.d("onScanStartSuccess")
                emitEvent(ConnectEvent.ScanDeviceEvent(EventStatus.START))
            }

            override fun onScanStartFail() {
                logger.d("onScanStartFail")
                emitEvent(ConnectEvent.ScanDeviceEvent(EventStatus.FAILED))
            }

            override fun onScanning(bleDevice: BleDevice) {
                logger.d("onScanning  -->" + bleDevice.name)
                emitEvent(ConnectEvent.ScanDeviceEvent(EventStatus.PROGRESS, bleDevice = bleDevice))
            }

            override fun onScanFinish(list: List<BleDevice>) {
                logger.d("onScanFinish  -->" + list.size)
                emitEvent(ConnectEvent.ScanDeviceEvent(EventStatus.SUCCESS, bleDeviceList = list))
                instaCameraManager.stopBleScan()
            }
        })
    }

    fun refreshMediaTime() {
        emitEvent(ConnectEvent.RefreshMediaTimeEvent(EventStatus.START))
        instaCameraManager.fetchCameraOptions(object : ICameraOperateCallback {
            override fun onSuccessful() {
                emitEvent(ConnectEvent.RefreshMediaTimeEvent(EventStatus.SUCCESS, instaCameraManager.mediaTime))
            }

            override fun onFailed() {
                emitEvent(ConnectEvent.RefreshMediaTimeEvent(EventStatus.FAILED))
            }

            override fun onCameraConnectError() {
                emitEvent(ConnectEvent.RefreshMediaTimeEvent(EventStatus.FAILED))
            }
        })
    }

    fun connectDeviceByUsb() {
        logger.d("connectDeviceByUsb() called - isConnectingUsb=$isConnectingUsb")
        emitEvent(ConnectEvent.ConnectDeviceEvent(EventStatus.START, InstaCameraManager.CONNECT_TYPE_USB))
        isConnectingUsb = true
        instaCameraManager.openCamera(InstaCameraManager.CONNECT_TYPE_USB)
    }

    /**
     * Automated USB connection flow:
     * 1. Check if already connected
     * 2. Try direct USB connection first (fast path for awake camera)
     * 3. If that fails, wakeup camera via BLE and verify via BLE scan (retry up to 3 times)
     * 4. Final BLE scan (required by SDK)
     * 5. Connect via USB
     */
    fun autoConnectUsb() {
        logger.d("=== AUTO CONNECT USB: Starting ===")

        // Check if already connected
        val currentType = instaCameraManager.cameraConnectedType
        if (currentType != InstaCameraManager.CONNECT_TYPE_NONE) {
            logger.d("AUTO CONNECT: Already connected (type: $currentType)")
            instaCameraManager.stopWakeUpBle()
            if (currentType == InstaCameraManager.CONNECT_TYPE_USB) {
                return
            }
        }

        // Cancel any existing auto-connect job
        autoConnectJob?.cancel()
        logger.d("AUTO CONNECT: Cancelled any previous auto-connect job")

        isAutoConnecting = true
        isAutoConnectingUsb = true
        isConnectingUsb = true

        // Emit START event so UI shows loading
        emitEvent(ConnectEvent.ConnectDeviceEvent(EventStatus.START, InstaCameraManager.CONNECT_TYPE_USB))

        autoConnectJob = viewModelScope.launch {
            try {
                val deviceInfo = getLastConnectDeviceInfo()

                // STEP 1: Try direct BLE scan to see if camera is already awake
                logger.d("AUTO CONNECT: Step 1 - Trying fast path (camera may already be awake)...")
                val cameraAlreadyAwake = tryFastPathConnection()

                // Check if we got connected during fast path
                if (instaCameraManager.cameraConnectedType == InstaCameraManager.CONNECT_TYPE_USB) {
                    logger.d("AUTO CONNECT: Connected during fast path!")
                    resetConnectionFlags()
                    return@launch
                }

                // STEP 2: If camera not found, try wakeup flow
                if (!cameraAlreadyAwake && deviceInfo.first.isNotEmpty()) {
                    logger.d("AUTO CONNECT: Step 2 - Camera not detected, starting wakeup flow...")
                    logger.d("AUTO CONNECT: Using device info: type='${deviceInfo.first}', serial='${deviceInfo.second}'")

                    // Mark this as a wakeup-initiated connection (for retry logic)
                    isWakeupConnection = true
                    usbRetryCount = 0

                    // Start wakeup broadcast - keep it running throughout the wakeup attempts
                    instaCameraManager.stopWakeUpBle()
                    logger.d("AUTO CONNECT: Starting continuous wakeup broadcast...")
                    instaCameraManager.startWakeUpBle(deviceInfo.first, deviceInfo.second)

                    var wakeupAttempts = 0
                    var cameraAwake = false

                    // Keep scanning while wakeup broadcast is active
                    while (wakeupAttempts < MAX_WAKEUP_ATTEMPTS && !cameraAwake) {
                        wakeupAttempts++
                        logger.d("AUTO CONNECT: Scan attempt $wakeupAttempts/$MAX_WAKEUP_ATTEMPTS (wakeup broadcast still active)")

                        // Check if cancelled
                        if (!isAutoConnectingUsb) {
                            logger.d("AUTO CONNECT: Cancelled during wakeup")
                            instaCameraManager.stopWakeUpBle()
                            return@launch
                        }

                        // Check if camera connected via SDK during wakeup
                        if (instaCameraManager.cameraConnectedType == InstaCameraManager.CONNECT_TYPE_USB) {
                            logger.d("AUTO CONNECT: Camera connected during wakeup!")
                            instaCameraManager.stopWakeUpBle()
                            resetConnectionFlags()
                            return@launch
                        }

                        // Do a BLE scan to check if camera is actually awake
                        // DON'T stop wakeup broadcast - keep it running during scan!
                        logger.d("AUTO CONNECT: Scanning for camera (wakeup still broadcasting)...")
                        cameraAwake = doQuickBleScanAndCheck()

                        if (cameraAwake) {
                            logger.d("AUTO CONNECT: Camera detected via BLE - it's awake!")
                        } else {
                            logger.e("AUTO CONNECT: Camera not detected (attempt $wakeupAttempts/$MAX_WAKEUP_ATTEMPTS)")
                            // Wait a bit before next scan attempt
                            if (wakeupAttempts < MAX_WAKEUP_ATTEMPTS) {
                                logger.d("AUTO CONNECT: Waiting ${WAKEUP_TIMEOUT_MS}ms before next scan...")
                                kotlinx.coroutines.delay(WAKEUP_TIMEOUT_MS)
                            }
                        }
                    }

                    // Stop wakeup broadcast
                    instaCameraManager.stopWakeUpBle()
                    logger.d("AUTO CONNECT: Stopped wakeup broadcast")

                    if (!cameraAwake) {
                        logger.e("AUTO CONNECT: Camera failed to wake after $wakeupAttempts attempts")
                        emitEvent(ConnectEvent.ConnectDeviceEvent(EventStatus.FAILED, InstaCameraManager.CONNECT_TYPE_USB, -1))
                        resetConnectionFlags()
                        return@launch
                    }

                    // Camera is awake, give it time for USB to fully initialize
                    logger.d("AUTO CONNECT: Waiting ${USB_INIT_DELAY_MS}ms for USB to fully initialize...")
                    kotlinx.coroutines.delay(USB_INIT_DELAY_MS)

                } else if (!cameraAlreadyAwake) {
                    logger.d("AUTO CONNECT: No saved device info and camera not found, cannot proceed")
                    emitEvent(ConnectEvent.ConnectDeviceEvent(EventStatus.FAILED, InstaCameraManager.CONNECT_TYPE_USB, -1))
                    resetConnectionFlags()
                    return@launch
                } else {
                    logger.d("AUTO CONNECT: Fast path succeeded, skipping wakeup")
                }

                // STEP 3: Final BLE scan (required by SDK for USB connection)
                logger.d("AUTO CONNECT: Step 3 - Starting final BLE scan (required by SDK)...")
                setupAutoConnectScanListener()
                instaCameraManager.startBleScan()

            } catch (e: Exception) {
                logger.e("AUTO CONNECT: Error in flow", e)
                instaCameraManager.stopWakeUpBle()
                emitEvent(ConnectEvent.ConnectDeviceEvent(EventStatus.FAILED, InstaCameraManager.CONNECT_TYPE_USB, -1))
                resetConnectionFlags()
            }
        }
    }

    /**
     * Try fast path: BLE scan + USB connect without wakeup
     * This works if the camera is already awake
     * Returns true if camera was found and connection flow started
     */
    private suspend fun tryFastPathConnection(): Boolean {
        logger.d("FAST PATH: Starting quick BLE scan...")

        // Do a quick BLE scan to see if camera is visible
        val cameraFound = doQuickBleScanAndCheck()

        if (!cameraFound) {
            logger.d("FAST PATH: Camera not found in BLE scan")
            return false
        }

        logger.d("FAST PATH: Camera found! Starting final BLE scan for SDK...")

        // Camera is visible via BLE - it's awake!
        // Now do the required BLE scan and connect flow
        // Return true to skip wakeup, the caller will proceed to step 3
        return true
    }

    /**
     * Helper to do a quick BLE scan and check if camera is found.
     * Returns immediately when camera is found (don't wait for scan to finish).
     * Uses timeout to avoid hanging if camera is never found.
     */
    private suspend fun doQuickBleScanAndCheck(): Boolean {
        return withTimeoutOrNull(QUICK_SCAN_TIMEOUT_MS) {
            suspendCancellableCoroutine { continuation ->
                var resumed = false
                val deviceInfo = getLastConnectDeviceInfo()

                val quickListener = object : IScanBleListener {
                    override fun onScanStartSuccess() {
                        logger.d("Quick scan started")
                    }

                    override fun onScanStartFail() {
                        logger.e("Quick scan failed to start")
                        if (!resumed) {
                            resumed = true
                            instaCameraManager.stopBleScan()
                            continuation.resume(false)
                        }
                    }

                    override fun onScanning(bleDevice: BleDevice) {
                        logger.d("Quick scan found: ${bleDevice.name}")
                        // Check if it matches our camera (by type or serial)
                        val nameMatches = deviceInfo.first.isNotEmpty() &&
                                bleDevice.name.contains(deviceInfo.first.replace("Insta360 ", ""))
                        val serialMatches = deviceInfo.second.isNotEmpty() &&
                                bleDevice.name.contains(deviceInfo.second)

                        if (nameMatches || serialMatches) {
                            logger.d("Quick scan: MATCH FOUND - ${bleDevice.name}")
                            // Return immediately on match - don't wait for scan to finish!
                            if (!resumed) {
                                resumed = true
                                instaCameraManager.stopBleScan()
                                continuation.resume(true)
                            }
                        }
                    }

                    override fun onScanFinish(list: List<BleDevice>) {
                        logger.d("Quick scan finished: ${list.size} devices")
                        if (!resumed) {
                            // Scan finished without finding our camera
                            resumed = true
                            continuation.resume(false)
                        }
                    }
                }

                continuation.invokeOnCancellation {
                    logger.d("Quick scan cancelled")
                    instaCameraManager.stopBleScan()
                }

                instaCameraManager.setScanBleListener(quickListener)
                instaCameraManager.startBleScan()
            }
        } ?: run {
            logger.e("Quick scan timed out after ${QUICK_SCAN_TIMEOUT_MS}ms")
            instaCameraManager.stopBleScan()
            false
        }
    }

    private fun setupAutoConnectScanListener() {
        var usbConnectionStarted = false
        var usbConnectionAttempts = 0
        val maxUsbAttempts = 3

        autoConnectScanListener = object : IScanBleListener {
            override fun onScanStartSuccess() {
                logger.d("AUTO CONNECT: BLE scan started successfully")
                // Don't emit START here - it disables buttons. We already emitted START for USB connection.
            }

            override fun onScanStartFail() {
                logger.e("AUTO CONNECT: BLE scan failed to start")
                emitEvent(ConnectEvent.ScanDeviceEvent(EventStatus.FAILED))
                resetConnectionFlags()
            }

            override fun onScanning(bleDevice: BleDevice) {
                logger.d("AUTO CONNECT: Found device: ${bleDevice.name}")

                // As soon as we see our camera, start USB connection (don't wait for scan to finish)
                if (isAutoConnectingUsb && !usbConnectionStarted) {
                    val deviceInfo = getLastConnectDeviceInfo()
                    val nameMatches = deviceInfo.first.isNotEmpty() &&
                            bleDevice.name.contains(deviceInfo.first.replace("Insta360 ", ""))
                    val serialMatches = deviceInfo.second.isNotEmpty() &&
                            bleDevice.name.contains(deviceInfo.second)

                    if (nameMatches || serialMatches) {
                        logger.d("AUTO CONNECT: Camera found in scan, starting USB connection immediately")
                        usbConnectionStarted = true
                        instaCameraManager.stopBleScan()

                        viewModelScope.launch {
                            kotlinx.coroutines.delay(500)  // Brief delay for BLE to settle
                            if (instaCameraManager.cameraConnectedType == InstaCameraManager.CONNECT_TYPE_NONE) {
                                connectDeviceByUsb()
                            } else {
                                logger.d("AUTO CONNECT: Camera already connected")
                                resetConnectionFlags()
                            }
                        }
                    }
                }
            }

            override fun onScanFinish(list: List<BleDevice>) {
                logger.d("AUTO CONNECT: BLE scan completed, found ${list.size} devices")
                instaCameraManager.stopBleScan()

                // Only try to connect if we haven't already started
                if (isAutoConnectingUsb && !usbConnectionStarted) {
                    logger.d("AUTO CONNECT: Scan finished without finding camera, trying USB anyway...")
                    usbConnectionStarted = true
                    viewModelScope.launch {
                        kotlinx.coroutines.delay(500)
                        if (instaCameraManager.cameraConnectedType == InstaCameraManager.CONNECT_TYPE_NONE) {
                            connectDeviceByUsb()
                        } else {
                            logger.d("AUTO CONNECT: Camera already connected")
                            resetConnectionFlags()
                        }
                    }
                }

                restoreNormalScanListener()
            }
        }

        instaCameraManager.setScanBleListener(autoConnectScanListener)
    }

    /**
     * Called when USB connection fails - retry if we just woke up the camera
     */
    private fun retryUsbConnectionAfterWakeup() {
        logger.d("AUTO CONNECT: USB connection failed, will retry...")
        viewModelScope.launch {
            // Wait longer for camera to fully initialize
            logger.d("AUTO CONNECT: Waiting 8 seconds before USB retry...")
            kotlinx.coroutines.delay(8000)

            if (instaCameraManager.cameraConnectedType == InstaCameraManager.CONNECT_TYPE_NONE) {
                logger.d("AUTO CONNECT: Retrying USB connection...")
                isConnectingUsb = true
                instaCameraManager.openCamera(InstaCameraManager.CONNECT_TYPE_USB)
            }
        }
    }

    private fun restoreNormalScanListener() {
        isAutoConnecting = false
        autoConnectScanListener = null

        // Restore the original scan listener from init block
        instaCameraManager.setScanBleListener(object : IScanBleListener {
            override fun onScanStartSuccess() {
                logger.d("onScanStartSuccess")
                emitEvent(ConnectEvent.ScanDeviceEvent(EventStatus.START))
            }

            override fun onScanStartFail() {
                logger.d("onScanStartFail")
                emitEvent(ConnectEvent.ScanDeviceEvent(EventStatus.FAILED))
            }

            override fun onScanning(bleDevice: BleDevice) {
                logger.d("onScanning  -->" + bleDevice.name)
                emitEvent(ConnectEvent.ScanDeviceEvent(EventStatus.PROGRESS, bleDevice = bleDevice))
            }

            override fun onScanFinish(list: List<BleDevice>) {
                logger.d("onScanFinish  -->" + list.size)
                emitEvent(ConnectEvent.ScanDeviceEvent(EventStatus.SUCCESS, bleDeviceList = list))
                instaCameraManager.stopBleScan()
            }
        })
    }

    /**
     * Reset all connection-related flags to clean state
     */
    private fun resetConnectionFlags() {
        logger.d("Resetting all connection flags")
        isAutoConnecting = false
        isAutoConnectingUsb = false
        isConnectingUsb = false
        isConnectingWiFi = false
        isWakeupConnection = false
        usbRetryCount = 0
        autoConnectJob = null
    }

    fun connectDeviceByWiFi() {
        emitEvent(ConnectEvent.ConnectDeviceEvent(EventStatus.START, InstaCameraManager.CONNECT_TYPE_WIFI))
        val cameraWifiPrefix = CameraWifiPrefix.getCameraWifiPrefixByName(connectedWiFiSsid)
        val cameraType: CameraType = cameraWifiPrefix.cameraTypeV2
        if (cameraType == CameraType.UNKNOWN) {
            emitEvent(ConnectEvent.ConnectDeviceEvent(EventStatus.FAILED, InstaCameraManager.CONNECT_TYPE_WIFI, ERROR_CODE_CAMERA_WIFI_NOT_CONNECTED))
            return
        }
        if (!instaCameraManager.supportCameraType.contains(cameraType)) {
            emitEvent(ConnectEvent.ConnectDeviceEvent(EventStatus.FAILED, InstaCameraManager.CONNECT_TYPE_WIFI, ERROR_CODE_CAMERA_NOT_SUPPORT))
            return
        }
        isConnectingWiFi = true
        instaCameraManager.openCamera(InstaCameraManager.CONNECT_TYPE_WIFI)
    }

    fun startBleScan() {
        instaCameraManager.startBleScan()
    }

    fun connectDeviceByBle(bleDevice: BleDevice, onlyBle: Boolean) {
        emitEvent(ConnectEvent.ConnectDeviceEvent(EventStatus.START, InstaCameraManager.CONNECT_TYPE_BLE))
        instaCameraManager.stopBleScan()
        onlyConnectBle = onlyBle
        val wifiInfo: String = SPUtils.getString(bleDevice.name, "")
        if (wifiInfo.contains(INSTA_SP_WIFI_INFO_SPLIT_TAG) && !onlyBle) {
            emitEvent(ConnectEvent.ConnectDeviceEvent(EventStatus.SUCCESS, InstaCameraManager.CONNECT_TYPE_BLE))
            val split = wifiInfo.split(INSTA_SP_WIFI_INFO_SPLIT_TAG.toRegex()).dropLastWhile { it.isEmpty() }.toTypedArray()
            connectDeviceByWifi(split[0], split[1])
        } else {
            connectBle(bleDevice)
        }
    }

    fun getLastConnectDeviceInfo(): Pair<String, String> {
        val savedType = SPUtils.getString(SP_LAST_DEVICE_TYPE, "")
        val savedSerial = SPUtils.getString(SP_LAST_DEVICE_SERIAL, "")

        // TESTING: Use hardcoded values if nothing saved
        if (savedType.isEmpty()) {
            return Pair(TEST_DEVICE_TYPE, TEST_DEVICE_SERIAL)
        }

        return Pair(savedType, savedSerial)
    }

    fun wakeupLastConnectDevice() {
        val lastConnectDeviceInfo = getLastConnectDeviceInfo()
        if (lastConnectDeviceInfo.first.isEmpty()) return
        instaCameraManager.stopWakeUpBle()
        instaCameraManager.startWakeUpBle(lastConnectDeviceInfo.first, lastConnectDeviceInfo.second)
    }

    private fun connectBle(bleDevice: BleDevice) {
        connectingBleDevice = bleDevice
        instaCameraManager.connectBle(bleDevice)
    }

    private fun connectSystemWifi() {
        val ssid: String = instaCameraManager.wifiInfo.ssid
        val pwd: String = instaCameraManager.wifiInfo.pwd
        val spKey = ssid.split("\\.".toRegex()).dropLastWhile { it.isEmpty() }.toTypedArray()[0]
        val spValue = ssid + INSTA_SP_WIFI_INFO_SPLIT_TAG + pwd
        SPUtils.putString(spKey, spValue)
        connectDeviceByWifi(ssid, pwd)
    }

    private fun connectDeviceByWifi(ssid: String, pwd: String) {
        emitEvent(ConnectEvent.ConnectDeviceEvent(EventStatus.START, InstaCameraManager.CONNECT_TYPE_WIFI))
        viewModelScope.launch {
            val success = connectSystemWifi(ssid, pwd)
            if (!success) {
                emitEvent(ConnectEvent.ConnectDeviceEvent(EventStatus.FAILED, InstaCameraManager.CONNECT_TYPE_WIFI, SYSTEM_WIFI_CONNECT_FAILED))
                return@launch
            }
            val bindResult = bindNetwork()
            if (bindResult) {
                isConnectingWiFi = true
                instaCameraManager.openCamera(InstaCameraManager.CONNECT_TYPE_WIFI)
            } else {
                emitEvent(ConnectEvent.ConnectDeviceEvent(EventStatus.FAILED, InstaCameraManager.CONNECT_TYPE_WIFI, SYSTEM_WIFI_BIND_NETWORK_FAILED))
            }
        }
    }

    private fun bindNetwork(): Boolean = kotlin.runCatching {
        logger.d("bindNetwork")
        NetworkManager.cameraNet?.let {
            val result = connectivityManager.bindProcessToNetwork(it)
            instaCameraManager.setNetIdToCamera(it.networkHandle)
            logger.d("wiFiNetwork bind result $result")
            return@runCatching result
        } ?: throw IllegalStateException("WiFi network is null")
    }.onFailure {
        logger.d("wiFiNetwork bind exception  ${it.message}")
    }.getOrDefault(false)

    private suspend fun connectSystemWifi(ssid: String, pwd: String): Boolean {
        logger.d("connectSystemWiFi  ssid=$ssid   password=$pwd")
        if (!wifiManager.isWifiEnabled) {
            logger.d("wifi disable")
            return false
        }
        if (systemIsConnected(ssid)) {
            logger.d("systemIsConnected true")
            return true
        }
        return suspendCancellableCoroutine {
            val specifier = WifiNetworkSpecifier.Builder()
                .setSsid(ssid)
                .setWpa2Passphrase(pwd)
                .build()

            val request = NetworkRequest.Builder()
                .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
                .setNetworkSpecifier(specifier)
                .build()

            val callback = object : ConnectivityManager.NetworkCallback() {

                private var isResumed = false

                override fun onAvailable(network: Network) {
                    super.onAvailable(network)
                    logger.d("onAvailable")
                    if (!isResumed) {
                        it.resume(true)
                        isResumed = true
                    }
                }

                override fun onUnavailable() {
                    super.onUnavailable()
                    logger.d("onUnavailable")
                    if (!isResumed) {
                        it.resume(false)
                        isResumed = true
                    }
                }
            }
            connectivityManager.requestNetwork(request, callback)
        }
    }

    private fun systemIsConnected(ssid: String): Boolean {
        var connectedSsid = wifiManager.connectionInfo.ssid
        if (connectedSsid != null && connectedSsid.startsWith("\"") && connectedSsid.endsWith("\"")) {
            connectedSsid = connectedSsid.substring(1, connectedSsid.length - 1)
        }
        return connectedSsid != null && connectedSsid.endsWith(ssid)
    }

    /**
     * Disconnect camera and cancel any in-progress connection attempts
     */
    fun disconnectCamera() {
        logger.d("=== DISCONNECT: User requested disconnect ===")
        logger.d("DISCONNECT: Current state - type=${instaCameraManager.cameraConnectedType}, " +
                "isAutoConnecting=$isAutoConnecting, isAutoConnectingUsb=$isAutoConnectingUsb")

        // Mark as user-initiated disconnect to prevent auto-reconnect
        isDisconnecting = true

        // Cancel any in-progress auto-connect job
        autoConnectJob?.let {
            logger.d("DISCONNECT: Cancelling auto-connect job")
            it.cancel()
            autoConnectJob = null
        }

        // Stop any BLE operations
        instaCameraManager.stopWakeUpBle()
        instaCameraManager.stopBleScan()

        // Reset all flags BEFORE calling closeCamera to ensure clean state
        resetConnectionFlags()

        // Now close the camera
        instaCameraManager.closeCamera()
        logger.d("DISCONNECT: closeCamera() called, flags reset")

        // Reset disconnect flag after a delay (to allow onCameraStatusChanged to see it)
        viewModelScope.launch {
            kotlinx.coroutines.delay(1000)
            isDisconnecting = false
        }
    }

    @SuppressLint("ImplicitSamInstance")
    override fun onCameraStatusChanged(enabled: Boolean, connectType: Int) {
        logger.d("onCameraStatusChanged    enabled=$enabled   cameraConnectedType=$connectType")
        logger.d("FLAGS: isAutoConnecting=$isAutoConnecting, isAutoConnectingUsb=$isAutoConnectingUsb, isConnectingUsb=$isConnectingUsb")

        // Stop wakeup broadcast as soon as camera connects
        if (enabled && isAutoConnectingUsb) {
            instaCameraManager.stopWakeUpBle()
            logger.d("AUTO CONNECT: Stopped wakeup broadcast (camera connected)")
        }

        when (connectType) {
            InstaCameraManager.CONNECT_TYPE_BLE -> {
                if (enabled && connectingBleDevice != null) {
                    SPUtils.putString(SP_LAST_DEVICE_TYPE, instaCameraManager.cameraType)
                    SPUtils.putString(SP_LAST_DEVICE_SERIAL, instaCameraManager.cameraSerial.substring(0.coerceAtLeast(instaCameraManager.cameraSerial.length - 6)))
                    emitEvent(ConnectEvent.ConnectDeviceEvent(EventStatus.SUCCESS, InstaCameraManager.CONNECT_TYPE_BLE))
                    connectingBleDevice = null
                    if (!onlyConnectBle) {
                        connectSystemWifi()
                    }
                } else if (!enabled) {
                    emitEvent(ConnectEvent.CameraDisconnectedEvent)
                }
            }

            InstaCameraManager.CONNECT_TYPE_WIFI, InstaCameraManager.CONNECT_TYPE_USB -> {
                if (enabled) {
                    // Save device info
                    SPUtils.putString(SP_LAST_DEVICE_TYPE, instaCameraManager.cameraType)
                    SPUtils.putString(SP_LAST_DEVICE_SERIAL, instaCameraManager.cameraSerial.substring(0.coerceAtLeast(instaCameraManager.cameraSerial.length - 6)))

                    // Only emit connect event if we initiated the connection
                    emitEvent(ConnectEvent.ConnectDeviceEvent(EventStatus.SUCCESS, connectType))

                    InstaApp.instance.startService(Intent(InstaApp.instance, ConnectService::class.java))
                    connectivityManager.bindProcessToNetwork(NetworkManager.mobileNet)

                    // Reset all connection flags
                    resetConnectionFlags()
                    logger.d("AUTO CONNECT: All flags reset after successful connection")

                    // Initialize camera options after ANY USB/WiFi connection
                    // This ensures settings are available even if camera was already connected
                    initializeCameraAfterConnect()
                } else {
                    // Camera disconnected
                    logger.d("Camera disconnected (type=$connectType)")
                    emitEvent(ConnectEvent.CameraDisconnectedEvent)
                    InstaApp.instance.stopService(Intent(InstaApp.instance, ConnectService::class.java))

                    // Auto-reconnect for USB disconnections (e.g., cable unplugged/replugged)
                    // Only if we weren't the ones who initiated the disconnect
                    if (connectType == InstaCameraManager.CONNECT_TYPE_USB && !isDisconnecting && !WizardService.isWizardDisconnecting) {
                        logger.d("AUTO RECONNECT: USB disconnected unexpectedly, will attempt reconnect...")
                        viewModelScope.launch {
                            // Wait a moment for USB to stabilize after replug
                            kotlinx.coroutines.delay(AUTO_RECONNECT_DELAY_MS)

                            // Check we're still disconnected and not already trying to connect
                            if (instaCameraManager.cameraConnectedType == InstaCameraManager.CONNECT_TYPE_NONE
                                && !isAutoConnecting && !isConnectingUsb) {
                                logger.d("AUTO RECONNECT: Starting auto-connect...")
                                autoConnectUsb()
                            }
                        }
                    }
                }
            }
        }
    }

    /**
     * Initialize camera options after connection.
     * This fetches the supported capture modes, resolutions, bitrates, etc.
     * so they are available in Settings and elsewhere without going to Capture page first.
     */
    private fun initializeCameraAfterConnect() {
        logger.d("initializeCameraAfterConnect: Starting camera initialization...")

        viewModelScope.launch {
            try {
                // Step 1: Fetch camera options
                val fetchResult = suspendCancellableCoroutine<Boolean> { cont ->
                    instaCameraManager.fetchCameraOptions(object : ICameraOperateCallback {
                        override fun onSuccessful() {
                            logger.d("initializeCameraAfterConnect: fetchCameraOptions SUCCESS")
                            cont.resume(true)
                        }
                        override fun onFailed() {
                            logger.d("initializeCameraAfterConnect: fetchCameraOptions FAILED")
                            cont.resume(false)
                        }
                        override fun onCameraConnectError() {
                            logger.d("initializeCameraAfterConnect: fetchCameraOptions CONNECT ERROR")
                            cont.resume(false)
                        }
                    })
                }

                if (!fetchResult) {
                    logger.e("initializeCameraAfterConnect: Failed to fetch camera options")
                    return@launch
                }

                logger.d("initializeCameraAfterConnect: After fetchCameraOptions, modes: ${instaCameraManager.supportCaptureMode}")

                // Step 2: Initialize camera support config (required for capture mode details)
                // This needs network binding for HTTP communication
                val cameraNet = NetworkManager.cameraNet
                if (cameraNet != null) {
                    connectivityManager.bindProcessToNetwork(cameraNet)
                }

                val configResult = suspendCancellableCoroutine<Boolean> { cont ->
                    instaCameraManager.initCameraSupportConfig(object : ICaptureSupportConfigCallback {
                        override fun onComplete() {
                            logger.d("initializeCameraAfterConnect: initCameraSupportConfig SUCCESS")
                            cont.resume(true)
                        }
                        override fun onFailed(error: String?) {
                            logger.d("initializeCameraAfterConnect: initCameraSupportConfig FAILED: $error")
                            cont.resume(false)
                        }
                    })
                }

                // Unbind camera network after HTTP communication
                connectivityManager.bindProcessToNetwork(NetworkManager.mobileNet)

                logger.d("initializeCameraAfterConnect: After initCameraSupportConfig, modes: ${instaCameraManager.supportCaptureMode}")

                if (configResult) {
                    emitEvent(ConnectEvent.CameraInitializedEvent)
                } else {
                    logger.e("initializeCameraAfterConnect: Failed to init camera support config")
                }
            } catch (e: Exception) {
                logger.e("initializeCameraAfterConnect: Exception: ${e.message}")
            }
        }
    }

    // Track if we're in a wakeup-initiated connection (for retry logic)
    private var isWakeupConnection = false
    private var usbRetryCount = 0
    private val maxUsbRetries = 2

    // Track if disconnect was user-initiated (to avoid auto-reconnect)
    private var isDisconnecting = false

    override fun onCameraConnectError(errorCode: Int) {
        logger.e("Camera connect error: $errorCode")

        // Check if this is a USB timeout (2002) after a wakeup - we should retry
        if (errorCode == 2002 && isConnectingUsb && isWakeupConnection && usbRetryCount < maxUsbRetries) {
            usbRetryCount++
            logger.d("AUTO CONNECT: USB timeout after wakeup, retry $usbRetryCount/$maxUsbRetries")
            retryUsbConnectionAfterWakeup()
            return
        }

        // Reset wakeup tracking
        isWakeupConnection = false
        usbRetryCount = 0

        if (connectingBleDevice != null) {
            emitEvent(ConnectEvent.ConnectDeviceEvent(EventStatus.FAILED, InstaCameraManager.CONNECT_TYPE_BLE, errorCode))
            connectingBleDevice = null
        } else if (isConnectingWiFi) {
            emitEvent(ConnectEvent.ConnectDeviceEvent(EventStatus.FAILED, InstaCameraManager.CONNECT_TYPE_WIFI, errorCode))
            isConnectingWiFi = false
        } else if (isConnectingUsb) {
            emitEvent(ConnectEvent.ConnectDeviceEvent(EventStatus.FAILED, InstaCameraManager.CONNECT_TYPE_USB, errorCode))
            isConnectingUsb = false
        }
        // Reset auto-connect flags on error
        if (isAutoConnecting || isAutoConnectingUsb) {
            resetConnectionFlags()
        }
    }

    override fun onCleared() {
        // Cancel any running jobs
        autoConnectJob?.cancel()
        instaCameraManager.stopWakeUpBle()
        instaCameraManager.stopBleScan()
        instaCameraManager.unregisterCameraChangedCallback(this)
        instaCameraManager.setScanBleListener(null)
        super.onCleared()
    }
}
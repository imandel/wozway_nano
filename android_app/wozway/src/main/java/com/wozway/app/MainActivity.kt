package com.wozway.app

import android.app.Activity
import android.content.Intent
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbManager
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.Switch
import android.widget.TextView
import androidx.core.net.toUri
import com.wozway.camera.CameraConnectionOwner
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch

/**
 * Status and manual controls only. All camera operations go through [WozwayService].
 * Also the USB-attach entry point: the system launches it with the device (and permission)
 * when the configured camera is plugged in, so no permission dialog is needed.
 */
class MainActivity : Activity() {
    private lateinit var status: TextView
    private lateinit var connect: Button
    private var ui: CoroutineScope? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(32, 48, 32, 32) }
        status = TextView(this).apply { textSize = 15f }
        connect = Button(this).apply { text = "Connect camera"; setOnClickListener { WozwayService.send(this@MainActivity, WozwayService.ACTION_CONNECT_CAMERA) } }
        val disconnect = Button(this).apply { text = "Disconnect camera"; setOnClickListener { WozwayService.send(this@MainActivity, WozwayService.ACTION_DISCONNECT_CAMERA) } }
        val shutdown = Button(this).apply { text = "Stop service"; setOnClickListener { WozwayService.send(this@MainActivity, WozwayService.ACTION_SHUTDOWN) } }
        val autoStart = Switch(this).apply {
            text = "Start service at boot"
            isChecked = Prefs.autoStart(this@MainActivity)
            setOnCheckedChangeListener { _, checked -> Prefs.setAutoStart(this@MainActivity, checked) }
        }
        val battery = Button(this).apply {
            text = "Allow unrestricted battery"
            setOnClickListener {
                startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, "package:$packageName".toUri()))
            }
        }
        listOf(status, connect, disconnect, shutdown, autoStart, battery).forEach { root.addView(it) }
        setContentView(ScrollView(this).apply { addView(root) })
        handleUsbAttach(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleUsbAttach(intent)
    }

    private fun handleUsbAttach(intent: Intent?) {
        if (intent?.action != UsbManager.ACTION_USB_DEVICE_ATTACHED) return
        val device: UsbDevice = intent.getParcelableExtra(UsbManager.EXTRA_DEVICE, UsbDevice::class.java) ?: return
        val expected = Prefs.expectedCameraSerial(this)
        val usb = getSystemService(UsbManager::class.java)
        val serial = if (usb.hasPermission(device)) device.serialNumber else null
        if (expected != null && serial != expected) {
            status.text = "Ignored USB device ${serial ?: "(no permission)"}; expected $expected"
            return
        }
        WozwayService.send(this, WozwayService.ACTION_USB_ATTACHED)
    }

    override fun onStart() {
        super.onStart()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main).also { ui = it }
        scope.launch {
            combine(WozwayService.running, WozwayService.camera) { running, camera -> running to camera }.collect { (running, camera) -> render(running, camera) }
        }
    }

    override fun onStop() {
        ui?.cancel(); ui = null
        super.onStop()
    }

    private fun render(running: Boolean, camera: CameraConnectionOwner.State) {
        val pm = getSystemService(PowerManager::class.java)
        val usb = getSystemService(UsbManager::class.java)
        val devices = usb.deviceList.values.filter { it.vendorId == 0x2e1a || it.vendorId == 0x4255 }
        val usbLine = when (devices.size) {
            0 -> "no Insta360 USB device"
            1 -> devices.single().let { "USB ${if (usb.hasPermission(it)) it.serialNumber else "(permission pending)"}" }
            else -> "${devices.size} Insta360 USB devices"
        }
        status.text = buildString {
            appendLine("Service: ${if (running) "running" else "stopped"}")
            appendLine("Camera: ${camera.phase}${camera.camera?.let { " ${it.serial} fw ${it.firmware} rec=${it.recording} sdFree=${it.sdFreeBytes}" } ?: ""}")
            camera.error?.let { appendLine("Error: $it") }
            appendLine(usbLine)
            appendLine("Expected camera: ${Prefs.expectedCameraSerial(this@MainActivity) ?: "any"}")
            appendLine("Battery unrestricted: ${pm.isIgnoringBatteryOptimizations(packageName)}")
            append("Server: ${Prefs.serverUrl(this@MainActivity).ifBlank { "(unset)" }} / ${Prefs.streamPath(this@MainActivity)}")
        }
        connect.isEnabled = camera.phase == CameraConnectionOwner.Phase.IDLE || camera.phase == CameraConnectionOwner.Phase.FAILED
    }
}

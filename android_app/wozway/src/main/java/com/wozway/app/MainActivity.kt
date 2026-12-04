package com.wozway.app

import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbManager
import android.os.Bundle
import android.os.Build
import androidx.core.content.IntentCompat
import android.os.PowerManager
import android.provider.Settings
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.Switch
import android.widget.TextView
import androidx.core.net.toUri
import com.wozway.camera.CameraConnectionOwner
import com.wozway.camera.RecordingProfile
import org.json.JSONObject
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive

/**
 * Status and manual controls only. All camera operations go through [WozwayService].
 * Also the USB-attach entry point: the system launches it with the device (and permission)
 * when the configured camera is plugged in, so no permission dialog is needed.
 */
class MainActivity : Activity() {
    private lateinit var status: TextView
    private lateinit var connect: Button
    private lateinit var operationsText: TextView
    private lateinit var startSession: Button
    private lateinit var endSession: Button
    private lateinit var ingestButton: Button
    private lateinit var profileButton: Button
    private lateinit var liveResolutionButton: Button
    private var ui: CoroutineScope? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(32, 48, 32, 32) }
        status = TextView(this).apply { textSize = 15f }
        fun command(label: String, command: Command) = Button(this).apply { text = label; setOnClickListener { WozwayService.send(this@MainActivity, command, CommandSource.LOCAL_UI) } }
        connect = command("Connect camera", Command.ConnectCamera)
        val disconnect = command("Disconnect camera", Command.DisconnectCamera)
        startSession = command("Start session (SD + live)", Command.StartStream)
        endSession = command("End session", Command.StopStream)
        val shutdownCamera = command("Shut down camera (idle only)", Command.ShutdownCamera)
        val shutdown = command("Stop service", Command.StopService)
        val startService = Button(this).apply { text = "Start service"; setOnClickListener { WozwayService.start(this@MainActivity) } }
        val autoStart = Switch(this).apply {
            text = "Start service at boot"
            isChecked = Prefs.autoStart(this@MainActivity)
            setOnCheckedChangeListener { _, checked -> Prefs.setAutoStart(this@MainActivity, checked) }
        }
        val autoSync = Switch(this).apply {
            text = "Upload SD originals automatically on Wi-Fi (idle only)"
            isChecked = Prefs.autoSync(this@MainActivity)
            setOnCheckedChangeListener { _, checked -> Prefs.setAutoSync(this@MainActivity, checked) }
        }
        val setup = Button(this).apply {
            text = "Rig setup (service must be stopped)"
            setOnClickListener { showSetup() }
        }
        val audioRoute = Button(this).apply {
            text = "Audio route for next live attempt"
            setOnClickListener {
                val values = listOf("auto", "phone", "bluetooth")
                AlertDialog.Builder(this@MainActivity).setTitle("Phone / Bluetooth only Â· no camera USB audio")
                    .setSingleChoiceItems(arrayOf("Automatic: Bluetooth then phone", "Phone speaker / microphone", "Bluetooth hands-free (required)"), values.indexOf(Prefs.audioRoute(this@MainActivity))) { dialog, i ->
                        Prefs.setAudioRoute(this@MainActivity, values[i]); dialog.dismiss()
                    }.setNegativeButton("Cancel", null).show()
            }
        }
        val battery = Button(this).apply {
            text = "Allow unrestricted battery"
            setOnClickListener {
                startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, "package:$packageName".toUri()))
            }
        }
        operationsText = TextView(this).apply { textSize = 14f; setPadding(0, 24, 0, 16) }
        liveResolutionButton = Button(this).apply {
            setOnClickListener {
                WozwayService.send(this@MainActivity, Command.SetLiveResolution(!Prefs.liveResolutionFull(this@MainActivity)), CommandSource.LOCAL_UI)
            }
        }
        profileButton = Button(this).apply {
            text = "SD quality for next session"
            setOnClickListener {
                val choices = RecordingProfile.entries
                AlertDialog.Builder(this@MainActivity).setTitle("SD master quality Â· next session")
                    .setSingleChoiceItems(choices.map { it.id }.toTypedArray(), choices.indexOf(Prefs.recordingProfile(this@MainActivity))) { dialog, i ->
                        WozwayService.send(this@MainActivity, Command.SetRecordingProfile(choices[i]), CommandSource.LOCAL_UI)
                        dialog.dismiss()
                    }.setNegativeButton("Cancel", null).show()
            }
        }
        ingestButton = command("Sync recordings", Command.SyncRecordings)
        val cameraAuto = command("Apply rig camera settings (idle only)", Command.ApplyCameraAuto)
        val cameraSettings = command("Read camera settings", Command.ReadCameraSettings)
        listOf(status, startService, connect, startSession, endSession, profileButton, liveResolutionButton, cameraAuto, cameraSettings, operationsText,
            ingestButton, command("Pause sync (resume later)", Command.CancelIngest), autoSync,
            command("Refresh camera health", Command.RefreshCamera), disconnect, shutdownCamera, shutdown,
            setup, audioRoute, autoStart, battery).forEach { root.addView(it) }
        setContentView(ScrollView(this).apply { addView(root) })
        val missing = buildList {
            add(android.Manifest.permission.ACCESS_FINE_LOCATION)
            add(android.Manifest.permission.RECORD_AUDIO)
            if (Build.VERSION.SDK_INT >= 31) {
                add(android.Manifest.permission.BLUETOOTH_CONNECT)
                add(android.Manifest.permission.BLUETOOTH_ADVERTISE)
            }
            if (Build.VERSION.SDK_INT >= 33) add(android.Manifest.permission.POST_NOTIFICATIONS)
        }.filter { checkSelfPermission(it) != android.content.pm.PackageManager.PERMISSION_GRANTED }
        if (missing.isNotEmpty()) requestPermissions(missing.toTypedArray(), 1)
        else requestBackgroundLocation()
        handleUsbAttach(intent)
        if (Prefs.serverUrl(this).isBlank()) showSetup()
    }

    private fun showSetup() {
        val fields = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(32, 8, 32, 8) }
        fun field(label: String, value: String, secret: Boolean = false): android.widget.EditText {
            fields.addView(TextView(this).apply { text = label })
            return android.widget.EditText(this).apply {
                setSingleLine(true)
                inputType = android.text.InputType.TYPE_CLASS_TEXT or (if (secret) android.text.InputType.TYPE_TEXT_VARIATION_PASSWORD else android.text.InputType.TYPE_TEXT_VARIATION_URI)
                importantForAutofill = android.view.View.IMPORTANT_FOR_AUTOFILL_NO
                isSaveEnabled = false
                setText(value); fields.addView(this)
            }
        }
        val raw = Prefs.serverUrl(this)
        val server = field("Server WSS origin (wss://host[:port])", when {
            raw.startsWith("https://") -> "wss://" + raw.removePrefix("https://")
            raw.startsWith("http://") -> "ws://" + raw.removePrefix("http://")
            raw.isNotBlank() && !raw.contains("://") -> "wss://$raw"
            else -> raw
        })
        val key = field("Rig key Â· leave blank to preserve existing key", "", true)
        val serial = field("Camera serial for Bluetooth wake (optional Â· any X5 works over USB)", Prefs.expectedCameraSerial(this).orEmpty(), true)
        val path = field("Stream path", Prefs.streamPath(this))
        val result = TextView(this).apply { text = "End session, pause sync, then Stop service before saving. No automatic restart or SD stop." }
        fields.addView(result)
        val dialog = AlertDialog.Builder(this).setTitle("Rig setup").setView(ScrollView(this).apply { addView(fields) })
            .setPositiveButton("Save", null).setNegativeButton("Cancel", null).create()
        dialog.setOnShowListener {
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                try {
                    WozwayService.configure(this, RigConfiguration(server.text.toString().trim(), key.text.toString().ifBlank { Prefs.sharedSecret(this).orEmpty() }, serial.text.toString().trim(), path.text.toString().trim()))
                    key.text.clear(); dialog.dismiss()
                    android.widget.Toast.makeText(this, "Setup saved. Start service when ready.", android.widget.Toast.LENGTH_LONG).show()
                } catch (e: IllegalArgumentException) { result.text = e.message }
                catch (_: Exception) { result.text = "Save refused: stop service, wait for cleanup and reconcile any uncertain recording journal first." }
            }
        }
        dialog.window?.addFlags(android.view.WindowManager.LayoutParams.FLAG_SECURE)
        dialog.show()
    }

    /** Android requires the background grant to be requested separately, after foreground location. */
    private fun requestBackgroundLocation() {
        if (checkSelfPermission(android.Manifest.permission.ACCESS_BACKGROUND_LOCATION) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(android.Manifest.permission.ACCESS_BACKGROUND_LOCATION), 2)
        }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == 1 && checkSelfPermission(android.Manifest.permission.ACCESS_FINE_LOCATION) == android.content.pm.PackageManager.PERMISSION_GRANTED) requestBackgroundLocation()
        if (WozwayService.running.value) WozwayService.start(this)
        handleUsbAttach(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleUsbAttach(intent)
    }

    private fun handleUsbAttach(intent: Intent?) {
        if (intent?.action != UsbManager.ACTION_USB_DEVICE_ATTACHED) return
        if (IntentCompat.getParcelableExtra(intent, UsbManager.EXTRA_DEVICE, UsbDevice::class.java) == null) return
        // Any X5 (the manifest filter already limits this to Insta360 devices); recordings carry their own camera serial.
        WozwayService.usbAttached(this)
    }

    override fun onStart() {
        super.onStart()
        // Visible activity: an eligible state to (re)start the service with the location type.
        if (WozwayService.running.value) WozwayService.start(this)
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main).also { ui = it }
        scope.launch {
            while (isActive) { renderOperations(); delay(1000) }
        }
        scope.launch {
            combine(WozwayService.running, WozwayService.camera, WozwayService.control, WozwayService.gps, WozwayService.stream) { running, camera, control, gps, _ ->
                render(running, camera, control, gps)
            }.collect {}
        }
    }

    override fun onStop() {
        ui?.cancel(); ui = null
        super.onStop()
    }

    private fun renderOperations() {
        val s = JSONObject(WozwayService.cameraOperations.value)
        val h = s.optJSONObject("health")
        val connected = WozwayService.camera.value.phase == CameraConnectionOwner.Phase.CONNECTED
        val fresh = h != null && System.currentTimeMillis() - h.optLong("sampledAt") in 0..14999 && connected
        val idle = fresh && h?.optString("capture") == "IDLE" && s.isNull("operation")
        val mediaIdle = WozwayService.stream.value.stream in listOf("idle", "error")
        val session = WozwayService.session.value
        val transitioning = session.phase in listOf("starting", "ending")
        startSession.isEnabled = connected && mediaIdle && !transitioning && s.optString("operation") != "sync_recordings"
        startSession.text = if (s.isNull("ownedId")) "Start session (SD + live)" else "Resume live stream (same SD master)"
        endSession.isEnabled = WozwayService.running.value && session.phase != "ending" &&
            (session.phase != "idle" || !mediaIdle || !s.isNull("ownedId"))
        profileButton.text = "Next session SD quality: "+Prefs.recordingProfile(this).id
        liveResolutionButton.text = "Live view resolution: " + if (Prefs.liveResolutionFull(this)) "Full (camera max)" else "Standard (1920×960)"
        ingestButton.isEnabled = idle && mediaIdle && !transitioning && s.isNull("ownedId") && s.optInt("pendingSync") > 0
        fun value(j: JSONObject?, k: String) = if (j == null || j.isNull(k)) "unknown" else j.opt(k)?.toString() ?: "unknown"
        operationsText.text = buildString {
            appendLine("Session: "+session.phase)
            WozwayService.archiving.value.takeIf { it.isNotEmpty() }?.let { appendLine(it) }
            session.error?.let { appendLine(it) }
            appendLine("SD master: "+(if (fresh) value(h, "capture") else "unknown / stale"))
            s.optString("imagingSummary").takeIf { it.isNotEmpty() && it != "null" }?.let { appendLine("Camera settings: $it") }
            s.optString("imagingWarning").takeIf { it.isNotEmpty() && it != "null" }?.let { appendLine("Camera settings warning: $it") }
            appendLine("SD continues during network/media outages. End session finalizes it.")
            if (fresh) appendLine("Camera battery: "+value(h,"batteryPercent")+"; SD free: "+value(h,"freeBytes")+" bytes; current profile: "+value(h,"profile"))
            if (!s.isNull("operation")) appendLine("Operation: "+s.optString("operation"))
            if (!s.isNull("error")) appendLine(s.optString("error"))
            appendLine("Completed sessions awaiting sync: "+s.optInt("pendingSync"))
            s.optJSONObject("ingest")?.let {
                appendLine("Sync: "+it.optString("phase")+" Â· "+it.optLong("bytes")+" / "+it.optLong("total")+" verified bytes (current file set)")
                if (!it.isNull("error")) appendLine(it.optString("error"))
            }
            append("After the session, keep camera USB attached and tap Sync here. Uploads use the current connection, including VPN or cellular, and may use substantial mobile data. No automatic uploads or SD deletion.")
        }
    }

    private fun render(running: Boolean, camera: CameraConnectionOwner.State, control: ControlClient.State, gps: String) {
        val pm = getSystemService(PowerManager::class.java)
        val usb = getSystemService(UsbManager::class.java)
        val devices = usb.deviceList.values.filter { it.vendorId == 0x2e1a || it.vendorId == 0x4255 }
        val usbLine = when (devices.size) {
            0 -> "no Insta360 USB device"
            1 -> devices.single().let { "USB ${if (usb.hasPermission(it)) "permission granted" else "(permission pending)"}" }
            else -> "${devices.size} Insta360 USB devices"
        }
        status.text = buildString {
            appendLine("Service: ${if (running) "running" else "stopped"}; control: $control; GPS: $gps")
            appendLine("Camera: ${camera.phase}")
            camera.error?.let { appendLine("Error: $it") }
            WozwayService.stream.value.let { appendLine("Stream: ${it.stream}${it.micRoute?.let { r -> " mic=$r" } ?: ""}${it.error?.let { e -> " ($e)" } ?: ""}") }
            appendLine(usbLine)
            appendLine("Camera: any X5 Â· Bluetooth wake: ${if (Prefs.wakeCameraSerial(this@MainActivity) != null) "last connected camera" else "unavailable until a camera connects over USB"}")
            appendLine("USB auto-connect: ${if (Prefs.usbAttachSuppressed(this@MainActivity)) "stopped until explicit Connect" else "enabled"}")
            appendLine("Battery unrestricted: ${pm.isIgnoringBatteryOptimizations(packageName)}; background location: ${checkSelfPermission(android.Manifest.permission.ACCESS_BACKGROUND_LOCATION) == android.content.pm.PackageManager.PERMISSION_GRANTED}; device owner: ${DeviceAdmin.isDeviceOwner(this@MainActivity)}")
            append("Server: ${Prefs.serverUrl(this@MainActivity).ifBlank { "(unset)" }} / ${Prefs.streamPath(this@MainActivity)}")
        }
        connect.isEnabled = camera.phase in setOf(CameraConnectionOwner.Phase.IDLE, CameraConnectionOwner.Phase.FAILED, CameraConnectionOwner.Phase.SHUTDOWN)
    }
}

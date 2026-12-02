package com.wozway.camera

/** App-owned types: no SDK or transport classes in the operational API. */
enum class CaptureState { IDLE, RECORDING, SAVING, BUSY, UNKNOWN }
enum class RecordingProfile(val id: String, val width: Int, val height: Int, val fps: Int) {
    MASTER_8K30("8k30", 7680, 3840, 30), MASTER_57K30("5.7k30", 5760, 2880, 30), MASTER_57K60("5.7k60", 5760, 2880, 60);
    companion object { fun parse(id: String?) = entries.firstOrNull { it.id == id } }
}
/** Per-lens calibration read from the camera itself, with the rolling-shutter line time. */
data class CameraCalibration(
    val mediaOffset: String?, val mediaOffsetV2: String?, val mediaOffsetV3: String?, val mediaOffsetV6: String?,
    val originOffset: String?, val originOffsetV2: String?, val originOffsetV3: String?,
    val rollingShutterMs: Double?,
)
data class ClockAnchor(val phoneBeforeMs: Long, val phoneAfterMs: Long, val cameraMediaTime: Long)
data class CameraHealth(
    val serial: String, val firmware: String?, val connectionId: String,
    val capture: CaptureState, val captureGeneration: Long, val captureTime: Long,
    val sampledAt: Long, val batteryPercent: Int?, val charging: Boolean?,
    val storageState: String?, val freeBytes: Long?, val temperature: String?,
    val profile: RecordingProfile?, val remainingSeconds: Int? = null,
    /** When the camera last reported a thermal state; null means it never has on this connection. */
    val temperatureAt: Long? = null,
)
interface CameraControls {
    /** Callback generation, read without SDK I/O; changes revoke a live capture lease. */
    val captureGeneration: Long
    suspend fun health(): CameraHealth
    suspend fun clock(): ClockAnchor
    /** Factory lens calibration as the camera stores it; strings are opaque here and decoded upstream. */
    suspend fun calibration(): CameraCalibration
    /** Complete, bounded file inventory; paths are camera-relative, not caller-supplied URLs. */
    suspend fun files(): List<String>
    suspend fun profiles(): List<RecordingProfile>
    /** Also puts exposure and colour on auto (best effort; see [imagingWarning]). Strict idle. */
    suspend fun applyProfile(profile: RecordingProfile)
    /** Exposure/colour/stabilisation settings as the camera reports them; unreadable ones are absent. Strict idle. */
    suspend fun imaging(): Map<String, String> = emptyMap()
    /** Applies [AutoImaging.plan] and returns the settings read back afterwards. Strict idle. */
    suspend fun applyAutoImaging(): Map<String, String> = emptyMap()
    /** Why the last automatic switch to auto did not fully apply, or null. Never blocks recording. */
    val imagingWarning: String? get() = null
    /** The settings last read back from the camera (by a read, an apply, or a session start); null before any. */
    val lastImaging: Map<String, String>? get() = null
    /** Return only after SDK working acknowledgement and fresh native state agree. */
    suspend fun startRecording(): CameraHealth
    suspend fun stopRecording(generation: Long)
    /**
     * Deletes exactly the SDK-listed files whose camera paths match, after proving strict idle.
     * Never accepts wildcards, directories or caller-supplied URLs, and verifies they are gone.
     */
    suspend fun deleteFiles(paths: Set<String>)
    /** Erases the whole card, including files this app never created. Requires strict idle. */
    suspend fun formatStorage()
    /**
     * Turns the camera's own Wi-Fi radio off. A Bluetooth wake boots the camera into its normal
     * phone-pairing flow, which brings Wi-Fi up and then reports a failed connection; this rig
     * talks over USB, so the radio is only heat, battery and an alarming camera screen.
     */
    suspend fun disableCameraWifi()
    /** Local USB proxy URL for an SDK-listed path; never a network-supplied URL. */
    fun fileUrl(path: String): String
}

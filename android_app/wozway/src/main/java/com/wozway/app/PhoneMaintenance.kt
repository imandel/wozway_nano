package com.wozway.app

/** Auditable sequence shared by reboot/update. Deliberately has no capture-stop or wake callback. */
class PhoneMaintenance(
    private val requireIdle: () -> Unit,
    private val proveCameraIdle: suspend () -> Unit,
    private val releaseMedia: suspend () -> Unit,
    private val releaseCamera: suspend () -> Unit,
    private val releaseAncillary: () -> Unit,
) {
    suspend fun prepare() { requireIdle(); proveCameraIdle() }
    suspend fun release() {
        prepare() // Repeat after a possibly long APK download; previous proof is not authority.
        releaseMedia() // Failure must prevent camera release and irreversible platform calls.
        proveCameraIdle() // Fresh IDLE after media cleanup, never assume a disconnected camera safe.
        releaseCamera()
        requireIdle()
        releaseAncillary()
    }
}

package com.wozway.app

import com.wozway.camera.RecordingProfile
import org.junit.Assert.*
import org.junit.Test

class CameraCommandTest {
    @Test fun archiveUsesAndroidRoutingWithoutWifiOrVpnBypass() {
        val client = archiveUploadClient()
        try {
            assertSame(okhttp3.Dns.SYSTEM, client.dns)
            assertNull(client.proxy) // Android/system proxy selection, not forced direct sockets.
            assertFalse(client.followRedirects)
            assertFalse(client.followSslRedirects)
            assertFalse(client.retryOnConnectionFailure)
            assertEquals(300_000, client.callTimeoutMillis)
        } finally { client.connectionPool.evictAll(); client.dispatcher.executorService.shutdownNow() }
    }
    @Test fun operationalVocabularyHasStrictParameters() {
        assertNull(Command.parse("start_recording"))
        assertNull(Command.parse("stop_recording"))
        assertEquals(Command.ReadCameraClock, Command.parse("read_camera_clock"))
        assertEquals(Command.CancelIngest, Command.parse("cancel_ingest"))
        assertEquals(Command.ReadCameraSettings, Command.parse("read_camera_settings"))
        assertEquals(Command.ApplyCameraAuto, Command.parse("apply_camera_auto"))
        assertNull(Command.parse(org.json.JSONObject().put("type", "command").put("action", "apply_camera_auto").put("iso", 100)))
        assertNull(Command.parse("set_recording_profile"))
        assertNull(Command.parse("set_recording_profile", profile = "arbitrary"))
        assertEquals(Command.SetRecordingProfile(RecordingProfile.MASTER_8K30), Command.parse("set_recording_profile", profile = "8k30"))
        assertNull(Command.parse("ingest_masters"))
        assertEquals(Command.SyncRecordings, Command.parse("sync_recordings"))
        assertNull(Command.parse("list_recordings", offset = 1000)); assertNull(Command.parse("list_camera_files", offset = -1))
        assertEquals(Command.ListCameraFiles(50), Command.parse("list_camera_files", offset = 50))
        assertNull(Command.parse("force_stop_recording")); assertNull(Command.parse("delete_file"))
    }
    @Test fun cardMaintenanceNeedsAnExactSerialConfirmationAndNoFreeformDeletes() {
        assertEquals(Command.DeleteArchivedRecordings, Command.parse("delete_archived_recordings"))
        assertEquals(Command.FormatStorage("TESTCAM0000001"), Command.parse("format_storage", confirm = "TESTCAM0000001"))
        assertNull(Command.parse("format_storage"))
        for (bad in listOf("", "short", "has space", "bad/slash", "x".repeat(65))) assertNull(Command.parse("format_storage", confirm = bad))
        // There is no per-path delete action, and wire messages may not carry extra keys.
        assertNull(Command.parse("delete_recording", confirm = "TESTCAM0000001"))
        assertNull(Command.parse(org.json.JSONObject("""{"type":"command","action":"delete_archived_recordings","path":"/DCIM/Camera01/VID.insv"}""")))
        val json = org.json.JSONObject("""{"type":"command","action":"format_storage","confirm":"TESTCAM0000001"}""")
        assertEquals(Command.FormatStorage("TESTCAM0000001"), Command.parse(json))
        for (invalid in listOf("""{"type":"command","action":"format_storage"}""",
            """{"type":"command","action":"format_storage","confirm":12345678}""",
            """{"type":"command","action":"format_storage","confirm":"TESTCAM0000001","path":"/DCIM"}""",
            """{"type":"command","action":"delete_archived_recordings","confirm":"TESTCAM0000001"}"""))
            assertNull(Command.parse(org.json.JSONObject(invalid)))
    }
}

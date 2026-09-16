package com.wozway.app

import com.wozway.camera.RecordingProfile
import org.junit.Assert.*
import org.junit.Test

class CameraCommandTest {
    @Test fun transferPolicyOnlyAllowsUnmeteredNonVpnWifi() {
        for (bits in 0..15) {
            val allowed = wifiAllowed(bits and 1 != 0, bits and 2 != 0, bits and 4 != 0, bits and 8 != 0)
            assertEquals(bits == 9, allowed)
        }
    }
    @Test fun operationalVocabularyHasStrictParameters() {
        assertNull(Command.parse("start_recording"))
        assertNull(Command.parse("stop_recording"))
        assertEquals(Command.ReadCameraClock, Command.parse("read_camera_clock"))
        assertEquals(Command.CancelIngest, Command.parse("cancel_ingest"))
        assertNull(Command.parse("set_recording_profile"))
        assertNull(Command.parse("set_recording_profile", profile = "arbitrary"))
        assertEquals(Command.SetRecordingProfile(RecordingProfile.MASTER_8K30), Command.parse("set_recording_profile", profile = "8k30"))
        assertNull(Command.parse("ingest_masters"))
        assertEquals(Command.SyncRecordings, Command.parse("sync_recordings"))
        assertNull(Command.parse("list_recordings", offset = 1000)); assertNull(Command.parse("list_camera_files", offset = -1))
        assertEquals(Command.ListCameraFiles(50), Command.parse("list_camera_files", offset = 50))
        assertNull(Command.parse("force_stop_recording")); assertNull(Command.parse("format_storage")); assertNull(Command.parse("delete_file"))
    }
}

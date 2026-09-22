package com.wozway.media

import io.livekit.android.room.track.LocalAudioTrackOptions
import org.junit.Assert.*
import org.junit.Test

class StudyMicrophoneTest {
    @Test fun captureRequestsNoEchoCancellationOrNoiseSuppression() {
        // The publisher uses this same policy for both capture defaults and hardware effects.
        assertFalse(StudyMicrophone.options.echoCancellation)
        assertFalse(StudyMicrophone.options.noiseSuppression)
    }

    @Test fun unrelatedGainAndFilterDefaultsArePreserved() {
        val defaults = LocalAudioTrackOptions()
        assertEquals(defaults.autoGainControl, StudyMicrophone.options.autoGainControl)
        assertEquals(defaults.highPassFilter, StudyMicrophone.options.highPassFilter)
        assertEquals(defaults.typingNoiseDetection, StudyMicrophone.options.typingNoiseDetection)
    }
}

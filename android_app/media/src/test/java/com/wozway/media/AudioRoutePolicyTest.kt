package com.wozway.media

import org.junit.Assert.*
import org.junit.Test

class AudioRoutePolicyTest {
    @Test fun usbAndWiredAreNeverSdCompatibleAudioOptions() {
        for (preference in listOf("auto", "phone", "bluetooth")) {
            assertFalse(AudioRoutePolicy.accepts(preference, "wired"))
            assertFalse(AudioRoutePolicy.accepts(preference, "usb"))
            assertFalse(AudioRoutePolicy.accepts(preference, "unknown"))
        }
    }
    @Test fun explicitRoutesDoNotSilentlyFallBack() {
        assertTrue(AudioRoutePolicy.accepts("auto", "phone"))
        assertTrue(AudioRoutePolicy.accepts("auto", "bluetooth"))
        assertTrue(AudioRoutePolicy.accepts("phone", "phone"))
        assertFalse(AudioRoutePolicy.accepts("phone", "bluetooth"))
        assertTrue(AudioRoutePolicy.accepts("bluetooth", "bluetooth"))
        assertFalse(AudioRoutePolicy.accepts("bluetooth", "phone"))
        assertFalse(AudioRoutePolicy.accepts("bogus", "phone"))
        // Null is only transitional. Publisher separately requires a non-null route at startup
        // and fails a lost route during publication; route selection alone is not audibility.
        assertTrue(AudioRoutePolicy.accepts("auto", null))
    }
}

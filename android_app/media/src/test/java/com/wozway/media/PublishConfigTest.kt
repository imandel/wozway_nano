package com.wozway.media

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class PublishConfigTest {
    @Test fun defaultFitsTheEncoderLevelWeDeclare() { assertEquals(1920, PublishConfig().maxWidth) }
    @Test fun acceptsTheCameraFullPreviewWithinLevel51() { assertEquals(2656, PublishConfig(maxWidth = 2656, maxHeight = 1328).maxWidth) }
    @Test(expected = IllegalArgumentException::class) fun rejectsBeyondLevel51() { PublishConfig(maxWidth = 7680, maxHeight = 3840) }
    @Test(expected = IllegalArgumentException::class) fun rejectsOddDimensions() { PublishConfig(maxWidth = 1279) }
    @Test(expected = IllegalArgumentException::class) fun rejectsExcessiveFps() { PublishConfig(maxFps = 60) }
}

class DegradationPolicyTest {
    /**
     * On LTE the rig reported 0.7 fps with 454ms jitter and no packet loss: bandwidth pressure was
     * being paid for entirely in frames. Motion continuity is what a wizard steers by.
     */
    @Test fun bandwidthPressureCostsPixelsRatherThanFramesByDefault() {
        assertFalse(PublishConfig().preferResolution)
        assertEquals(30, PublishConfig().maxFps)
        // The ceiling exists because an encoder needs a maximum, not because we know the uplink:
        // it sits above anything 1280x640@30 can use, so congestion control is the real limit.
        assertTrue(PublishConfig().maxBitrateBps >= 8_000_000)
        assertTrue(PublishConfig().maxBitrateBps <= 14_000_000)
        // Still an explicit choice, for a rig that is stationary and well connected.
        assertTrue(PublishConfig(preferResolution = true).preferResolution)
    }
}

class FrameSizeTest {
    /**
     * The camera offers packed dual-fisheye up to 7680x3840; we were sending 1280x640 because our
     * own level check refused anything larger, and then blaming the projection for softness.
     */
    @Test fun theDefaultCarriesMoreThanTheOldLevelCeilingAllowed() {
        assertEquals(1920, PublishConfig().maxWidth)
        assertEquals(960, PublishConfig().maxHeight)
        // 1920x960 fits level 4.2 at 7200 macroblocks; the old 3600 ceiling rejected it outright.
        assertEquals(1472, PublishConfig(maxWidth = 1472, maxHeight = 736).maxWidth)
        // The bound is now H.264 level 5.1 (the stream negotiates High 5.2; the Exynos encoder takes 8K): the camera's
        // full 2656x1328 preview fits, as an opt-in; frames beyond level 5.1 are still refused, not left to fail on the device.
        assertEquals(2656, PublishConfig(maxWidth = 2656, maxHeight = 1328).maxWidth)
        assertThrows(IllegalArgumentException::class.java) { PublishConfig(maxWidth = 7680, maxHeight = 3840) }
        // Odd or tiny sizes stay rejected, because an encoder cannot take them.
        assertThrows(IllegalArgumentException::class.java) { PublishConfig(maxWidth = 1921, maxHeight = 960) }
    }
}

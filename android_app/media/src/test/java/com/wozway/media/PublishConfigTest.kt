package com.wozway.media

import org.junit.Assert.assertEquals
import org.junit.Test

class PublishConfigTest {
    @Test fun defaultFitsBaseline31() { assertEquals(1280, PublishConfig().maxWidth) }
    @Test(expected = IllegalArgumentException::class) fun rejectsFullCameraResolution() { PublishConfig(maxWidth = 2656, maxHeight = 1328) }
    @Test(expected = IllegalArgumentException::class) fun rejectsOddDimensions() { PublishConfig(maxWidth = 1279) }
    @Test(expected = IllegalArgumentException::class) fun rejectsExcessiveFps() { PublishConfig(maxFps = 60) }
}

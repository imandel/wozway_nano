package com.wozway.media

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class PublishOverridesTest {
    private val base = PublishConfig()

    @Test fun defaultsStartTheEstimateNearTheTargetAndKeepTheUsualSize() {
        assertEquals(5_000_000, base.startBitrateBps)
        assertEquals(1920 to 960, base.maxWidth to base.maxHeight)
        assertEquals(12_000_000, base.maxBitrateBps)
    }

    @Test fun noFileOrEmptyFileChangesNothing() {
        assertEquals(base, PublishOverrides.apply(base, null))
        assertEquals(base, PublishOverrides.apply(base, "  \n"))
    }

    @Test fun wordsOverrideStartSizeAndCap() {
        assertEquals(null, PublishOverrides.apply(base, "start=off").startBitrateBps)
        assertEquals(8_000_000, PublishOverrides.apply(base, "start=8").startBitrateBps)
        val full = PublishOverrides.apply(base, "size=2656x1328 max=18\nstart=6")
        assertEquals(Triple(2656, 1328, 18_000_000), Triple(full.maxWidth, full.maxHeight, full.maxBitrateBps))
        assertEquals(6_000_000, full.startBitrateBps)
    }

    @Test fun invalidOrUnknownWordsAreIgnoredNotFatal() {
        // Start above the cap, a size beyond level 5.1, garbage, unknown keys: each keeps the previous value.
        assertEquals(base, PublishOverrides.apply(base, "start=50 size=8000x4000 max=abc size=12 colour=blue"))
        assertEquals(base.startBitrateBps, PublishOverrides.apply(base, "start=").startBitrateBps)
    }

    @Test fun theCameraFullPreviewFitsLevel51ButBeyondIsRefused() {
        PublishConfig(maxWidth = 2656, maxHeight = 1328, maxBitrateBps = 20_000_000)
        assertThrows(IllegalArgumentException::class.java) { PublishConfig(maxWidth = 7680, maxHeight = 3840) }
        assertThrows(IllegalArgumentException::class.java) { PublishConfig(maxBitrateBps = 30_000_000) }
        assertThrows(IllegalArgumentException::class.java) { PublishConfig(startBitrateBps = 20_000_000) }
    }
}

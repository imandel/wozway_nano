package com.wozway.app

import com.wozway.media.PublishConfig
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class LiveResolutionCommandTest {
    private fun json(vararg pairs: Pair<String, Any>) = JSONObject().apply { pairs.forEach { (k, v) -> put(k, v) } }

    @Test fun theConsoleCanChooseStandardOrFull() {
        assertEquals(Command.SetLiveResolution(true), Command.parse(json("type" to "command", "action" to "set_live_resolution", "resolution" to "full")))
        assertEquals(Command.SetLiveResolution(false), Command.parse(json("type" to "command", "action" to "set_live_resolution", "resolution" to "standard")))
    }

    @Test fun anythingElseIsRefused() {
        assertNull(Command.parse(json("type" to "command", "action" to "set_live_resolution", "resolution" to "8k")))
        assertNull(Command.parse(json("type" to "command", "action" to "set_live_resolution")))
        assertNull(Command.parse(json("type" to "command", "action" to "set_live_resolution", "resolution" to "full", "profile" to "5.7k30")))
    }

    @Test fun theLocalScreenPathCarriesTheChoiceToo() {
        assertEquals(Command.SetLiveResolution(true), Command.parse("set_live_resolution", profile = "full"))
        assertNull(Command.parse("set_live_resolution", profile = "huge"))
    }

    @Test fun fullRaisesTheCapToTheCameraPreviewWithMoreBitrateAndStandardIsTheDefault() {
        assertEquals(Triple(2656, 1328, 18_000_000), PublishConfig.forLiveResolution(true).let { Triple(it.maxWidth, it.maxHeight, it.maxBitrateBps) })
        assertEquals(PublishConfig(), PublishConfig.forLiveResolution(false))
    }
}

package com.wozway.app

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class SpeechTest {
    /** Engine stand-in. Initialization is completed explicitly, as Android reports it asynchronously. */
    private class FakeEngine(val onReady: (Boolean) -> Unit, val onProgress: (String, String) -> Unit) : SpeechEngine {
        var alive = true
        var shutDown = false
        val spoken = mutableListOf<Pair<String, String>>()
        override fun speak(text: String, id: String): Boolean { if (alive) spoken += text to id; return alive }
        override fun shutdown() { shutDown = true }
        fun finish(event: String = "done") { val id = spoken.last().second; onProgress("started", id); onProgress(event, id) }
    }

    private class Rig(var clock: Long = 1_000L) {
        val engines = mutableListOf<FakeEngine>()
        val events = mutableListOf<String>()
        var recoveries = 0
        val speech = Speech({ m: JSONObject -> events += "${m.getString("event")}:${m.getString("text")}" },
            SpeechEngineFactory { ready, progress -> FakeEngine(ready, progress).also { engines += it } },
            { clock }, { recoveries++ })
        val engine get() = engines.last()
    }

    @Test fun normalPhrasesSpeakWithoutReconnecting() {
        val rig = Rig(); rig.engine.onReady(true)
        rig.speech.speak("turn left"); rig.engine.finish()
        rig.speech.speak("turn right"); rig.engine.finish()
        assertEquals(listOf("started:turn left", "done:turn left", "started:turn right", "done:turn right"), rig.events)
        assertEquals(1, rig.engines.size); assertEquals(0, rig.recoveries)
    }

    @Test fun engineReplacedMidPhraseRecoversAndReportsTheLostPhrase() {
        // 2026-10-14: a Play update killed the engine mid-phrase; every later phrase failed until restart.
        val rig = Rig(); rig.engine.onReady(true)
        rig.speech.speak("continue straight onto the bridge")
        val old = rig.engine; old.onProgress("started", old.spoken.last().second)
        old.alive = false                        // engine process replaced; no done/error ever arrives
        rig.speech.speak("there is more traffic than expected")
        assertTrue(old.shutDown); assertEquals(2, rig.engines.size); assertEquals(1, rig.recoveries)
        assertEquals(listOf("started:continue straight onto the bridge", "error:continue straight onto the bridge"), rig.events)
        rig.engine.onReady(true)                 // the retried phrase waits for the new engine, then speaks
        rig.engine.finish()
        assertEquals(listOf("there is more traffic than expected"), rig.engine.spoken.map { it.first })
        assertEquals("done:there is more traffic than expected", rig.events.last())
        rig.speech.speak("can you hear me"); rig.engine.finish()
        assertEquals("done:can you hear me", rig.events.last()); assertEquals(2, rig.engines.size)
    }

    @Test fun lateCallbacksFromTheReplacedEngineAreIgnored() {
        val rig = Rig(); rig.engine.onReady(true)
        rig.speech.speak("first"); val old = rig.engine; val firstId = old.spoken.last().second; old.alive = false
        rig.speech.speak("second")
        old.onProgress("done", firstId); old.onReady(true)   // stale: must not undo the loss report
        rig.engine.onReady(true); rig.engine.finish()
        assertEquals(listOf("error:first", "started:second", "done:second"), rig.events)
        assertEquals(listOf("second"), rig.engine.spoken.map { it.first })
    }

    @Test fun phraseThatStillCannotBeSpokenFailsOnceWithoutLooping() {
        val rig = Rig(); rig.engine.onReady(true); rig.engine.alive = false
        rig.speech.speak("hello")
        rig.engine.alive = false; rig.engine.onReady(true)   // replacement accepts init but refuses speech
        assertEquals(listOf("error:hello"), rig.events); assertEquals(2, rig.engines.size)
        rig.speech.speak("again")                            // a later phrase gets its own fresh attempt
        assertEquals(3, rig.engines.size)
        rig.engine.onReady(true); rig.engine.finish()
        assertEquals("done:again", rig.events.last())
    }

    @Test fun failedInitializationReportsErrorsAndALaterPhraseRetries() {
        val rig = Rig()
        rig.speech.speak("early")                            // waits instead of failing instantly
        assertEquals(emptyList<String>(), rig.events)
        rig.engine.onReady(false)
        assertEquals(listOf("error:early"), rig.events)
        rig.speech.speak("later"); assertEquals(2, rig.engines.size)
        rig.engine.onReady(true); rig.engine.finish()
        assertEquals("done:later", rig.events.last())
    }

    @Test fun phrasesSentDuringInitializationAreSpokenOnceReady() {
        val rig = Rig()
        rig.speech.speak("one"); rig.speech.speak("two")
        rig.engine.onReady(true)
        assertEquals(listOf("one", "two"), rig.engine.spoken.map { it.first })
        assertEquals(1, rig.engines.size)
    }

    @Test fun initializationThatNeverAnswersIsAbandoned() {
        val rig = Rig()
        rig.speech.speak("stuck")
        rig.clock += Speech.INIT_TIMEOUT_MS + 1
        rig.speech.speak("next")
        assertEquals(listOf("error:stuck"), rig.events); assertEquals(2, rig.engines.size)
        rig.engine.onReady(true); rig.engine.finish()
        assertEquals("done:next", rig.events.last())
    }

    @Test fun interruptedPhraseIsNotLaterReportedAsLost() {
        val rig = Rig(); rig.engine.onReady(true)
        rig.speech.speak("long phrase"); val first = rig.engine.spoken.last().second
        rig.engine.onProgress("started", first)
        rig.speech.speak("urgent"); rig.engine.onProgress("stopped", first)   // QUEUE_FLUSH replaced it
        rig.engine.alive = false
        rig.speech.speak("after engine loss")
        assertEquals(listOf("started:long phrase"), rig.events.filter { "long phrase" in it })
        assertTrue("error:urgent" in rig.events)                                // never finished: really lost
    }

    @Test fun shutdownReleasesTheEngineAndIgnoresLateCallbacks() {
        val rig = Rig(); rig.engine.onReady(true)
        rig.speech.speak("bye"); val engine = rig.engine
        rig.speech.shutdown()
        engine.finish()
        assertTrue(engine.shutDown); assertEquals(emptyList<String>(), rig.events)
    }
}

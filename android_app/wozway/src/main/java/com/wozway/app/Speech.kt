package com.wozway.app

import android.content.Context
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.util.Log
import org.json.JSONObject
import java.util.Locale

/** The part of Android's TTS that [Speech] needs, so engine loss and recovery are testable. */
interface SpeechEngine {
    /** Starts speaking, replacing anything in progress. False when the engine refused it. */
    fun speak(text: String, id: String): Boolean
    fun shutdown()
}

/** Creates an engine. [onReady] reports initialization; [onProgress] reports started/done/error/stopped. */
fun interface SpeechEngineFactory {
    fun create(onReady: (Boolean) -> Unit, onProgress: (event: String, id: String) -> Unit): SpeechEngine
}

/**
 * Text-to-speech for wizard prompts. Emits the existing `speech_event` messages
 * (`started`/`done`/`error`). Respects the operator's volume; never overrides an explicit mute.
 *
 * Android does not reconnect a [TextToSpeech] whose engine went away. A Play update of the speech
 * engine did exactly that mid-session: the phrase being spoken never finished and every later phrase
 * failed until the service restarted. A refused phrase therefore replaces the engine and is retried
 * once; phrases sent while an engine initializes wait for it. A phrase lost with the old engine, or
 * one that still cannot be spoken, is reported as an error rather than left silent.
 */
class Speech internal constructor(
    private val send: (JSONObject) -> Unit,
    private val factory: SpeechEngineFactory,
    private val now: () -> Long = System::currentTimeMillis,
    private val onRecover: () -> Unit = {},
) {
    constructor(context: Context, send: (JSONObject) -> Unit) : this(send, AndroidSpeechEngine.factory(context),
        onRecover = { Log.w(TAG, "TTS engine refused a phrase; reconnecting") })

    private val lock = Any()
    private var engine: SpeechEngine? = null
    private var generation = 0
    private var ready: Boolean? = null            // null while the current engine initializes
    private var initStartedAt = 0L
    private var nextId = 0L
    private val texts = HashMap<String, String>()  // phrases handed to the current engine
    private val waiting = ArrayList<String>()       // phrases waiting for initialization
    private val retried = HashSet<String>()

    init { synchronized(lock) { startEngine() } }

    fun speak(text: String) {
        val errors = ArrayList<String>()
        synchronized(lock) {
            val id = "wizard_${now()}_${nextId++}"
            texts[id] = text
            if (ready == null && now() - initStartedAt > INIT_TIMEOUT_MS) {
                // An engine that never finishes initializing is as gone as one that disconnected.
                waiting.forEach { failed(it, errors) }; waiting.clear()
                ready = false
            }
            when (ready) {
                null -> waiting += id
                true -> if (!speakNow(id, text)) recover(id, errors)
                false -> recover(id, errors)
            }
        }
        errors.forEach(::report)
    }

    fun shutdown() {
        synchronized(lock) {
            generation++
            runCatching { engine?.shutdown() }
            engine = null; ready = false
            texts.clear(); waiting.clear(); retried.clear()
        }
    }

    /** Must hold [lock]. */
    private fun startEngine() {
        val current = ++generation
        ready = null; initStartedAt = now()
        engine = factory.create({ ok -> initialized(current, ok) }, { event, id -> progress(current, event, id) })
    }

    /** Must hold [lock]. The phrase gets one more attempt; any other phrase in flight was lost. */
    private fun recover(id: String, errors: MutableList<String>) {
        if (!retried.add(id)) { failed(id, errors); return }
        onRecover()
        texts.keys.filter { it != id && it !in waiting }.forEach { failed(it, errors) }
        runCatching { engine?.shutdown() }
        waiting.retainAll { it == id }; if (id !in waiting) waiting += id
        startEngine()
    }

    private fun initialized(current: Int, ok: Boolean) {
        val errors = ArrayList<String>()
        synchronized(lock) {
            if (current != generation) return
            ready = ok
            val queued = waiting.toList(); waiting.clear()
            for (id in queued) {
                val text = texts[id] ?: continue
                if (!ok || !speakNow(id, text)) failed(id, errors)
            }
        }
        errors.forEach(::report)
    }

    private fun progress(current: Int, event: String, id: String) {
        val text = synchronized(lock) {
            if (current != generation) return
            when (event) {
                "started" -> texts[id]
                "stopped" -> { texts.remove(id); retried.remove(id); null } // replaced by a newer phrase
                else -> texts.remove(id).also { retried.remove(id) }
            }
        } ?: return
        if (event == "started" || event == "done" || event == "error") emit(event, text)
    }

    /** Must hold [lock]. */
    private fun speakNow(id: String, text: String) = runCatching { engine?.speak(text, id) == true }.getOrDefault(false)

    /** Must hold [lock]. */
    private fun failed(id: String, errors: MutableList<String>) {
        retried.remove(id)
        texts.remove(id)?.let(errors::add)
    }

    private fun report(text: String) = emit("error", text)

    private fun emit(event: String, text: String) {
        send(JSONObject().put("type", "speech_event").put("event", event).put("text", text).put("timestamp", now()))
    }

    companion object {
        private const val TAG = "Speech"
        internal const val INIT_TIMEOUT_MS = 10_000L
    }
}

private class AndroidSpeechEngine(context: Context, onReady: (Boolean) -> Unit, onProgress: (String, String) -> Unit) : SpeechEngine {
    private lateinit var tts: TextToSpeech

    init {
        tts = TextToSpeech(context) { status ->
            val ok = status == TextToSpeech.SUCCESS && tts.setLanguage(Locale.getDefault()) >= TextToSpeech.LANG_AVAILABLE
            if (!ok) Log.e("Speech", "TTS unavailable (status=$status)")
            onReady(ok)
        }
        tts.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(id: String) = onProgress("started", id)
            override fun onDone(id: String) = onProgress("done", id)
            @Deprecated("Deprecated in API") override fun onError(id: String) = onProgress("error", id)
            override fun onError(id: String, errorCode: Int) = onProgress("error", id)
            override fun onStop(id: String, interrupted: Boolean) = onProgress("stopped", id)
        })
    }

    override fun speak(text: String, id: String) = tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, id) == TextToSpeech.SUCCESS

    override fun shutdown() { runCatching { tts.stop() }; tts.shutdown() }

    companion object {
        fun factory(context: Context) = SpeechEngineFactory { onReady, onProgress -> AndroidSpeechEngine(context, onReady, onProgress) }
    }
}

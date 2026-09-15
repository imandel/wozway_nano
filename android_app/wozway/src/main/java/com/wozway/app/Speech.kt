package com.wozway.app

import android.content.Context
import android.media.AudioManager
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.util.Log
import org.json.JSONObject
import java.util.Locale

/**
 * Text-to-speech for wizard prompts. Emits the existing `speech_event` messages
 * (`started`/`done`/`error`) and raises media volume to at least [volumeFloor] before speaking,
 * as the previous app did, so a muted phone does not silently swallow prompts.
 */
class Speech(private val context: Context, private val send: (JSONObject) -> Unit, private val volumeFloor: Float = 0.8f) {
    @Volatile private var ready = false
    private lateinit var tts: TextToSpeech

    init {
        tts = TextToSpeech(context) { status ->
            ready = status == TextToSpeech.SUCCESS && tts.setLanguage(Locale.getDefault()) >= TextToSpeech.LANG_AVAILABLE
            if (!ready) Log.e(TAG, "TTS unavailable (status=$status)")
        }
        tts.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(id: String) = event("started", id)
            override fun onDone(id: String) = event("done", id)
            @Deprecated("Deprecated in API") override fun onError(id: String) = event("error", id)
            override fun onError(id: String, errorCode: Int) = event("error", id)
        })
    }

    private val texts = HashMap<String, String>()

    private fun event(event: String, id: String) {
        val text = synchronized(texts) { if (event == "started") texts[id] else texts.remove(id) } ?: return
        send(JSONObject().put("type", "speech_event").put("event", event).put("text", text).put("timestamp", System.currentTimeMillis()))
    }

    fun speak(text: String) {
        if (!ready) {
            Log.e(TAG, "TTS not ready")
            send(JSONObject().put("type", "speech_event").put("event", "error").put("text", text).put("timestamp", System.currentTimeMillis()))
            return
        }
        raiseVolume()
        val id = "wizard_${System.nanoTime()}"
        synchronized(texts) { texts[id] = text }
        if (tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, id) != TextToSpeech.SUCCESS) event("error", id)
    }

    private fun raiseVolume() {
        try {
            val audio = context.getSystemService(AudioManager::class.java)
            val max = audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
            val floor = (max * volumeFloor).toInt().coerceIn(0, max)
            if (audio.getStreamVolume(AudioManager.STREAM_MUSIC) < floor) audio.setStreamVolume(AudioManager.STREAM_MUSIC, floor, 0)
        } catch (e: Exception) { Log.w(TAG, "volume: ${e.message}") }
    }

    fun shutdown() { tts.stop(); tts.shutdown() }

    companion object { private const val TAG = "Speech" }
}

package com.wozway.media

import io.livekit.android.room.track.LocalAudioTrackOptions

/**
 * Study monitoring must retain speech acoustically picked up from the phone/car speakers.
 * Use the same flags for WebRTC capture and the Java audio module's hardware effects: disabling
 * only one layer can leave the other cancelling TTS. This is not a synthetic playback loopback.
 * Keep gain control/high-pass defaults and communication routing; do not claim raw audio or
 * control over a Bluetooth device's own DSP. Operators should use headphones and push-to-talk.
 */
internal object StudyMicrophone {
    val options = LocalAudioTrackOptions(
        echoCancellation = false,
        noiseSuppression = false,
    )
}

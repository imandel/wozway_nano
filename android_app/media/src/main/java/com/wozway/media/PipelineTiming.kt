package com.wozway.media

import android.util.Log

/**
 * Latency instrumentation for the phone stage, logged every 10 s (tag CameraVideoCapturer):
 * hold = camera frame reaching the phone → frame handed to WebRTC; anchor = real arrival minus the
 * camera-anchored timestamp (negative: stamped in the future). Callers synchronize.
 */
internal class PipelineTiming(private val periodNs: Long = 10_000_000_000L, private val now: () -> Long = System::nanoTime) {
    private val holds = ArrayList<Double>(400); private val anchors = ArrayList<Double>(400)
    private var maxQueue = 0; private var since = now()
    fun anchor(ms: Double, queued: Int) { if (anchors.size < 2000) anchors += ms; maxQueue = maxOf(maxQueue, queued) }
    fun hold(ms: Double) { if (holds.size < 2000) holds += ms }
    /** [extra] is appended to the line; built only when a report is due. */
    fun report(tag: String, dropped: Long, extra: () -> String = { "" }) {
        val t = now(); if (t - since < periodNs) return
        Log.i(tag, "timing ${(t - since) / 1_000_000_000}s: frames=${holds.size} hold p50/p90/max=${summary(holds)} ms; " +
            "arrival-anchor p10/p50/p90=${summary(anchors, 10, 50, 90)} ms; maxQueue=$maxQueue dropped=$dropped" + extra())
        holds.clear(); anchors.clear(); maxQueue = 0; since = t
    }
    companion object {
        fun summary(v: List<Double>, vararg ps: Int = intArrayOf(50, 90, 100)): String {
            if (v.isEmpty()) return "-"
            val s = v.sorted()
            return ps.joinToString("/") { p -> "%.0f".format(s[((p / 100.0) * (s.size - 1)).toInt()]) }
        }
    }
}

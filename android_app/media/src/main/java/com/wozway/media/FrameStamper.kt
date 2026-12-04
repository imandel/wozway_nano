package com.wozway.media

import android.opengl.GLES20
import android.os.Handler
import livekit.org.webrtc.GlRectDrawer
import livekit.org.webrtc.GlTextureFrameBuffer
import livekit.org.webrtc.RendererCommon
import livekit.org.webrtc.TextureBufferImpl
import livekit.org.webrtc.VideoFrame
import livekit.org.webrtc.YuvConverter
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Draws each camera frame into a pooled RGBA texture at the publish size and paints the [FrameStamp] blocks into its
 * top-left corner (docs/frame-stamp.md). Runs on the SurfaceTextureHelper's GL thread (its EGL context is current).
 * A pool slot is reused only after WebRTC releases the frame that holds it; with none free the caller sends the frame
 * unstamped rather than waiting. One extra full-frame GPU pass per frame.
 */
internal class FrameStamper(private val handler: Handler) {
    private class Slot(val fbo: GlTextureFrameBuffer) { val busy = AtomicBoolean(false) }
    private val drawer = GlRectDrawer()
    private val yuv = YuvConverter()
    private val slots = ArrayList<Slot>(POOL)
    @Volatile var stamped = 0L; private set
    @Volatile var unstamped = 0L; private set

    /** A stamped copy of [frame] at [width] x [height], or null (caller sends the frame as before). GL thread only. */
    fun stamp(frame: VideoFrame, width: Int, height: Int, value: Long): VideoFrame? {
        val src = frame.buffer as? VideoFrame.TextureBuffer
        if (src == null || src.type != VideoFrame.TextureBuffer.Type.OES || height < 240) { unstamped++; return null }
        val slot = slots.firstOrNull { it.busy.compareAndSet(false, true) }
            ?: (if (slots.size < POOL) Slot(GlTextureFrameBuffer(GLES20.GL_RGBA)).also { it.busy.set(true); slots += it } else null)
            ?: run { unstamped++; return null }
        slot.fbo.setSize(width, height)
        GLES20.glBindFramebuffer(GLES20.GL_FRAMEBUFFER, slot.fbo.frameBufferId)
        // Upright in GL coordinates (row 0 at the bottom); the RGB buffer below carries the identity transform.
        drawer.drawOes(src.textureId, RendererCommon.convertMatrixFromAndroidGraphicsMatrix(src.transformMatrix), width, height, 0, 0, width, height)
        val b = FrameStamp.blockSize(height)
        val blocks = FrameStamp.blocks(value)
        GLES20.glEnable(GLES20.GL_SCISSOR_TEST)
        for (i in blocks.indices) {
            val col = i % FrameStamp.COLUMNS; val row = i / FrameStamp.COLUMNS
            // Image row r (from the top) is GL rows [height - (r + 1) b, height - r b).
            GLES20.glScissor(col * b, height - (row + 1) * b, b, b)
            val v = if (blocks[i]) 1f else 0f
            GLES20.glClearColor(v, v, v, 1f)
            GLES20.glClear(GLES20.GL_COLOR_BUFFER_BIT)
        }
        GLES20.glDisable(GLES20.GL_SCISSOR_TEST)
        GLES20.glBindFramebuffer(GLES20.GL_FRAMEBUFFER, 0)
        // The encoder reads the texture on its own thread and context: finish the draw before handing it over.
        GLES20.glFinish()
        stamped++
        val buffer = TextureBufferImpl(width, height, VideoFrame.TextureBuffer.Type.RGB, slot.fbo.textureId,
            android.graphics.Matrix(), handler, yuv) { slot.busy.set(false) }
        return VideoFrame(buffer, frame.rotation, frame.timestampNs)
    }

    /** GL thread only. Slots still held by WebRTC are released with the context. */
    fun release() {
        drawer.release(); yuv.release()
        slots.forEach { runCatching { it.fbo.release() } }; slots.clear()
    }

    private companion object { const val POOL = 4 }
}

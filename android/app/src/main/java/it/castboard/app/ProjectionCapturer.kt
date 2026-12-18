package it.castboard.app

import android.content.Context
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.projection.MediaProjection
import android.view.Surface
import org.webrtc.CapturerObserver
import org.webrtc.SurfaceTextureHelper
import org.webrtc.VideoCapturer
import org.webrtc.VideoFrame
import org.webrtc.VideoSink

/**
 * Cattura dello schermo con una MediaProjection già ottenuta.
 * Crea il VirtualDisplay una sola volta e lo ridimensiona alla rotazione (richiesto da Android 14+).
 */
class ProjectionCapturer(
    private val projection: MediaProjection,
    private val dpi: Int
) : VideoCapturer, VideoSink {

    private var helper: SurfaceTextureHelper? = null
    private var observer: CapturerObserver? = null
    private var display: VirtualDisplay? = null
    private var surface: Surface? = null
    private var started = false

    override fun initialize(helper: SurfaceTextureHelper?, context: Context?, observer: CapturerObserver?) {
        this.helper = helper
        this.observer = observer
    }

    override fun startCapture(width: Int, height: Int, framerate: Int) {
        val h = helper ?: return
        if (started) return
        started = true
        h.setTextureSize(width, height)
        val s = Surface(h.surfaceTexture)
        surface = s
        display = projection.createVirtualDisplay(
            "CastBoard", width, height, dpi,
            DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, s, null, null
        )
        observer?.onCapturerStarted(true)
        h.startListening(this)
    }

    override fun onFrame(frame: VideoFrame) {
        observer?.onFrameCaptured(frame)
    }

    override fun changeCaptureFormat(width: Int, height: Int, framerate: Int) {
        helper?.setTextureSize(width, height)
        display?.resize(width, height, dpi)
    }

    override fun stopCapture() {
        if (!started) return
        started = false
        helper?.stopListening()
        display?.release(); display = null
        surface?.release(); surface = null
        observer?.onCapturerStopped()
    }

    override fun dispose() { stopCapture() }

    override fun isScreencast(): Boolean = true
}

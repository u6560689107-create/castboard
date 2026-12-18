package it.castboard.app

import android.content.Context
import android.hardware.display.DisplayManager
import android.util.DisplayMetrics
import android.view.Display
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription

/** Dimensioni reali dello schermo (in pixel, orientamento attuale). Funziona anche da un Service. */
fun Context.realScreenSize(): Pair<Int, Int> {
    val d = getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY)
    val dm = DisplayMetrics()
    @Suppress("DEPRECATION")
    d.getRealMetrics(dm)
    return dm.widthPixels to dm.heightPixels
}

open class SdpAdapter : SdpObserver {
    override fun onCreateSuccess(sdp: SessionDescription?) {}
    override fun onSetSuccess() {}
    override fun onCreateFailure(error: String?) {}
    override fun onSetFailure(error: String?) {}
}

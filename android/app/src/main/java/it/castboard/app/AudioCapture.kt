package it.castboard.app

import android.annotation.SuppressLint
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioPlaybackCaptureConfiguration
import android.media.AudioRecord
import android.media.projection.MediaProjection
import androidx.annotation.RequiresApi

/**
 * Audio di sistema del telefono (musica, video, giochi) tramite AudioPlaybackCapture, Android 10+.
 * Produce blocchi PCM 16 bit stereo 48 kHz da 10 ms. Continua anche a schermo spento.
 */
@RequiresApi(29)
class AudioCapture(
    private val projection: MediaProjection,
    private val onChunk: (ByteArray) -> Unit
) {
    @Volatile private var running = false
    private var thread: Thread? = null
    private var rec: AudioRecord? = null

    @SuppressLint("MissingPermission")
    fun start(): Boolean {
        val cfg = AudioPlaybackCaptureConfiguration.Builder(projection)
            .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
            .addMatchingUsage(AudioAttributes.USAGE_GAME)
            .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN)
            .build()
        val fmt = AudioFormat.Builder()
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setSampleRate(RATE)
            .setChannelMask(AudioFormat.CHANNEL_IN_STEREO)
            .build()
        val min = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_STEREO, AudioFormat.ENCODING_PCM_16BIT)
        val r = try {
            AudioRecord.Builder()
                .setAudioFormat(fmt)
                .setBufferSizeInBytes(maxOf(min, CHUNK * 8))
                .setAudioPlaybackCaptureConfig(cfg)
                .build()
        } catch (e: Exception) { return false }
        if (r.state != AudioRecord.STATE_INITIALIZED) { r.release(); return false }
        rec = r
        running = true
        r.startRecording()
        thread = Thread({
            val buf = ByteArray(CHUNK)
            while (running) {
                var off = 0
                while (off < CHUNK && running) {
                    val n = r.read(buf, off, CHUNK - off)
                    if (n <= 0) break
                    off += n
                }
                if (off == CHUNK) onChunk(buf.copyOf())
                else if (off <= 0) try { Thread.sleep(5) } catch (_: InterruptedException) {}
            }
        }, "CastBoardAudio").apply { priority = Thread.MAX_PRIORITY; start() }
        return true
    }

    fun stop() {
        running = false
        try { thread?.join(300) } catch (_: InterruptedException) {}
        thread = null
        try { rec?.stop() } catch (_: Exception) {}
        rec?.release()
        rec = null
    }

    companion object {
        const val RATE = 48000
        const val CHANNELS = 2
        const val CHUNK = RATE / 100 * CHANNELS * 2   // 10 ms = 1920 byte
    }
}

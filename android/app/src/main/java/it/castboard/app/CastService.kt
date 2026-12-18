package it.castboard.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.content.res.Configuration
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.core.content.IntentCompat
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import org.webrtc.DataChannel
import org.webrtc.DefaultVideoDecoderFactory
import org.webrtc.DefaultVideoEncoderFactory
import org.webrtc.EglBase
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RtpParameters
import org.webrtc.RtpSender
import org.webrtc.SessionDescription
import org.webrtc.SurfaceTextureHelper
import org.webrtc.VideoSource
import org.webrtc.VideoTrack
import java.nio.ByteBuffer
import java.security.SecureRandom
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager
import kotlin.math.max
import kotlin.math.roundToInt

/**
 * Servizio in primo piano: cattura schermo (+ audio di sistema), lo invia alla LIM via WebRTC,
 * riceve i tocchi dalla LIM e mantiene attivi schermo, CPU e Wi-Fi.
 * Se la rete cade si riconnette da solo; la LIM nel frattempo mantiene l'ultima immagine.
 */
class CastService : Service() {

    companion object {
        const val ACTION_START = "it.castboard.app.START"
        const val ACTION_STOP = "it.castboard.app.STOP"
        @Volatile var status: String = "Pronto"
        @Volatile var running = false
        private const val CHANNEL = "cast"
        private const val NOTIF_ID = 7
        private const val MAX_SIDE = 1920
    }

    private val main = Handler(Looper.getMainLooper())

    private var projection: MediaProjection? = null
    private var egl: EglBase? = null
    private var factory: PeerConnectionFactory? = null
    private var source: VideoSource? = null
    private var helper: SurfaceTextureHelper? = null
    private var capturer: ProjectionCapturer? = null
    private var track: VideoTrack? = null
    private var pc: PeerConnection? = null
    private var rtpSender: RtpSender? = null
    @Volatile private var dc: DataChannel? = null
    private var session = 0L
    private val candQ = mutableListOf<IceCandidate>()
    private var audio: AudioCapture? = null

    private var http: OkHttpClient? = null
    private var ws: WebSocket? = null
    private var server = ""
    private var pin = ""
    private var name = ""
    private var senderId: String? = null
    private var ice: List<PeerConnection.IceServer> = emptyList()
    private var lastInputCap: Boolean? = null

    private var screenLock: PowerManager.WakeLock? = null
    private var cpuLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null

    private var capW = 0
    private var capH = 0
    private var stopped = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent == null) return START_NOT_STICKY
        if (intent.action == ACTION_STOP) { shutdown(); return START_NOT_STICKY }
        if (intent.action != ACTION_START || running) return START_NOT_STICKY

        val code = intent.getIntExtra("code", 0)
        val data = IntentCompat.getParcelableExtra(intent, "data", Intent::class.java)
        server = intent.getStringExtra("server") ?: ""
        pin = intent.getStringExtra("pin") ?: ""
        name = intent.getStringExtra("name") ?: Build.MODEL
        val wantAudio = intent.getBooleanExtra("audio", true) && Build.VERSION.SDK_INT >= 29 && hasMic()
        val keepScreen = intent.getBooleanExtra("awake", true)
        senderId = getSharedPreferences("cb", MODE_PRIVATE).getString("id_$server", null)

        // Android 14: il servizio deve essere in primo piano PRIMA di ottenere la MediaProjection
        goForeground(wantAudio)
        if (data == null) { shutdown(); return START_NOT_STICKY }
        val mp = try {
            getSystemService(MediaProjectionManager::class.java).getMediaProjection(code, data)
        } catch (e: Exception) { null }
        if (mp == null) { setStatus("Permesso di cattura non valido"); shutdown(); return START_NOT_STICKY }
        projection = mp
        mp.registerCallback(object : MediaProjection.Callback() {
            override fun onStop() { main.post { if (running) { shutdown(); setStatus("Condivisione terminata dal sistema") } } }
        }, main)

        running = true; stopped = false
        acquireLocks(keepScreen)
        startVideo(mp)
        if (wantAudio && Build.VERSION.SDK_INT >= 29) {
            val a = AudioCapture(mp) { pcm -> sendPcm(pcm) }
            if (a.start()) audio = a
        }
        main.post(inputCapTicker)
        connect()
        return START_NOT_STICKY
    }

    private fun hasMic() =
        ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

    private fun setStatus(s: String) { status = s }

    // ---------------------------------------------------------------- foreground
    private fun goForeground(mic: Boolean) {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "Condivisione schermo", NotificationManager.IMPORTANCE_LOW))
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val stop = PendingIntent.getService(this, 1, Intent(this, CastService::class.java).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE)
        val n: Notification = NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_notif)
            .setContentTitle("CastBoard")
            .setContentText("Stai condividendo lo schermo sulla LIM")
            .setOngoing(true)
            .setContentIntent(open)
            .addAction(0, "Interrompi", stop)
            .build()
        var type = 0
        if (Build.VERSION.SDK_INT >= 29) type = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
        if (mic && Build.VERSION.SDK_INT >= 30) type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
        ServiceCompat.startForeground(this, NOTIF_ID, n, type)
    }

    // ---------------------------------------------------------------- standby
    @Suppress("DEPRECATION")
    @SuppressLint("WakelockTimeout")
    private fun acquireLocks(keepScreen: Boolean) {
        val pm = getSystemService(PowerManager::class.java)
        if (keepScreen) {
            // Schermo acceso ma al minimo: la cattura non si ferma e la batteria dura di più
            screenLock = pm.newWakeLock(PowerManager.SCREEN_DIM_WAKE_LOCK or PowerManager.ON_AFTER_RELEASE, "castboard:screen")
                .apply { acquire() }
        }
        // CPU e Wi-Fi attivi anche a schermo spento: l'audio continua e la connessione non cade
        cpuLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "castboard:cpu").apply { acquire() }
        val wm = applicationContext.getSystemService(WifiManager::class.java)
        val mode = if (Build.VERSION.SDK_INT >= 29) WifiManager.WIFI_MODE_FULL_LOW_LATENCY else WifiManager.WIFI_MODE_FULL_HIGH_PERF
        wifiLock = wm.createWifiLock(mode, "castboard:wifi").apply { setReferenceCounted(false); acquire() }
    }

    private fun releaseLocks() {
        try { screenLock?.takeIf { it.isHeld }?.release() } catch (_: Exception) {}
        try { cpuLock?.takeIf { it.isHeld }?.release() } catch (_: Exception) {}
        try { wifiLock?.takeIf { it.isHeld }?.release() } catch (_: Exception) {}
        screenLock = null; cpuLock = null; wifiLock = null
    }

    // ---------------------------------------------------------------- video
    private fun captureSize(): Pair<Int, Int> {
        val (w, h) = realScreenSize()
        val s = minOf(1.0, MAX_SIDE.toDouble() / max(w, h))
        fun even(v: Double) = (v.roundToInt() / 2) * 2
        return even(w * s) to even(h * s)
    }

    private fun startVideo(mp: MediaProjection) {
        PeerConnectionFactory.initialize(
            PeerConnectionFactory.InitializationOptions.builder(applicationContext).createInitializationOptions()
        )
        val e = EglBase.create()
        egl = e
        val f = PeerConnectionFactory.builder()
            .setVideoEncoderFactory(DefaultVideoEncoderFactory(e.eglBaseContext, true, true))
            .setVideoDecoderFactory(DefaultVideoDecoderFactory(e.eglBaseContext))
            .createPeerConnectionFactory()
        factory = f
        val src = f.createVideoSource(true)
        source = src
        val h = SurfaceTextureHelper.create("CastBoardCapture", e.eglBaseContext)
        helper = h
        val (w, hh) = captureSize()
        capW = w; capH = hh
        val c = ProjectionCapturer(mp, resources.displayMetrics.densityDpi)
        c.initialize(h, applicationContext, src.capturerObserver)
        c.startCapture(w, hh, 30)
        capturer = c
        track = f.createVideoTrack("screen", src)
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        if (!running) return
        // rotazione: aggiorna il formato di cattura
        main.postDelayed({
            if (!running) return@postDelayed
            val (w, h) = captureSize()
            if (w != capW || h != capH) {
                capW = w; capH = h
                capturer?.changeCaptureFormat(w, h, 30)
                sendMeta()
            }
        }, 300)
    }

    // ---------------------------------------------------------------- audio
    private fun sendPcm(pcm: ByteArray) {
        val d = dc ?: return
        try {
            if (d.state() != DataChannel.State.OPEN) return
            if (d.bufferedAmount() > 96_000) return      // rete lenta: meglio saltare 10 ms che accumulare ritardo
            d.send(DataChannel.Buffer(ByteBuffer.wrap(pcm), true))
        } catch (_: Exception) {}
    }

    // ---------------------------------------------------------------- segnalazione
    @SuppressLint("CustomX509TrustManager", "TrustAllX509TrustManager")
    private fun client(): OkHttpClient {
        // La LIM usa un certificato autofirmato in rete locale
        val tm = object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) {}
            override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {}
            override fun getAcceptedIssuers(): Array<X509Certificate> = arrayOf()
        }
        val ssl = SSLContext.getInstance("TLS").apply { init(null, arrayOf<TrustManager>(tm), SecureRandom()) }
        return OkHttpClient.Builder()
            .sslSocketFactory(ssl.socketFactory, tm)
            .hostnameVerifier { _, _ -> true }
            .pingInterval(15, TimeUnit.SECONDS)
            .connectTimeout(8, TimeUnit.SECONDS)
            .build()
    }

    private fun connect() {
        if (!running) return
        val c = http ?: client().also { http = it }
        setStatus("Connessione alla LIM…")
        val req = Request.Builder().url("wss://$server/ws").build()
        ws = c.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                val hello = JSONObject().put("type", "hello").put("role", "sender")
                    .put("pin", pin).put("name", name).put("id", senderId ?: JSONObject.NULL)
                webSocket.send(hello.toString())
            }
            override fun onMessage(webSocket: WebSocket, text: String) {
                main.post { if (webSocket === ws) try { onMsg(JSONObject(text)) } catch (_: Exception) {} }
            }
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                main.post { if (webSocket === ws) retry() }
            }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                main.post { if (webSocket === ws) retry() }
            }
        })
    }

    private fun retry() {
        ws = null
        if (!running) return
        setStatus("Rete interrotta – riconnessione automatica…")
        main.postDelayed({ if (running && ws == null) connect() }, 1500)
    }

    private fun wsSend(o: JSONObject) { ws?.send(o.toString()) }

    private fun onMsg(m: JSONObject) {
        when (m.optString("type")) {
            "welcome" -> {
                senderId = m.optString("id")
                getSharedPreferences("cb", MODE_PRIVATE).edit().putString("id_$server", senderId).apply()
                ice = parseIce(m.optJSONArray("iceServers"))
                lastInputCap = null; sendInputCap()
                if (m.optBoolean("receiverOnline")) offer() else setStatus("In attesa che la LIM sia pronta…")
            }
            "receiver-ready" -> offer()
            "receiver-gone" -> setStatus("La LIM non è connessa – in attesa…")
            "signal" -> m.optJSONObject("data")?.let { onSignal(it) }
            "input" -> m.optJSONObject("ev")?.let { TouchService.instance?.handle(it) }
            "kicked" -> { shutdown(); setStatus("La LIM ha chiuso la condivisione") }
            "error" -> {
                val msg = when (m.optString("code")) {
                    "bad-pin" -> "PIN errato: controlla quello mostrato sulla LIM"
                    "full" -> "La LIM mostra già il numero massimo di dispositivi"
                    else -> "Errore: " + m.optString("code")
                }
                shutdown(); setStatus(msg)
            }
        }
    }

    private fun parseIce(arr: JSONArray?): List<PeerConnection.IceServer> {
        val out = mutableListOf<PeerConnection.IceServer>()
        if (arr == null) return out
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val urls = mutableListOf<String>()
            when (val u = o.opt("urls")) {
                is String -> urls += u
                is JSONArray -> for (j in 0 until u.length()) urls += u.optString(j)
            }
            if (urls.isEmpty()) continue
            val b = PeerConnection.IceServer.builder(urls)
            if (o.has("username")) b.setUsername(o.optString("username"))
            if (o.has("credential")) b.setPassword(o.optString("credential"))
            out += b.createIceServer()
        }
        return out
    }

    private val inputCapTicker = object : Runnable {
        override fun run() {
            if (!running) return
            sendInputCap()
            main.postDelayed(this, 2000)
        }
    }

    /** Dice alla LIM se questo telefono può ricevere i tocchi (servizio Accessibilità attivo). */
    private fun sendInputCap() {
        val on = TouchService.instance != null
        if (on == lastInputCap || ws == null) return
        lastInputCap = on
        wsSend(JSONObject().put("type", "input-cap").put("on", on))
    }

    // ---------------------------------------------------------------- WebRTC
    private fun offer() {
        val f = factory ?: return
        val t = track ?: return
        try { pc?.dispose() } catch (_: Exception) {}
        pc = null; dc = null; rtpSender = null
        session = System.currentTimeMillis()
        val my = session
        candQ.clear()

        val cfg = PeerConnection.RTCConfiguration(ice).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY
        }
        val p = f.createPeerConnection(cfg, object : PeerConnection.Observer {
            override fun onIceCandidate(c: IceCandidate?) {
                if (c == null) return
                main.post {
                    if (my != session) return@post
                    val cand = JSONObject().put("candidate", c.sdp).put("sdpMid", c.sdpMid).put("sdpMLineIndex", c.sdpMLineIndex)
                    wsSend(JSONObject().put("type", "signal").put("data", JSONObject().put("session", my).put("candidate", cand)))
                }
            }
            override fun onConnectionChange(newState: PeerConnection.PeerConnectionState?) {
                main.post { if (my == session && newState != null) onPcState(newState, my) }
            }
            override fun onSignalingChange(s: PeerConnection.SignalingState?) {}
            override fun onIceConnectionChange(s: PeerConnection.IceConnectionState?) {}
            override fun onIceConnectionReceivingChange(receiving: Boolean) {}
            override fun onIceGatheringChange(s: PeerConnection.IceGatheringState?) {}
            override fun onIceCandidatesRemoved(c: Array<out IceCandidate>?) {}
            override fun onAddStream(s: MediaStream?) {}
            override fun onRemoveStream(s: MediaStream?) {}
            override fun onDataChannel(d: DataChannel?) {}
            override fun onRenegotiationNeeded() {}
        }) ?: return
        pc = p
        rtpSender = p.addTrack(t, listOf("screen"))
        dc = p.createDataChannel("pcm", DataChannel.Init().apply { ordered = true; maxRetransmits = 0 })

        p.createOffer(object : SdpAdapter() {
            override fun onCreateSuccess(sdp: SessionDescription?) {
                if (sdp == null) return
                p.setLocalDescription(object : SdpAdapter() {
                    override fun onSetSuccess() {
                        main.post {
                            if (my != session) return@post
                            val o = JSONObject().put("type", "offer").put("sdp", sdp.description)
                            wsSend(JSONObject().put("type", "signal").put("data", JSONObject().put("session", my).put("sdp", o)))
                        }
                    }
                }, sdp)
            }
        }, MediaConstraints())
        setStatus("Connessione alla LIM…")
    }

    private fun onSignal(d: JSONObject) {
        if (d.optLong("session") != session) return
        val p = pc ?: return
        d.optJSONObject("sdp")?.let { s ->
            if (s.optString("type") != "answer") return@let
            p.setRemoteDescription(object : SdpAdapter() {
                override fun onSetSuccess() {
                    main.post {
                        if (p !== pc) return@post
                        for (c in candQ) p.addIceCandidate(c)
                        candQ.clear()
                    }
                }
            }, SessionDescription(SessionDescription.Type.ANSWER, s.getString("sdp")))
        }
        d.optJSONObject("candidate")?.let { c ->
            val sdp = c.optString("candidate")
            if (sdp.isBlank()) return@let
            val cand = IceCandidate(c.optString("sdpMid", "0"), c.optInt("sdpMLineIndex", 0), sdp)
            if (p.remoteDescription != null) p.addIceCandidate(cand) else candQ += cand
        }
    }

    private fun onPcState(s: PeerConnection.PeerConnectionState, my: Long) {
        when (s) {
            PeerConnection.PeerConnectionState.CONNECTED -> {
                setStatus("In onda sulla LIM"); tuneBitrate(); sendMeta()
            }
            PeerConnection.PeerConnectionState.DISCONNECTED -> {
                setStatus("Segnale debole – la LIM mantiene l'ultima immagine…")
                main.postDelayed({
                    if (my == session && pc?.connectionState() != PeerConnection.PeerConnectionState.CONNECTED) offer()
                }, 4000)
            }
            PeerConnection.PeerConnectionState.FAILED -> {
                setStatus("Connessione persa – nuovo tentativo…")
                main.postDelayed({ if (my == session) offer() }, 1000)
            }
            else -> {}
        }
    }

    private fun tuneBitrate() {
        val s = rtpSender ?: return
        try {
            val p = s.parameters
            p.encodings.firstOrNull()?.maxBitrateBps = 6_000_000
            p.degradationPreference = RtpParameters.DegradationPreference.MAINTAIN_RESOLUTION
            s.setParameters(p)
        } catch (_: Exception) {}
    }

    private fun sendMeta() {
        val meta = JSONObject().put("surface", "monitor").put("w", capW).put("h", capH).put("platform", "android")
        if (audio != null) meta.put("audio", JSONObject().put("rate", AudioCapture.RATE).put("ch", AudioCapture.CHANNELS))
        wsSend(JSONObject().put("type", "meta").put("meta", meta))
    }

    // ---------------------------------------------------------------- stop
    private fun shutdown() {
        if (stopped) return
        stopped = true
        running = false
        main.removeCallbacksAndMessages(null)
        try { ws?.send(JSONObject().put("type", "bye").toString()); ws?.close(1000, "bye") } catch (_: Exception) {}
        ws = null
        audio?.stop(); audio = null
        dc = null
        try { pc?.dispose() } catch (_: Exception) {}
        pc = null
        try { capturer?.stopCapture() } catch (_: Exception) {}
        capturer = null
        try { track?.dispose() } catch (_: Exception) {}
        try { source?.dispose() } catch (_: Exception) {}
        try { helper?.dispose() } catch (_: Exception) {}
        try { factory?.dispose() } catch (_: Exception) {}
        try { egl?.release() } catch (_: Exception) {}
        track = null; source = null; helper = null; factory = null; egl = null
        try { projection?.stop() } catch (_: Exception) {}
        projection = null
        releaseLocks()
        setStatus("Condivisione interrotta")
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onDestroy() {
        shutdown()
        super.onDestroy()
    }
}

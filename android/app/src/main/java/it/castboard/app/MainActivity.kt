package it.castboard.app

import android.Manifest
import android.content.Intent
import android.media.projection.MediaProjectionConfig
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.widget.LinearLayout
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions

class MainActivity : AppCompatActivity() {

    private lateinit var etServer: EditText
    private lateinit var etPin: EditText
    private lateinit var etName: EditText
    private lateinit var cbAudio: CheckBox
    private lateinit var cbAwake: CheckBox
    private lateinit var btnStart: Button
    private lateinit var btnStop: Button
    private lateinit var tvStatus: TextView
    private lateinit var tvTouch: TextView

    private val prefs by lazy { getSharedPreferences("cb", MODE_PRIVATE) }

    // ---- LIM trovate in rete (Bonjour / mDNS)
    data class Lim(val name: String, val host: String, val http: Int, val https: Int)
    private val found = LinkedHashMap<String, Lim>()
    private var nsd: NsdManager? = null
    private var discovery: NsdManager.DiscoveryListener? = null
    private val resolveQueue = ArrayDeque<NsdServiceInfo>()
    private var resolving = false
    private var multicast: android.net.wifi.WifiManager.MulticastLock? = null
    private val handler = Handler(Looper.getMainLooper())
    private val ticker = object : Runnable {
        override fun run() { refresh(); handler.postDelayed(this, 1000) }
    }

    private val scanLauncher = registerForActivityResult(ScanContract()) { r ->
        r.contents?.let { applyPairUri(Uri.parse(it)) }
    }
    private val permLauncher = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        askProjection()
    }
    private val projLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
        val data = r.data
        if (r.resultCode == RESULT_OK && data != null) startCast(r.resultCode, data)
        else toast("Condivisione annullata")
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        etServer = findViewById(R.id.etServer)
        etPin = findViewById(R.id.etPin)
        etName = findViewById(R.id.etName)
        cbAudio = findViewById(R.id.cbAudio)
        cbAwake = findViewById(R.id.cbAwake)
        btnStart = findViewById(R.id.btnStart)
        btnStop = findViewById(R.id.btnStop)
        tvStatus = findViewById(R.id.tvStatus)
        tvTouch = findViewById(R.id.tvTouch)

        etServer.setText(prefs.getString("server", ""))
        etPin.setText(prefs.getString("pin", ""))
        etName.setText(prefs.getString("name", Build.MODEL))
        cbAudio.isChecked = prefs.getBoolean("audio", true)
        cbAwake.isChecked = prefs.getBoolean("awake", true)
        if (Build.VERSION.SDK_INT < 29) {
            cbAudio.isChecked = false; cbAudio.isEnabled = false
            cbAudio.text = "Audio del telefono: richiede Android 10 o successivo"
        }

        findViewById<Button>(R.id.btnScan).setOnClickListener {
            scanLauncher.launch(
                ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                    .setPrompt("Inquadra il codice QR mostrato sulla LIM")
                    .setBeepEnabled(false).setOrientationLocked(false)
            )
        }
        btnStart.setOnClickListener { onStartClicked() }
        btnStop.setOnClickListener {
            startService(Intent(this, CastService::class.java).setAction(CastService.ACTION_STOP))
        }
        findViewById<Button>(R.id.btnTouch).setOnClickListener {
            startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
            toast("Cerca «CastBoard – tocco dalla LIM» e attivalo")
        }
        if (!BuildConfig.TOUCH) {
            findViewById<TextView>(R.id.tvTouchInfo).text =
                "Questa è la versione che si installa su tutti i telefoni: trasmette schermo e audio. " +
                "Il comando del telefono toccando la LIM è nella versione «CastBoard Touch»."
            findViewById<Button>(R.id.btnTouch).visibility = android.view.View.GONE
            tvTouch.visibility = android.view.View.GONE
        }
        findViewById<Button>(R.id.btnWatch).setOnClickListener { openWatch() }
        handleIntent(intent)
    }

    // ------------------------------------------------------------ scoperta LIM
    private fun startDiscovery() {
        if (discovery != null) return
        val wm = applicationContext.getSystemService(android.net.wifi.WifiManager::class.java)
        multicast = wm.createMulticastLock("castboard").apply { setReferenceCounted(false); acquire() }
        val m = getSystemService(NsdManager::class.java); nsd = m
        val l = object : NsdManager.DiscoveryListener {
            override fun onServiceFound(s: NsdServiceInfo) { handler.post { resolveQueue.addLast(s); nextResolve() } }
            override fun onServiceLost(s: NsdServiceInfo) { handler.post { found.remove(s.serviceName); renderLims() } }
            override fun onDiscoveryStarted(t: String) {}
            override fun onDiscoveryStopped(t: String) {}
            override fun onStartDiscoveryFailed(t: String, e: Int) { handler.post { discovery = null } }
            override fun onStopDiscoveryFailed(t: String, e: Int) {}
        }
        discovery = l
        try { m.discoverServices("_castboard._tcp", NsdManager.PROTOCOL_DNS_SD, l) } catch (_: Exception) { discovery = null }
    }

    private fun stopDiscovery() {
        discovery?.let { try { nsd?.stopServiceDiscovery(it) } catch (_: Exception) {} }
        discovery = null
        try { multicast?.release() } catch (_: Exception) {}
    }

    @Suppress("DEPRECATION")
    private fun nextResolve() {
        val m = nsd ?: return
        if (resolving || resolveQueue.isEmpty()) return
        resolving = true
        val s = resolveQueue.removeFirst()
        try {
            m.resolveService(s, object : NsdManager.ResolveListener {
                override fun onResolveFailed(si: NsdServiceInfo, e: Int) { handler.post { resolving = false; nextResolve() } }
                override fun onServiceResolved(si: NsdServiceInfo) {
                    handler.post {
                        val host = si.host?.hostAddress
                        val https = si.attributes["https"]?.let { String(it) }?.toIntOrNull() ?: 8443
                        if (host != null && !host.contains(':')) {
                            found[si.serviceName] = Lim(si.serviceName, host, si.port, https); renderLims()
                        }
                        resolving = false; nextResolve()
                    }
                }
            })
        } catch (_: Exception) { resolving = false }
    }

    private fun renderLims() {
        val box = findViewById<LinearLayout>(R.id.limList)
        box.removeAllViews()
        findViewById<TextView>(R.id.tvLims).text =
            if (found.isEmpty()) "Cerco le LIM sulla rete… (stessa Wi-Fi della LIM)" else "LIM trovate in rete: toccane una"
        val current = etServer.text.toString()
        for (l in found.values) {
            val b = Button(this)
            val sel = current == "${l.host}:${l.https}"
            b.text = (if (sel) "✓ " else "📺 ") + l.name
            b.isAllCaps = false
            b.setOnClickListener {
                etServer.setText("${l.host}:${l.https}")
                prefs.edit().putInt("http_${l.host}", l.http).apply()
                savePrefs(); renderLims()
                if (etPin.text.isNullOrBlank()) { etPin.requestFocus(); toast("Scrivi il PIN che vedi sulla LIM") }
            }
            box.addView(b)
        }
    }

    // ------------------------------------------------------------ Guarda
    private fun openWatch() {
        val server = etServer.text.toString().trim()
        val pin = etPin.text.toString().trim()
        if (server.isEmpty()) { toast("Scegli prima una LIM dall'elenco o scansiona il QR"); return }
        if (pin.length < 4) { toast("Inserisci il PIN mostrato sulla LIM"); return }
        savePrefs()
        val host = server.substringBefore(":")
        val http = prefs.getInt("http_$host", 8080)
        startActivity(Intent(this, WatchActivity::class.java)
            .putExtra("url", "http://$host:$http/watch?pin=" + Uri.encode(pin)))
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleIntent(intent)
    }

    override fun onResume() { super.onResume(); handler.post(ticker); startDiscovery(); renderLims() }
    override fun onPause() { super.onPause(); handler.removeCallbacks(ticker); stopDiscovery() }

    private fun handleIntent(i: Intent?) {
        val u = i?.data ?: return
        if (u.scheme == "castboard") applyPairUri(u)
    }

    /** Accetta sia il QR della LIM (https://IP:8443/send?pin=1234) sia castboard://pair?server=IP:8443&pin=1234 */
    private fun applyPairUri(u: Uri) {
        var server: String? = null
        val pin = u.getQueryParameter("pin")
        when (u.scheme) {
            "castboard" -> server = u.getQueryParameter("server")
            "https", "http" -> if (!u.host.isNullOrBlank()) server = u.host + if (u.port != -1) ":" + u.port else ""
        }
        if (server.isNullOrBlank()) { toast("QR non riconosciuto: usa quello mostrato sulla LIM"); return }
        etServer.setText(server)
        if (!pin.isNullOrBlank()) etPin.setText(pin)
        savePrefs()
        toast("LIM trovata: $server")
    }

    private fun savePrefs() {
        prefs.edit()
            .putString("server", etServer.text.toString().trim())
            .putString("pin", etPin.text.toString().trim())
            .putString("name", etName.text.toString().trim())
            .putBoolean("audio", cbAudio.isChecked)
            .putBoolean("awake", cbAwake.isChecked)
            .apply()
    }

    private fun onStartClicked() {
        val server = etServer.text.toString().trim().removePrefix("https://").removePrefix("http://").trimEnd('/')
        etServer.setText(server)
        if (server.isEmpty()) { toast("Scansiona il QR o scrivi l'indirizzo della LIM"); return }
        if (etPin.text.toString().trim().length < 4) { toast("Inserisci il PIN mostrato sulla LIM"); return }
        savePrefs()
        val perms = mutableListOf<String>()
        if (Build.VERSION.SDK_INT >= 33) perms += Manifest.permission.POST_NOTIFICATIONS
        if (cbAudio.isChecked && Build.VERSION.SDK_INT >= 29) perms += Manifest.permission.RECORD_AUDIO
        if (perms.isEmpty()) askProjection() else permLauncher.launch(perms.toTypedArray())
    }

    private fun askProjection() {
        val mpm = getSystemService(MediaProjectionManager::class.java)
        val i = if (Build.VERSION.SDK_INT >= 34)
            mpm.createScreenCaptureIntent(MediaProjectionConfig.createConfigForDefaultDisplay())
        else mpm.createScreenCaptureIntent()
        projLauncher.launch(i)
    }

    private fun startCast(code: Int, data: Intent) {
        val i = Intent(this, CastService::class.java).apply {
            action = CastService.ACTION_START
            putExtra("code", code)
            putExtra("data", data)
            putExtra("server", prefs.getString("server", ""))
            putExtra("pin", prefs.getString("pin", ""))
            putExtra("name", prefs.getString("name", "").let { if (it.isNullOrBlank()) Build.MODEL else it })
            putExtra("audio", cbAudio.isChecked)
            putExtra("awake", cbAwake.isChecked)
        }
        ContextCompat.startForegroundService(this, i)
    }

    private fun refresh() {
        val running = CastService.running
        tvStatus.text = CastService.status
        btnStart.isEnabled = !running
        btnStop.isEnabled = running
        tvTouch.text = if (TouchService.instance != null) "✓ Tocco dalla LIM attivo"
        else "Tocco dalla LIM non attivo"
    }

    private fun toast(s: String) = Toast.makeText(this, s, Toast.LENGTH_LONG).show()
}

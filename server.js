'use strict';
/*
 * CastBoard — server di segnalazione per la condivisione schermo wireless su LIM.
 * - HTTP  (default 8080): schermata ricevitore per la LIM (apri http://localhost:8080)
 * - HTTPS (default 8443): pagina di invio per i dispositivi (https://IP:8443/send)
 * - WebSocket /ws: segnalazione WebRTC, eventi touch verso l'agente, impostazioni
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const https = require('https');
const express = require('express');
const { WebSocketServer } = require('ws');
const { spawn } = require('child_process');
const QRCode = require('qrcode');
const selfsigned = require('selfsigned');

// Nell'app desktop i dati (impostazioni, certificati) vanno nella cartella utente: CB_DATA_DIR
const DATA_DIR = process.env.CB_DATA_DIR || __dirname;
fs.mkdirSync(DATA_DIR, { recursive: true });
const CFG_PATH = path.join(DATA_DIR, 'config.json');
const CERT_DIR = path.join(DATA_DIR, 'certs');
const DEFAULTS = {
  deviceName: os.hostname(),
  hotspotSsid: '',
  hotspotPassword: '',
  httpPort: 8080,
  httpsPort: 8443,
  pin: 'auto',              // 'auto' = nuovo PIN a ogni avvio, oppure un numero fisso
  maxSources: 4,
  maxViewers: 10,          // telefoni che guardano lo schermo condiviso (modalità spettatore)
  holdSeconds: 120,         // per quanto la LIM tiene l'ultima immagine se il dispositivo si disconnette
  theme: 1,
  allowRemoteReceiver: false,
  iceServers: [],
  airplay: { enabled: 'auto', command: 'uxplay', extraArgs: [] }   // ricevitore AirPlay per iPhone/iPad (UxPlay)
};

function loadCfg() {
  try { return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(CFG_PATH, 'utf8')) }; }
  catch { return { ...DEFAULTS }; }
}
let cfg = loadCfg();
function saveCfg() { fs.writeFileSync(CFG_PATH, JSON.stringify(cfg, null, 2)); }
if (!fs.existsSync(CFG_PATH)) saveCfg();

const PIN = cfg.pin === 'auto' ? String(Math.floor(1000 + Math.random() * 9000)) : String(cfg.pin);

// ---------- rete ----------
function lanInterfaces() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      out.push({ name, ip: a.address, mac: a.mac, linkLocal: a.address.startsWith('169.254.') });
    }
  }
  out.sort((a, b) => (a.linkLocal - b.linkLocal));
  return out;
}
function primary() {
  const l = lanInterfaces();
  return l[0] || { ip: '127.0.0.1', mac: '00:00:00:00:00:00', name: 'lo' };
}
const isLoopback = (ip) => !ip || ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';

// ---------- certificato HTTPS (serve ai browser per poter condividere lo schermo) ----------
function getCert() {
  fs.mkdirSync(CERT_DIR, { recursive: true });
  const keyP = path.join(CERT_DIR, 'key.pem');
  const certP = path.join(CERT_DIR, 'cert.pem');
  const ipsP = path.join(CERT_DIR, 'ips.json');
  const ips = ['127.0.0.1', ...lanInterfaces().map(i => i.ip)].sort();
  let oldIps = null;
  try { oldIps = JSON.parse(fs.readFileSync(ipsP, 'utf8')); } catch {}
  const custom = fs.existsSync(path.join(CERT_DIR, 'custom'));
  if (fs.existsSync(keyP) && fs.existsSync(certP) && (custom || JSON.stringify(oldIps) === JSON.stringify(ips))) {
    return { key: fs.readFileSync(keyP), cert: fs.readFileSync(certP) };
  }
  const altNames = [{ type: 2, value: 'localhost' }, { type: 2, value: os.hostname() },
    ...ips.map(ip => ({ type: 7, ip }))];
  const pems = selfsigned.generate([{ name: 'commonName', value: cfg.deviceName || 'CastBoard' }], {
    days: 3650, keySize: 2048, algorithm: 'sha256',
    extensions: [{ name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames }]
  });
  fs.writeFileSync(keyP, pems.private);
  fs.writeFileSync(certP, pems.cert);
  fs.writeFileSync(ipsP, JSON.stringify(ips));
  return { key: pems.private, cert: pems.cert };
}

// ---------- info per la LIM ----------
async function info() {
  const p = primary();
  const senderUrl = `https://${p.ip}:${cfg.httpsPort}/send?pin=${PIN}`;
  const qr = await QRCode.toDataURL(senderUrl, { margin: 1, width: 420, errorCorrectionLevel: 'M' });
  return {
    deviceName: cfg.deviceName, ip: p.ip, mac: p.mac, ips: lanInterfaces().map(i => i.ip),
    pin: PIN, senderUrl, shortUrl: `https://${p.ip}:${cfg.httpsPort}/send`, qr,
    hotspotSsid: cfg.hotspotSsid, hotspotPassword: cfg.hotspotPassword,
    theme: cfg.theme, holdSeconds: cfg.holdSeconds, maxSources: cfg.maxSources,
    airplay: airplayRunning || nativeAirplay.on, airplayName: nativeAirplay.on && !airplayRunning ? nativeAirplay.name : cfg.deviceName,
    apk: apkAvailable()
  };
}

// ---------- HTTP ----------
const app = express();
app.disable('x-powered-by');
// Le app desktop leggono /api/* da un'altra origine (file://): consenti solo queste chiamate di sola lettura
app.use('/api', (req, res, next) => { res.setHeader('Access-Control-Allow-Origin', '*'); next(); });
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'receiver.html')));
app.get('/send', (req, res) => res.sendFile(path.join(__dirname, 'public', 'send.html')));
app.get('/watch', (req, res) => res.sendFile(path.join(__dirname, 'public', 'watch.html')));
// QR per far guardare lo schermo condiviso dai telefoni (su HTTP: niente avviso del certificato)
app.get('/api/watchqr', async (req, res) => {
  if (String(req.query.pin) !== PIN) return res.status(403).json({ error: 'bad-pin' });
  const url = `http://${primary().ip}:${cfg.httpPort}/watch?pin=${PIN}`;
  res.json({ url, qr: await QRCode.toDataURL(url, { margin: 1, width: 360 }) });
});
const APK_DIR = path.join(__dirname, 'app');
const apkAvailable = () => fs.existsSync(path.join(APK_DIR, 'castboard.apk'));
app.get('/api/public', (req, res) => res.json({ deviceName: cfg.deviceName, airplay: airplayRunning || nativeAirplay.on,
  airplayName: nativeAirplay.on && !airplayRunning ? nativeAirplay.name : cfg.deviceName, apk: apkAvailable(), httpPort: cfg.httpPort }));
// Pagina di download dell'app Android su HTTP semplice: Chrome per Android blocca i download
// dalle pagine HTTPS con certificato autofirmato.
app.get('/android', (req, res) => {
  const ok = apkAvailable();
  res.type('html').send(`<!DOCTYPE html><html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>CastBoard per Android</title><style>body{margin:0;font-family:Roboto,system-ui,sans-serif;background:linear-gradient(160deg,#08173a,#0d2a6b);min-height:100vh;display:flex;justify-content:center;padding:2rem 1rem;box-sizing:border-box}
.c{background:#fff;border-radius:14px;padding:1.6rem;max-width:480px;width:100%;color:#1b2a46;align-self:flex-start}h1{font-size:1.35rem;margin:0 0 .6rem}p,li{color:#5d6c88;line-height:1.5}
a.b{display:block;text-align:center;margin:1.2rem 0;padding:1rem;border-radius:.7rem;background:#3b82f6;color:#fff;font-weight:600;font-size:1.1rem;text-decoration:none}</style></head><body><div class="c">
<h1>CastBoard per Android</h1>${ok ? `<a class="b" href="/app/castboard.apk" download="castboard.apk">Scarica l'app (APK)</a>
<p style="font-size:.9rem">Versione <b>senza tocco dalla LIM</b>: si installa su tutti i telefoni e trasmette schermo e audio.</p>
${fs.existsSync(path.join(APK_DIR, 'castboard-touch.apk')) ? `<p style="font-size:.9rem">Vuoi comandare il telefono toccando la LIM? <a href="/app/castboard-touch.apk" download="castboard-touch.apk">Scarica CastBoard Touch</a>. Google Play Protect la blocca perché usa il servizio Accessibilità: si installa solo mettendo in pausa la scansione di Play Protect (vedi README).</p>` : ''}
<ol><li>Se Chrome avvisa che il file potrebbe essere pericoloso, tocca <b>Scarica comunque</b>: l'app non viene dal Play Store, per questo lo segnala.</li><li>Apri il file scaricato e tocca <b>Installa</b>. Se viene bloccato, consenti l'installazione da questa fonte.</li><li>Apri l'app <b>CastBoard</b>, tocca <b>Scansiona il QR della LIM</b> e poi <b>Avvia condivisione</b>.</li></ol>`
  : `<p>L'app non è ancora presente su questa LIM: va copiato <b>castboard.apk</b> nella cartella <b>app/</b> del server.</p>`}</div></body></html>`);
});
app.use('/app', express.static(APK_DIR));
app.use('/agent', express.static(path.join(__dirname, 'agent'), {
  setHeaders: (res) => res.setHeader('Content-Disposition', 'attachment')
}));
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

const httpServer = http.createServer(app);
const httpsServer = https.createServer(getCert(), app);

// ---------- WebSocket ----------
const senders = new Map();   // id -> { ws, name, meta }
const agents = new Map();    // senderId -> ws
const viewers = new Map();   // viewerId -> ws (telefoni in modalità spettatore)
let receiver = null;

const send = (ws, msg) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); };
const genId = () => {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let id;
  do { id = Array.from({ length: 4 }, () => A[Math.floor(Math.random() * A.length)]).join(''); }
  while (senders.has(id));
  return id;
};
const senderList = () => [...senders.entries()].map(([id, s]) => ({ id, name: s.name, meta: s.meta, agent: agents.has(id), control: canControl(id) }));
// Telefoni/tablet spettatori possono comandare un dispositivo solo se chi condivide lo ha permesso e il tocco è attivo
const canControl = (id) => !!(senders.get(id) && senders.get(id).meta && senders.get(id).meta.viewerControl && agents.has(id));
function notifyControl(id) { const on = canControl(id); for (const v of viewers.values()) send(v, { type: 'control', id, on }); }

function onHello(ws, m, local) {
  if (m.role === 'receiver') {
    if (!local && !cfg.allowRemoteReceiver) return send(ws, { type: 'error', code: 'remote-receiver-disabled' });
    if (receiver && receiver !== ws) { send(receiver, { type: 'replaced' }); receiver.close(); }
    receiver = ws; ws.role = 'receiver';
    info().then(i => send(ws, { type: 'welcome', role: 'receiver', info: i, senders: senderList().filter(x => !(senders.get(x.id) || {}).ws?.viewersOnly), iceServers: cfg.iceServers }));
    for (const s of senders.values()) if (!s.ws.viewersOnly) send(s.ws, { type: 'receiver-ready' });
    return;
  }
  if (m.role === 'local') {
    // Il sito CastBoard aperto su QUESTO computer passa all'app i tocchi e la tastiera arrivati dall'iPad
    const okOrigin = !ws.origin || ws.origin === 'https://u6560689107-create.github.io' || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(ws.origin);
    if (!local || !okOrigin || typeof hooks.onLocalInput !== 'function') return send(ws, { type: 'error', code: 'local-denied' });
    ws.role = 'local';
    send(ws, { type: 'welcome', role: 'local', status: hooks.localStatus ? hooks.localStatus() : {} });
    return;
  }
  if (String(m.pin) !== PIN) return send(ws, { type: 'error', code: 'bad-pin' });

  if (m.role === 'sender') {
    let id = typeof m.id === 'string' && /^[A-Z0-9]{4}$/.test(m.id) ? m.id : null;
    if (id && senders.has(id)) {                    // stesso dispositivo che si riconnette
      const old = senders.get(id).ws;
      if (old !== ws) { old.replacedBy = ws; old.close(); }
    }
    if (!id || (!senders.has(id) && senders.size >= cfg.maxSources)) {
      if (senders.size >= cfg.maxSources) return send(ws, { type: 'error', code: 'full' });
      id = id || genId();
    }
    ws.role = 'sender'; ws.id = id; ws.viewersOnly = !!m.viewersOnly;
    senders.set(id, { ws, name: String(m.name || 'Dispositivo').slice(0, 40), meta: null });
    send(ws, { type: 'welcome', role: 'sender', id, iceServers: cfg.iceServers, receiverOnline: !!receiver && !ws.viewersOnly, agent: agents.has(id), viewers: [...viewers.keys()] });
    if (!ws.viewersOnly) send(receiver, { type: 'sender-joined', id, name: senders.get(id).name, agent: agents.has(id) });
    for (const v of viewers.values()) send(v, { type: 'sender-joined', id, name: senders.get(id).name });
    return;
  }
  if (m.role === 'viewer') {
    if (viewers.size >= (cfg.maxViewers || 10)) return send(ws, { type: 'error', code: 'full-viewers' });
    let id; do { id = 'V' + genId(); } while (viewers.has(id));
    ws.role = 'viewer'; ws.id = id;
    viewers.set(id, ws);
    send(ws, { type: 'welcome', role: 'viewer', id, senders: senderList(), iceServers: cfg.iceServers });
    for (const s of senders.values()) send(s.ws, { type: 'viewer-joined', id });
    return;
  }
  if (m.role === 'agent') {
    const id = String(m.senderId || '').toUpperCase();
    if (!/^[A-Z0-9]{4}$/.test(id)) return send(ws, { type: 'error', code: 'bad-id' });
    const old = agents.get(id);
    if (old && old !== ws) old.close();
    ws.role = 'agent'; ws.id = id;
    agents.set(id, ws);
    send(ws, { type: 'welcome', role: 'agent', id, senderOnline: senders.has(id) });
    send(receiver, { type: 'agent', id, connected: true });
    if (senders.has(id)) send(senders.get(id).ws, { type: 'agent', connected: true });
    notifyControl(id);
  }
}

function route(ws, m) {
  if (ws.role === 'sender') {
    if (m.type === 'signal') {
      if (m.to && viewers.has(m.to)) send(viewers.get(m.to), { type: 'signal', from: ws.id, data: m.data });
      else send(receiver, { type: 'signal', from: ws.id, data: m.data });
    }
    else if (m.type === 'input-cap') {            // app Android: riceve lei stessa i tocchi
      if (m.on && agents.get(ws.id) !== ws) { agents.set(ws.id, ws); send(receiver, { type: 'agent', id: ws.id, connected: true }); }
      else if (!m.on && agents.get(ws.id) === ws) { agents.delete(ws.id); send(receiver, { type: 'agent', id: ws.id, connected: false }); }
      notifyControl(ws.id);
    }
    else if (m.type === 'meta') {
      const s = senders.get(ws.id); if (s) s.meta = m.meta;
      if (!ws.viewersOnly) send(receiver, { type: 'meta', from: ws.id, meta: m.meta });
      notifyControl(ws.id);
    } else if (m.type === 'bye') { ws.bye = true; ws.close(); }
    return;
  }
  if (ws.role === 'local') {
    if (m.type === 'input' && m.ev && typeof m.ev === 'object') hooks.onLocalInput(m.ev);
    else if (m.type === 'status') send(ws, { type: 'status', status: hooks.localStatus ? hooks.localStatus() : {} });
    return;
  }
  if (ws.role === 'viewer') {
    if (m.type === 'signal' && senders.has(m.to)) send(senders.get(m.to).ws, { type: 'signal', from: ws.id, data: m.data });
    else if (m.type === 'input' && canControl(m.to)) send(agents.get(m.to), { type: 'input', ev: m.ev });
    return;
  }
  if (ws.role === 'receiver') {
    if (m.type === 'signal' && senders.has(m.to)) send(senders.get(m.to).ws, { type: 'signal', from: 'receiver', data: m.data });
    else if (m.type === 'input') send(agents.get(m.to), { type: 'input', ev: m.ev });
    else if (m.type === 'kick' && senders.has(m.to)) { const s = senders.get(m.to).ws; send(s, { type: 'kicked' }); s.bye = true; s.close(); }
    else if (m.type === 'settings') {
      for (const k of ['deviceName', 'hotspotSsid', 'hotspotPassword', 'theme', 'holdSeconds'])
        if (k in (m.settings || {})) cfg[k] = m.settings[k];
      saveCfg();
      if ('deviceName' in (m.settings || {})) { restartAirplay(); announce(); }
      info().then(i => send(receiver, { type: 'info', info: i }));
    }
  }
}

function onClose(ws) {
  if (ws.role === 'receiver' && receiver === ws) {
    receiver = null;
    for (const s of senders.values()) send(s.ws, { type: 'receiver-gone' });
  } else if (ws.role === 'sender') {
    const s = senders.get(ws.id);
    if (s && s.ws === ws) {
      senders.delete(ws.id);
      if (!ws.viewersOnly) send(receiver, { type: 'sender-left', id: ws.id, bye: !!ws.bye });
      for (const v of viewers.values()) send(v, { type: 'sender-left', id: ws.id, bye: !!ws.bye });
    }
    if (agents.get(ws.id) === ws) agents.delete(ws.id);
  } else if (ws.role === 'viewer' && viewers.get(ws.id) === ws) {
    viewers.delete(ws.id);
    for (const s of senders.values()) send(s.ws, { type: 'viewer-left', id: ws.id });
  } else if (ws.role === 'agent' && agents.get(ws.id) === ws) {
    agents.delete(ws.id);
    send(receiver, { type: 'agent', id: ws.id, connected: false });
    if (senders.has(ws.id)) send(senders.get(ws.id).ws, { type: 'agent', connected: false });
    notifyControl(ws.id);
  }
}

function attachWss(server) {
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 256 * 1024 });
  wss.on('error', () => {});   // gli errori di porta occupata li gestisce start()
  wss.on('connection', (ws, req) => {
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    const local = isLoopback(req.socket.remoteAddress);
    ws.origin = req.headers.origin || '';
    ws.on('message', (raw) => {
      let m; try { m = JSON.parse(raw); } catch { return; }
      if (!ws.role) { if (m.type === 'hello') onHello(ws, m, local); return; }
      route(ws, m);
    });
    ws.on('close', () => onClose(ws));
    ws.on('error', () => {});
  });
  setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false; try { ws.ping(); } catch {}
    }
  }, 10000);
}
attachWss(httpServer);
attachWss(httpsServer);

// ---------- AirPlay su Mac: il ricevitore AirPlay di macOS (Impostazioni › Generali › AirDrop e Handoff) ----------
const nativeAirplay = { on: false, name: '' };
function checkNativeAirplay() {
  if (process.platform !== 'darwin') return;
  const { execFile } = require('child_process');
  execFile('defaults', ['read', 'com.apple.controlcenter', 'AirplayRecieverEnabled'], (e, out) => {
    // la chiave di Apple è scritta proprio così («Reciever»); se manca, su macOS 12+ il ricevitore è attivo di base
    const on = e ? /does not exist/i.test(String(e.message)) : String(out).trim() === '1';
    execFile('scutil', ['--get', 'ComputerName'], (e2, name) => {
      const changed = on !== nativeAirplay.on || (!e2 && String(name).trim() !== nativeAirplay.name);
      nativeAirplay.on = on; if (!e2) nativeAirplay.name = String(name).trim();
      if (changed) pushInfo();
    });
  });
}
checkNativeAirplay();
setInterval(checkNativeAirplay, 20000);

// ---------- AirPlay (iPhone / iPad) tramite UxPlay ----------
let airplayProc = null, airplayRunning = false, airplayStopping = false;
function startAirplay() {
  const a = cfg.airplay || {};
  if (a.enabled === false) return;
  const args = ['-n', cfg.deviceName || 'CastBoard', '-nh', '-fs', ...(a.extraArgs || [])];
  let p;
  try { p = spawn(a.command || 'uxplay', args, { stdio: 'ignore', windowsHide: false }); }
  catch { return; }
  airplayProc = p;
  p.on('spawn', () => { airplayRunning = true; console.log(`  AirPlay attivo: su iPhone/iPad apri Duplica schermo › ${cfg.deviceName}`); pushInfo(); });
  p.on('error', (e) => {
    airplayRunning = false; airplayProc = null;
    if (e.code === 'ENOENT') { if (a.enabled === true) console.log('  ! UxPlay non trovato: installalo per ricevere da iPhone/iPad (vedi README)'); }
  });
  p.on('exit', () => {
    const was = airplayRunning; airplayRunning = false; airplayProc = null; pushInfo();
    if (was && !airplayStopping) setTimeout(startAirplay, 3000);
    airplayStopping = false;
  });
}
function restartAirplay() {
  if (airplayProc) { airplayStopping = true; airplayProc.once('exit', () => setTimeout(startAirplay, 500)); airplayProc.kill(); }
  else startAirplay();
}
function pushInfo() { if (receiver) info().then(i => send(receiver, { type: 'info', info: i })); }
process.on('exit', () => { try { airplayProc && airplayProc.kill(); } catch {} stopAnnounce(); });

// ---------- annuncio in rete: le app trovano la LIM da sole (Bonjour / mDNS) ----------
let bonjour = null;
function announce() {
  try {
    const { Bonjour } = require('bonjour-service');
    bonjour = bonjour || new Bonjour();
    bonjour.unpublishAll();
    bonjour.publish({ name: (cfg.deviceName || 'CastBoard').slice(0, 60), type: 'castboard', port: cfg.httpPort,
      txt: { https: String(cfg.httpsPort), v: '1' } });
  } catch (e) { console.log('  ! Annuncio in rete non disponibile:', e.message); }
}
function stopAnnounce() { try { bonjour && bonjour.unpublishAll(); bonjour && bonjour.destroy(); } catch {} bonjour = null; }

let started = null;
function listenOn(srv, port) {
  return new Promise((res, rej) => {
    const onErr = (e) => { srv.removeListener('listening', onOk); rej(e); };
    const onOk = () => { srv.removeListener('error', onErr); res(); };
    srv.once('error', onErr); srv.once('listening', onOk);
    srv.listen(port);
  });
}
/** Avvia il server. Se le porte sono occupate (es. un altro CastBoard già aperto) prova le successive. */
function start() {
  if (started) return started;
  started = (async () => {
    const baseH = cfg.httpPort, baseS = cfg.httpsPort;
    let last;
    for (let i = 0; i < 8; i++) {
      const hp = baseH + i * 10, sp = baseS + i * 10;
      try { await listenOn(httpServer, hp); } catch (e) { last = e; if (e.code === 'EADDRINUSE') continue; throw e; }
      try { await listenOn(httpsServer, sp); } catch (e) { last = e; httpServer.close(); if (e.code === 'EADDRINUSE') continue; throw e; }
      cfg.httpPort = hp; cfg.httpsPort = sp;     // solo per questa sessione
      const p = primary();
      startAirplay();
      announce();
      console.log('\n  CastBoard avviato');
      console.log(`  Schermata LIM:      http://localhost:${hp}`);
      console.log(`  Dai dispositivi:    https://${p.ip}:${sp}/send   (PIN ${PIN})`);
      console.log(`  Altri indirizzi:    ${lanInterfaces().map(i => i.ip).join(', ') || '-'}\n`);
      return { httpPort: hp, httpsPort: sp, pin: PIN };
    }
    throw last || new Error('nessuna porta libera');
  })();
  started.catch(() => { started = null; });
  return started;
}
function stop() {
  stopAnnounce();
  try { airplayStopping = true; airplayProc && airplayProc.kill(); } catch {}
  return new Promise((r) => { httpServer.close(() => httpsServer.close(() => r())); setTimeout(r, 1500); });
}
const hooks = {};   // l'app desktop imposta onLocalInput / localStatus
module.exports = { start, stop, PIN, hooks };

if (require.main === module) {
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));
  start().catch((e) => { console.error('Impossibile avviare:', e.message); process.exit(1); });
}

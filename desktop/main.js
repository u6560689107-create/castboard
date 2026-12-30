'use strict';
/*
 * CastBoard – app desktop per Mac e Windows.
 *  • «Usa come LIM»: questo computer diventa il ricevitore (server integrato, schermo intero).
 *  • «Condividi»: trova da sola le LIM in rete e ci trasmette schermo e audio; riceve tocco e tastiera.
 *  • «Guarda»: mostra in una finestra quello che si sta proiettando su una LIM.
 * Nessun browser, nessun indirizzo da scrivere.
 */
const { app, BrowserWindow, ipcMain, desktopCapturer, session, powerSaveBlocker, screen,
  systemPreferences, shell, Menu, globalShortcut, dialog, net } = require('electron');
const path = require('path');
const fs = require('fs');

// Audio del sistema anche su macOS (ScreenCaptureKit), qualità e autoplay
app.commandLine.appendSwitch('enable-features', 'MacLoopbackAudioForScreenShare,MacSckSystemAudioLoopbackOverride');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

const isMac = process.platform === 'darwin';
const PREFS = () => path.join(app.getPath('userData'), 'prefs.json');
let prefs = {};
function loadPrefs() { try { prefs = JSON.parse(fs.readFileSync(PREFS(), 'utf8')); } catch { prefs = {}; } }
function savePrefs() { try { fs.writeFileSync(PREFS(), JSON.stringify(prefs, null, 2)); } catch {} }

let home = null, limWin = null, shareWin = null;
const watchWins = new Set();
let server = null, limInfo = null;
let awakeId = null;

// ------------------------------------------------------------------ scoperta LIM (Bonjour)
let bonjour = null, browser = null;
const lims = new Map();   // chiave -> { name, host, port, https }
function startDiscovery() {
  if (browser) { browser.update(); return; }
  try {
    const { Bonjour } = require('bonjour-service');
    bonjour = new Bonjour();
    browser = bonjour.find({ type: 'castboard' });
    const key = (s) => s.name + '@' + (s.host || '');
    browser.on('up', (s) => {
      const ip = (s.addresses || []).find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a));
      if (!ip) return;
      lims.set(key(s), { name: s.name, host: ip, port: s.port, https: Number((s.txt || {}).https) || 8443 });
      pushLims();
    });
    browser.on('down', (s) => { lims.delete(key(s)); pushLims(); });
    setInterval(() => { try { browser.update(); } catch {} }, 5000);
  } catch (e) { console.error('scoperta', e); }
}
function localIps() {
  const out = new Set(['127.0.0.1']);
  for (const list of Object.values(require('os').networkInterfaces())) for (const a of list || []) if (a.family === 'IPv4') out.add(a.address);
  return out;
}
function limList() {
  // la LIM aperta su questo stesso computer non va proposta come destinazione (effetto «tunnel»)
  const mine = localIps();
  const l = [...lims.values()].filter((x) => !(limInfo && mine.has(x.host) && x.port === limInfo.httpPort));
  if (limInfo) l.unshift({ name: limInfo.name + ' (questo computer)', host: '127.0.0.1', port: limInfo.httpPort, https: limInfo.httpsPort, self: true });
  const seen = new Set();
  return l.filter((x) => { const k = x.host + ':' + x.port; if (seen.has(k)) return false; seen.add(k); return true; });
}
function pushLims() {
  for (const w of [home, shareWin]) if (w && !w.isDestroyed()) w.webContents.send('lims', limList());
}

// ------------------------------------------------------------------ finestre
function winOpts(extra) {
  return {
    backgroundColor: '#08173a', show: false, autoHideMenuBar: true, icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
    ...extra
  };
}
// ------------------------------------------------------------------ OPS · Windows 11 (macchina virtuale con UTM)
const ops = require('./ops');
let opsWin = null;
function openOps() {
  if (opsWin && !opsWin.isDestroyed()) { opsWin.show(); opsWin.focus(); return; }
  opsWin = new BrowserWindow(winOpts({ width: 680, height: 760, minWidth: 560, minHeight: 600, title: 'CastBoard – OPS · Windows 11' }));
  opsWin.loadFile(path.join(__dirname, 'ui', 'ops.html'));
  opsWin.once('ready-to-show', () => opsWin.show());
}
async function startOps() {
  if (!isMac) { const r = getRobot(); if (r) { try { r.keyTap('d', 'command'); } catch {} } return; }   // su Windows l'OPS è questo PC
  if (prefs.opsCreated && ops.utmPath()) { try { await opsOpenFixed(); return; } catch {} }
  openOps();
}
// Modalità OPS: questo PC (Windows 11 nativo) diventa la sorgente OPS della LIM, senza fili
let opsClientWin = null;
function openOpsClient(minimized) {
  if (opsClientWin && !opsClientWin.isDestroyed()) { opsClientWin.show(); opsClientWin.focus(); return; }
  opsClientWin = new BrowserWindow(winOpts({ width: 620, height: 800, minWidth: 520, minHeight: 600, title: 'CastBoard – Modalità OPS' }));
  opsClientWin.loadFile(path.join(__dirname, 'ui', 'opsclient.html'));
  opsClientWin.once('ready-to-show', () => { if (minimized) opsClientWin.showInactive(), opsClientWin.minimize(); else opsClientWin.show(); });
  opsClientWin.on('closed', () => { opsClientWin = null; });
}
function setAutostart(on) {
  try { app.setLoginItemSettings({ openAtLogin: !!on, openAsHidden: true, args: ['--ops'] }); } catch {}
}
function openHome() {
  if (home && !home.isDestroyed()) { home.show(); home.focus(); return; }
  home = new BrowserWindow(winOpts({ width: 880, height: 620, minWidth: 720, minHeight: 540, title: 'CastBoard' }));
  home.loadFile(path.join(__dirname, 'ui', 'home.html'));
  home.once('ready-to-show', () => home.show());
  home.on('closed', () => { home = null; });
}

/** Avvia il server integrato (senza finestra): serve alla modalità LIM e alla condivisione solo verso telefoni/tablet. */
async function ensureServer() {
  if (!server) {
    process.env.CB_DATA_DIR = path.join(app.getPath('userData'), 'lim');
    server = require('./server/server.js');
  }
  const r = await server.start();
  if (!server.hooks.onLocalInput) {
    let asking = null, opsPending = null;
    server.hooks.localStatus = () => ({ accessibility: isMac ? systemPreferences.isTrustedAccessibilityClient(false) : true, allowed: !!prefs.allowWebControl });
    server.hooks.onLocalInput = (ev) => {
      if (prefs.allowWebControl) { inject(ev); return; }
      if (ev.t === 'ops' || ev.t === 'show-desktop' || ev.t === 'search') opsPending = ev;   // dopo «Consenti» si esegue subito
      if (asking) return;
      asking = dialog.showMessageBox({ type: 'question', buttons: ['Consenti', 'Non consentire'], defaultId: 0, cancelId: 1,
        message: 'Il sito CastBoard vuole comandare questo computer',
        detail: 'Gli iPad e i tablet collegati al sito potranno toccare, scrivere e disegnare su questo computer mentre condividi lo schermo dal sito.' })
        .then(({ response }) => { if (response === 0) { prefs.allowWebControl = true; savePrefs(); if (opsPending) inject(opsPending); } opsPending = null; asking = null; });
    };
  }
  if (!limInfo) {
    const os = require('os');
    limInfo = { ...r, name: os.hostname().replace(/\.local$/, '') };
    try { limInfo.name = JSON.parse(fs.readFileSync(path.join(process.env.CB_DATA_DIR, 'config.json'), 'utf8')).deviceName || limInfo.name; } catch {}
  }
  return limInfo;
}

async function startLim() {
  try {
    await ensureServer();
  } catch (e) {
    dialog.showErrorBox('CastBoard', 'Impossibile avviare la modalità LIM: ' + e.message +
      '\nForse un\'altra copia di CastBoard è già aperta come LIM su questo computer.');
    return;
  }
  keepAwake(true);
  if (!limWin || limWin.isDestroyed()) {
    const d = screen.getPrimaryDisplay().workArea;
    limWin = new BrowserWindow(winOpts({ x: d.x, y: d.y, width: d.width, height: d.height, minWidth: 900, minHeight: 600,
      fullscreen: !!prefs.autoLim, title: 'CastBoard' }));
    limWin.loadURL(`http://localhost:${limInfo.httpPort}/`);
    limWin.once('ready-to-show', () => { limWin.show(); if (!prefs.autoLim) limWin.maximize(); });
    limWin.on('closed', () => { limWin = null; if (!shareWin) keepAwake(false); });
  } else limWin.show();
  if (home) home.hide();
  pushLims();
}

function openShare() {
  if (shareWin && !shareWin.isDestroyed()) { shareWin.show(); shareWin.focus(); return; }
  shareWin = new BrowserWindow(winOpts({ width: 520, height: 820, minWidth: 440, minHeight: 600, title: 'CastBoard – Condividi' }));
  shareWin.loadFile(path.join(__dirname, 'ui', 'share.html'));
  shareWin.once('ready-to-show', () => shareWin.show());
  shareWin.on('closed', () => { shareWin = null; releaseAll(); closeOverlay(); if (!limWin) { keepAwake(false); openHome(); } });
  startDiscovery();
}

function openWatch(lim, pin) {
  const w = new BrowserWindow(winOpts({ width: 1100, height: 700, title: 'CastBoard – ' + lim.name }));
  w.loadURL(`http://${lim.host}:${lim.port}/watch?pin=${encodeURIComponent(pin || '')}`);
  w.once('ready-to-show', () => w.show());
  watchWins.add(w); w.on('closed', () => watchWins.delete(w));
}

function keepAwake(on) {
  if (on && awakeId === null) awakeId = powerSaveBlocker.start('prevent-display-sleep');
  if (!on && awakeId !== null) { powerSaveBlocker.stop(awakeId); awakeId = null; }
}

// ------------------------------------------------------------------ cattura schermo
const capture = { sourceId: null, audio: true, display: null };
function setupCapture() {
  session.defaultSession.setDisplayMediaRequestHandler(async (_req, callback) => {
    try {
      const srcs = await desktopCapturer.getSources({ types: ['screen'] });
      const src = srcs.find((s) => s.id === capture.sourceId) || srcs[0];
      const res = { video: src };
      if (capture.audio) res.audio = 'loopback';
      capture.display = screen.getAllDisplays().find((d) => String(d.id) === String(src.display_id)) || screen.getPrimaryDisplay();
      callback(res);
    } catch (e) { callback({}); }
  });
}

// ------------------------------------------------------------------ disegni e tocchi visibili sullo schermo del Mac
let overlay = null, overlayReady = false;
const overlayQueue = [];
function ensureOverlay() {
  if (overlay && !overlay.isDestroyed()) return overlay;
  const b = (capture.display || screen.getPrimaryDisplay()).bounds;
  overlayReady = false;
  overlay = new BrowserWindow({ x: b.x, y: b.y, width: b.width, height: b.height, transparent: true, frame: false,
    focusable: false, hasShadow: false, resizable: false, movable: false, skipTaskbar: true, show: false,
    enableLargerThanScreen: true, backgroundColor: '#00000000',
    webPreferences: { preload: path.join(__dirname, 'overlay-preload.js'), contextIsolation: true, backgroundThrottling: false } });
  overlay.setAlwaysOnTop(true, 'screen-saver');
  overlay.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  overlay.setIgnoreMouseEvents(true);
  overlay.loadFile(path.join(__dirname, 'ui', 'overlay.html'));
  overlay.webContents.once('did-finish-load', () => {
    overlayReady = true; overlay.setBounds(b); overlay.showInactive();
    for (const ev of overlayQueue.splice(0)) overlay.webContents.send('ov', ev);
  });
  overlay.on('closed', () => { overlay = null; overlayReady = false; });
  return overlay;
}
function toOverlay(ev) {
  const o = ensureOverlay();
  if (overlayReady) o.webContents.send('ov', ev); else overlayQueue.push(ev);
}
function closeOverlay() { try { overlay && !overlay.isDestroyed() && overlay.close(); } catch {} overlay = null; overlayQueue.length = 0; }

// ------------------------------------------------------------------ tocco e tastiera sul computer
let robot = null;
function getRobot() {
  if (robot) return robot;
  try { robot = require('@jitsi/robotjs'); robot.setMouseDelay(0); robot.setKeyboardDelay(0); } catch (e) { console.error('robotjs', e); }
  return robot;
}
let axAsked = false;
function canInject() {
  if (!isMac) return true;
  if (systemPreferences.isTrustedAccessibilityClient(false)) return true;
  if (!axAsked) { axAsked = true; systemPreferences.isTrustedAccessibilityClient(true); }
  return false;
}
function toScreen(x, y) {
  const d = capture.display || screen.getPrimaryDisplay(), b = d.bounds;
  let p = { x: Math.round(b.x + Math.min(1, Math.max(0, x)) * (b.width - 1)), y: Math.round(b.y + Math.min(1, Math.max(0, y)) * (b.height - 1)) };
  if (process.platform === 'win32') p = screen.dipToScreenPoint(p);
  return p;
}
const KEYS = { Enter: 'enter', Backspace: 'backspace', Tab: 'tab', Escape: 'escape', Delete: 'delete', ArrowLeft: 'left',
  ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down', Home: 'home', End: 'end' };
const pressed = new Set();
function inject(ev) {
  // disegno a mano libera: solo sopra lo schermo, nessun clic sul computer
  if (ev.t === 'draw' || ev.t === 'clear' || ev.t === 'undo') { toOverlay(ev); return; }
  if (ev.t === 'draw-ptr') { toOverlay({ t: ev.a === 'd' ? 'down' : ev.a === 'u' ? 'up' : 'move', x: ev.x, y: ev.y, id: ev.id }); return; }
  // ricerca sul web chiesta dall'iPad o dalla LIM (scrittura a mano, cerchia e cerca): apre solo una ricerca Google
  // OPS: mostra il vero desktop di Windows di questo PC (come la sorgente OPS di una LIM)
  if (ev.t === 'show-desktop' || ev.t === 'ops') { startOps(); return; }
  if (ev.t === 'search') {
    const q = String(ev.q || '').trim().slice(0, 300);
    const now = Date.now();
    if (q && now - (inject.lastSearch || 0) > 1500) { inject.lastSearch = now; shell.openExternal('https://www.google.com/search?q=' + encodeURIComponent(q)); }
    return;
  }
  if (ev.t === 'down' || ev.t === 'move' || ev.t === 'up') {
    const last = inject.last || { x: 0.5, y: 0.5 };
    const x = ev.x ?? last.x, y = ev.y ?? last.y; inject.last = { x, y };
    toOverlay({ t: ev.t, x, y, id: ev.id || 0 });   // cerchio dove si tocca
  }
  const r = getRobot(); if (!r || !canInject()) return;
  try {
    const btn = ev.b === 2 ? 'right' : 'left';
    switch (ev.t) {
      case 'move': { const p = toScreen(ev.x, ev.y); r.moveMouse(p.x, p.y); break; }
      case 'down': { const p = toScreen(ev.x, ev.y); r.moveMouse(p.x, p.y); r.mouseToggle('down', btn); pressed.add(btn); break; }
      case 'up': if (pressed.has(btn)) { r.mouseToggle('up', btn); pressed.delete(btn); } break;
      case 'scroll': {
        const u = isMac ? 40 : 120, dx = Math.max(-10, Math.min(10, ev.dx | 0)), dy = Math.max(-10, Math.min(10, ev.dy | 0));
        if (dx || dy) r.scrollMouse(isMac ? -dx * u : dx * u, dy * u);
        break;
      }
      case 'text': if (ev.s) r.typeString(String(ev.s).slice(0, 500)); break;
      case 'key': {
        const k = KEYS[ev.k] || (String(ev.k || '').length === 1 ? String(ev.k).toLowerCase() : null);
        if (!k) break;
        if (ev.mod === 'cmd' || ev.mod === 'ctrl') r.keyTap(k, isMac ? 'command' : 'control'); else r.keyTap(k);
        break;
      }
    }
  } catch (e) { console.error('input', e.message); }
}
function releaseAll() { const r = getRobot(); if (r) { for (const b of pressed) { try { r.mouseToggle('up', b); } catch {} } } pressed.clear(); }

// ------------------------------------------------------------------ aggiornamento automatico (senza Terminale)
const RELEASE = 'https://github.com/u6560689107-create/castboard/releases/download/app/';
function newer(a, b) {   // a > b ?
  const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); }
  return false;
}
async function checkUpdate(manual) {
  try {
    const r = await net.fetch(RELEASE + 'version.json', { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const v = await r.json();
    if (!newer(v.version, app.getVersion())) {
      if (prefs.updTried) { prefs.updTried = null; savePrefs(); }
      if (manual) dialog.showMessageBox({ message: 'CastBoard è aggiornata', detail: 'Versione ' + app.getVersion() });
      return;
    }
    // l'aggiornamento a questa versione è già stato provato e l'app è ancora vecchia: niente giri infiniti
    if (!manual && prefs.updTried === v.version) {
      if (prefs.updFailShown === v.version) return;
      prefs.updFailShown = v.version; savePrefs();
      const { response } = await dialog.showMessageBox({ type: 'warning', buttons: ['Scarica a mano', 'Più tardi'], defaultId: 0, cancelId: 1,
        message: 'L\'aggiornamento automatico non è riuscito',
        detail: 'Stai usando la versione ' + app.getVersion() + '. Scarica il file .zip, aprilo e trascina CastBoard nella cartella Applicazioni, sostituendo quella vecchia. Poi apri CastBoard da Applicazioni.' });
      if (response === 0) shell.openExternal('https://github.com/u6560689107-create/castboard/releases/tag/app');
      return;
    }
    const { response } = await dialog.showMessageBox({ type: 'info', buttons: ['Aggiorna ora', 'Più tardi'], defaultId: 0, cancelId: 1,
      message: 'È disponibile una nuova versione di CastBoard (' + v.version + ')',
      detail: (v.notes || '') + '\nCastBoard si chiuderà, si aggiornerà da sola e si riaprirà.' });
    if (response === 0) { prefs.updTried = v.version; savePrefs(); await installUpdate(); }
  } catch (e) { if (manual) dialog.showErrorBox('CastBoard', 'Impossibile controllare gli aggiornamenti: ' + e.message); }
}
async function installUpdate() {
  const os = require('os'), { spawn } = require('child_process');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'castboard-upd-'));
  const prog = new BrowserWindow({ width: 380, height: 140, resizable: false, minimizable: false, title: 'CastBoard',
    backgroundColor: '#08173a', autoHideMenuBar: true });
  prog.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent('<body style="font-family:-apple-system,Segoe UI,sans-serif;background:#08173a;color:#eaf1ff;display:grid;place-items:center;height:90vh;margin:0"><div>⏳ Scarico l\'aggiornamento…</div></body>'));
  try {
    if (isMac) {
      const file = 'CastBoard-Mac-' + (process.arch === 'arm64' ? 'AppleSilicon' : 'Intel') + '.zip';
      const r = await net.fetch(RELEASE + file); if (!r.ok) throw new Error('HTTP ' + r.status);
      const zip = path.join(tmp, file); fs.writeFileSync(zip, Buffer.from(await r.arrayBuffer()));
      await new Promise((ok, ko) => spawn('ditto', ['-x', '-k', zip, tmp]).on('exit', (c) => c === 0 ? ok() : ko(new Error('estrazione non riuscita'))));
      // dove mettere la nuova versione: al posto di quella attuale, ma mai nella copia di sola lettura che
      // macOS usa per le app aperte da Download («App Translocation»): lì va nella cartella Applicazioni
      const cur = path.resolve(path.dirname(app.getPath('exe')), '..', '..');           // …/CastBoard.app
      const writable = (d) => { try { fs.accessSync(d, fs.constants.W_OK); return true; } catch { return false; } };
      let target = cur;
      if (/AppTranslocation|\/Volumes\//.test(cur) || !writable(path.dirname(cur))) {
        target = writable('/Applications') ? '/Applications/CastBoard.app' : path.join(os.homedir(), 'Applications', 'CastBoard.app');
      }
      const log = path.join(app.getPath('userData'), 'aggiornamento.log');
      const sh = path.join(tmp, 'aggiorna.sh');
      fs.writeFileSync(sh, `#!/bin/bash
exec >"${log}" 2>&1
while kill -0 ${process.pid} 2>/dev/null; do sleep 0.3; done
mkdir -p "$(dirname "${target}")"
rm -rf "${target}.old"; [ -d "${target}" ] && mv "${target}" "${target}.old"
if ditto "${tmp}/CastBoard.app" "${target}"; then
  rm -rf "${target}.old"; xattr -cr "${target}"
  echo "ok ${target}"
else
  echo "copia non riuscita"; rm -rf "${target}"; [ -d "${target}.old" ] && mv "${target}.old" "${target}"
fi
open "${target}"
`);
      spawn('/bin/bash', [sh], { detached: true, stdio: 'ignore' }).unref();
    } else {
      const r = await net.fetch(RELEASE + 'CastBoard-Windows-Setup.exe'); if (!r.ok) throw new Error('HTTP ' + r.status);
      const exe = path.join(tmp, 'CastBoard-Setup.exe'); fs.writeFileSync(exe, Buffer.from(await r.arrayBuffer()));
      spawn(exe, [], { detached: true, stdio: 'ignore' }).unref();
    }
    app.quit();
  } catch (e) {
    try { prog.close(); } catch {}
    dialog.showErrorBox('CastBoard', 'Aggiornamento non riuscito: ' + e.message);
  }
}

// ------------------------------------------------------------------ IPC
ipcMain.handle('info', () => ({
  platform: process.platform, version: app.getVersion(), prefs,
  computerName: require('os').hostname().replace(/\.local$/, ''), limRunning: !!limWin
}));
ipcMain.handle('set-prefs', (_e, p) => { Object.assign(prefs, p || {}); savePrefs(); return prefs; });
ipcMain.handle('mode', (_e, m) => {
  if (m === 'lim') return startLim();
  if (m === 'share') { if (limWin && limWin.isFullScreen()) limWin.setFullScreen(false); openShare(); if (home) home.hide(); return; }
  if (m === 'fullscreen') { if (limWin) limWin.setFullScreen(!limWin.isFullScreen()); return; }
  if (m === 'home') openHome();
});
ipcMain.handle('lims', () => { startDiscovery(); return limList(); });
ipcMain.handle('local-server', async () => {
  const l = await ensureServer(); pushLims();
  return { name: l.name + ' (questo computer)', host: '127.0.0.1', port: l.httpPort, https: l.httpsPort, self: true, pin: server.PIN };
});
ipcMain.handle('watch', (_e, lim, pin) => openWatch(lim, pin));
ipcMain.handle('screens', async () => {
  const srcs = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 320, height: 180 } });
  return srcs.map((s, i) => ({ id: s.id, name: srcs.length > 1 ? 'Schermo ' + (i + 1) : 'Schermo intero', thumb: s.thumbnail.toDataURL() }));
});
ipcMain.handle('set-capture', (_e, c) => { Object.assign(capture, c || {}); return true; });
ipcMain.handle('awake', (_e, on) => { keepAwake(!!on || !!limWin); return true; });
ipcMain.handle('permissions', () => {
  const robotOk = !!getRobot();
  if (!isMac) return { screen: 'granted', accessibility: true, robot: robotOk };
  return { screen: systemPreferences.getMediaAccessStatus('screen'), accessibility: systemPreferences.isTrustedAccessibilityClient(false), robot: robotOk };
});
/** macOS lega i permessi alla singola versione dell'app (app non registrata presso Apple):
 *  cancella la voce vecchia di CastBoard e chiede di nuovo il permesso, così basta un interruttore. */
function resetPermission(kind) {
  if (!isMac) return Promise.resolve();
  const { execFile } = require('child_process');
  return new Promise((r) => execFile('/usr/bin/tccutil', ['reset', kind, 'eu.castboard.desktop'], () => r()));
}
ipcMain.handle('open-settings', async (_e, what) => {
  if (!isMac) return;
  const pane = what === 'screen' ? 'Privacy_ScreenCapture' : 'Privacy_Accessibility';
  if (what !== 'screen') {
    if (!systemPreferences.isTrustedAccessibilityClient(false)) await resetPermission('Accessibility');
    systemPreferences.isTrustedAccessibilityClient(true);   // mostra la richiesta di macOS con «Apri Impostazioni di Sistema»
  }
  shell.openExternal('x-apple.systempreferences:com.apple.preference.security?' + pane);
});
ipcMain.on('input', (_e, ev) => inject(ev));
ipcMain.handle('ops-show', () => { openOps(); return true; });
ipcMain.handle('ops-client', () => { openOpsClient(false); return true; });
ipcMain.handle('ops-client-save', (_e, c) => {
  const cur = prefs.opsClient || {};
  const n = { ...cur };
  if (c && typeof c === 'object') {
    if (typeof c.code === 'string' && /^\d{6}$/.test(c.code)) n.code = c.code;
    if (typeof c.name === 'string') n.name = c.name.slice(0, 40);
    for (const k of ['auto', 'audio', 'on']) if (typeof c[k] === 'boolean') n[k] = c[k];
  }
  prefs.opsClient = n; savePrefs();
  setAutostart(n.auto !== false && n.on);
  return n;
});
ipcMain.handle('ops-start', () => { startOps(); return true; });
ipcMain.handle('ops-status', () => ({ mac: isMac, arch: ops.hostArch(), utm: !!ops.utmPath(), created: !!prefs.opsCreated, free: ops.freeGB(), iso: prefs.opsIso || null }));
ipcMain.handle('ops-pick', async () => {
  const r = await dialog.showOpenDialog(opsWin || undefined, { title: 'Scegli il file ISO di Windows 11', filters: [{ name: 'Immagine disco ISO', extensions: ['iso'] }], properties: ['openFile'] });
  if (r.canceled || !r.filePaths[0]) return null;
  const f = r.filePaths[0];
  return { file: f, name: path.basename(f), arch: ops.isoArch(f), size: fs.statSync(f).size };
});
ipcMain.handle('ops-setup', async (e, iso) => {
  const send = (t, p) => { if (!e.sender.isDestroyed()) e.sender.send('ops-step', { t, p }); };
  try {
    if (typeof iso !== 'string' || !fs.existsSync(iso)) throw new Error('file ISO non trovato');
    const r = await ops.setup(iso, send);
    prefs.opsCreated = true; prefs.opsFixed = true; prefs.opsIso = iso; savePrefs();
    return { ok: true, ...r };
  } catch (err) { return { ok: false, error: err.message, iso: err.iso }; }
});
async function opsOpenFixed() {
  if (!prefs.opsFixed) { try { await ops.repair(); prefs.opsFixed = true; savePrefs(); } catch {} }   // PC Windows creati con la versione precedente
  await ops.open();
}
ipcMain.handle('ops-open', async () => { try { await opsOpenFixed(); return { ok: true }; } catch (err) { return { ok: false, error: err.message }; } });
ipcMain.handle('ops-repair', async (e) => {
  const send = (t) => { if (!e.sender.isDestroyed()) e.sender.send('ops-step', { t }); };
  try { await ops.repair(send); prefs.opsFixed = true; savePrefs(); send('Avvio Windows 11…'); await ops.open(); return { ok: true }; }
  catch (err) { return { ok: false, error: err.message }; }
});
ipcMain.handle('ops-link', (_e, which) => {
  if (which === 'automation') { resetAutomation(); return shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Automation'); }
  if (ops.MS_ISO[which]) return shell.openExternal(ops.MS_ISO[which]);
});
function resetAutomation() { try { require('child_process').execFile('tccutil', ['reset', 'AppleEvents', 'eu.castboard.desktop'], () => {}); } catch {} }
ipcMain.on('release-all', () => { releaseAll(); closeOverlay(); });

// ------------------------------------------------------------------ avvio
app.whenReady().then(async () => {
  loadPrefs();
  setupCapture();
  const tmpl = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    { label: 'CastBoard', submenu: [
      { label: 'Condividi lo schermo…', accelerator: 'CmdOrCtrl+Shift+S', click: () => openShare() },
      { label: 'Guarda una LIM…', click: () => openHome() },
      { label: 'Modalità OPS (questo PC come OPS della LIM)…', accelerator: 'CmdOrCtrl+Shift+O', click: () => openOpsClient(false) },
      ...(isMac ? [{ label: 'Windows 11 in macchina virtuale (UTM)…', click: () => openOps() }] : []),
      { label: 'Cancella i disegni', accelerator: 'CmdOrCtrl+Shift+K', click: () => { if (overlay) toOverlay({ t: 'clear' }); } },
      { label: 'Controlla aggiornamenti…', click: () => checkUpdate(true) },
      { label: 'Schermo intero', accelerator: isMac ? 'Ctrl+Cmd+F' : 'F11', click: () => { if (limWin) limWin.setFullScreen(!limWin.isFullScreen()); } },
      { type: 'separator' }, { role: 'quit', label: 'Esci da CastBoard' }] },
    { role: 'editMenu' }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(tmpl));
  globalShortcut.register('CmdOrCtrl+Shift+E', () => { if (limWin && limWin.isFullScreen()) limWin.setFullScreen(false); });
  startDiscovery();
  // Nuova versione: le voci di Accessibilità della versione precedente non valgono più → ripulisci
  if (isMac && prefs.lastVersion !== app.getVersion()) {
    if (prefs.lastVersion && !systemPreferences.isTrustedAccessibilityClient(false)) resetPermission('Accessibility');
    prefs.lastVersion = app.getVersion(); savePrefs();
  }
  // aperta da Download o da un disco: proponi di spostarla in Applicazioni (così gli aggiornamenti funzionano)
  if (isMac && app.isPackaged && !app.isInApplicationsFolder() && !prefs.noMove) {
    const { response } = await dialog.showMessageBox({ type: 'question', buttons: ['Sposta in Applicazioni', 'Non ora'], defaultId: 0, cancelId: 1,
      message: 'Sposto CastBoard nella cartella Applicazioni?',
      detail: 'Così si apre sempre la versione giusta e gli aggiornamenti si installano da soli.' });
    if (response === 0) { try { if (app.moveToApplicationsFolder({ conflictHandler: () => true })) return; } catch (e) { dialog.showErrorBox('CastBoard', 'Non sono riuscito a spostarla: ' + e.message); } }
    else { prefs.noMove = true; savePrefs(); }
  }
  // PC usato come OPS: all'accensione riparte la Modalità OPS invece della schermata LIM
  if (process.argv.includes('--ops') || (prefs.opsClient && prefs.opsClient.on && prefs.opsClient.code)) { openOpsClient(process.argv.includes('--ops')); setTimeout(() => checkUpdate(false), 4000); return; }
  startLim();   // si apre direttamente sulla schermata della LIM (IP, MAC, PIN, QR)
  setTimeout(() => checkUpdate(false), 4000);
});
app.on('second-instance', () => { if (limWin) limWin.show(); else openHome(); });
app.on('activate', () => { if (!home && !limWin && !shareWin) openHome(); });
app.on('window-all-closed', () => { app.quit(); });
app.on('will-quit', () => { globalShortcut.unregisterAll(); releaseAll(); try { server && server.stop(); } catch {} try { bonjour && bonjour.destroy(); } catch {} });

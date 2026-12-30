'use strict';
// OPS · Windows 11 su Mac: Windows gira in una macchina virtuale di UTM (gratuito),
// creata dall'app con il file ISO scelto da chi usa il Mac. CastBoard non contiene Windows.
const { app, net } = require('electron');
const fs = require('fs'), path = require('path'), os = require('os');
const { execFile } = require('child_process');

const VM_NAME = 'Windows 11 OPS';
const UTM_DMG = 'https://github.com/utmapp/UTM/releases/latest/download/UTM.dmg';
const TOOLS_ISO = 'https://getutm.app/downloads/utm-guest-tools-latest.iso';
const MS_ISO = { arm64: 'https://www.microsoft.com/it-it/software-download/windows11arm64', x64: 'https://www.microsoft.com/it-it/software-download/windows11' };

function run(cmd, args, timeout = 0) {
  return new Promise((ok) => execFile(cmd, args, { timeout, maxBuffer: 4 << 20 }, (e, out, err) => ok({ code: e ? (e.code || 1) : 0, out: String(out || '').trim(), err: String(err || e && e.message || '').trim() })));
}
const osa = (script, timeout = 120000) => run('osascript', ['-e', script], timeout);
const q = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');

function utmPath() {
  for (const p of ['/Applications/UTM.app', path.join(os.homedir(), 'Applications', 'UTM.app')]) if (fs.existsSync(p)) return p;
  return null;
}
function freeGB() { try { const s = fs.statfsSync(os.homedir()); return Math.floor(s.bavail * s.bsize / 2 ** 30); } catch { return null; } }
const hostArch = () => (process.arch === 'arm64' ? 'arm64' : 'x64');

// Riconosce se il file ISO è per processori ARM (Mac Apple Silicon) o x64 (Mac Intel)
function isoArch(file) {
  let fd; try { fd = fs.openSync(file, 'r'); } catch { return null; }
  try {
    const size = fs.fstatSync(fd).size, chunk = Buffer.alloc(4 << 20);
    let tail = '';
    for (let pos = 0; pos < Math.min(size, 96 << 20); pos += chunk.length) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, pos); if (!n) break;
      const s = tail + chunk.toString('latin1', 0, n).toLowerCase();
      if (s.includes('bootaa64.efi')) return 'arm64';
      if (s.includes('bootx64.efi')) return 'x64';
      tail = s.slice(-32);
    }
    return null;
  } finally { fs.closeSync(fd); }
}

async function download(url, dest, onPct) {
  const r = await net.fetch(url);
  if (!r.ok || !r.body) throw new Error('download non riuscito (' + r.status + ')');
  const total = +r.headers.get('content-length') || 0, out = fs.createWriteStream(dest), rd = r.body.getReader();
  let got = 0, last = -1;
  for (;;) {
    const { done, value } = await rd.read(); if (done) break;
    got += value.length;
    if (!out.write(Buffer.from(value))) await new Promise((ok) => out.once('drain', ok));
    const p = total ? Math.floor(got * 100 / total) : -1; if (p !== last) { last = p; onPct && onPct(p, got); }
  }
  await new Promise((ok, ko) => out.end((e) => e ? ko(e) : ok()));
}

async function installUtm(step) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'castboard-utm-')), dmg = path.join(tmp, 'UTM.dmg'), mnt = path.join(tmp, 'mnt');
  step('Scarico UTM (programma gratuito per le macchine virtuali)…');
  await download(UTM_DMG, dmg, (p) => step(null, p));
  step('Installo UTM…');
  fs.mkdirSync(mnt);
  let r = await run('hdiutil', ['attach', '-nobrowse', '-noautoopen', '-quiet', '-mountpoint', mnt, dmg], 180000);
  if (r.code) throw new Error('non riesco ad aprire il file di UTM');
  try {
    r = await run('ditto', [path.join(mnt, 'UTM.app'), '/Applications/UTM.app'], 300000);
    if (r.code) {   // senza permessi su Applicazioni: nella cartella Applicazioni personale
      fs.mkdirSync(path.join(os.homedir(), 'Applications'), { recursive: true });
      r = await run('ditto', [path.join(mnt, 'UTM.app'), path.join(os.homedir(), 'Applications', 'UTM.app')], 300000);
      if (r.code) throw new Error('non riesco a copiare UTM');
    }
  } finally { await run('hdiutil', ['detach', mnt, '-quiet', '-force'], 60000); fs.rmSync(tmp, { recursive: true, force: true }); }
}

async function vmState() {
  if (!utmPath()) return 'no-utm';
  const r = await osa(`tell application "UTM"
  if exists virtual machine named "${VM_NAME}" then
    return (status of virtual machine named "${VM_NAME}") as text
  end if
  return "none"
end tell`, 60000);
  return r.code ? 'error' : r.out || 'none';
}

function vmScript(iso, tools, arm, full) {
  const mem = Math.min(8192, Math.max(4096, Math.floor(os.totalmem() / 2 ** 20 / 2)));
  const cpus = Math.max(2, Math.min(8, Math.floor(os.cpus().length / 2)));
  const cd = arm ? 'USB' : 'IDE';
  const drives = [`{removable:true, interface:${cd}, source:iso}`];
  if (tools) drives.push(`{removable:true, interface:${cd}, source:tools}`);
  drives.push('{interface:NVMe, guest size:65536}');
  // full = 2: schermo, rete e audio; 1: solo schermo (versioni di UTM con meno opzioni)
  const disp = arm ? ', displays:{{hardware:"virtio-ramfb", dynamic resolution:true}}' : ', displays:{{hardware:"virtio-vga", dynamic resolution:true}}';
  const rest = arm ? ', network interfaces:{{hardware:"virtio-net-pci", mode:shared}}, sound devices:{{hardware:"intel-hda"}}'
    : ', network interfaces:{{hardware:"e1000", mode:shared}}, sound devices:{{hardware:"intel-hda"}}';
  const extra = full >= 2 ? disp + rest : disp;
  return `tell application "UTM"
  set iso to POSIX file "${q(iso)}"
  ${tools ? `set tools to POSIX file "${q(tools)}"` : ''}
  set vm to make new virtual machine with properties {backend:qemu, configuration:{name:"${VM_NAME}", architecture:"${arm ? 'aarch64' : 'x86_64'}"${arm ? '' : ', machine:"q35"'}, memory:${mem}, cpu cores:${cpus}, hypervisor:true, uefi:true, tpm:true, rng device:true, drives:{${drives.join(', ')}}${extra}}}
  return id of vm
end tell`;
}

// Prepara tutto: UTM, driver per Windows, macchina virtuale con l'ISO, avvio
async function setup(iso, step) {
  if (process.platform !== 'darwin') throw new Error('serve un Mac');
  const ia = isoArch(iso), arm = hostArch() === 'arm64';
  if (ia && ia !== hostArch()) throw Object.assign(new Error('iso-arch'), { iso: ia });
  const free = freeGB(); if (free != null && free < 30) throw new Error(`servono almeno 30 GB liberi sul disco (ora ${free} GB)`);
  if (!utmPath()) await installUtm(step);
  const st = await vmState();
  if (st !== 'none' && st !== 'error' && st !== 'no-utm') { step('Il PC Windows esiste già: lo avvio…'); await open(); return { existed: true }; }
  let tools = path.join(app.getPath('userData'), 'utm-guest-tools.iso');
  if (!fs.existsSync(tools)) {
    step('Scarico i driver per Windows (mouse, rete, schermo)…');
    try { await download(TOOLS_ISO, tools + '.part', (p) => step(null, p)); fs.renameSync(tools + '.part', tools); } catch { tools = null; }
  }
  step('Creo il PC Windows 11 (macOS può chiederti di consentire a CastBoard di controllare UTM: premi OK)…');
  let r = await osa(vmScript(iso, tools, arm, 2));
  if (r.code && !/-1743|not allowed/i.test(r.err)) r = await osa(vmScript(iso, tools, arm, 1));   // versioni di UTM con meno opzioni
  if (r.code) {
    if (/-1743|not allowed|non autorizz/i.test(r.err)) throw new Error('automation');
    throw new Error('UTM non ha creato il PC Windows: ' + r.err.slice(0, 200));
  }
  try { await repair(step); } catch (e) { step('Attenzione: ' + e.message); }
  step('Avvio Windows 11…');
  await open();
  return { created: true };
}

// UTM a volte ignora il tipo di collegamento dei dischi chiesto da AppleScript (disco «IDE»: sui Mac con chip
// Apple non esiste). Qui si sistema direttamente la configurazione del PC Windows, con UTM chiuso.
const BUNDLE = path.join(os.homedir(), 'Library', 'Containers', 'com.utmapp.UTM', 'Data', 'Documents', VM_NAME + '.utm');
async function repair(step) {
  const plist = path.join(BUNDLE, 'config.plist');
  if (!fs.existsSync(plist)) throw new Error('non trovo il PC Windows in UTM (' + BUNDLE + ')');
  step && step('Chiudo UTM per sistemare il PC Windows…');
  await osa(`tell application "UTM"
  try
    if status of virtual machine named "${VM_NAME}" is not stopped then stop virtual machine named "${VM_NAME}" by force
  end try
  quit
end tell`, 60000);
  for (let i = 0; i < 40; i++) { const r = await run('pgrep', ['-x', 'UTM']); if (r.code) break; await new Promise((ok) => setTimeout(ok, 250)); }
  const j = await run('plutil', ['-convert', 'json', '-o', '-', plist]);
  if (j.code) throw new Error(/not permitted|denied/i.test(j.err) ? 'macOS non permette a CastBoard di aprire i dati di UTM: quando compare la richiesta «accedere ai dati di altre app» premi Consenti, poi riprova' : 'non riesco a leggere la configurazione di UTM');
  const cfg = JSON.parse(j.out), arm = /aarch64|arm/i.test((cfg.System && cfg.System.Architecture) || '') || hostArch() === 'arm64';
  const set = (k, t, v) => run('plutil', ['-replace', k, '-' + t, String(v), plist]);
  const drives = Array.isArray(cfg.Drive) ? cfg.Drive : [];
  step && step('Imposto il disco NVMe e i dischi di installazione USB…');
  for (let i = 0; i < drives.length; i++) {
    const d = drives[i], cd = /cd/i.test(d.ImageType || '') || d.ReadOnly === true;
    const want = cd ? (arm ? 'USB' : 'IDE') : 'NVMe';
    if (d.Interface !== want) await set(`Drive.${i}.Interface`, 'string', want);
  }
  if (cfg.QEMU) { await set('QEMU.TPMDevice', 'bool', 'YES'); await set('QEMU.UEFIBoot', 'bool', 'YES'); }
  return { drives: drives.length };
}

async function open() {
  const r = await osa(`tell application "UTM"
  set vm to virtual machine named "${VM_NAME}"
  if status of vm is stopped then start vm
  if status of vm is paused then start vm
  activate
end tell`, 60000);
  if (r.code) throw new Error(/-1743|not allowed/i.test(r.err) ? 'automation' : 'non riesco ad avviare Windows: ' + r.err.slice(0, 200));
}

module.exports = { VM_NAME, MS_ISO, utmPath, freeGB, hostArch, isoArch, vmState, setup, open, repair, _vmScript: vmScript };

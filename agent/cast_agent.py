#!/usr/bin/env python3
"""
CastBoard agente — da avviare sul PC che condivide lo schermo.

1. Riceve i tocchi fatti sulla LIM e li esegue sul PC (clic, trascinamento,
   tasto destro, scorrimento a due dita / rotellina).
2. Impedisce a schermo e PC di andare in standby finché è in esecuzione, così la
   condivisione di immagine e audio non si interrompe.

Uso:
    pip install websockets pynput screeninfo
    python cast_agent.py --server https://192.168.1.20:8443 --pin 1234 --id ABCD

Opzioni utili:
    --monitor N      monitor da comandare (0 = principale; vedi --list-monitors)
    --geometry WxH+X+Y   area dello schermo a mano, es. 1920x1080+0+0
    --no-keep-awake  non bloccare lo standby
    --dry-run        stampa i tocchi invece di muovere il mouse (per prova)
"""
import argparse
import asyncio
import json
import platform
import signal
import ssl
import subprocess
import sys
import time

SYSTEM = platform.system()

# Su Windows le coordinate devono essere in pixel reali (non scalati dal DPI).
if SYSTEM == 'Windows':
    try:
        import ctypes
        ctypes.windll.shcore.SetProcessDpiAwareness(2)
    except Exception:
        try:
            ctypes.windll.user32.SetProcessDPIAware()
        except Exception:
            pass

try:
    import websockets
except ImportError:
    sys.exit('Manca il modulo "websockets". Esegui:  pip install websockets pynput screeninfo')


# ---------------------------------------------------------------- monitor
class Area:
    def __init__(self, x, y, w, h):
        self.x, self.y, self.w, self.h = x, y, w, h

    def __str__(self):
        return f'{self.w}x{self.h}+{self.x}+{self.y}'


def list_monitors():
    try:
        from screeninfo import get_monitors
        mons = list(get_monitors())
        mons.sort(key=lambda m: (not getattr(m, 'is_primary', False), m.x, m.y))
        return [Area(m.x, m.y, m.width, m.height) for m in mons]
    except Exception:
        pass
    if SYSTEM == 'Windows':
        import ctypes
        u = ctypes.windll.user32
        return [Area(0, 0, u.GetSystemMetrics(0), u.GetSystemMetrics(1))]
    return []


def pick_area(args):
    if args.geometry:
        import re
        g = re.fullmatch(r'\s*(\d+)[xX](\d+)([+-]\d+)([+-]\d+)\s*', args.geometry)
        if g:
            w, h, x, y = (int(v) for v in g.groups())
            return Area(x, y, w, h)
        else:
            sys.exit('Formato --geometry non valido. Esempio: 1920x1080+0+0')
    mons = list_monitors()
    if not mons:
        print('! Impossibile leggere la risoluzione: uso 1920x1080. Indica --geometry se serve.')
        return Area(0, 0, 1920, 1080)
    if args.monitor >= len(mons):
        sys.exit(f'Monitor {args.monitor} inesistente. Disponibili: 0..{len(mons) - 1}')
    return mons[args.monitor]


# ---------------------------------------------------------------- input
class Input:
    def __init__(self, area, dry):
        self.area, self.dry = area, dry
        self.pressed = set()
        if not dry:
            try:
                from pynput.mouse import Controller, Button
            except ImportError:
                sys.exit('Manca il modulo "pynput". Esegui:  pip install pynput')
            self.m = Controller()
            self.B = {0: Button.left, 2: Button.right, 1: Button.middle}
            from pynput.keyboard import Controller as KB, Key
            self.kb = KB()
            self.Key = Key
            self.KEYS = {'Enter': Key.enter, 'Backspace': Key.backspace, 'Tab': Key.tab, 'Escape': Key.esc,
                         'Delete': Key.delete, 'ArrowLeft': Key.left, 'ArrowRight': Key.right,
                         'ArrowUp': Key.up, 'ArrowDown': Key.down, 'Home': Key.home, 'End': Key.end}

    def _pt(self, ev):
        x = min(1.0, max(0.0, float(ev.get('x', 0))))
        y = min(1.0, max(0.0, float(ev.get('y', 0))))
        return (round(self.area.x + x * (self.area.w - 1)), round(self.area.y + y * (self.area.h - 1)))

    def handle(self, ev):
        t = ev.get('t')
        b = int(ev.get('b', 0)) if ev.get('b') in (0, 1, 2) else 0
        if self.dry:
            print('tocco', json.dumps(ev), '->', self._pt(ev) if 'x' in ev else '')
            return
        if t == 'move':
            self.m.position = self._pt(ev)
        elif t == 'down':
            self.m.position = self._pt(ev)
            time.sleep(0.008)
            self.m.press(self.B[b]); self.pressed.add(b)
        elif t == 'up':
            if b in self.pressed:
                self.m.release(self.B[b]); self.pressed.discard(b)
        elif t == 'scroll':
            dx, dy = int(ev.get('dx', 0)), int(ev.get('dy', 0))
            if dx or dy:
                self.m.scroll(max(-10, min(10, dx)), max(-10, min(10, dy)))
        elif t == 'text':                       # testo dalla tastiera della LIM o del tablet
            s = str(ev.get('s', ''))[:500]
            if s:
                self.kb.type(s)
        elif t == 'key':
            k = str(ev.get('k', ''))
            target = self.KEYS.get(k) or (k if len(k) == 1 else None)
            if target is None:
                return
            mod = ev.get('mod')
            modkey = None
            if mod in ('cmd', 'ctrl'):            # Copia/Incolla…: Cmd su Mac, Ctrl su Windows/Linux
                modkey = self.Key.cmd if (mod == 'cmd' and SYSTEM == 'Darwin') else self.Key.ctrl
            if modkey:
                with self.kb.pressed(modkey):
                    self.kb.press(target); self.kb.release(target)
            else:
                self.kb.press(target); self.kb.release(target)

    def release_all(self):
        if self.dry:
            return
        for b in list(self.pressed):
            try:
                self.m.release(self.B[b])
            except Exception:
                pass
        self.pressed.clear()


# ---------------------------------------------------------------- standby
class KeepAwake:
    """Tiene acceso schermo e sistema finché l'agente è in esecuzione."""

    def __init__(self):
        self.proc = None
        self.ok = False

    def start(self):
        try:
            if SYSTEM == 'Windows':
                import ctypes
                ES_CONTINUOUS, ES_SYSTEM_REQUIRED, ES_DISPLAY_REQUIRED = 0x80000000, 0x1, 0x2
                self.ok = bool(ctypes.windll.kernel32.SetThreadExecutionState(
                    ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED))
            elif SYSTEM == 'Darwin':
                import os
                self.proc = subprocess.Popen(['caffeinate', '-dimsu', '-w', str(os.getpid())])
                self.ok = True
            else:
                for cmd in (['systemd-inhibit', '--what=idle:sleep', '--who=CastBoard',
                             '--why=Condivisione schermo', 'sleep', 'infinity'],):
                    try:
                        self.proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                        self.ok = True
                        break
                    except FileNotFoundError:
                        pass
                try:
                    subprocess.run(['xset', 's', 'off', '-dpms'], stderr=subprocess.DEVNULL, timeout=3)
                except Exception:
                    pass
        except Exception as e:
            print('! Blocco standby non riuscito:', e)
        print('• Standby bloccato: schermo e PC restano attivi' if self.ok else '! Standby non bloccato')

    def refresh(self):
        if SYSTEM == 'Windows' and self.ok:
            import ctypes
            ctypes.windll.kernel32.SetThreadExecutionState(0x80000000 | 0x1 | 0x2)

    def stop(self):
        if SYSTEM == 'Windows' and self.ok:
            import ctypes
            ctypes.windll.kernel32.SetThreadExecutionState(0x80000000)
        if self.proc:
            self.proc.terminate()
        if SYSTEM == 'Linux':
            try:
                subprocess.run(['xset', 's', 'on', '+dpms'], stderr=subprocess.DEVNULL, timeout=3)
            except Exception:
                pass


# ---------------------------------------------------------------- rete
async def run(args, inp, awake):
    url = args.server.rstrip('/')
    url = url.replace('https://', 'wss://').replace('http://', 'ws://') + '/ws'
    ctx = None
    if url.startswith('wss://'):
        ctx = ssl.create_default_context()
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE   # certificato autofirmato della LIM, rete locale
    delay = 1
    while True:
        try:
            async with websockets.connect(url, ssl=ctx, ping_interval=15, ping_timeout=20,
                                          open_timeout=8, max_size=2 ** 20) as ws:
                await ws.send(json.dumps({'type': 'hello', 'role': 'agent', 'pin': args.pin, 'senderId': args.id}))
                delay = 1
                async for raw in ws:
                    m = json.loads(raw)
                    if m.get('type') == 'input':
                        try:
                            inp.handle(m.get('ev') or {})
                        except Exception as e:
                            print('! errore input:', e)
                    elif m.get('type') == 'welcome':
                        print(f'• Collegato alla LIM ({args.server}) come agente di {args.id}. Tocca la LIM per comandare questo PC.')
                        if not m.get('senderOnline'):
                            print('  (la condivisione dello schermo non è ancora attiva: avviala dal browser)')
                    elif m.get('type') == 'error':
                        code = m.get('code')
                        if code == 'bad-pin':
                            print('! PIN errato. Controlla il PIN sulla LIM (se è cambiato, riavvia con il nuovo).')
                        else:
                            print('! Errore dalla LIM:', code)
                        await asyncio.sleep(5)
                        break
        except (OSError, asyncio.TimeoutError, websockets.exceptions.WebSocketException) as e:
            print(f'… LIM non raggiungibile ({e.__class__.__name__}), riprovo tra {delay}s')
        inp.release_all()
        awake.refresh()
        await asyncio.sleep(delay)
        delay = min(delay * 2, 10)


async def heartbeat(awake):
    while True:
        await asyncio.sleep(30)
        awake.refresh()


async def main_async(args, inp, awake):
    await asyncio.gather(run(args, inp, awake), heartbeat(awake))


def main():
    ap = argparse.ArgumentParser(description='CastBoard agente: touch dalla LIM e blocco standby')
    ap.add_argument('--server', help='indirizzo della LIM, es. https://192.168.1.20:8443')
    ap.add_argument('--pin', help='PIN mostrato sulla LIM')
    ap.add_argument('--id', help='codice del dispositivo mostrato nella pagina di invio')
    ap.add_argument('--monitor', type=int, default=0)
    ap.add_argument('--geometry')
    ap.add_argument('--no-keep-awake', action='store_true')
    ap.add_argument('--dry-run', action='store_true')
    ap.add_argument('--list-monitors', action='store_true')
    args = ap.parse_args()

    if args.list_monitors:
        for i, m in enumerate(list_monitors()):
            print(f'{i}: {m}')
        return
    if not (args.server and args.pin and args.id):
        ap.error('servono --server, --pin e --id (li trovi nella pagina di invio)')
    args.id = args.id.upper()

    area = pick_area(args)
    print(f'• Area comandata: {area}' + (' (prova, nessun movimento reale)' if args.dry_run else ''))
    inp = Input(area, args.dry_run)
    awake = KeepAwake()
    if not args.no_keep_awake:
        awake.start()

    def bye(*_):
        inp.release_all(); awake.stop(); print('\nAgente chiuso.'); sys.exit(0)
    signal.signal(signal.SIGINT, bye)
    if hasattr(signal, 'SIGTERM'):
        signal.signal(signal.SIGTERM, bye)
    try:
        asyncio.run(main_async(args, inp, awake))
    finally:
        inp.release_all(); awake.stop()


if __name__ == '__main__':
    main()

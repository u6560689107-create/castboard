/*
 * CastBoard – tastiera per scrivere sul dispositivo condiviso.
 * Usata dalla LIM (receiver.html) e da telefoni/tablet (watch.html).
 * - Campo di testo: su tablet e telefoni apre la tastiera del dispositivo (con correttore e dettatura).
 * - Tastiera su schermo: per le LIM e i computer senza tastiera virtuale.
 * Invia eventi { t: 'text', s } e { t: 'key', k, mod } tramite opts.send.
 */
(function () {
  'use strict';
  const CSS = `
.ckb{position:fixed;left:0;right:0;bottom:0;z-index:80;background:rgba(10,18,38,.96);color:#e5edff;
  box-shadow:0 -.6rem 2rem rgba(0,0,0,.45);padding:.6rem .7rem calc(.6rem + env(safe-area-inset-bottom));font-family:inherit;user-select:none;-webkit-user-select:none}
.ckb[hidden]{display:none!important}
.ckb-top{display:flex;gap:.45rem;align-items:center}
.ckb-to{font-size:.8rem;color:#9fb3d9;white-space:nowrap;max-width:28%;overflow:hidden;text-overflow:ellipsis}
.ckb form{flex:1;display:flex;min-width:0}
.ckb-in{flex:1;min-width:0;font:inherit;font-size:16px;padding:.65rem .8rem;border-radius:.6rem;border:1px solid #33456b;background:#0f1a33;color:#fff;outline:none}
.ckb-in:focus{border-color:#3b82f6}
.ckb button{font:inherit;color:#e5edff;background:#1e2b4d;border:0;border-radius:.55rem;min-width:2.7rem;height:2.7rem;padding:0 .6rem;cursor:pointer;touch-action:manipulation}
.ckb button:active,.ckb button.on{background:#3b82f6}
.ckb-keys{margin-top:.55rem;display:grid;gap:.35rem}
.ckb-row{display:flex;gap:.35rem;justify-content:center}
.ckb-row button{flex:1;max-width:4.2rem;height:3rem;font-size:1.05rem}
.ckb-row button.w2{max-width:6.5rem;flex:1.6}
.ckb-row button.sp{max-width:none;flex:6}
.ckb-row button.sm{font-size:.8rem}
`;
  const S = '\u200b';   // carattere invisibile: permette di accorgersi del tasto ⌫ anche a campo vuoto
  const ROWS = [
    ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0', "'", 'ì'],
    ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p', 'è', '+'],
    ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l', 'ò', 'à', 'ù'],
    ['z', 'x', 'c', 'v', 'b', 'n', 'm', ',', '.', '-', '@', '?']
  ];
  const SHIFT = { '1': '!', '2': '"', '3': '£', '4': '$', '5': '%', '6': '&', '7': '/', '8': '(', '9': ')', '0': '=', "'": '?', 'ì': '^',
    'è': 'é', '+': '*', 'ò': 'ç', 'à': '°', 'ù': '§', ',': ';', '.': ':', '-': '_', '@': '#', '?': '!' };

  window.CastKeyboard = function (opts) {
    if (!document.getElementById('ckb-css')) {
      const st = document.createElement('style'); st.id = 'ckb-css'; st.textContent = CSS; document.head.appendChild(st);
    }
    const el = document.createElement('div');
    el.className = 'ckb'; el.hidden = true;
    el.innerHTML = `
      <div class="ckb-top">
        <span class="ckb-to"></span>
        <form autocomplete="off"><input class="ckb-in" type="text" enterkeyhint="send" autocomplete="off" autocapitalize="sentences"
          placeholder="Scrivi qui: il testo va sul dispositivo"></form>
        <button type="button" data-k="Backspace" title="Cancella">⌫</button>
        <button type="button" data-k="Enter" title="Invio">↵</button>
        <button type="button" class="ckb-tog" title="Tastiera su schermo">⌨</button>
        <button type="button" class="ckb-x" title="Chiudi">✕</button>
      </div>
      <div class="ckb-keys" hidden></div>`;
    (opts.parent || document.body).appendChild(el);
    const inp = el.querySelector('.ckb-in'), keys = el.querySelector('.ckb-keys');
    let send = opts.send, last = S, shift = false;

    // --- campo di testo: confronta il testo prima/dopo, così funziona anche con correttore e dettatura
    const reset = () => { inp.value = S; last = S; try { inp.setSelectionRange(1, 1); } catch {} };
    inp.addEventListener('focus', () => { if (!inp.value.startsWith(S)) reset(); });
    inp.addEventListener('input', () => {
      const v = inp.value;
      if (!v.startsWith(S)) { send({ t: 'key', k: 'Backspace' }); reset(); return; }
      const a = last.slice(1), b = v.slice(1);
      let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++;
      for (let k = 0; k < a.length - i; k++) send({ t: 'key', k: 'Backspace' });
      if (b.length > i) send({ t: 'text', s: b.slice(i) });
      last = v;
      if (v.length > 300) reset();
    });
    el.querySelector('form').addEventListener('submit', (e) => { e.preventDefault(); send({ t: 'key', k: 'Enter' }); reset(); });
    inp.addEventListener('keydown', (e) => {
      const spec = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Tab', 'Escape', 'Delete', 'Home', 'End'];
      if (spec.includes(e.key)) { e.preventDefault(); send({ t: 'key', k: e.key }); }
      else if ((e.ctrlKey || e.metaKey) && 'acvxzy'.includes(e.key.toLowerCase())) { e.preventDefault(); send({ t: 'key', k: e.key.toLowerCase(), mod: 'cmd' }); }
    });

    // --- tastiera su schermo
    const mk = (label, ev, cls) => {
      const b = document.createElement('button'); b.type = 'button'; b.textContent = label; if (cls) b.className = cls;
      b.addEventListener('pointerdown', (e) => { e.preventDefault(); ev(b); });
      return b;
    };
    function build() {
      keys.innerHTML = '';
      ROWS.forEach((r) => {
        const row = document.createElement('div'); row.className = 'ckb-row';
        r.forEach((c) => {
          const ch = shift ? (SHIFT[c] || c.toUpperCase()) : c;
          row.appendChild(mk(ch, () => { send({ t: 'text', s: ch }); if (shift) { shift = false; build(); } }));
        });
        keys.appendChild(row);
      });
      const r5 = document.createElement('div'); r5.className = 'ckb-row';
      r5.appendChild(mk('⇧', () => { shift = !shift; build(); }, 'w2' + (shift ? ' on' : '')));
      r5.appendChild(mk('Tab', () => send({ t: 'key', k: 'Tab' }), 'sm'));
      r5.appendChild(mk('spazio', () => send({ t: 'text', s: ' ' }), 'sp'));
      r5.appendChild(mk('←', () => send({ t: 'key', k: 'ArrowLeft' })));
      r5.appendChild(mk('↑', () => send({ t: 'key', k: 'ArrowUp' })));
      r5.appendChild(mk('↓', () => send({ t: 'key', k: 'ArrowDown' })));
      r5.appendChild(mk('→', () => send({ t: 'key', k: 'ArrowRight' })));
      r5.appendChild(mk('⌫', () => send({ t: 'key', k: 'Backspace' }), 'w2'));
      keys.appendChild(r5);
      const r6 = document.createElement('div'); r6.className = 'ckb-row';
      r6.appendChild(mk('Esc', () => send({ t: 'key', k: 'Escape' }), 'sm'));
      r6.appendChild(mk('Seleziona tutto', () => send({ t: 'key', k: 'a', mod: 'cmd' }), 'sm w2'));
      r6.appendChild(mk('Copia', () => send({ t: 'key', k: 'c', mod: 'cmd' }), 'sm w2'));
      r6.appendChild(mk('Incolla', () => send({ t: 'key', k: 'v', mod: 'cmd' }), 'sm w2'));
      r6.appendChild(mk('Annulla', () => send({ t: 'key', k: 'z', mod: 'cmd' }), 'sm w2'));
      r6.appendChild(mk('Invio ↵', () => send({ t: 'key', k: 'Enter' }), 'w2'));
      keys.appendChild(r6);
    }
    build();

    el.querySelectorAll('.ckb-top [data-k]').forEach((b) => b.addEventListener('pointerdown', (e) => { e.preventDefault(); send({ t: 'key', k: b.dataset.k }); }));
    const tog = el.querySelector('.ckb-tog');
    tog.addEventListener('click', () => { keys.hidden = !keys.hidden; tog.classList.toggle('on', !keys.hidden); if (!keys.hidden) inp.blur(); });
    el.querySelector('.ckb-x').addEventListener('click', () => api.close());

    const api = {
      el,
      open(name, sendFn, onScreen) {
        if (sendFn) send = sendFn;
        el.querySelector('.ckb-to').textContent = name ? 'Scrivi su: ' + name : '';
        el.hidden = false; reset();
        if (onScreen) { keys.hidden = false; tog.classList.add('on'); }
        else { keys.hidden = true; tog.classList.remove('on'); inp.focus(); }
        opts.onToggle && opts.onToggle(true);
      },
      close() { el.hidden = true; inp.blur(); opts.onToggle && opts.onToggle(false); },
      get open_() { return !el.hidden; }
    };
    return api;
  };
})();

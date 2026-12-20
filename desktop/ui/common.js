'use strict';
const $ = (s, r = document) => r.querySelector(s);

/** Chiede il PIN della LIM in una finestrella; restituisce il PIN o null. */
function askPin(title, preset) {
  return new Promise((resolve) => {
    const m = $('#pinModal'), inp = $('#pinIn');
    $('#pinTitle').textContent = title;
    inp.value = preset || '';
    m.hidden = false; inp.focus(); inp.select();
    const done = (v) => { m.hidden = true; $('#pinOk').onclick = $('#pinNo').onclick = inp.onkeydown = null; resolve(v); };
    $('#pinOk').onclick = () => { const v = inp.value.trim(); if (/^\d{4,6}$/.test(v)) done(v); else inp.focus(); };
    $('#pinNo').onclick = () => done(null);
    inp.onkeydown = (e) => { if (e.key === 'Enter') $('#pinOk').click(); if (e.key === 'Escape') done(null); };
  });
}

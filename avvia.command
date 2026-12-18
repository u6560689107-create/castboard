#!/bin/bash
# CastBoard – avvio su macOS (doppio clic).
# Mettilo nella cartella castboard, accanto a server.js.
# Avvia il server, apre la schermata della LIM a tutto schermo e impedisce al Mac di andare in standby.

cd "$(dirname "$0")" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
PORT=8080
URL="http://localhost:$PORT"

pausa() { echo; read -n 1 -s -r -p "Premi un tasto per chiudere…"; echo; }

clear
echo "=============================="
echo "          CastBoard"
echo "=============================="
echo

# --- controlli ---
if [ ! -f server.js ]; then
  echo "✗ Non trovo server.js."
  echo "  Sposta avvia.command nella cartella castboard e riaprilo."
  pausa; exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js non è installato."
  if command -v brew >/dev/null 2>&1; then
    echo "→ Lo installo con Homebrew…"
    brew install node || { pausa; exit 1; }
  else
    echo "→ Scarica la versione LTS da nodejs.org, installala e riapri questo file."
    open "https://nodejs.org/it/download"
    pausa; exit 1
  fi
fi

if [ ! -d node_modules ]; then
  echo "→ Primo avvio: installo i componenti (serve Internet)…"
  npm install --no-audit --no-fund || { echo "✗ Installazione non riuscita."; pausa; exit 1; }
fi

# --- server ---
SERVER_PID=""
if lsof -nP -iTCP:$PORT -sTCP:LISTEN >/dev/null 2>&1; then
  echo "• CastBoard è già in esecuzione: apro solo la schermata."
else
  node server.js &
  SERVER_PID=$!
  trap 'echo; echo "Chiudo CastBoard…"; kill $SERVER_PID 2>/dev/null; exit 0' INT TERM HUP EXIT

  printf "→ Avvio del server"
  for _ in $(seq 1 30); do
    curl -s -o /dev/null "$URL" && break
    if ! kill -0 $SERVER_PID 2>/dev/null; then echo; echo "✗ Il server si è chiuso (vedi messaggi sopra)."; pausa; exit 1; fi
    printf "."; sleep 0.5
  done
  echo
  # Il Mac non va in standby e lo schermo resta acceso finché CastBoard è attivo
  caffeinate -dimsu -w $SERVER_PID &
fi

# --- schermata della LIM a tutto schermo ---
PROFILE="$HOME/Library/Application Support/CastBoardKiosk"
FLAGS=(--kiosk --autoplay-policy=no-user-gesture-required --no-first-run --no-default-browser-check
       --disable-features=Translate --overscroll-history-navigation=0 --user-data-dir="$PROFILE")
CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
EDGE="/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"

if [ -x "$CHROME" ]; then
  "$CHROME" "${FLAGS[@]}" "$URL" >/dev/null 2>&1 &
elif [ -x "$EDGE" ]; then
  "$EDGE" "${FLAGS[@]}" "$URL" >/dev/null 2>&1 &
else
  echo "• Chrome non trovato: apro Safari. Per lo schermo intero premi Ctrl+Cmd+F"
  echo "  e tocca una volta lo schermo per attivare l'audio."
  open "$URL"
fi

echo
echo "✓ CastBoard è attivo."
echo "  • Se macOS chiede di consentire le connessioni in entrata a «node», scegli Consenti."
if ! command -v uxplay >/dev/null 2>&1; then
  echo "  • iPhone/iPad: UxPlay non è installato. In alternativa attiva il ricevitore AirPlay del Mac:"
  echo "    Impostazioni di Sistema › Generali › AirDrop e Handoff › Ricevitore AirPlay."
fi
echo "  • Per uscire dalla schermata a tutto schermo: Cmd+Q. Per spegnere CastBoard chiudi questa finestra."
echo

[ -n "$SERVER_PID" ] && wait $SERVER_PID

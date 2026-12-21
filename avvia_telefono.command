#!/bin/bash
# CastBoard – mostra il telefono Android sulla LIM tramite il Mac, con il cavo USB.
# Schermo + audio del telefono in una finestra sul Mac; toccando la finestra (sulla LIM) comandi il telefono.
# Usa scrcpy (gratuito, open source). Doppio clic, oppure:  bash avvia_telefono.command

export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
DIR="$HOME/Library/Application Support/CastBoard/scrcpy"
pausa() { echo; read -n 1 -s -r -p "Premi un tasto per chiudere…"; echo; }

clear
echo "================================================"
echo "   CastBoard – telefono Android sulla LIM (cavo)"
echo "================================================"
echo
echo "Sul telefono (una volta sola), in Impostazioni › Impostazioni aggiuntive › Opzioni sviluppatore:"
echo "  • Debug USB                               ACCESO"
echo "  • Debug USB (impostazioni di sicurezza)   ACCESO  ← su Xiaomi serve per il tocco dalla LIM"
echo
echo "Collega il telefono al Mac con il cavo e sbloccalo."
echo

# --- scrcpy: scarica la versione per questo Mac (solo la prima volta) ---
ARCH=$([ "$(uname -m)" = "arm64" ] && echo aarch64 || echo x86_64)
BIN=$(ls -d "$DIR"/scrcpy-macos-*/scrcpy 2>/dev/null | head -1)
if [ -z "$BIN" ]; then
  echo "→ Scarico scrcpy (circa 13 MB, solo la prima volta)…"
  mkdir -p "$DIR"
  TAG=$(curl -fsSI https://github.com/Genymobile/scrcpy/releases/latest | tr -d '\r' | awk -F/ 'tolower($0) ~ /^location:/ {print $NF}')
  [ -n "$TAG" ] || TAG="v4.1"
  URL="https://github.com/Genymobile/scrcpy/releases/download/$TAG/scrcpy-macos-$ARCH-$TAG.tar.gz"
  if ! curl -fL --progress-bar -o "$DIR/scrcpy.tar.gz" "$URL"; then
    TAG="v4.1"; URL="https://github.com/Genymobile/scrcpy/releases/download/$TAG/scrcpy-macos-$ARCH-$TAG.tar.gz"
    curl -fL --progress-bar -o "$DIR/scrcpy.tar.gz" "$URL" || { echo "✗ Download non riuscito: controlla Internet e riprova."; pausa; exit 1; }
  fi
  tar -xzf "$DIR/scrcpy.tar.gz" -C "$DIR" && rm -f "$DIR/scrcpy.tar.gz"
  xattr -dr com.apple.quarantine "$DIR" 2>/dev/null
  BIN=$(ls -d "$DIR"/scrcpy-macos-*/scrcpy 2>/dev/null | head -1)
  [ -n "$BIN" ] || { echo "✗ scrcpy non trovato dopo il download."; pausa; exit 1; }
  echo "✓ scrcpy pronto ($TAG)"
fi
ADB="$(dirname "$BIN")/adb"
[ -x "$ADB" ] || ADB="$(command -v adb)"

# --- telefono collegato e autorizzato ---
"$ADB" start-server >/dev/null 2>&1
echo "→ Cerco il telefono…"
for i in $(seq 1 60); do
  [ "$("$ADB" get-state 2>/dev/null)" = "device" ] && break
  if "$ADB" devices | grep -q unauthorized; then
    [ $((i % 5)) -eq 1 ] && echo "  Sul telefono tocca OK su «Consentire il debug USB?» (spunta «Consenti sempre»)."
  else
    [ $((i % 5)) -eq 1 ] && echo "  Nessun telefono: controlla cavo e «Debug USB» (alcuni cavi caricano soltanto)."
  fi
  sleep 2
done
[ "$("$ADB" get-state 2>/dev/null)" = "device" ] || { echo "✗ Telefono non trovato. Ricollega il cavo e riprova."; pausa; exit 1; }
echo "✓ Collegato: $("$ADB" shell getprop ro.product.model | tr -d '\r') (Android $("$ADB" shell getprop ro.build.version.release | tr -d '\r'))"
echo

echo "Come vuoi lo schermo del telefono?"
echo "  1) Acceso – lo vedi sia sul telefono sia sulla LIM"
echo "  2) Spento – il telefono resta nero, si vede solo sulla LIM (risparmia batteria)"
read -r -p "Scrivi 1 o 2 e premi Invio [1]: " MODO
OPTS=(--window-title "Telefono" --stay-awake --video-bit-rate 8M --max-fps 60)
[ "$MODO" = "2" ] && OPTS+=(--turn-screen-off --power-off-on-close)

echo
echo "✓ Avvio. Sul Mac (e sulla LIM) compare la finestra «Telefono»:"
echo "  • tocca o clicca la finestra per usare il telefono; la tastiera del telefono appare nella finestra"
echo "  • Cmd + F = tutto schermo   ·   Cmd + B = Indietro   ·   Cmd + H = Home"
echo "  • l'audio del telefono esce dal Mac (Android 11 o successivo)"
echo "  • per finire chiudi la finestra «Telefono»"
echo
while true; do
  "$BIN" "${OPTS[@]}"
  echo
  read -r -p "Finestra chiusa o cavo staccato. Invio = ricollega, Q + Invio = esci: " R
  [ "$R" = "q" ] || [ "$R" = "Q" ] && break
  "$ADB" wait-for-device
done

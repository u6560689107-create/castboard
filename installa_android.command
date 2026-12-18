#!/bin/bash
# CastBoard – installa l'app su un telefono Android collegato al Mac con il cavo USB.
# Doppio clic. Mettilo nella cartella castboard (accanto ad avvia.command).
# Con il cavo l'app si installa senza passare dai controlli Xiaomi / Play Protect.

cd "$(dirname "$0")" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
PKG="eu.castboard.lim"
SVC="$PKG/it.castboard.app.TouchService"
TOOLS="$PWD/tools/platform-tools"

pausa() { echo; read -n 1 -s -r -p "Premi un tasto per chiudere…"; echo; }

clear
echo "=========================================="
echo "   CastBoard – installazione via cavo USB"
echo "=========================================="
echo
echo "Prima, sul telefono (una volta sola):"
echo "  1. Impostazioni › Info sul telefono: tocca 7 volte «Versione OS» (o «Versione MIUI»)"
echo "     finché compare «Ora sei uno sviluppatore»."
echo "  2. Impostazioni › Impostazioni aggiuntive › Opzioni sviluppatore, attiva:"
echo "       • Debug USB"
echo "       • Installa tramite USB              (Xiaomi può chiedere l'account Mi)"
echo "       • Debug USB (impostazioni di sicurezza)  (serve solo per attivare il tocco in automatico)"
echo "  3. Collega il telefono al Mac con il cavo. Se chiede «Consentire il debug USB?»,"
echo "     spunta «Consenti sempre da questo computer» e tocca OK."
echo
read -n 1 -s -r -p "Quando hai fatto, premi un tasto per continuare…"; echo; echo

# --- adb ---
ADB=""
if command -v adb >/dev/null 2>&1; then ADB="$(command -v adb)"
elif [ -x "$TOOLS/adb" ]; then ADB="$TOOLS/adb"
else
  echo "→ Scarico gli strumenti Android di Google (circa 15 MB, solo la prima volta)…"
  mkdir -p tools
  if curl -fL --progress-bar -o tools/platform-tools.zip "https://dl.google.com/android/repository/platform-tools-latest-darwin.zip" \
     && unzip -q -o tools/platform-tools.zip -d tools && rm -f tools/platform-tools.zip; then
    xattr -dr com.apple.quarantine tools 2>/dev/null
    ADB="$TOOLS/adb"
  else
    echo "✗ Download non riuscito. Controlla la connessione a Internet e riprova."; pausa; exit 1
  fi
fi

# --- telefono collegato e autorizzato ---
"$ADB" start-server >/dev/null 2>&1
echo "→ Cerco il telefono…"
for i in $(seq 1 60); do
  STATE=$("$ADB" get-state 2>/dev/null)
  if [ "$STATE" = "device" ]; then break; fi
  if "$ADB" devices | grep -q unauthorized; then
    [ $((i % 5)) -eq 1 ] && echo "  Sul telefono tocca OK su «Consentire il debug USB?»…"
  else
    [ $((i % 5)) -eq 1 ] && echo "  Nessun telefono: controlla cavo e «Debug USB» (alcuni cavi caricano soltanto)."
  fi
  sleep 2
done
if [ "$("$ADB" get-state 2>/dev/null)" != "device" ]; then
  echo "✗ Telefono non trovato. Ricollega il cavo, attiva Debug USB e riapri questo file."; pausa; exit 1
fi
MODEL=$("$ADB" shell getprop ro.product.model | tr -d '\r')
ANDROID=$("$ADB" shell getprop ro.build.version.release | tr -d '\r')
echo "✓ Collegato: $MODEL (Android $ANDROID)"
echo

# --- quale versione ---
echo "Quale versione vuoi installare?"
echo "  1) CastBoard        – schermo e audio sulla LIM"
echo "  2) CastBoard Touch  – in più puoi comandare il telefono toccando la LIM"
read -r -p "Scrivi 1 o 2 e premi Invio [2]: " SCELTA
if [ "$SCELTA" = "1" ]; then APK="app/castboard.apk"; else APK="app/castboard-touch.apk"; SCELTA=2; fi
if [ ! -f "$APK" ]; then
  echo "→ Scarico l'app da GitHub…"
  mkdir -p app
  curl -fL --progress-bar -o "$APK" "https://raw.githubusercontent.com/u6560689107-create/castboard/main/$APK" \
    || { echo "✗ Download dell'app non riuscito. Controlla Internet e riprova."; pausa; exit 1; }
fi

# Toglie la versione precedente (firme diverse tra una compilazione e l'altra)
if "$ADB" shell pm list packages | tr -d '\r' | grep -qx "package:$PKG"; then
  echo "→ Rimuovo la versione precedente…"
  "$ADB" uninstall "$PKG" >/dev/null 2>&1
fi

echo "→ Installo $(basename "$APK")… (guarda il telefono: se chiede conferma, tocca Installa)"
OUT=$("$ADB" install -r -g "$APK" 2>&1)
if ! echo "$OUT" | grep -q "Success"; then
  # Xiaomi rifiuta -g (permessi concessi in automatico) senza «Debug USB (impostazioni di sicurezza)»:
  # riprovo senza, i permessi li chiederà l'app al primo avvio
  echo "  Riprovo con l'installazione semplice… (sul telefono tocca Installa se compare)"
  OUT=$("$ADB" install -r "$APK" 2>&1)
fi
echo "$OUT" | grep -E "Success|Failure|Exception|INSTALL_" | head -3
if ! echo "$OUT" | grep -q "Success"; then
  echo "$OUT" > ultimo_errore_android.txt
  echo
  case "$OUT" in
    *INSTALL_FAILED_USER_RESTRICTED*)
      echo "✗ Xiaomi blocca l'installazione via USB."
      echo "  Attiva «Installa tramite USB» in Opzioni sviluppatore (serve l'account Mi e a volte la SIM),"
      echo "  oppure tocca «Installa» sul telefono entro pochi secondi quando compare la richiesta." ;;
    *VERIFICATION_FAILURE*|*REJECTED*)
      echo "✗ Bloccata dalla verifica di Google. In Opzioni sviluppatore disattiva «Verifica app tramite USB» e riprova." ;;
    *) echo "✗ Installazione non riuscita. Il messaggio completo è nel file ultimo_errore_android.txt"
       echo "  (nella cartella castboard): mandalo a chi ti assiste." ;;
  esac
  pausa; exit 1
fi
echo "✓ App installata."

# --- permessi e impostazioni utili ---
"$ADB" shell dumpsys deviceidle whitelist +$PKG >/dev/null 2>&1          # niente chiusure per risparmio batteria
"$ADB" shell appops set $PKG RUN_ANY_IN_BACKGROUND allow >/dev/null 2>&1

if [ "$SCELTA" = "2" ]; then
  echo "→ Attivo il tocco dalla LIM (servizio Accessibilità)…"
  CUR=$("$ADB" shell settings get secure enabled_accessibility_services 2>/dev/null | tr -d '\r')
  if [ -z "$CUR" ] || [ "$CUR" = "null" ]; then NEW="$SVC"
  elif echo "$CUR" | grep -q "$SVC"; then NEW="$CUR"
  else NEW="$CUR:$SVC"; fi
  "$ADB" shell settings put secure enabled_accessibility_services "$NEW" 2>/dev/null
  "$ADB" shell settings put secure accessibility_enabled 1 2>/dev/null
  if "$ADB" shell settings get secure enabled_accessibility_services 2>/dev/null | grep -q "$SVC"; then
    echo "✓ Tocco dalla LIM attivo."
  else
    echo "• Non ho potuto attivarlo da qui (serve «Debug USB (impostazioni di sicurezza)»)."
    echo "  Attivalo a mano: Impostazioni › Impostazioni aggiuntive › Accessibilità › CastBoard – tocco dalla LIM."
  fi
fi

# Apre l'app sul telefono
"$ADB" shell monkey -p $PKG -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1
echo
echo "✓ Fatto! Sul telefono si è aperta CastBoard:"
echo "  tocca «Scansiona il QR della LIM» e poi «Avvia condivisione»."
echo "  Ora puoi scollegare il cavo e, se vuoi, disattivare le Opzioni sviluppatore."
pausa

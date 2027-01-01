#!/bin/bash
# CastBoard · Windows 11 ARM sul Mac con QEMU, senza UTM.
# Tutto resta nella cartella ~/WindowsOPS (disco di Windows, firmware, chip TPM virtuale).
# Uso:  bash avvia_windows.sh                 → cerca da solo il file ISO ARM64
#       bash avvia_windows.sh /percorso/file.iso
# CastBoard non contiene Windows: usa il file ISO che hai scaricato tu.

D="$HOME/WindowsOPS"
mkdir -p "$D"
say() { printf '\n\033[1;34m▶ %s\033[0m\n' "$*"; }
err() { printf '\n\033[1;31m✖ %s\033[0m\n' "$*"; exit 1; }

# ---------------------------------------------------------------- 1. Mac giusto
if [ "$(uname -s)" = "Darwin" ] && [ "$(uname -m)" != "arm64" ]; then
  err "Questo Mac ha un processore Intel: serve Windows 11 x64 e un'altra configurazione. Scrivimelo in chat."
fi

# ---------------------------------------------------------------- 2. Homebrew e QEMU
for b in /opt/homebrew/bin/brew /usr/local/bin/brew; do [ -x "$b" ] && eval "$("$b" shellenv)"; done
if ! command -v qemu-system-aarch64 >/dev/null 2>&1 || ! command -v swtpm >/dev/null 2>&1; then
  if ! command -v brew >/dev/null 2>&1; then
    say "Installo Homebrew (serve per QEMU). Ti chiede la password del Mac: scrivila e premi Invio (mentre la scrivi non si vede nulla)."
    /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)" || err "Homebrew non si è installato."
    for b in /opt/homebrew/bin/brew /usr/local/bin/brew; do [ -x "$b" ] && eval "$("$b" shellenv)"; done
  fi
  say "Installo QEMU e il chip TPM virtuale (qualche minuto)…"
  brew install qemu swtpm || err "QEMU non si è installato."
fi

# ---------------------------------------------------------------- 3. File ISO di Windows 11 ARM64
ISO="$1"
if [ -z "$ISO" ] && [ -f "$D/iso.txt" ] && [ -f "$(cat "$D/iso.txt")" ]; then ISO="$(cat "$D/iso.txt")"; fi
if [ -z "$ISO" ]; then
  say "Cerco il file ISO di Windows 11 ARM64…"
  best=""; bestt=0
  while IFS= read -r -d '' f; do
    if [ "$(uname -s)" = "Darwin" ]; then t=$(stat -f %m "$f"); else t=$(stat -c %Y "$f"); fi; n=$(basename "$f")
    case "$n" in Win11_*Arm64*.iso|Win11_*ARM64*.iso) t=$((t + 100000000));; esac   # prima i file ufficiali Microsoft
    [ "$t" -gt "$bestt" ] && { best="$f"; bestt=$t; }
  done < <(find "$HOME/Downloads" "$HOME/Documents" "$HOME/Desktop" "$HOME/Windows" "$HOME" -maxdepth 2 \( -iname '*arm64*.iso' -o -iname '*aarch64*.iso' \) -print0 2>/dev/null)
  ISO="$best"
fi
if [ -z "$ISO" ] || [ ! -f "$ISO" ]; then
  echo ""
  echo "Non trovo il file ISO di Windows 11 ARM64."
  echo "Trascina qui dentro il file .iso dal Finder e premi Invio:"
  read -r ISO
  ISO="${ISO%\"}"; ISO="${ISO#\"}"; ISO="${ISO%\'}"; ISO="${ISO#\'}"; ISO="${ISO%" "}"; ISO="${ISO//\\ / }"
fi
[ -f "$ISO" ] || err "File non trovato: $ISO"
if ! LC_ALL=C head -c 100000000 "$ISO" | LC_ALL=C grep -aqi 'bootaa64\.efi'; then
  LC_ALL=C head -c 100000000 "$ISO" | LC_ALL=C grep -aqi 'bootx64\.efi' && err "Questo file è per Intel (x64). Sul Mac con chip Apple serve Windows 11 ARM64."
fi
echo "$ISO" > "$D/iso.txt"
say "Uso: $ISO"

# ---------------------------------------------------------------- 4. Disco, firmware, TPM
QP="$( (command -v brew >/dev/null 2>&1 && brew --prefix qemu) || echo /usr)/share/qemu"
CODE="$QP/edk2-aarch64-code.fd"; VARS_T="$QP/edk2-arm-vars.fd"
[ -f "$CODE" ] || CODE="/usr/share/qemu-efi-aarch64/QEMU_EFI.fd"
[ -f "$D/windows.qcow2" ] || { say "Creo il disco di Windows da 64 GB (occupa spazio solo man mano)…"; qemu-img create -f qcow2 "$D/windows.qcow2" 64G >/dev/null || err "Non riesco a creare il disco."; }
if [ ! -f "$D/vars.fd" ]; then
  if [ -f "$VARS_T" ]; then cp "$VARS_T" "$D/vars.fd"; else truncate -s 64M "$D/vars.fd"; fi
fi
if [ "$(wc -c < "$CODE")" -lt 67108864 ]; then cp "$CODE" "$D/code.fd"; truncate -s 64M "$D/code.fd"; CODE="$D/code.fd"; fi   # il firmware va portato a 64 MB
CSIZE=$(wc -c < "$CODE"); VSIZE=$(wc -c < "$D/vars.fd")
[ "$VSIZE" -lt "$CSIZE" ] && truncate -s "$CSIZE" "$D/vars.fd"

mkdir -p "$D/tpm"; SOCK="$D/tpm/swtpm.sock"
pkill -f "swtpm socket.*$D/tpm" 2>/dev/null; rm -f "$SOCK"
swtpm socket --tpm2 --tpmstate dir="$D/tpm" --ctrl type=unixio,path="$SOCK" --daemon || err "Il chip TPM virtuale non parte."
for _ in 1 2 3 4 5 6 7 8 9 10; do [ -S "$SOCK" ] && break; sleep 0.3; done

# ---------------------------------------------------------------- 5. Aiuto per l'installazione
# Disco con «autounattend.xml»: Windows lo legge da solo e salta i controlli di Secure Boot/RAM
# e l'obbligo di Internet al primo avvio (i driver di rete arrivano dopo). Non tocca la licenza.
if [ ! -f "$D/aiuto.iso" ]; then
  mkdir -p "$D/aiuto"
  cat > "$D/aiuto/autounattend.xml" <<'XML'
<?xml version="1.0" encoding="utf-8"?>
<unattend xmlns="urn:schemas-microsoft-com:unattend">
  <settings pass="windowsPE">
    <component name="Microsoft-Windows-Setup" processorArchitecture="arm64" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State">
      <RunSynchronous>
        <RunSynchronousCommand wcm:action="add"><Order>1</Order><Path>reg add HKLM\SYSTEM\Setup\LabConfig /v BypassTPMCheck /t REG_DWORD /d 1 /f</Path></RunSynchronousCommand>
        <RunSynchronousCommand wcm:action="add"><Order>2</Order><Path>reg add HKLM\SYSTEM\Setup\LabConfig /v BypassSecureBootCheck /t REG_DWORD /d 1 /f</Path></RunSynchronousCommand>
        <RunSynchronousCommand wcm:action="add"><Order>3</Order><Path>reg add HKLM\SYSTEM\Setup\LabConfig /v BypassRAMCheck /t REG_DWORD /d 1 /f</Path></RunSynchronousCommand>
      </RunSynchronous>
    </component>
  </settings>
  <settings pass="specialize">
    <component name="Microsoft-Windows-Deployment" processorArchitecture="arm64" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State">
      <RunSynchronous>
        <RunSynchronousCommand wcm:action="add"><Order>1</Order><Path>reg add HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\OOBE /v BypassNRO /t REG_DWORD /d 1 /f</Path></RunSynchronousCommand>
      </RunSynchronous>
    </component>
  </settings>
</unattend>
XML
  if command -v hdiutil >/dev/null 2>&1; then hdiutil makehybrid -quiet -iso -joliet -default-volume-name AIUTO -o "$D/aiuto.iso" "$D/aiuto"
  elif command -v genisoimage >/dev/null 2>&1; then genisoimage -quiet -J -V AIUTO -o "$D/aiuto.iso" "$D/aiuto"
  elif command -v mkisofs >/dev/null 2>&1; then mkisofs -quiet -J -V AIUTO -o "$D/aiuto.iso" "$D/aiuto"; fi
fi
AIUTO=(); [ -f "$D/aiuto.iso" ] && AIUTO=(-device usb-storage,drive=aiuto,removable=true -drive if=none,id=aiuto,media=cdrom,readonly=on,file="$D/aiuto.iso")

# ---------------------------------------------------------------- 6. Avvio
CPUS=$( (sysctl -n hw.perflevel0.physicalcpu 2>/dev/null || nproc 2>/dev/null || echo 4) | head -1); [ "$CPUS" -gt 8 ] && CPUS=8; [ "$CPUS" -lt 2 ] && CPUS=2
MEMMB=$(( $( (sysctl -n hw.memsize 2>/dev/null || echo 17179869184) | head -1) / 1048576 / 2 )); [ "$MEMMB" -gt 8192 ] && MEMMB=8192; [ "$MEMMB" -lt 4096 ] && MEMMB=4096
MEMMB=${CB_MEM:-$MEMMB}
ACCEL=${CB_ACCEL:-"-accel hvf -cpu host"}
DISPLAY_OPT=${CB_DISPLAY:-"-display cocoa,show-cursor=on"}
BOOT=(-device usb-storage,drive=cd,removable=true,bootindex=0 -drive if=none,id=cd,media=cdrom,readonly=on,file="$ISO")
[ "${2:-}" = "--senza-iso" ] && BOOT=()

say "Avvio Windows 11 ($CPUS core, $((MEMMB / 1024)) GB di RAM)."
echo "   • Appena si apre la finestra nera, CLICCACI DENTRO e premi più volte la BARRA SPAZIATRICE"
echo "     finché compare «Press any key…» e poi il logo di Windows."
echo "   • Per liberare il mouse dalla finestra: Ctrl + Opzione (⌥) + G."
echo "   • Lascia aperto questo Terminale finché usi Windows."
echo ""

# shellcheck disable=SC2086
qemu-system-aarch64 -name "Windows 11 OPS" -M virt $ACCEL -smp "$CPUS" -m "$MEMMB" \
  -drive if=pflash,format=raw,readonly=on,file="$CODE" \
  -drive if=pflash,format=raw,file="$D/vars.fd" \
  -device ramfb $DISPLAY_OPT \
  -device qemu-xhci,id=xhci,p2=8,p3=8 -device usb-kbd -device usb-tablet \
  -device nvme,drive=disk,serial=castboard,bootindex=1 -drive if=none,id=disk,format=qcow2,file="$D/windows.qcow2" \
  "${BOOT[@]}" "${AIUTO[@]}" \
  -nic user,model=virtio-net-pci \
  -chardev socket,id=chrtpm,path="$SOCK" -tpmdev emulator,id=tpm0,chardev=chrtpm -device tpm-tis-device,tpmdev=tpm0 \
  -rtc base=localtime
code=$?
pkill -f "swtpm socket.*$D/tpm" 2>/dev/null
[ $code -ne 0 ] && err "QEMU si è fermato con un errore (codice $code): copia le righe qui sopra e mandamele in chat."
echo "Windows è stato spento."

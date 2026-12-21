# CastBoard – condivisione schermo wireless per LIM

Trasforma la LIM (o un monitor interattivo / TV) in un ricevitore. I dispositivi in aula condividono **schermo e audio**, fino a **4 insieme**, e toccando la LIM si comanda il dispositivo che trasmette.

| Dispositivo | Come trasmette | Audio | Touch dalla LIM | Schermo spento |
|---|---|---|---|---|
| PC Windows / Mac / Linux / Chromebook | browser (nessuna installazione) | sì | sì, con l'agente | l'agente impedisce lo standby |
| **Android** 8+ | **app CastBoard** (cartella `android/`) | sì, Android 10+ | **sì**, servizio Accessibilità | resta acceso a luminosità minima; se lo spegni l'audio continua e la LIM tiene l'ultima immagine |
| **iPhone / iPad** | **AirPlay › Duplica schermo** (nessuna app) | sì | no: iOS non lo permette a nessuna app | iOS ferma l'immagine quando si blocca; l'audio AirPlay delle app continua |

## Cosa fa

| Funzione | Come |
|---|---|
| Schermata iniziale con IP, MAC, PIN, rete e codice QR | `http://localhost:8080` sulla LIM |
| Condivisione di schermo e audio | Dal browser del PC: scansioni il QR, inserisci il PIN, premi *Avvia condivisione* |
| Fino a 4 sorgenti (griglia 1 / 2 / 2×2), modalità «Solo» | Pulsante `⋯` su ogni riquadro |
| **Touch dalla LIM al PC**: tocco = clic, trascinamento, due dita = scorrimento, tasto destro della penna/mouse, rotellina | Agente `cast_agent.py` sul PC |
| **La trasmissione resta visibile anche se lo schermo del dispositivo si spegne o la rete cade** | vedi sotto |
| Tema scuro / chiaro, nome dispositivo, rete e password mostrate | *Impostazioni* e *Tema 2* |

### Quando lo schermo del dispositivo si spegne

1. **Lo standby viene bloccato**: la pagina di invio tiene acceso lo schermo finché è in primo piano. L'agente lo tiene acceso **sempre**, anche con la pagina in secondo piano: su Windows usa `SetThreadExecutionState`, su macOS `caffeinate`, su Linux `systemd-inhibit`.
2. **La LIM non diventa mai nera**: se il segnale si interrompe, la LIM continua a mostrare l'ultima immagine con un avviso. Il riquadro viene tenuto per 2 minuti (si può cambiare nelle Impostazioni).
3. **Riconnessione automatica**: il dispositivo si ricollega da solo con lo stesso codice, senza dover rifare nulla, e l'immagine dal vivo riprende.
4. **La LIM resta accesa**: il ricevitore usa il blocco dello standby del browser.

Limite fisico: se il portatile **va in sospensione** o si **chiude il coperchio** senza monitor esterno, il sistema operativo smette di produrre l'immagine. L'agente serve proprio a evitarlo.

## Installazione (sul computer della LIM o un mini-PC collegato)

Serve **Node.js 18+**.

```bash
npm install
npm start
```

Poi apri sulla LIM `http://localhost:8080` a schermo intero (F11). Su Windows puoi usare `avvia_lim_windows.bat`: avvia il server e apre Chrome/Edge in modalità kiosk, con l'audio attivo da subito.

## Dai dispositivi

1. Collegati alla stessa rete della LIM.
2. Scansiona il QR, oppure apri `https://IP-DELLA-LIM:8443/send`.
3. Alla prima apertura il browser mostra un avviso sul certificato: scegli *Avanzate › Procedi*. Serve perché la condivisione dello schermo funziona solo su HTTPS e il certificato è creato in automatico in rete locale.
4. Inserisci il PIN e premi **Avvia condivisione**. In Chrome/Edge spunta *Condividi audio di sistema* (o *audio della scheda*).

**Browser supportati:** Chrome, Edge, Firefox e Safari su Windows, macOS, Linux e Chromebook. L'audio di tutto il sistema funziona con Chrome/Edge su Windows e ChromeOS; su macOS e Linux è disponibile l'audio di una scheda del browser.
Se scansioni il QR con un telefono, la pagina riconosce il dispositivo e mostra la strada giusta: l'app per Android, AirPlay per iPhone e iPad.

## Guardare dal telefono (modalità spettatore)

Chi condivide dal computer vede nella pagina di invio un **QR «Guarda dal telefono»**. Inquadrandolo, qualsiasi telefono (Android o iPhone) vede **schermo e audio** del computer direttamente nel browser, senza installare nulla e senza avvisi sul certificato (pagina `http://IP:8080/watch`). Funziona anche senza la LIM accesa e con più telefoni insieme (`maxViewers` in config.json, default 10). Dalla pagina di invio sul telefono c'è anche il pulsante *Guarda sul telefono lo schermo condiviso*. Si vedono le condivisioni fatte dal browser del computer; quelle dall'app Android restano solo sulla LIM.

## Android: app CastBoard

Il progetto è nella cartella `android/` (Kotlin, WebRTC). Per ottenere l'APK:

- **Senza installare nulla, con GitHub**: carica questa cartella in un repository GitHub. Il workflow `.github/workflows/android.yml` compila l'app da solo. Apri *Actions › App Android (APK)*, poi scarica l'artefatto **castboard-apk**. In alternativa avvialo con *Run workflow*.
- **Con Android Studio**: apri la cartella `android/` e scegli *Build › Build APK(s)*.

Copia poi il file nella cartella **`app/castboard.apk`** del server. Dalla pagina di invio, i telefoni Android vedranno il pulsante *Scarica l'app*. Sul telefono va permessa l'installazione da origini sconosciute.

Uso: apri l'app, tocca **Scansiona il QR della LIM** e poi **Avvia condivisione**. Scegli *Intero schermo* e consenti audio e notifiche.

- **Touch**: attiva una volta *CastBoard – tocco dalla LIM* in Impostazioni › Accessibilità. Su Android 13+, se l'interruttore è grigio, vai in Impostazioni › App › CastBoard › ⋮ › *Consenti impostazioni con restrizioni*. Sulla LIM: tocco = tocco, pressione lunga = pressione lunga, trascina = scorri o trascina, due dita = scorrimento, tasto destro della penna = Indietro. Il gesto viene eseguito sul telefono appena alzi il dito.
- **Schermo spento**: con «Non spegnere lo schermo» il telefono resta acceso al minimo della luminosità e la trasmissione non si ferma mai. Se premi comunque il tasto di accensione, CPU e Wi-Fi restano attivi: l'**audio continua** e la LIM mostra l'ultima immagine finché riaccendi. Alcune versioni recenti di Android chiudono la cattura quando il telefono si blocca. In quel caso la LIM tiene l'ultima immagine e basta toccare di nuovo *Avvia*.
- L'audio di sistema richiede Android 10+. Alcune app (es. Netflix, alcune app bancarie o di chiamata) impediscono la cattura del proprio audio o video.

## iPhone e iPad: AirPlay

Apple non permette alle pagine web né alle app di terze parti di inviare lo schermo a un ricevitore qualsiasi. La strada senza installazioni è **AirPlay**: CastBoard avvia da solo **UxPlay**, un ricevitore AirPlay open source, se è installato sul computer della LIM.

- **Mac**: non serve UxPlay. Attiva il ricevitore incorporato in *Impostazioni di Sistema › Generali › AirDrop e Handoff › Ricevitore AirPlay*; CastBoard lo riconosce e mostra sull'iPhone il nome del Mac da scegliere.
- **Linux** (Debian/Ubuntu/Raspberry Pi OS): `sudo apt install uxplay`
- **Windows / macOS**: segui le istruzioni su https://github.com/FDH2/UxPlay. Su Windows serve anche il servizio Bonjour di Apple; aggiungi `uxplay.exe` al PATH oppure indica il percorso in `config.json` › `airplay.command`.

Sull'iPhone: **Centro di Controllo › Duplica schermo › nome della LIM**. L'immagine si apre a schermo intero sopra CastBoard, con l'audio. Quando la LIM è pronta, la schermata iniziale mostra «iPhone / iPad – Duplica schermo › nome».
Limiti di iOS: non si può comandare l'iPhone dalla LIM, e con lo schermo bloccato iOS interrompe la duplicazione. Imposta *Blocco automatico › Mai* durante la lezione. L'audio inviato via AirPlay da Musica, YouTube e simili continua anche a telefono bloccato.

## Touch dalla LIM su PC (agente)

Nella pagina di invio apri *Comandare il PC toccando la LIM*, scarica l'avvio rapido per il tuo sistema e aprilo. Serve Python 3. Oppure:

```bash
pip install websockets pynput screeninfo
python cast_agent.py --server https://IP:8443 --pin 1234 --id ABCD
```

- Condividi lo **schermo intero** (non una finestra), così i tocchi coincidono.
- Con più monitor: `python cast_agent.py --list-monitors`, poi aggiungi `--monitor 1`.
- macOS: consenti al Terminale l'accesso in *Privacy e sicurezza › Accessibilità*.
- Per una prova senza muovere il mouse aggiungi `--dry-run`.
- Il codice del dispositivo resta lo stesso nel tempo. Se metti un **PIN fisso** in `config.json`, lo script di avvio rapido funziona anche dopo il riavvio della LIM.

## config.json

| Campo | Default | |
|---|---|---|
| `deviceName` | nome del PC | mostrato sulla LIM |
| `hotspotSsid`, `hotspotPassword` | vuoti | solo visualizzati (l'hotspot si attiva dal sistema operativo) |
| `pin` | `"auto"` | `"auto"` = nuovo a ogni avvio, oppure es. `"2580"` |
| `httpPort`, `httpsPort` | 8080, 8443 | |
| `maxSources` | 4 | dispositivi contemporanei |
| `holdSeconds` | 120 | per quanto tenere l'ultima immagine di un dispositivo disconnesso |
| `allowRemoteReceiver` | false | `true` per aprire la schermata LIM da un altro apparecchio (es. browser Android della LIM con il server su un altro PC) |
| `iceServers` | `[]` | server STUN/TURN se dispositivi e LIM sono su reti diverse |
| `airplay.enabled` | `"auto"` | `"auto"` = avvia UxPlay se è installato, `true` = segnala se manca, `false` = disattivato |
| `airplay.command`, `airplay.extraArgs` | `"uxplay"`, `[]` | percorso di UxPlay e opzioni aggiuntive |

Se vuoi un tuo certificato, mettilo in `certs/key.pem` e `certs/cert.pem` e crea un file vuoto `certs/custom`.

## Problemi comuni

- **Schermo nero con Netflix e simili**: i contenuti protetti (DRM) non si possono catturare. È una scelta del sistema operativo.
- **Non si collega**: controlla che il firewall permetta le porte 8080/8443 e il traffico UDP di WebRTC in rete locale. Su reti «ospiti» con isolamento dei client, LIM e dispositivi non possono vedersi.
- **Niente audio sulla LIM**: tocca una volta lo schermo, perché il browser richiede un gesto per l'audio. Con `avvia_lim_windows.bat` non serve.

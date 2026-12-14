# Drifts- och verifieringsplan: PWA på tredjepartshost mot lokal maskinbackend på LAN

Status: delvis implementerad (grundstöd i app och `kmxWeb` är klart; TLS/parkoppling/flera-klienter-lås och LAN-verifiering återstår — se statusöversikten nedan). Komplement till [architecture.md](../architecture.md), [tech-stack.md](../tech-stack.md) och [cnc-and-3d-core.md](./cnc-and-3d-core.md).

## Implementeringsstatus (Klart vs. Ogjort)

| Delområde | Status | Detaljer |
| :--- | :--- | :--- |
| **Konfigurerbar backendanslutning** | Klart | Auto same-origin-detektering (`/api/kmx/capabilities`), anslutningsmodal (`Simulator`, `Local Same-Origin`, `Custom LAN URL` + valfri Bearer-token), semantiska resurs-API:er (`apiVersion: 2`), ingen återspelning vid återanslutning. |
| **PWA, cache & säkra uppdateringar** | Klart | `vite-plugin-pwa` (`registerType: 'prompt'`, `skipWaiting: false`), strikt cache-denylist (`/api/*`, `/upload`, `/settings/*`, `/ws`), noll Background Sync, säkerhetslåst `PwaUpdateBanner`, relativ `base: './'` + hash-routing. |
| **Rörelsesäkerhet (jog deadman)** | Delvis klart | Backend deadman-timeout (`KMX_JOG_TIMEOUT_MS`, default 500 ms) + 150 ms frontend-heartbeat + stopp vid WS-stängning/blur/Halt/E-Stop samt klientsidigt `activeClientControl` (`control`/`monitor`) i `@kmxcnc/cnc-core` är klart. **Ogjort:** serverlås och policy för flera samtidiga klienter. |
| **CORS / Origin-kontroll** | Delvis klart | `KMX_ALLOWED_ORIGINS` CORS-allowlist i `kmxWeb` är klart. **Ogjort:** WebSocket Origin-/sessionskontroll och CSRF/DNS-rebinding-skydd. |
| **HTTPS/WSS & TLS-proxy på LAN** | Ogjort | TLS-proxy-konfiguration, DNS-validering eller lokal CA samt verifiering av Private Network Access (PNA) på riktiga LAN-klienter. |
| **Parkoppling, autentisering & CSP** | Ogjort | Parkopplingsflöde, sessionslivscykel/återkallning i `kmxWeb`, Content Security Policy (CSP) och slutförd verifiering av Steg 1–3 nedan. |

## Mål

Distribuera webbappens statiska frontend som en installerbar **PWA** via valfri statisk HTTPS-host (t.ex. egen domän/webbserver, Cloudflare Pages, Netlify, CDN eller GitHub Pages). Användaren ska kunna öppna appen på en laptop eller surfplatta och ansluta direkt till en separat maskindator på samma lokala nätverk (LAN).

```text
Valfri statisk HTTPS-host (PWA)
       │ HTML, JavaScript, CSS, manifest, ikoner
       ▼
Webbläsare / installerad PWA
       │ HTTPS: API och maskinresurser
       │ WSS: status och maskinkommunikation
       ▼
Maskindator på LAN
       │ TLS-proxy → kmxWeb → KMotionX / KFLOP
       └ Maskinrot vald via ~/.kmxrc
```

Den externa hosten levererar enbart statiska applikationsfiler. Den kör inte `kmxWeb`, förmedlar inte maskinkommandon och lagrar varken maskinfiler eller autentiseringshemligheter. Maskindatorn behöver inte vara nåbar från internet.

`localhost` syftar alltid på datorn där webbläsaren körs. För en separat maskindator måste klienten använda dess LAN-namn eller LAN-IP.

## Förhållande till lokal installation

- Lokal same-origin-installation (serverad direkt av `kmxWeb`) ska fortsatt fungera med samma bygge.
- Maskindata ligger kvar i vald maskinrot (`data/`, `c-programs/`, `gcode/`, `settings/` inklusive typsnitt och texturer).
- `.kmxrc` väljer aktiv maskin på backend — inställningen i webbläsaren väljer enbart **backendanslutning**, inte maskinrot.
- Blanda inte ihop `KMX_WEB_OFFLINE=1` (backend utan hårdvaruåtkomst) med PWA-offline (cachat appskal utan nätverk).

---

## Krav per delområde

### 1. Konfigurerbar backendanslutning
- Same-origin som standard vid lokal drift; användarvald backendadress sparad per webbläsare vid fjärrdrift.
- **Alla** anrop (HTTP-API, filuppladdning, realtidsström, typsnitt, 3D-texturer) går mot vald backend via `KmxTransport` / `FileStorage` (se [cnc-and-3d-core.md](./cnc-and-3d-core.md)).
- Visa vald backend och anslutningsstatus tydligt i UI.
- Kontrollera API-version och kapabiliteter innan funktioner aktiveras.
- Återanslutning får aldrig återspela kommandon eller automatiskt återuppta en körning.

### 2. HTTPS/WSS på maskindatorn
En publik HTTPS-app ska använda HTTPS/WSS även mot maskinbackend — utan undantag för osäkra anslutningar eller avstängda webbläsarskydd.

- En TLS-proxy lyssnar på maskindatorns LAN-gränssnitt; `kmxWeb` fortsätter lyssna på loopback bakom proxyn.
- Brandväggen begränsar åtkomsten till avsett LAN; ingen portvidarebefordran från internet krävs.
- Självsignerade certifikat som användaren bara klickar förbi ska inte vara den förväntade lösningen. Utvärdera istället:
  1. **Eget DNS-namn** som pekar på LAN-adressen med certifikat via **DNS-validering** (kräver ingen publik port till maskinen).
  2. **Lokal CA**, vars rotcertifikat installeras och betros på varje klientenhet.

### 3. Parkoppling och åtkomstkontroll
En lokal CNC-server får inte exponeras på LAN utan autentisering och åtkomstkontroll:

- Kräv uttryckligt godkännande vid parkoppling och autentiserade sessioner.
- Skydda filåtkomst, uppladdning, maskinresurser och rörelsekommandon.
- Ersätt generell `Access-Control-Allow-Origin: *` med uttryckligen tillåtna webb-origins.
- Kontrollera `Origin` och autentisering även vid WebSocket-anslutning och resursladdning (t.ex. typsnitt/texturer som inte alltid skickar anpassade headers).
- Hantera utloggning, återkallad parkoppling och utgångna sessioner.
- Inför skydd mot CSRF och DNS-rebinding.
- Lägg aldrig långlivade hemligheter i den publika bundlen, Git-repot eller URL-parametrar.
- Tänk på origin-isolering vid val av hosting: en delad värd (t.ex. en projektsökväg på en delad domän) delar origin med andra projekt på samma värdnamn; en **egen dedikerad origin/domän** rekommenderas.

### 4. PWA, cache och uppdateringar
- Cacha **endast** applikationens egna statiska filer i Service Workern.
- Cacha **aldrig** maskin-API, autentiseringssvar, uppladdningar eller maskinfiler.
- Köa **aldrig** maskinkommandon (ingen background sync).
- Aktivera inte ny appversion eller tvinga omladdning under pågående körning; uppdatering ska vara ett uttryckligt användarval i säkert (`idle`) läge.
- Använd host-oberoende bas-sökvägar och routing (t.ex. hash-routing eller konfigurerbar bas-URL) så att appen fungerar på valfri statisk host utan krav på server-side SPA-fallback.
- Utgå inte från att en installerad PWA eller en bakgrundsflik får hålla en nätverksanslutning aktiv.

---

## Säkerhets- och driftsförutsättningar

### Publik frontend är en betrodd maskinklient
Den JavaScript-kod som levereras från webbdomänen kan använda en godkänd maskinanslutning. Komprometterad hosting, en skadlig uppdatering eller XSS kan därför påverka maskinen. Kontrollerad publicering, beroendegranskning, Content Security Policy (CSP) och medveten uppdateringshantering ingår i lösningen.

### Webbläsarnas LAN-regler måste verifieras
En PWA kringgår inte webbläsarens säkerhetsmodell. Åtkomst från en publik HTTPS-origin till privata LAN-adresser (t.ex. Private Network Access) kan kräva särskilda tillstånd eller blockeras av webbläsare, OS och policyer. Gör en verklig kompatibilitetsprototyp på målklienterna innan nätverks- och certifikatlösningen låses.

### Rörelsesäkerhet
Verifiera beteendet vid tappad anslutning, sovande klient, stängd flik, bakgrundsläge och flera samtidiga klienter innan styrning aktiveras:

- Ett avbrutet joggförlopp får aldrig lämna ett joggkommando aktivt.
- Implementera backend-/kontrollerbaserad **deadman- eller heartbeat-timeout** för joggning; lita inte på att webbläsaren alltid kan skicka ett stoppkommando.
- Definiera uttryckligen vad anslutningsförlust innebär för ett redan startat G-kodsprogram.
- Bestäm styrbehörighet vid flera klienter (t.ex. en aktiv styrklient och övriga i read-only-läge).
- Fysiskt nödstopp och maskinens lokala skydd krävs alltid.

---

## Genomförandeordning och acceptanskriterier

### Steg 1: Anslutningsprototyp utan rörelse
Kör en publikt hostad HTTPS-frontend mot en testbackend på en annan LAN-dator med rörelsekommandon spärrade.

Godkänt när:
- Vald backend och anslutningsstatus visas tydligt.
- TLS, parkoppling och webbläsartillstånd fungerar på beslutade målklienter.
- Status kan tas emot och testfiler kan listas/läsas från rätt maskinrot.
- Maskinresurser (typsnitt, texturer) hämtas från backend, inte från webbhosten.
- Otillåten origin och oautentiserade anslutningar nekas.

### Steg 2: PWA och statisk publicering
Godkänt när:
- Appen kan installeras på målwebbläsarna och appskalet öppnas offline efter första laddning.
- Maskindata och API-svar inte hamnar i Service Worker-cachen.
- Routes, assets och Web Workers fungerar under vald domän/sökväg.
- Uppdatering kräver kontrollerad aktivering i säkert läge.
- Lokal same-origin-installation fortsätter fungera oförändrat.

### Steg 3: Verifierad maskinstyrning
Aktivera rörelse först efter verifiering av frånkopplingsbeteende, deadman-timeout för joggning, sessionslivscykel och flera samtidiga klienter i en kontrollerad testmiljö.

---

## Öppna driftsbeslut att låsa före produktion

- Maskindatorns operativsystem och målklienter (webbläsare/surfplattor).
- Val av statisk HTTPS-host och dedikerad domän/origin.
- LAN-DNS, TLS-proxy och certifikatmodell (DNS-validering vs. lokal CA).
- Parkopplings- och sessionsmodell samt autentisering av binära resurser och realtidsström.
- Styrbehörighet vid flera klienter och policy vid anslutningsförlust.
- Publiceringspipeline och uppdateringspolicy.

# KMotionXCNC – Systemarkitektur

Detta dokument beskriver den övergripande systemarkitekturen för **KMotionXCNC** — ett modulärt CNC-styrnings-, CAM-, visualiserings- och diagnostiksystem för **KMotionX** (Dynomotion KFLOP/Kogna).

Arkitekturen är **språk-, ramverks-, plattforms-, transport- och grafikmotoroberoende**. Den beskriver *hur systemet är uppdelat*, *vilka gränssnitt och datakontrakt som binder ihop delarna*, samt *vad som hör till kärnan respektive plugins*. Utifrån detta dokument tillsammans med funktionsspecifikationen i [features.md](./features.md) ska man kunna bygga en ny implementation på valfri plattform (webb, desktop, inbyggt eller CLI).

För hur just denna webbimplementation realiserar arkitekturen (teknikval, alternativ och paketkarta), se [tech-stack.md](./tech-stack.md).

---

## 1. Arkitekturprinciper

1. **Exekvering först**: Kärnsystemet ska fungera fullt ut som en snabb, deterministisk och säker CNC-kontroll helt utan 3D-grafik, CAD-import eller maskinspecifika plugins.
2. **Enkelriktade beroenden**: Kärnan känner aldrig till UI-ramverk, grafikmotor, CAD-importörer eller enskilda plugins. Yttre moduler konsumerar kärnans kontrakt och tillstånd — aldrig tvärtom.
3. **Gemensamma mellanformat (IGM & `IgmProgram`)**: Alla CAD- och CNC-format översätts till **IGM** (platt, utvärderad 3D-geometri) för visualisering, simulering och pre-flight, och kan för programmatiska CNC-språk representeras som **`IgmProgram`** (strukturerad IR) för dialektkonvertering. Visualisering och analys behöver därmed aldrig känna till G-kodssyntax, Klartext, SVG, DXF eller PDF.
4. **Spårbarhet tillbaka till källan (`SourceRef`)**: Varje geometrisegment i IGM bär en källreferens tillbaka till sitt ursprung (t.ex. radnummer + anropsstack i ett CNC-program eller objekt-ID i en CAD-fil), vilket möjliggör dubbelriktad synkronisering mellan 3D-vy och källkod.
5. **En enda kanonisk intern enhet (`mm`)**: All intern beräkning i kärna, IGM, CAM och visualisering sker i millimeter (`mm`, `mm/s`, och grader för rotationsaxlar). Konvertering till/från tum (mot maskinparametrar och användarens visningsval) sker uteslutande vid systemets yttre gränser.
6. **Tungt arbete utanför UI-tråden**: Protokollavkodning, parsning, CAM-optimering, geometri-tessellering och materialavverkningssimulering exekveras asynkront i bakgrundstrådar/workers så att säkerhetskritiska kommandon (särskilt Feed Hold och E-Stop) alltid förblir omedelbart responsiva.
7. **Backend äger fysisk lagring och maskinresurser**: Klienten arbetar uteslutande mot **semantiska resurser** (maskinkonfiguration, verktygstabell, kinematik, CNC-program, C-program, verktygsmodeller) och känner inte till katalogstruktur eller filnamn på disk.
8. **Utbytbara ytterkanter**: Realtidstransport, resurslagring, inmatningsenheter, 3D-renderare och skärsimuleringsmotorer ansluts via små, väldefinierade kontrakt.

---

## 2. Övergripande systemstruktur

```mermaid
flowchart TD
    subgraph Backend["Backend / Kontroller-runtime"]
        RT["Kontroller-API\n(Realtidskanal + Semantiska resurser)\neller Lokal Simulator"]
        STORE["Fysisk lagring (ägd av backend)\nMaskinprofil, program, verktyg, kinematik"]
    end

    subgraph Core["1. CNC-kärna"]
        HAL["Kontroller-HAL\n(Transportkontrakt + Resurslagringskontrakt)"]
        FSM["Tillståndsmaskin (FSM) & State Store\n(Maskinläge, 8-axlig DRO, Modal status, Programbuffert)"]
        EXEC["Exekvering & Styrning\n(Cycle Start, Feed Hold, Step, Reset, E-Stop, Jog, MDI, Overrides)"]
        INPUT["Inmatningsadaptrar\n(GUI, Tangentbord, Handratt/Gamepad)"]
    end

    subgraph Model["2. Gemensam datamodell"]
        IGM["IGM (Platt 3D-geometri, sourceRef, råämne, verktyg)\n+ IgmProgram (Strukturerad CNC-IR)"]
        PRE["Pre-flight & Analys\n(8-axliga soft limits, banlängd, körtid)"]
    end

    subgraph CAM["3. CAD & CAM-motor"]
        IMP["CAD-importörer\n(SVG, DXF, PDF → IGM)"]
        CAD["2D CAD-editor\n(Rita, Snappa, Mått, Undo/Redo, .igm.json)"]
        ENG["CAM-motor\n(Optimering, 2D-radiekomp, Program-evaluator, Post-SDK)"]
    end

    subgraph Viewer["4. Visualisering & Simulering"]
        PREP["Geometriförberedelse & Skärsimulering\n(Bakgrundstrådar: 2.5D / 4-axlig / 3D Voxel)"]
        REND["Renderarkontrakt\n(Utbytbar 3D/2D-motor)"]
    end

    subgraph Plugins["5. Plugin-lager"]
        DIAL["CNC-dialekter\n(RS274, Heidenhain Klartext, ...)"]
        HW["Kontrollerhårdvara\n(KFLOP/Kogna I/O, C-program, trådar)"]
        MACH["Maskin- & verktygsmoduler\n(Laser, Probing, Svarv, ...)"]
        GEN["Parametriska generatorer\n(Mitre Box, Text, Jigsaw, ...)"]
    end

    HAL <-->|"Realtid + Semantiska resurser"| RT
    RT <--> STORE
    HAL --> FSM
    INPUT --> EXEC
    EXEC --> FSM
    EXEC --> HAL

    FSM -->|Aktivt program| DIAL
    DIAL <-->|IgmProgram / IGM| ENG
    IMP --> IGM
    CAD <--> IGM
    ENG --> IGM
    IGM --> PRE
    PRE --> FSM
    ENG -->|Genererat program| EXEC

    IGM --> PREP
    PREP --> REND
    FSM -->|"DRO, aktiv rad & gränser"| REND
    REND -.->|"sourceRef"| FSM

    HW --> HAL
    MACH --> ENG
    GEN -->|Vektor / IGM| IMP
```

### 2.1 Ansvarsgränser

| Gräns | Ansvar | Känner *inte* till |
| :--- | :--- | :--- |
| **Backend vs. Klient** | **Backend** äger hårdvaruexekvering, säkerhetsstopp (inkl. jog-timeout), åtkomstkontroll och all fysisk fillagring. **Klienten** äger operatörslogik, lokal FSM, programredigering, CAM, pre-flight och visualisering via semantiska resurser. | Backend känner inte till UI-layout, 3D-rendering eller dialekter som transpileras i klienten. Klienten känner inte till backendens kataloglayout på disk. |
| **Realtidstransport vs. Resurslagring** | **Realtidstransport** hanterar dubbelriktad statusström, maskinkommandon, RPC och asynkrona callbacks. **Resurslagring** är en ren begäran/svar-kanal för semantiska maskinresurser. | Transporten hanterar inte fillagring; resurslagringen känner inte till realtidsstatus eller anslutningslivscykel. |

---

## 3. Kärna vs. Plugins — vad hör hemma var och varför

En bärande idé i arkitekturen är en stram gräns mellan **kärna** och **plugins**:

### Det som tillhör kärnan
Funktionalitet som är **universell för alla CNC-maskiner**, oavsett om maskinen är en 3-axlig fräs, 5-axlig flerop, svarv eller laserskärare:
- **Kontroller-HAL, transport- och lagringskontrakt** (inkl. offline-simulator för test och demo).
- **Säkerhetstillståndsmaskin (FSM)**, axel-DRO, koordinatsystem, jogging, exekveringsstyrning, overrides och icke-blockerande callbacks.
- **IGM och `IgmProgram`** samt pre-flight-analys mot arbetsområde och mjuka gränslägen (*Soft Limits*).
- **Ren CAM-motor**: geometrioptimering, 2D-radiekompensation, gemensam `IgmProgram`-evaluator/lowering och delat **PostProcessor-SDK**.
- **Utbytbara kontrakt** för 3D-rendering och materialavverkningssimulering.
- **Plugin-kontrakt och register**: gör det möjligt att koppla in nya dialekter, postprocessorer, generatorer och hårdvaruverktyg utan att ändra kärnan.

### Det som byggs som plugins (och varför)
- **CNC-dialekter (även RS274 G-kod och Heidenhain Klartext)**: Dialekter har egen syntax, egna kapabiliteter, egna parsers och egna emitters. Genom att behandla *även* RS274 som en dialektplugin (markerad som maskinens nativa måldialekt) undviks specialfall i kärnan, och nya dialekter (t.ex. Fanuc, Sinumerik) kan läggas till med exakt samma kontrakt.
- **Kontrollerspecifik hårdvara (t.ex. KFLOP/Kogna)**: Pinouts, digital I/O, ADC/DAC/PWM, C-programtrådar och `MOTION_PARAMS` är knutna till en specifik hårdvarufamilj, inte till CNC-styrning i stort.
- **Processpecifika verktyg (t.ex. Laser, Probing, Svarv)**: PPI-beräkning och laserpresets saknar relevans för en ren fräs eller svarv; de integreras i CAM/postprocessning enbart när respektive process är aktiv.
- **Parametriska generatorer**: Fristående formgeneratorer (lådor, text, pussel, mönster) hör inte till maskinstyrningen och kan generera neutral vektor-/IGM-geometri som fungerar med alla maskintyper och postprocessorer.

---

## 4. CNC-kärnan & Tillståndsmaskin (FSM)

### 4.1 Agnostiska gränssnitt
- **Realtidstransport (`Transport`)**: Anslut/koppla från, skicka kommandon/RPC, ta emot periodisk statusström samt asynkrona operatörs-callbacks. Kan realiseras över WebSocket, TCP/Unix-socket, IPC, seriell/USB eller en inbyggd simulator. Återanslutning får **aldrig** återspela köade kommandon.
- **Semantisk resurslagring (`ResourceStorage`)**: Lista, läs, skriv och radera typade maskinresurser: *maskinkonfiguration*, *verktygstabell*, *kinematik*, *CNC-program*, *C-program* och *3D-verktygsmodeller*.
- **Inmatningsadaptrar (`InputAdapter`)**: Översätter tangentbord, pekskärm, USB-handratt eller gamepad till kärnans kommandon utan att blanda in UI-komponenter.

### 4.2 Tillståndsmaskin (FSM)
Kärnan upprätthåller en explicit tillståndsmaskin över åtta operativa tillstånd:

| Tillstånd | Betydelse |
| :--- | :--- |
| `disconnected` | Ingen kontakt med kontroller eller simulator. |
| `offline` | Ansluten till backend utan hårdvaruåtkomst (fil- och konfigurations-API fungerar, rörelse spärrad). |
| `idle` | Ansluten, stillastående och redo för kommandon. |
| `running` | Aktivt CNC-program exekveras. |
| `feedhold` | Rörelse tillfälligt pausad (återupptagbar med Resume). |
| `halted` | Program avbrutet vid rad (kräver återstart eller reset). |
| `estop` | Nödstopp aktivt (axlar avaktiverade; kräver reset/återaktivering). |
| `simulating` | Programmet körs i torrkörnings-/simuleringsläge utan fysisk rörelse. |

**Kommandovakter (Command Guards):**
- **E-Stop** och **Feed Hold** tillåts alltid i anslutet läge.
- **Jog**, **nollställning (`Zero`/`SetOrigin`)**, **MDI**, **byte av koordinatsystem** och **spara maskinkonfiguration** blockeras automatiskt i `running`, `disconnected` och `offline`.
- **Overrides (FRO/SSO)** tillåts både i `idle` och under pågående `running`/`feedhold`.
- **Kontinuerlig jogging** kräver en periodisk *heartbeat* från klienten kombinerad med en **backend-styrd deadman-timeout** — om nätverk eller klient slutar svara stoppas rörelsen automatiskt av backend.

---

## 5. Gemensam datamodell: IGM & `IgmProgram`

Systemet använder en **tvånivå-modell** så att visualisering och analys förblir snabba och enkla, samtidigt som programstruktur kan bevaras vid dialektkonvertering.

### 5.1 Nivå 1: Platt `IgmDocument` (Visualisering, Simulering & Pre-flight)
En platt, helt utvärderad och deterministisk 3D-geometrimodell i `mm` — utan loopar, uttryck eller kontrollflöde:

- **8-axliga koordinater (`X, Y, Z, A, B, C, U, V`)**: Linjära axlar i `mm`, rotationsaxlar i grader (eller `mm` vid linjär konfiguration). Oanvända axlar utelämnas.
- **Lager & segment**:
  - Segmenttyper: **linjesegment** och **helikala bågsegment** (med plan `G17`/`G18`/`G19`, centrum och riktning CW/CCW).
  - Rörelsetyp (`kind`): `geometry` (ren CAD-kontur), `rapid` (snabbtransport) eller `cut` (skärande rörelse).
  - Varje segment kan bära matning (`F`), aktivt verktygsnummer, radiekompensationsläge (`left`/`right`/`off`) samt en **`SourceRef`** (källtyp, radnummer/element-ID och eventuell `callStack` genom subrutiner).
- **Förstaklass-råämne (`Stock`)**: Låda (`box`), cylinder (`cylinder` längs X/Y/Z) eller referens till extern 3D-mesh (`mesh` — själva trianglarna lagras aldrig i IGM).
- **Verktygsdefinitioner (`Tool`)**: Verktygsnummer, typ (`flat`, `ball`, `bullnose`, `vbit`, `drill`, `laser`, `custom`), diameter, längd, hörnradie/spetsvinkel och valfri referens till 3D-verktygsmodell.
- **Pre-flight-analys**: Beräknar 8-axliga yttergränser (`bounds`), jämför mot arbetsområde och *Soft Limits*, samt summerar rapid-/skärsträcka och uppskattad körtid.

### 5.2 Nivå 2: Strukturerad `IgmProgram` (Dialektkonvertering)
Ovanpå platt IGM finns en dialektoberoende strukturerad IR för program med **subrutiner, loopar, parametrar/uttryck, cykler och modalt tillstånd** (full specifikation i [specs/igm-program.md](./specs/igm-program.md)):

- **Uttrycksträd**: Tal, parametrar (`#n`/`Qn`), aritmetiska operatorer och matematiska funktioner.
- **Operationer**: Rörelser (med per-axel absolut/inkrementell flagga), modala skiften, verktygsbyten, spindelkommandon, radiekompensation, parametertilldelningar, subrutinanrop med repetition, etiketter/villkor och semantiska cykler (t.ex. borrning och spånbrytning).
- **Capability-baserad partiell utrullning (*Partial Lowering*)**: Varje dialekt deklarerar vilka konstruktioner den klarar nativt (subrutiner, namngivna etiketter, parametrar, villkor, cykler). Vid konvertering rullas enbart de konstruktioner ut som måldialekten saknar — resten bevaras strukturerat.
- **Gemensam evaluator**: Utvärderar ett godtyckligt `IgmProgram` till ett platt `IgmDocument` (med skydd mot oändliga loopar och full `callStack`-spårbarhet).

---

## 6. CAD-redigering, Formatimport, CAM-pipeline & Dialekter

För fördjupad specifikation av den redigerbara 2D CAD/CAM-arbetsbänken, projektformatet `.igm.json`, ordnade CAM-operationer och ansvarsgränsen mot CNC Control, se [specs/cad-cam.md](./specs/cad-cam.md) och [specs/cad-cam-operations.md](./specs/cad-cam-operations.md).

1. **CAD-importörer (`CAD → IGM`)**: Helt plattformsoberoende (utan UI- eller plattformsberoenden) importörer för 2D-vektorformat (SVG inkl. nativa cirkelbågar, DXF, direkt PDF-opkodstolkning inkl. valfritt vektoriserat textlager) som producerar `IgmDocument`.
2. **2D CAD-editor (`IGM → IGM`)**: Ramverksoberoende redigeringskärna (linjer, polylinjer, 3-punktsbågar, cirklar, rektanglar, Osnap/grid-snapping, parametrisk längd-/radie-/vinkelredigering, rena CAD-lager med namngivna redigerbara formobjekt (`IgmShapeObject` via `shapeId`), verktygsradsintegrerade parametriska fickor och dynamiska plugin-generatorer med klick-placering/ghost-preview, samt Undo/Redo och lokala `.igm.json`-projekt).
3. **CAM-bearbetning (`CAD IGM + CamOperation[] → Kompilerad IGM`) — strikt separerad från CAD-lager och postprocessor**:
   - **Gemensamma CAM-jobbdefaults & ordnade CAM-operationer (`compileCamOperations`)**: Dialektoberoende jobbparametrar (säker Z, skärdjup, antal pass, matning, dykmatning, spindelvarvtal och banoptimering) bevaras när man byter måldialekt. Bearbetningen definieras som en **ordnad lista av `CamOperation`** (med explicit körordning `▲/▼`, på/av, eget verktyg, cutting preset och target mot lager, formobjekt eller markerade segment) som kompileras i exakt ordning till utvärderade lager i output-IGM:en.
   - **2D-konturoffset & kontroller-radiekompensation**: Konturoperationer kan skäras på linjen, invändigt eller utvändigt — antingen som inbakad CAM-offset (verktygscentrumbana) eller via styrsystemets egen radiekompensation (`G41`/`G42`, `RL`/`RR`, `TC1`/`TC2`) med automatisk riktning efter med-/motfräsning.
   - **2.5D-fickfräsning**: Redigerbara parametriska fickobjekt (rundad rektangel, cirkel, vinklat spår) och fria 2.5D-konturfickor delar samma motor med automatisk ö-detektion, konturparallell offset eller zig-zag-rensning och ramp-/dykinmatning. Ö-fria rektanglar, cirklar och vinklade spår känns igen automatiskt (`detectSemanticPocketCycle`) för nativa dialektcykler (och äldre styrsystem utan hörnradieparameter använder automatiskt hybrid grovrensning + rundade finskär).
   - **2D-radiekompensation vid simulering**: Beräknar verktygscentrumbana (`G41`/`G42` resp. `RL`/`RR`) utifrån aktiv verktygsdiameter, med ytterhörns-bågrullning, innerhörnsskärning, gouge-varningar och bevarad originalkontur för visuell jämförelse.
   - **Geometrioptimering**: Lagerfiltrering, skalning, rotation, flytt till origo, singularitetsborttagning, sammanslagning av angränsande segment och shortest-path-sortering.
4. **Unified PostProcessor-SDK (`IGM / IgmProgram → Programkod`)**: Postprocessorer äger enbart måldialektens utdataformat (enhet `mm`/`in`, nativa bågar, styrsystemsvariant, verktygsanrop och cykelemission) och delar byggblock för talformatering, modala variabler, modala grupper och dokumentvandring (inklusive stöd för blandade dokument med både 3D-verktygsbanor och 2D-konturlager).
5. **Hub-and-Spoke-dialektkontrakt, Kapabilitetsstyrd Lowering & Skuggexekvering** *(detaljer i [specs/dialect-contracts.md](./specs/dialect-contracts.md))*:
   - **Dialektisolering (`N + N` i stället för `N × M`)**: Varje dialektplugin pratar *enbart* mot det gemensamma mellanformatet (`källa ↔ IgmProgram / IgmDocument`) och känner aldrig till andra dialekter. Översättning mellan valfria dialekter `A → B` (t.ex. Klartext ↔ ProtoTRAK, eller Klartext → en specifik RS274-variant) sker genom samma generella pipeline: `parse(A) → validate → lower(B.capabilities) → emit(B)`.
   - **Deklarativa kapabiliteter & automatisk fallback**: Varje dialekt deklarerar vilka konstruktioner den stödjer nativt (subrutiner, parametrar, villkor, cykler, bågplan/format/ändpunktstolerans, nativa hörnrundningar, radiekompensationsregler, axelantal). Det som måldialekten saknar rullas automatiskt ut (*lowering*) till platta rörelser före emission, med spårbar diagnostik om varför.
   - **Gränsvalidering & strukturerad diagnostik**: Mellanformatet valideras vid plugin-gränserna mot både generella geometriska invarianter (t.ex. giltiga koordinater, cirkeländpunktstolerans, giltiga subrutinanrop) och måldialektens begränsningar, och returnerar strukturerade diagnostikobjekt (kod, allvarlighetsgrad, källrad, meddelande).
   - **Återanvändbara dialektfamiljer & flavours**: Styrsystem inom samma språkfamilj (t.ex. olika RS274-dialekter eller äldre/nyare generationsvarianter av samma fabrikat) kan dela en gemensam basimplementation och enbart överstyra kapabilitetsprofil och enstaka utdata-hooks utan kodduplicering.
   - **Skuggexekvering**: När operatören redigerar en icke-nativ dialekt sparas källfilen alltid oförändrad, medan samma generella `A → IgmProgram → B`-pipeline kompilerar en **skuggfil** till den anslutna kontrollerns nativa måldialekt tillsammans med en **`lineMap` (`kompileradRad ↔ källrad`)** för synkroniserad exekveringsmarkering.

---

## 7. 3D-visualisering & Materialavverkningssimulering

Visualiseringen är frikopplad från resten av systemet och konsumerar enbart platt `IgmDocument`, maskinens kinematik och realtidsposition:

1. **Geometriförberedelse i bakgrundstråd**: Tessellerar IGM-segment till linje-/bågbuffertar grupperade efter lager och rörelsetyp, med ett segmentindex för `SourceRef`-picking och stöd för 4:e-axel cylindrisk projektion.
2. **Renderarkontrakt (`ToolpathRenderer`)**: Ett litet, motoroberoende gränssnitt (montera, ändra storlek, sätt scen, arbetsområde, råämne, 3D-verktyg, verktygsposition, 5-axlig verktygsaxel, kinematiklänkar, körd/återstående progress, markering, kameravyer och klick/hover-händelser).
3. **Pluggbar materialavverkningssimulering (`StockSimEngine`)**: En abstraktion med flera utbytbara motorer beroende på maskintyp (detaljer i [specs/voxel-cut-sim.md](./specs/voxel-cut-sim.md)):
   - **2.5D-höjdkarta**: Snabb analytisk simulering för 3-axlig bearbetning med exakta linje- och cirkelbågsskär samt radiell profil från 3D-verktygsmodeller.
   - **4-axlig cylindrisk höjdkarta**: Lättviktsmotor lindad runt en rotationsaxel (`A`).
   - **Gles 3D-voxel SDF + Dual Contouring**: Full 3D-volym för 3/4/5-axlig bearbetning, underskärningar och skarpa kanter.

---

## 8. Kontrollerkapabiliteter (KMotionX-domänmodell)

Arkitekturen modellerar kontrollerns fulla kapacitet så att inga konstgjorda begränsningar (som enbart 3 eller 6 axlar) byggs in:

- **Kontrollerstatus**: Upp till 8 koordinataxlar (`X–V`), både **faktisk position** och **kommenderad position** (*following error*), axelaktivering/färdigstatus, körande C-programtrådar (1–7), digital I/O (utbyggbar bortom KFLOP JP4–JP7 till Kogna och virtuella bitar), analog/PWM (`ADC`/`DAC`/`PWM`), samt skiljelinje mellan `Feedhold`, `Halt`, `EmergencyStop` och `Offline`.
- **Rörelseparametrar**: 8-axliga skalor, maxhastighet, acceleration, 3:e ordningens jerk-begränsad planering, rotationsaxlar (grader + radie), 8-axliga *Soft Limits*, aktuatortaksgränser för icke-linjär kinematik, samt kinematikmodeller (kartesisk, 5-axliga bord/gimbal/hybrid, robotarmar och parallellkinematik).
- **Interpreter-tillstånd**: Maskin- vs. arbetskoordinater (`G54–G59.3`), aktiva modala lägen (enheter, absolut/inkrementell, block delete), verktygstabell, matnings-/spindeloverrides, subrutiner/parametrar/borrcykler samt förberett för *Safe Resume* och *Run From Line*.

---

## 9. Konfigurerbart gränssnitt, Arbetsytestillstånd & Driftmodeller

- **UI-profiler**: Presentationslagret är utformat för att anpassas efter maskintyp och operatör (t.ex. 3-axlig fräs, 4-axlig rundfräs, 8-axlig maskin, svarv med diameterläge, kompakt laser eller pekskärm med stora jog-knappar) samt utbyggbart med deklarativa panel-layouter och anpassade operatörskontroller.
- **Arbetsytestillstånd & Lokal sessionslagring**: Klienten skiljer på delade maskinresurser (som ägs av backend via `ResourceStorage`) och **lokalt arbetsytestillstånd** (pågående CAD/CAM-session, osparade IGM-utkast, aktivt vy- och redigeringstillstånd). Växling mellan huvudvyer bevarar aktivt arbetsytestillstånd utan att nollställa pågående arbete, och ett lokalt klientlagringskontrakt möjliggör automatisk mellanlagring och återställning av IGM-projekt över omstarter utan att backend behöver känna till klientens temporära arbetsutkast.
- **Lokal drift vs. Fjärrklient på LAN**: Samma applikation stöder både lokal drift direkt mot maskindatorn och fjärranslutning över lokalt nätverk (med konfigurerbar backendadress, TLS/autentisering, strikt cache-isolering och rörelsesäkerhet — se [specs/pwa-lan-deployment.md](./specs/pwa-lan-deployment.md)).

---

## 10. Dataflöde

```mermaid
sequenceDiagram
    participant Op as Operatör / Input
    participant Imp as Importör / Generator
    participant CAM as CAM-motor & Dialekter
    participant Core as CNC-kärna (FSM & State)
    participant View as Visualisering & Cut Sim
    participant Ctrl as Kontroller-runtime

    Op->>Imp: Importerar ritning eller kör generator
    Imp->>CAM: Skapar IGM (med sourceRef)
    CAM-->>View: Förhandsvisar IGM i 3D
    Op->>CAM: Väljer lager, parametrar & postprocessor
    CAM->>CAM: Optimerar IGM & genererar program
    CAM->>Core: Laddar program i aktiv buffert
    Core->>Ctrl: Sparar program via ResourceStorage (samt skuggfil vid icke-nativ dialekt)
    Core->>CAM: Parsar aktiv dialekt → exekverbar IGM
    CAM->>Core: Pre-flight (8-axliga soft limits, körtid)
    CAM-->>View: Skickar exekverbar IGM
    View->>View: Tessellerar & simulerar avverkning i bakgrundstråd

    Op->>View: Väljer segment i 3D-vyn
    View-->>Core: Returnerar sourceRef (radnummer)
    Core->>Core: Markerar källrad i aktiv buffert

    Op->>Core: Cycle Start (valideras av FSM)
    Core->>Ctrl: Startar exekvering via Transport
    Ctrl-->>Core: Realtidsstatus (DRO, aktiv rad, enables, trådar)
    Core-->>View: Uppdaterar verktygsposition & aktiv rad
```

# KMotionXCNC – Systemarkitektur

**Gemensamma GUI-regler för utvecklare och agenter:** När ett interaktionsmönster ändras, inventera motsvarande kontroller i hela produkten, även inställningar, dialoger och pluginvyer. Samma krav gäller delegerat arbete. Återanvänd komponenter, testa beteendet och redovisa vad som verifierats, återstående luckor och användarskälet för varje avsiktligt undantag.

Sökbara val använder `apps/web/src/components/ui/LibrarySelect.tsx`. Visa alla alternativ vid öppning, filtrera bara på ny söktext och spara först vid klick på ett alternativ eller Enter. Piltangenter navigerar. Esc och förlorat fokus avbryter utan att spara. Korta fasta val behöver inget sökfält.

[Machining Data](machining-data-architecture.md) beskriver bibliotek, maskinprofiler, Job Setup och gränsen mellan externa rekommendationer och sparad CAM.

**Regel vid kontraktsändringar:** Följ det gemensamma kontraktet eller ändra det där det definieras. Migrera berörda anropare, ta bort ersatta kodvägar och uppdatera tester och dokumentation i samma ändring. Behåll nödvändig filkompatibilitet vid en testad inläsningsgräns, inte som en parallell modell. För CAM gäller [operationskontraktet](core/cam-core.md#kontrakt-för-cam-operationer).

Detta dokument beskriver den övergripande systemarkitekturen för **KMotionXCNC** — ett modulärt CNC-styrnings-, CAD-, CAM-, visualiserings- och diagnostiksystem för **KMotionX** (Dynomotion KFLOP/Kogna).

Arkitekturen är **språk-, ramverks-, plattforms-, transport- och grafikmotoroberoende**. Den beskriver *hur systemet är uppdelat*, *vilka gränssnitt och datakontrakt som binder ihop delarna*, samt *vad som hör till kärnan respektive plugins*. Utifrån detta dokument tillsammans med funktionsspecifikationen i [features.md](./features.md) ska man kunna bygga en ny implementation på valfri plattform (webb, desktop, inbyggt eller CLI).

För hur just denna webbimplementation realiserar arkitekturen (teknikval, alternativ och paketkarta), se [tech-stack.md](./tech-stack.md). Fördjupade kärnspecifikationer finns under [`doc/core/`](./core/).

---

## 1. Arkitekturprinciper

**Regel för utvecklare och agenter: maskinvyn använder gemensamma komponenter, den äger dem inte.** För kinematik gäller följande:

- Återanvänd [KinematicsSelector](../apps/web/src/components/kinematics/KinematicsSelector.tsx). Den ska fungera offline med manifest, `{pluginId, id}` och en ändringsfunktion, utan maskinanslutning eller CNC-kontext. Visa en saknad modell som otillgänglig. Välj inte en annan leverantör med samma modellnamn.
- Maskininställningarna får koppla en fysisk maskin till en visningsmodell. [Liveadaptern](../apps/web/src/lib/use-live-kinematics.ts) äger kopplingens lagring. Endast livemarkören får använda dess riktning och länkar.
- CAD/CAM, NC-uppspelning och Cut Sim ska ha ett eget explicit modellval. Skicka aldrig vidare maskinens `KinematicsConfig`, parameterfil eller liveval som standard. Kontrollera [gränstesterna](../apps/web/src/components/kinematics/boundaries.test.ts) när du ändrar dessa flöden.

**Dubbelriktad CAD/CAM ↔ NC är ett designmål.** Ett befintligt verkstadsprogram ska kunna vara utgångspunkt för en redigerbar detalj även när originalritningen saknas. Bevara både vad programmet säger och hur verktyget rör sig. En utvärderad bana kan visa var verktyget gick men inte alltid varför. Säker maskinexekvering har fortsatt företräde.

1. **Exekvering först**: Kärnsystemet ska fungera fullt ut som en snabb, deterministisk och säker CNC-kontroll helt utan 3D-grafik, CAD-import eller maskinspecifika plugins.
2. **Enkelriktade beroenden**: Kärnan känner aldrig till UI-ramverk, grafikmotor, CAD-importörer eller enskilda plugins. Yttre moduler konsumerar kärnans kontrakt och tillstånd — aldrig tvärtom.
3. **Tre tydligt separerade modeller (CAD / CAM / NC)**:
   - **CAD (`IgmDocument`)** äger ren geometri, lager (`elevationZ`, `role`), nästlade grupper och parametriska formobjekt — helt fritt från bearbetningsparametrar.
   - **CAM (`CamOperation[]`)** äger ordnade bearbetningsoperationer, 4-nivåers Z-stack, verktygsval, skärdata och målpekare mot CAD-geometrin.
   - **NC-program (`IgmProgram` IR)** äger dialektoberoende, strukturerade bearbetningsprogram för måldialekter, evaluering och visualisering.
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
        FSM["Tillståndsmaskin (FSM), activeClientControl & State Store\n(Maskinläge, 8-axlig DRO, CoordinateSystemConfig, Modal status)"]
        EXEC["Exekvering & Styrning\n(Cycle Start, Feed Hold, Step, Reset, E-Stop, Jog, MDI, Overrides)"]
        INPUT["Inmatningsadaptrar\n(GUI, Tangentbord, Handratt/Gamepad)"]
    end

    subgraph Model["2. Gemensam datamodell"]
        IGM["IgmDocument (CAD-geometri & utvärderade verktygsbanor)\n+ IgmProgram (Strukturerad CNC-IR)"]
        PRE["Pre-flight & Analys\n(8-axliga soft limits, fixturkollision, banlängd, körtid)"]
    end

    subgraph CADLayer["3. 2D CAD-domän"]
        IMP["CAD-importörer\n(SVG, DXF, PDF → IgmDocument)"]
        CAD["Headless 2D CAD-editor\n(Rita, Osnap, Trim/Fillet, Lager/Grupper, Undo/Redo, .igm.json)"]
    end

    subgraph CAMLayer["4. CAM-motor"]
        ENG["3-stegs CAM-pipeline\n(CamOperation[] → IgmProgram → IgmDocument, 4-nivå Z-stack, CRC)"]
    end

    subgraph Viewer["5. Visualisering & Simulering"]
        PREP["Geometriförberedelse & Skärsimulering\n(Bakgrundstrådar: 2.5D / 4-axlig / 3D Voxel SDF)"]
        REND["ToolpathRendererRegistry\n(Utbytbar 3D-motor)"]
    end

    subgraph Plugins["6. Plugin-lager"]
        DIAL["CNC-dialekter (Hub-and-Spoke)\n(RS274/GRBL, Heidenhain Klartext, ProtoTRAK MX3)"]
        HW["Kontrollerhårdvara\n(KFLOP/Kogna I/O, C-program, trådar)"]
        MACH["Maskin- & verktygsmoduler\n(Laser, Probing, Svarv, ...)"]
        GEN["Parametriska generatorer\n(Mitre Box, Text, Jigsaw, Pattern, Cipher, Cycloidal Drive)"]
    end

    HAL <-->|"Realtid + Semantiska resurser"| RT
    RT <--> STORE
    HAL --> FSM
    INPUT --> EXEC
    EXEC --> FSM
    EXEC --> HAL

    FSM -->|Aktivt program| DIAL
    DIAL <-->|IgmProgram / IgmDocument| ENG
    IMP --> IGM
    CAD <--> IGM
    IGM -->|Ren CAD-geometri| ENG
    ENG -->|IgmProgram & verktygsbana| IGM
    IGM --> PRE
    PRE --> FSM
    ENG -->|Genererat program| EXEC

    IGM --> PREP
    PREP --> REND
    FSM -->|"DRO, aktiv rad & gränser"| REND
    REND -.->|"sourceRef"| FSM

    HW --> HAL
    MACH --> ENG
    GEN -->|IgmDocument| CAD
```

### 2.1 Ansvarsgränser

| Gräns | Ansvar | Känner *inte* till |
| :--- | :--- | :--- |
| **Backend vs. Klient** | **Backend** äger hårdvaruexekvering, säkerhetsstopp (inkl. jog-timeout), åtkomstkontroll och all fysisk fillagring. **Klienten** äger operatörslogik, lokal FSM, programredigering, CAD, CAM, pre-flight och visualisering via semantiska resurser. | Backend känner inte till UI-layout, 3D-rendering eller dialekter som transpileras i klienten. Klienten känner inte till backendens kataloglayout på disk. |
| **Realtidstransport vs. Resurslagring** | **Realtidstransport** hanterar dubbelriktad statusström, maskinkommandon, RPC och asynkrona callbacks. **Resurslagring** är en ren begäran/svar-kanal för semantiska maskinresurser. | Transporten hanterar inte fillagring; resurslagringen känner inte till realtidsstatus eller anslutningslivscykel. |
| **CAD vs. CAM vs. Dialekt** | **CAD** äger enbart geometri, lager och grupper. **CAM** äger operationer, Z-stack, skärstrategier och kompilerar till neutral `IgmProgram` IR. **Dialekter** äger parsning, validering, kapabiliteter och emission av målformat. | CAD känner inte till verktyg, matning eller Z-pass. CAM känner inte till G-kodssyntax eller Klartext-block. Dialekter känner aldrig till andra dialekter. |

---

## 3. Kärna vs. Plugins — vad hör hemma var och varför

En bärande idé i arkitekturen är en stram gräns mellan **kärna** och **plugins**:

### Det som tillhör kärnan
Funktionalitet som är **universell för alla CNC-maskiner**, oavsett om maskinen är en 3-axlig fräs, 5-axlig flerop, svarv eller laserskärare:
- **Kontroller-HAL, transport- och lagringskontrakt** (inkl. offline-simulator för test och demo).
- **Säkerhetstillståndsmaskin (FSM)**, `activeClientControl`, `CoordinateSystemConfig`, axel-DRO, koordinatsystem, jogging, exekveringsstyrning, overrides och icke-blockerande callbacks.
- **IGM och `IgmProgram`** samt pre-flight-analys mot arbetsområde, mjuka gränslägen (*Soft Limits*) och fixturer.
- **Ren 2D CAD-motor** och plattformsoberoende importörer.
- **Ren CAM-motor**: ordnade operationer, 4-nivåers Z-stack, kontur/fick/borr/transfer-motorer, geometrioptimering, pluggbar 2D-radiekompensation (`RadiusCompStrategy`), gemensam `IgmProgram`-evaluator/lowering och delat **PostProcessor-SDK**.
- **Utbytbara kontrakt** för 3D-rendering (`ToolpathRendererRegistry`) och materialavverkningssimulering (`StockSimEngine`).
- **Plugin-kontrakt och register**: gör det möjligt att koppla in nya dialekter, postprocessorer, generatorer och hårdvaruverktyg utan att ändra kärnan.

### Det som byggs som plugins (och varför)
- **CNC-dialekter (RS274/KMotionX/GRBL, Heidenhain Klartext, ProtoTRAK MX3)**: Dialekter har egen syntax, egna kapabiliteter, egna parsers och egna emitters. Genom att behandla *även* RS274 som en dialektplugin (markerad som maskinens nativa måldialekt) undviks specialfall i kärnan, och nya dialekter kan läggas till med exakt samma kontrakt.
- **Kontrollerspecifik hårdvara (t.ex. KFLOP/Kogna)**: Pinouts, digital I/O, ADC/DAC/PWM, C-programtrådar och rörelseparametrar är knutna till en specifik hårdvarufamilj, inte till CNC-styrning i stort.
- **Processpecifika verktyg (t.ex. Laser, Probing, Svarv)**: PPI-beräkning och laserpresets saknar relevans för en ren fräs eller svarv; de integreras i CAM/postprocessning enbart när respektive process är aktiv.
- **Parametriska generatorer**: Fristående formgeneratorer (lådor, text, pussel, mönster, cykloidväxlar) hör inte till maskinstyrningen och producerar neutral IGM-geometri som fungerar med alla maskintyper och postprocessorer.

---

## 4. CNC-kärnan & Tillståndsmaskin (FSM)

*(Detaljspecifikation i [core/cnc-and-3d-core.md](./core/cnc-and-3d-core.md).)*

### 4.1 Agnostiska gränssnitt
- **Realtidstransport (`Transport`)**: Anslut/koppla från, skicka kommandon/RPC, ta emot periodisk statusström samt asynkrona operatörs-callbacks. Kan realiseras över WebSocket, TCP/Unix-socket, IPC, seriell/USB eller en inbyggd simulator. Återanslutning får **aldrig** återspela köade kommandon.
- **Semantisk resurslagring (`ResourceStorage`)**: Lista, läs, skriv och radera typade maskinresurser: *maskinkonfiguration*, *verktygstabell*, *kinematik*, *CNC-program*, *C-program* och *3D-verktygsmodeller*.
- **Inmatningsadaptrar (`InputAdapter`)**: Översätter tangentbord, pekskärm, USB-handratt eller gamepad till kärnans kommandon utan att blanda in UI-komponenter.

### 4.2 Tillståndsmaskin (FSM), Kontrollroll & Koordinatsystem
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

- **Kontroll- vs. övervakningsroll (`activeClientControl`)**: Kärnan modellerar klientens kontrollrättighet (`hasControl`: aktiv styrklient vs. skrivskyddad övervakningsklient / *monitor*). När klienten saknar styrkontroll spärras rörelse- och skrivkommandon (medan lokal programladdning/inspektion förblir tillåten), vilket förbereder säker fleranvändardrift över LAN.
- **Maskinkoordinatsystem (`CoordinateSystemConfig`)**: Deklarativ beskrivning av maskinens axelriktningar (`xDir`/`yDir`/`zDir`), primärplan (`XY`/`XZ`), nollpunktshörn (`originCorner`) och Z-nollpunkt (`zOrigin`), med förvalda profiler (`mill-xy`, `laser-top-left`, `lathe-xz`, `custom`). Både jog-adaptrar, 3D-vyns axlar/arbetsområde och CAM följer denna konfiguration konsekvent.

**Kommandovakter (Command Guards):**
- **E-Stop** och **Feed Hold** tillåts alltid i anslutet läge när klienten har styrkontroll.
- **Jog**, **nollställning (`Zero`/`SetOrigin`)**, **MDI**, **byte av koordinatsystem** och **spara maskinkonfiguration** blockeras automatiskt i `running`, `disconnected`, `offline` samt i *monitor*-läge.
- **Overrides (FRO/SSO)** tillåts både i `idle` och under pågående `running`/`feedhold`.
- **Kontinuerlig jogging** kräver en periodisk *heartbeat* från klienten kombinerad med en **backend-styrd deadman-timeout** — om nätverk eller klient slutar svara stoppas rörelsen automatiskt av backend.

---

## 5. Gemensam datamodell: IGM & `IgmProgram`

Systemet använder en **tvånivå-modell** så att CAD-redigering, visualisering och analys förblir snabba och deterministiska, samtidigt som programstruktur kan bevaras vid CAM-generering och dialektkonvertering.

### 5.1 Nivå 1: Platt `IgmDocument` (CAD-geometri, Visualisering, Simulering & Pre-flight)
En platt, helt utvärderad och deterministisk 3D-geometrimodell i `mm` — utan loopar, uttryck eller kontrollflöde:

- **8-axliga koordinater (`X, Y, Z, A, B, C, U, V`)**: Linjära axlar i `mm`, rotationsaxlar i grader (eller `mm` vid linjär konfiguration). Oanvända axlar utelämnas.
- **Rena CAD-lager (`IgmLayer`)**:
  - Innehåller **inga CAM-fält** — ett lager beskriver enbart geometriorganisation: synlighet, färg, valfri 2.5D-höjd (`elevationZ`) samt roll (`role: 'geometry' | 'reference'`, där `reference` används för skruvstycken, spännjärn och fixturer).
  - Stöder **nästlade grupper (`IgmGroupObject` med `parentGroupId`)** och **parametriska formobjekt (`IgmShapeObject`: `rect`, `circle`, `slot`, `polygon`)** länkade till sina segment via `shapeId`/`groupId`.
- **Fem segmenttyper (`IgmSegment`)**:
  - `LineSegment`: rak linje (kan bära semantisk `cornerFeature` för fas `chamfer`).
  - `ArcSegment`: helikal eller plan cirkelbåge med dialektneutralt plan **`ArcPlane` (`'XY' | 'ZX' | 'YZ'`)**, centrum, riktning CW/CCW, valfri `cornerFeature` (hörnradie `fillet`) samt valfri **`polarHint`** (`incremental`/`absolute` polär vinkel för förlustfri bevarande av t.ex. Heidenhain `CP IPA`).
  - `BezierSegment`: kubisk Bézierkurva (`cp1`, `cp2`).
  - `SplineSegment`: B-spline / NURBS-kurva (kontrollpunkter, grad, knutvektor).
  - `PointSegment`: punktgeometri (t.ex. borrpunkter och centrumpositioner).
  - Rörelsetyp (`kind`): `geometry` (ren CAD-kontur), `rapid` (snabbtransport) eller `cut` (skärande rörelse).
  - Varje segment kan bära matning (`F`), aktivt verktygsnummer, radiekompensationsläge (`none`/`left`/`right`) samt en **`SourceRef`** (källtyp, radnummer/element-ID och eventuell `callStack` genom subrutiner).
- **Förstaklass-råämne (`IgmStock`)**: Låda (`box`), cylinder (`cylinder` längs X/Y/Z) eller referens till extern 3D-mesh (`mesh` — själva trianglarna lagras aldrig i IGM).
- **Verktygsdefinitioner (`IgmTool`)**: Verktygsnummer, typ (`flat`, `ball`, `bullnose`, `vbit`, `drill`, `laser`, `custom`), diameter, längd, hörnradie/spetsvinkel, slitagefält och valfri referens till 3D-verktygsmodell.
- **Pre-flight-analys & fixturkollision**: Beräknar 8-axliga yttergränser (`bounds`), jämför mot arbetsområde och *Soft Limits*, kontrollerar verktygsbanor mot fixturlager (`role: 'reference'`) inklusive verktygsradie och `elevationZ`, samt summerar rapid-/skärsträcka och uppskattad körtid.

### 5.2 Nivå 2: Strukturerad `IgmProgram` (CAM-utdata & Dialektkonvertering)
Ovanpå platt IGM finns en dialektoberoende strukturerad IR för CNC-program med **subrutiner, loopar, parametrar/uttryck, polära rörelser, koordinattransformationer, cykler och modalt tillstånd** (full specifikation i [core/dialects-and-postprocessors.md](./core/dialects-and-postprocessors.md)):

- **Uttrycksträd (`IgmExpr`)**: Tal, parametrar (`#n`/`Qn`), aritmetiska operatorer och matematiska funktioner.
- **Operationer (`IgmOp`)**: Linjära/bågformade/polära rörelser (`pole`, `polar_arc`), modala skiften, verktygsbyten, spindel- och kylmedelskommandon (`coolant`), radiekompensation, parametertilldelningar, subrutinanrop med repetition, etiketter/villkor, koordinattransformationer (`transform`), operationsmarkörer (`operation_marker`) samt semantiska cykler (borrning, rektangulär/cirkulär ficka, spår, hålcirkel).
- **Capability-baserad partiell utrullning (*Partial Lowering*)**: Varje dialekt deklarerar vilka konstruktioner den klarar nativt. Vid konvertering eller CAM-emission rullas enbart de konstruktioner ut som måldialekten saknar — resten bevaras strukturerat.
- **Gemensam evaluator**: Utvärderar ett godtyckligt `IgmProgram` till ett platt `IgmDocument` (med skydd mot oändliga loopar och full `callStack`-spårbarhet).

---

## 6. 2D CAD-domän: Editor, Import & Parametriska generatorer

*(Full kärnspecifikation i [core/cad-core.md](./core/cad-core.md).)*

CAD-domänen arbetar uteslutande på ren geometri i `IgmDocument` och har noll kännedom om verktyg, matning, CAM-operationer eller CNC-dialekter:

1. **Plattformsoberoende CAD-importörer (`CAD → IgmDocument`)**: DOM-fria importörer för 2D-vektorformat — **SVG** (inkl. nativa cirkelbågar), **DXF** (inkl. `INSERT`-block, per-span splines och `$INSUNITS`-skalning) samt **PDF/`.ai`** (direkt opkodstolkning i bakgrundstråd med riktiga OCG-lager och vektoriserat textlager med inbäddade/standard- eller externa fonter).
2. **Headless 2D CAD-editor (`IgmDocument → IgmDocument`)**: Ramverksoberoende redigeringskärna med ritprimitiver (`Point`, `Line`, `Polyline`, `Arc`, `Circle`, `Rect`, `Polygon`, `Slot`, `Bezier`, `Spline`), prioritetsstyrd Osnap (inkl. skärningar och tangenter), riktad markeringsram (*window* vs. *crossing*), konturkedjning, parametrisk form- och hörnredigering (`cornerFeature`), Trim/Extend, Fillet/Chamfer, 2-punktsflytt, spegling längs godtycklig linje, nästlad lager-/grupphierarki, samt immutable Undo/Redo och lokala `.igm.json`-projekt.
3. **Parametriska generatorer (`PluginGenerator`)**: Fristående formgeneratorer (t.ex. Mitre Box, Text Path, Jigsaw, Pattern, Cipher Wheel och Cycloidal Drive) som producerar redigerbar `IgmDocument`-geometri direkt in i CAD-dokumentet.
4. **NC-till-CAD-brygga**: Befintliga CNC-program kan importeras via `IgmProgram` tillbaka till redigerbara CAD-lager och rekonstruerade CAM-operationer.

   Bryggan är inte en förlustfri invers till kompilatorn. Dialektpluginen tolkar källspråket. Gemensam CAM-logik använder strukturerade instruktioner, utvärderad geometri och källreferenser. Sänk till enklare rörelser först när mottagaren kräver det. Håll importerade fakta åtskilda från föreslagen bearbetningsavsikt. Se [rekonstruktion och återkompilering](./nc-to-cam-reconstruction.md).

---

## 7. CAM-pipeline, Dialekter & Postprocessning

*(Fördjupad specifikation i [core/cam-core.md](./core/cam-core.md) och [core/dialects-and-postprocessors.md](./core/dialects-and-postprocessors.md).)*

### 7.1 Tre-modellsseparation & 3-stegs headless CAM-pipeline
All bearbetning passerar en tydlig trestegspipeline frikopplad från UI:
1. **`IgmDocument` (CAD) + `CamOperation[]` → Utvärderad CAM-geometri**: Ordnade operationer (Contour, Pocket, Drill, Move/Safe Transfer) med egen körordning, målval (lager, nästlade grupper, formobjekt eller enskilda segment), verktyg, cutting presets, per-op spindel/kylmedel/bågformat och gemensamma jobbdefaults.
2. **Enhetlig 4-nivåers Z-stack**: Alla bearbetningsoperationer delar samma höjdmodell — **`clearanceZ`** (säker förflyttningshöjd mellan operationer/waypoints), **`retractZ`** (lokal återgångshöjd mellan pass/hål), **`topZ`** (materialets ovanyta, med automatiskt 2.5D-arv från lagrets `elevationZ`) och **`cutZ`** (slutligt skärdjup).
3. **Kompilering till `IgmProgram` IR → Emission & Förhandsvisning**:
   - **Contour**: Cut Side (`center`/`inside`/`outside`), exakt båg-offset med polygon-fallback eller kontroller-CRC, med-/motfräsning, lead-in/lead-out (`above-part`/`cut-plane`), holding tabs samt grov+fin-pass.
   - **Pocket**: Konturparallell offset eller zig-zag, automatisk ö-detektion, plunge/ramp/helikal inmatning samt automatisk semantisk cykeldetektion (`rect_pocket`, `circ_pocket`, `slot`) för nativa dialektcykler.
   - **Drill**: Borrning på `PointSegment` och cirklar med diameterfilter, enkel- och spånbrytningscykler.
   - **Move / Safe Transfer**: Explicita waypoints och kontinuerlig positionsspårning mellan operationer.
   - **Optimering & 9-punkts WCS**: Skalning, rotation, spegling (med bevarad skärriktning), 9-punkts arbetsnollpunkt, segmentsammanslagning, shortest-path och deterministisk verktygsupplösning.
   - **Pluggbar radiekompensering (`RadiusCompStrategy`)**: Simulerar och validerar kontrollerns radiekompensation med styrningsspecifika ingångsstrategier (t.ex. `diagonal` vs. `emc-tangent`), gouge-varningar och bevarat `programmed-contour`-lager för visuell jämförelse.

### 7.2 Hub-and-Spoke-dialektkontrakt & Enhetlig 8-fils plugin-struktur
- **Dialektisolering (`N + N` i stället för `N × M`)**: Varje dialektplugin kommunicerar *enbart* med det gemensamma mellanformatet (`källa ↔ IgmProgram / IgmDocument`) och känner aldrig till andra dialekter. Översättning mellan valfria dialekter `A → B` använder alltid samma generella pipeline: `parse(A) → validate → lower(B.capabilities) → emit(B)`.
- **Deklarativa kapabiliteter (`PostCapabilities`) & återanvändbara dialektfamiljer**: Varje dialekt (RS274/KMotionX, GRBL, Heidenhain TNC 640/155/145, ProtoTRAK MX3) deklarerar sina nativa stöd för subrutiner, parametrar, villkor, cykler, bågplan/format, polära bågar, nativa hörnrundningar och radiekompensering. Dialekter inom samma familj (t.ex. RS274-varianter) delar gemensam rörelse- och emissionsbas utan kodduplicering.
- **Enhetlig 8-fils dialektstruktur**: Varje dialektplugin följer samma moduluppdelning (`ast`, `parser`, `to-program`, `emitter`, `evaluator`, `postprocessor`, `plugin`, `index` — plus valfri `language` för syntaxmarkering) och verifieras mot en gemensam kontraktstestsvit.
- **Unified PostProcessor-SDK**: Postprocessorer äger enbart måldialektens utdataformat och delar byggblock för talformatering, modala variabler, modala grupper och `IgmProgram`-emission.
- **Skuggexekvering**: När operatören redigerar en icke-nativ dialekt sparas källfilen alltid oförändrad, medan `A → IgmProgram → B`-pipelinen kompilerar en **skuggfil** till kontrollerns nativa måldialekt med dubbelriktad **`lineMap` (`kompileradRad ↔ källrad`)**.

---

## 8. 3D-visualisering & Materialavverkningssimulering

**Målbild:** Visualisering, simulering och STEP ska tolka samma rörelse relativt arbetsstycket. Den härledda geometrin är ett beräkningsunderlag, inte en fjärde projektmodell. Maskinens backend äger den fysiska kinematiken. Fristående plugins erbjuder simuleringsmodeller. Livevyn har en manuell koppling för riktning och länkar. CAD/CAM har ett separat val som används för uppspelning och Voxel, ännu inte för STEP. Se [bearbetningsgeometri och migrering](./machining-geometry-architecture.md).

*(Detaljspecifikation i [core/cnc-and-3d-core.md](./core/cnc-and-3d-core.md) och [core/voxel-cut-sim.md](./core/voxel-cut-sim.md).)*

Visualiseringen är frikopplad från resten av systemet och konsumerar enbart platt `IgmDocument`, maskinens kinematik och realtidsposition:

1. **Geometriförberedelse i bakgrundstråd**: Tessellerar IGM-segment (inkl. linjäriserade Bézier/Splines och fina cirkelbågar) till buffertar grupperade efter lager och rörelsetyp, med segmentindex för `SourceRef`-picking och stöd för 4:e-axel cylindrisk projektion.
2. **Renderarkontrakt & `ToolpathRendererRegistry`**: Ett litet, motoroberoende gränssnitt (`ToolpathRenderer`) registrerat bakom `ToolpathRendererRegistry` (med stöd för valbar WebGL-/WebGPU-backend och automatisk fallback). Hanterar arbetsområde, `G53`/WCS-datums, råämne, 3D-verktyg, 5-axlig verktygsaxel, kinematiklänkar, kompenserad vs. original kontur, körd/återstående progress, 3D-referensmodeller och klick/hover-händelser.
3. **Pluggbar materialavverkningssimulering (`StockSimEngine`)**:
   - **2.5D-höjdkarta**: Snabb analytisk simulering för 3-axlig bearbetning med exakta linje- och cirkelbågsskär samt radiell profil från 3D-verktygsmodeller.
   - **4-axlig cylindrisk höjdkarta**: Lättviktsmotor lindad runt en rotationsaxel (`A`).
   - **Gles 3D-voxel SDF + Dual Contouring**: Full 3D-volym för 3/4/5-axlig bearbetning, underskärningar och skarpa kanter.

---

## 9. Kontrollerkapabiliteter (KMotionX-domänmodell)

*(Detaljspecifikation i [core/cnc-and-3d-core.md](./core/cnc-and-3d-core.md).)*

Arkitekturen modellerar kontrollerns fulla kapacitet så att inga konstgjorda begränsningar (som enbart 3 eller 6 axlar) byggs in:

- **Kontrollerstatus & KFLOP/Kogna I/O**: Upp till 8 koordinataxlar (`X–V`), både **faktisk position** och **kommenderad position** (*following error*), axelaktivering/färdigstatus, körande C-programtrådar (1–7), digital I/O för både KFLOP (`JP4–JP7`), Kogna-utökningar och virtuella bitar, analog/PWM (`ADC`/`DAC`/`PWM`), samt tydlig åtskillnad mellan `Feedhold`, `Halt`, `EmergencyStop` och `Offline`.
- **Rörelseparametrar, Kinematik & RTCP**: 8-axliga skalor, maxhastighet, acceleration, 3:e ordningens jerk-begränsad banplanering, rotationsaxlar (grader + radie), 8-axliga *Soft Limits*, 8-spårs **aktuatorgränser (*Actuator Limits*)** i ledrymd för icke-linjär kinematik, stöd för **RTCP** (*Rotated Tool Center Point*) samt samtliga 13 KMotionX-kinematikmodeller (kartesisk, 5-axliga bord/gimbal/hybrid, robotarmar och parallellkinematik).
- **Interpreter-tillstånd & M-kod-timing**: Maskin- vs. arbetskoordinater (`G54–G59.3`), aktiva modala lägen (enheter, absolut/inkrementell, block delete), förlustfri verktygstabell (`Default.tbl`), matnings-/spindeloverrides, standard- och utökade M-koder (`M100–M119`) med deklarativ **exekveringstiming (`before`/`during`/`after`)**, samt förberett för *Safe Resume* och *Run From Line*.

---

## 10. Konfigurerbart gränssnitt, Arbetsytestillstånd & Driftmodeller

- **UI-profiler**: Presentationslagret anpassas efter maskintyp och operatör (3-axlig fräs, 4-axlig rundfräs, 8-axlig maskin, svarv med diameterläge, kompakt laser eller pekskärm med stora jog-knappar) samt utbyggbart med dockningsbara panel-layouter.
- **Arbetsytestillstånd & Lokal sessionslagring**: Klienten skiljer på delade maskinresurser (som ägs av backend via `ResourceStorage`) och **lokalt arbetsytestillstånd** (pågående CAD/CAM-session, osparade `.igm.json`-utkast, aktivt vy- och redigeringstillstånd). Växling mellan huvudvyer bevarar aktivt arbetsytestillstånd utan att nollställa pågående arbete, och ett lokalt klientlagringskontrakt möjliggör automatisk mellanlagring och återställning över omstarter.
- **Lokal drift vs. Fjärrklient på LAN**: Samma applikation stöder både lokal drift direkt mot maskindatorn och fjärranslutning över lokalt nätverk (med konfigurerbar backendadress, TLS/autentisering, strikt cache-isolering och rörelsesäkerhet — se [core/pwa-lan-deployment.md](./core/pwa-lan-deployment.md)).

---

## 11. Dataflöde

```mermaid
sequenceDiagram
    participant Op as Operatör / Input
    participant CAD as 2D CAD / Import / Generator
    participant CAM as CAM-motor & Dialekter
    participant Core as CNC-kärna (FSM & State)
    participant View as 3D-vy & Cut Sim
    participant Ctrl as Kontroller-runtime

    Op->>CAD: Ritar, importerar (SVG/DXF/PDF) eller kör generator
    CAD->>CAM: Ren CAD-geometri (IgmDocument utan CAM-fält)
    Op->>CAM: Definierar ordnade CamOperation[] (4-nivå Z-stack) & väljer dialekt
    CAM->>CAM: Kompilerar CAD + CamOperation[] → IgmProgram IR
    CAM->>CAM: Lowering (PostCapabilities) → Måldialektkod + utvärderad IgmDocument
    CAM-->>View: Förhandsvisar verktygsbana & Cut Sim i 3D
    CAM->>Core: Laddar genererat program i aktiv buffert
    Core->>Ctrl: Sparar program via ResourceStorage (samt skuggfil vid icke-nativ dialekt)
    Core->>CAM: Parsar aktiv dialekt → IgmProgram → exekverbar IgmDocument
    CAM->>Core: Pre-flight (8-axliga soft limits, fixturkollision, körtid)
    CAM-->>View: Skickar exekverbar IgmDocument
    View->>View: Tessellerar & simulerar avverkning i bakgrundstråd

    Op->>View: Väljer segment i 3D-vyn
    View-->>Core: Returnerar sourceRef (radnummer via lineMap)
    Core->>Core: Markerar källrad i aktiv buffert

    Op->>Core: Cycle Start (valideras av FSM & activeClientControl)
    Core->>Ctrl: Startar exekvering via Transport
    Ctrl-->>Core: Realtidsstatus (DRO, aktiv rad, enables, trådar)
    Core-->>View: Uppdaterar verktygsposition & aktiv rad
```

---

## 12. Implementationskontrakt för GUI & Externa Plugins

För att applikationen ska förbli lätt att underhålla och för att externa plugins ska kunna flyttas till egna fristående repos utan omskrivning gäller två strikta implementationsregler:

### 12.1 Tunn GUI-princip (`.tsx` utan domän- eller orkestreringslogik)
Presentationslagret följer en strikt trelagers-uppdelning:
1. **Domän & beräkning (`packages/*` och `apps/web/src/lib/*`):** Ren, ramverksoberoende TypeScript (IGM, CAM, simulering, codecs, lagring, verktygsprofiler).
2. **React-orkestrering (`apps/web/src/hooks/*`):** Headless hooks som kopplar domänlogik, bakgrundstrådar/WebGPU, `AbortController`, filinläsning och prenumerationslivscykler till React-state (t.ex. `useStockSimulation`, `use3dModelLoader`, `useToolProfiles`).
3. **Presentationsvyer (`apps/web/src/components/**/*.tsx`):** Tunna `.tsx`-komponenter som enbart hanterar layout, styling, tillgänglighet och delegat-anrop till hooks/domänfunktioner. Affärslogik, filparsning, simuleringsskript och geometrimatematik ska aldrig läggas direkt i `.tsx`-filer.

### 12.2 Fristående externa plugins (`external-plugins/<kategori>/<namn>/`)
Varje extern plugin ska kunna lyftas ur monorepot till ett eget fristående repo utan att något går sönder:
- **En enda kontraktsberoende-yta:** Externa plugins konsumerar kärnans typer och runtime-hjälpare via `KmxExternalPluginSdk` från `@kmxcnc/plugin-sdk` (deklarerat i pluginens egen `package.json` under `devDependencies`).
- **Enhetlig fabrik (`createPlugin(sdk)`):** Alla plugin-kategorier (dialekter, format, generatorer, kärnor, simulatorer och renderare) tar emot `sdk` explicit — **inga globala `sdk-bridge.ts`-mellanlager eller Vite-alias-hack**.
- **Delade tjänster istället för tvär-plugin-importer:** En extern plugin får aldrig importera kod från en annan extern plugin (`external-plugins/A` → `external-plugins/B`). Samarbete sker uteslutande via `sdk.loadService('<service-id>')` (t.ex. `'cad-kernel'`).
- **Deklarerade beroenden & automatisk arkitekturvakt:** Alla runtime-importer i en extern plugin måste antingen komma via `sdk` eller vara explicit deklarerade i pluginens egen `package.json`. Detta verifieras automatiskt vid varje körning av `npm run build:plugins` (`scripts/build-external-plugins.mjs`).

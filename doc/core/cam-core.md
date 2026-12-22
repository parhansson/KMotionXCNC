# CAM-kärna (`@kmxcnc/cam-engine`)

Detta dokument beskriver den headless-arkitektur, de algoritmer och de interna kontrakt som driver CAM-motorn i `@kmxcnc/cam-engine`. Modulen omvandlar rena 2D/2.5D CAD-dokument (`IgmDocument` med `executable: false`) och ordnade bearbetningsoperationer (`CamOperation[]`) till exekverbara verktygsbanor, strukturerad NC-IR (`IgmProgram`) och verifierad förhandsvisningsgeometri — helt oberoende av UI-lager och ramverk.

**Relaterad dokumentation:**
- CAD-datamodell, parametriska former och 2.5D-lager (`elevationZ`, `role`): [cad-core.md](./cad-core.md)
- `IgmProgram`-IR, dialektkontrakt och postprocessorer: [dialects-and-postprocessors.md](./dialects-and-postprocessors.md)
- Användarguide för CAM-arbetsflöden i applikationen: [cam-guide.md](../guides/cam-guide.md)

---

## 1. 3-stegs headless CAM-pipeline

Hela CAM-exekveringen kapslas i `packages/cam-engine/src/cam-pipeline.ts` i tre fristående, deterministiska steg som kan anropas var för sig (för granulär caching/omberäkning) eller samlat via orkestratorn `evaluateCamPipeline`:

```mermaid
flowchart LR
    CAD["IgmDocument (CAD)\n+ CamOperation[]\n+ CamJobDefaults"] --> S1["Steg 1: evaluateCamGeometry\nWCS, spegling, compileCamOperations"]
    S1 --> OPT["optimizedIgm (CompiledCamDocument)\n+ positionedIgm\n+ warningsByOpId / previewsByOpId"]
    OPT --> S2["Steg 2: generateCamCode\ncompiledDocumentToProgram -> Postprocessor"]
    OPT --> IR["compiledProgram (IgmProgram)\n+ validateIgmProgram"]
    S2 --> NC["generatedCode (NC-text)"]
    NC --> S3["Steg 3: evaluateCamPreview\nparseOutputToIgm -> mergeToolTables\n-> applyRadiusCompensation -> overlays"]
    S3 --> PREV["previewIgm + previewRawIgm\n+ previewCompWarnings"]
    PREV --> PF["analyzePreflight\nMaskingränser, soft limits & fixturer"]
```

### Steg 1: `evaluateCamGeometry(options)`
1. **Koordinat- och speglingsförberedelse**: Löser `workOrigin` (9-punkts WCS eller `'cad'`) samt om spegling (`mirrorX`/`mirrorY`) ska ske i CAM-geometrin eller delegeras som inbyggd maskintransformation (`supportsNativeMirroring`, t.ex. Heidenhain `CYCL DEF 8` när `nativeMirroring !== false`).
2. **Med aktiva operationer (`operations.length > 0`)**:
   - Kör `optimizeIgm` på `workingIgm` med `filterVisibleLayers: true`, spegling (om inte native) och `workOrigin`-translation (`joinAdjacent: false`, `shortestPath: false`), vilket producerar `positionedIgm`.
   - Kompilerar den ordnade operationslistan med `compileCamOperations(positioned, operations, jobDefaults, toolTable)` → `optimizedIgm`, `warningsByOpId` och `previewsByOpId`.
3. **Utan operationer (`operations.length === 0`)**:
   - Producerar `positionedIgm` för alla synliga lager samt `optimizedIgm` för alla bearbetningsbara lager (`role !== 'reference'`) med valbar `joinAdjacent` och `shortestPath`.

### Steg 2: `generateCamCode(options)`
- Bygger postprocessorparametrar utifrån `postProcessor.processType` (`'laser'` skickar `layerOverrides`; fräspostprocessorer får `clearanceZ`, `cutZ`, `passCount`, `feedRate`, `plungeFeedRate`, `spindleSpeed` samt härledd `materialThickness = |cutZ|` vid `passCount > 1`).
- Sätter `preserveExecutableZ` automatiskt när dokumentet är exekverbart eller innehåller aktiva fickoperationer.
- Föredrar `postProcessor.generateFromProgram(program, params)` genom att först kompilera `optimizedIgm` via `compiledDocumentToProgram` (inklusive `arcFormat` och ev. native `mirrorX`/`mirrorY`). Faller tillbaka till `postProcessor.generate(optimizedIgm, params)` för äldre postprocessorer.

### Steg 3: `evaluateCamPreview(options)`
Round-trippar den faktiska emitterade NC-koden tillbaka till ett verifierbart 3D-dokument så att förhandsvisning och skärsimulering alltid speglar det maskinen faktiskt kör:
1. Parsar `generatedCode` med injicerad `parseOutputToIgm(code)`.
2. Slår samman verktygstabeller deterministiskt med `mergeToolTables` (parsad NC, maskintabell `Default.tbl`, CAM-kompilerade verktyg).
3. Kör `applyRadiusCompensation(mergedDoc, { includeProgrammedContourLayer: true, strategy })` för att simulera styrningens radiekompensering (`G41`/`G42` / `RL`/`RR`) och lägga till lagret `programmed-contour`.
4. Härleder ett standardverktyg (`previewActiveTool`) för skärsimulering vid enverktygs CAM-offset-jobb där segment saknar explicit `T<n>`.
5. Överlagrar synliga referenslager (`role === 'reference'`) från `positionedIgm` som `ref:<layerId>` på respektive 2.5D-höjd `elevationZ`.
6. För CAM-offset-konturer (som saknar `G41`/`G42` i G-koden) överlagras den okompenserade CAD-konturen på `programmed-contour` på `cutZ` så att både verktygscentrum och nominell kontur kan inspekteras.

### Samlad orkestrering & `analyzePreflight`
`evaluateCamPipeline` kedjar Steg 1 → `compiledDocumentToProgram` + `validateIgmProgram` → Steg 2 → Steg 3 → `analyzePreflight(preview.previewIgm, machineBounds)`. Preflight-steget (från `@kmxcnc/igm`) kontrollerar arbetsområde, soft limits och kollisioner mot `role: 'reference'`-fixturlager på det round-trippade `previewIgm`.

---

## 2. CAM-kompilatorn & moduluppdelning

### Modulöversikt (`packages/cam-engine/src/`)

| Modul | Ansvar |
| :--- | :--- |
| `cam-pipeline.ts` | 3-stegs pipeline, `evaluateCamPipeline`, `estimateOperationTimes`, `extractCamOrderOverlay` |
| `cam-compiler.ts` | `compileCamOperations`, `resolveOperationSegments`, per-operation verktygsupplösning |
| `cam-operations.ts` | Headless CRUD, 2.5D `elevationZ`-upplösning, semantiskt målval, preset-mappning |
| `mill-presets.ts` | Zod-validerade fräspresets (`MillCuttingPreset`, `DEFAULT_MILL_PRESETS`) |
| `contour-op.ts` | Konturkompilering: `cutSide`, exact-arc offset + Clipper2-fallback, rough+finish |
| `contour-lead.ts` | 3D-kontursänkning, Z-stack, lead-in/out (`above-part`/`cut-plane`), holding tabs, loop-rotation |
| `pocket-2d.ts` | 2.5D fickfräsning med Clipper2 (`offset`/`zigzag`), öar, `plunge`/`ramp`/`helix` |
| `pocket-detect.ts` | Geometrisk igenkänning av `circ_pocket`, `slot` och axeljusterad `rect_pocket` |
| `drill-op.ts` | Hålcentrumextraktion (punkter, helcirklar, flerbågscirklar), diameterfilter, `simple`/`peck` |
| `optimizer.ts` | Skalning, spegling (`preserveCutDirection`), rotation, 9-punkts WCS, join, shortest-path |
| `tool-merge.ts` | 4-nivåers deterministisk sammanfogning av verktygstabeller |
| `cam-to-program.ts` | Kompilering från `CompiledCamDocument` till `IgmProgram` |
| `radius-comp.ts` | Pluggbar 2D G17-radiekompensering (`RadiusCompStrategy`), stack-baserad hörntrimning |
| `nc-to-cam.ts` | Extraktion från `IgmDocument` + `IgmProgram` tillbaka till 2D CAD + redigerbara `CamOperation[]` |

### `compileCamOperations` & `resolveOperationSegments` (`cam-compiler.ts`)

`resolveOperationSegments(doc, target)` slår upp en `CamOperationTarget` mot bearbetningsbara lager (`layer.visible && layer.role !== 'reference'`):
- `type: 'layer'`: Returnerar samtliga segment på matchande synligt bearbetningsbart lager.
- `type: 'shapes'`: Matchar både parametriska `IgmShapeObject`-ID:n och hierarkiska `IgmGroupObject`-ID:n. Grupp-ID:n expanderas **rekursivt** via `parentGroupId` tills fixpunkt nås; därefter samlas alla `shapeId` med `shape.groupId` i gruppmängden samt alla segment vars `seg.shapeId` eller `seg.groupId` matchar.
- `type: 'segments'`: Filtrerar segment direkt mot `target.segmentIds`.

`compileCamOperations(doc, operations, jobDefaults, toolTable)` producerar exakt ett `CompiledCamLayer` per aktiverad operation i strikt exekveringsordning och sätter `document.executable = true` så snart någon operation genererar exekverbar 3D-bana.

#### Kontrakt för CAM-operationer

`CamOperation` är ett gemensamt dataformat, inte en basklass. Använd samma byggstenar som övriga operationer:

1. Registrera strategins parametrar i `CamOperationParams` i `packages/igm/src/project.ts`. `CamOperationKind` härleds från nycklarna. Komponera verktygsfält med `CamTypedToolSelection` eller `CamToolSelection` när strategin har egen profiltyp som `surface3d`. Behåll obligatoriska diametrar där beräkningen kräver dem.
2. Skapa en egen `<Namn>OperationEditor.tsx` i `apps/web/src/components/cam/` med `OperationEditorProps`. Registrera editorn i `editors` i `CamOperationsPanel.tsx`. TypeScript kontrollerar att alla operationstyper finns med. Panelen äger listan, målvalet, namn och varningar. Editorn äger strategins inställningar.
3. Deklarera stödda funktioner i `CAM_OPERATION_CAPABILITIES` i `cutting-conditions.ts`. Panelen monterar `CamFeedsSection` en gång. Skapa inga egna skärdatafält i strategins editor. Lägg ett exempel i `CamOperationsPanel.test.tsx` och verifiera kompileringen separat.

**Ändra hellre kontraktet än att kringgå det.** Om det inte räcker: refaktorera kontrakt och berörda konsumenter tillsammans, ta bort ersatt kod och uppdatera kontraktstesterna. Undvik parallella beslutsvägar för UI, simulering och NC.

#### Feeds & Speeds

[Job Setup](machining-data.md) lägger till manuella jobbvärden före jobbets recept. `CuttingFields` delas mellan jobb och operation. Använd `withJobTool` för ärvda verktyg, aldrig en biblioteksuppslagning i en strategi.

`CamFeedsAndSpeeds` delar `feedRate`, `plungeFeedRate` (mm/min) och `spindleSpeed` (rpm) mellan jobb och operationer. `resolveOperationCutting` väljer varje värde separat: manuellt värde → sparad presetkopia → jobbets standardvärde → systemvärde. `updateOperationCutting` med `undefined` återställer bara valt fält. Kylning har separat överstyrning och presetvärde. Drill använder nedmatning, Helix båda matningarna och Move enbart sina waypoints.

`cutting.snapshot` lagrar applicerade skärdata, inte en levande länk. En preset får inte ändra andra operationers jobbvärden. Verktyg och strategiparametrar kopieras vid applicering. `presetId` identifierar källan, aldrig en instruktion att hämta aktuella biblioteksdata vid öppning. Presetschemat använder `plungeFeed` vid in- och utläsning.

`normalizeOperationCutting` samlar äldre projektvärden i `cutting.overrides` och tar bort ersatta fält. `withResolvedCutting` förser geometrigeneratorerna med deras indata vid kompilering; dessa härledda värden ska inte sparas i projektet. `CamHeights` beskriver absoluta plan, `CamDepthHeights` positivt djup från ytan. Helix har egna ändpunkter, inte en konturs skärdjup.

- **Gemensamt:** identitet, namn, aktivering, ordning, mål och relevanta inställningar för spindel, kylning och skärdata. Lägg bara strategispecifika fält i operationens egen sektion. Återanvänd `CamFeedsSection` för gemensamma skärdata när fälten passar.
- **Verktyg:** använd `CamToolSection` i `apps/web/src/components/cam/`, inte en egen nummerlista. Koppla verktygstabell, Auto, T-nummer, typ, diameter, upplöst verktyg och sparande till projektet. Begränsa valen till stödda typer. `Move` är en förflyttning utan eget verktyg.
- **Kompilering:** `op[op.kind]` ska exponera `toolNumber` och `toolDiameter` för verktygsbärande operationer. Kontrollera typ, explicit val och Auto i `resolvedToolsByOpId`, simuleringsbanan och genererad NC. Testa också sparande/återläsning och att saknade mål ger en tydlig varning.
- **Helix:** en vald XY-cirkel eller båge äger centrum och banradie. Utan mål anges de i operationen. Verktygsdiametern är inte banans diameter. CAM äger startvinkel, svep, riktning, start- och slut-Z samt clearance. En entydig helix kan rekonstrueras till en enda CAD-båge (under ett varv) eller cirkel (minst ett varv).

#### Per-operation verktygsupplösning
Före operationsloopen genomför kompilatorn en tvåpass-upplösning av verktyg mot `doc.tools` och `toolTable` (där `toolTable` har högre prioritet per verktygsnummer):
1. **Pass 1 (explicita `toolNumber`)**: Registrerar använda verktygsnummer och kontrollerar diameterkonflikter. Om två operationer anger samma `T<n>` med diametrar som skiljer sig mer än `0.01 mm` emitteras en varning på den konflikterande operationen.
2. **Pass 2 (automatisk tilldelning)**: Utan explicit `toolNumber` men med giltig `toolDiameter` grupperas verktygen per typ och diameter (tre decimaler). Kompilatorn söker ett ledigt matchande verktyg i tabellen och tilldelar annars ett ledigt nummer.

### Headless operations-CRUD & presets (`cam-operations.ts`, `mill-presets.ts`)

`cam-operations.ts` tillhandahåller rena, immutabla hjälpfunktioner utan UI-koppling:
- `createCamOperation(options)`: Skapar `contour`, `pocket`, `drill`, `helix` eller `move`. Nya operationer ärver jobbets skärdata. För `move` skapas en initial lyft-waypoint `{ z: Math.max(clearanceZ, 15), rapid: true }`.
- `moveCamOperation(ops, opId, 'up' | 'down')` och `duplicateCamOperation(ops, opId, newId)`: Ordningsändring och djupkloning av parametrar/waypoints.
- `updateCamOperationTarget(op, target)`: Byter mål och rensar automatiskt geometribundna konturöverstyrningar (`startHint`, `approachPoint`) så att föråldrade startpunkter inte ligger kvar på ny geometri.
- `buildCamTargetFromSelection(doc, selectedIds, fallbackLayerId)`: Väljer den mest semantiska måltypen i prioritetsordning:
  1. Kompletta toppnivå-`IgmGroupObject` (utan att dubblera undergrupper vars förälder redan är fullständigt markerad) → `{ type: 'shapes', shapeIds: groupIds }`.
  2. Samtliga markerade segment tillhör `IgmShapeObject` → `{ type: 'shapes', shapeIds }`.
  3. Explicit segmentlista → `{ type: 'segments', segmentIds }`.
  4. Tom markering → `{ type: 'layer', layerId }`.
- `applyPresetToCamOperation` & `createPresetFromCamOperation`: Mappar tvåvägs mot `MillCuttingPreset` (`mill-presets.ts`).

`mill-presets.ts` definierar Zod-schemat `millCuttingPresetSchema` (`toolDiameter`, `toolNumber?`, `spindleSpeed`, `feedRate`, `plungeFeed`, `stepDown`, `stepOverPct` 5–95 %, `clockwise?`, `finishAllowance?`) och sex inbyggda grundpresets i `DEFAULT_MILL_PRESETS` (`plywood-mdf-6mm`, `hardwood-6mm`, `aluminum-6061-6mm`, `aluminum-6061-3mm`, `acrylic-3mm`, `mild-steel-6mm`).

---

## 3. Enhetlig 4-nivåers Z-stack & 2.5D `elevationZ`-arv

Alla skärande operationsmotorer (`Contour`, `Pocket`, `Drill`) använder en gemensam, 4-nivåers Z-höjdsmodell från överst till nederst:

```text
Z ▲
  │ ═══════════ clearanceZ     Säker förflyttningshöjd mellan operationer, kedjor och hål
  │ ─────────── retractZ       Lokal återgångs- / ansättningshöjd (R-plan, above-part lead-in)
  │ ▓▓▓▓▓▓▓▓▓▓▓ topZ/surfaceZ  Materialets överyta för aktuell feature (ärver CAD elevationZ)
  │ ░░░░░░░░░░░ passZ[1..n]    Mellanliggande Z-skärnivåer
  │ ─────────── cutZ / depth   Slutligt skärdjup (absolut cutZ eller surfaceZ - |depth|)
```

### Standardvärden och upplösningsregler

| Nivå | Contour (`contour-lead.ts`) | Pocket (`pocket-2d.ts`) | Drill (`drill-op.ts`) |
| :--- | :--- | :--- | :--- |
| **Clearance** | `clearanceZ`: `op ?? jobDefaults ?? max(topZ + 5, 5)`, sedan `max(rawClearance, retractZ)` om ej explicit satt | `clearanceZ`: `op ?? jobDefaults ?? max(surfaceZ + 5, 5)`, sedan `max(rawClearance, retractZ)` om ej explicit satt | `clearanceZ`: `op ?? jobDefaults ?? max(surfaceZ + 5, 5)`, sedan `max(rawClearance, retractZ)` om ej explicit satt |
| **Retract** | `retractZ`: `op ?? (rawClearance > topZ + 0.5 ? min(rawClearance, topZ + 2) : topZ + 2)` | `retractZ`: `op ?? (rawClearance > surfaceZ + 0.5 ? min(rawClearance, surfaceZ + 2) : surfaceZ + 2)` | `retractZ`: `op ?? (rawClearance > surfaceZ + 0.5 ? min(rawClearance, surfaceZ + 2) : surfaceZ + 2)` |
| **Överyta** | `topZ` (standard `0`) | `surfaceZ` (standard `0`) | `surfaceZ` (standard `0`) |
| **Slutdjup** | `cutZ` (absolut Z, standard `jobDefaults.cutZ ?? -1`), fördelat i `passCount` jämna steg från `topZ` till `cutZ` | `depth` (positivt djup nedåt → `surfaceZ - depth`), fördelat i `ceil(depth / stepDown)` steg | `depth` (positivt djup nedåt → `surfaceZ - depth`), enkel plunge eller `ceil(depth / peckDepth)` pecks |

### 2.5D `elevationZ`-arv
När en operation skapas via `createCamOperation` anropas `resolveTargetElevationZ(doc, target)` för att hitta CAD-lagrets `elevationZ`:
- **Pocket & Drill**: Sätter automatiskt `surfaceZ = elevationZ`.
- **Contour**: Sätter automatiskt `topZ = elevationZ`; om globala `jobDefaults.cutZ >= elevationZ` (dvs. ligger på eller över featurens överyta) initieras dessutom `cutZ = elevationZ - 2` så att operationen skär nedåt under planet.
- **2D-konturlager utan 3D-sänkning**: När `compiledDocumentToProgram` sänker ett 2D-lager direkt använder det `layer.elevationZ ?? 0` som `topZ` vid beräkning av `computeContourPassDepths(topZ, targetCutZ, passes)`.

---

## 4. Operationsmotorer

### 4.1 Contour (`contour-op.ts`, `contour-lead.ts`)

#### Cut Side, Climb/Conventional och kompenseringsläge
`applyContourLayerOp` stöder fem skärsidor (`cutSide`):
- `'on'`: Verktygscentrum följer konturen direkt (`comp: 'none'`), valbar `reverse` för att vända öppna banor.
- `'left'` / `'right'`: Explicit sidooffset för både öppna och slutna banor. Med `compMode === 'controller'` stämplas `comp: 'left' | 'right'` direkt på segmenten; med `compMode === 'cam'` kedjas banorna och offsettas per kedja med `applyRadiusCompensation(..., { includeLeadInOut: false })`.
- `'inside'` / `'outside'`: För slutna konturer beräknas erforderlig omloppsriktning automatiskt ur fräsriktningen (`clockwise: false` = medfräsning / Climb, `clockwise: true` = motfräsning / Conventional):
  - `wantCCW = (cutSide === 'inside') !== clockwise`
  - **Climb (`clockwise = false`)**: `inside` → CCW, `outside` → CW; i båda fallen ligger verktyget till **vänster** om rörelseriktningen (`G41` / `RL`, `sideSign = +1`).
  - **Conventional (`clockwise = true`)**: `inside` → CW, `outside` → CCW; i båda fallen ligger verktyget till **höger** (`G42` / `RR`, `sideSign = -1`).
  - `orientContourSegments` vänder enskilda slutna slingor utifrån tecknad polygonarea (`signedPolygonArea`) utan att linjärisera cirkelbågar.

#### CAM exact-arc offset med Clipper2-fallback
När `cutSide` är `'inside'`/`'outside'` och `compMode === 'cam'`:
1. **Helcirklar (`isFullCircleArc`)**: Offsettas analytiskt till `newR = r ± toolD / 2` (varnar och hoppar över om `newR <= 0.01 mm`).
2. **Övriga slutna kedjor**:
   - Referensoffset beräknas alltid via Clipper2 (`inflateRegion([normPath], delta)` med `delta = ±toolD / 2`). Blir resultatet tomt emitteras varning om att verktyget inte ryms.
   - När Clipper2 ger exakt **en** sammanhängande slinga (`inflated.length === 1`) försöker motorn först bevara exakta bågar (`G2`/`G3`, `CC`/`C`) genom att köra `applyRadiusCompensation` med `includeLeadInOut: false`.
   - Den exakta bågoffseten godkänns endast om den klarar fem geometriska kontroller mot Clipper2-referensen: (1) inga varningar, (2) sluten kedja inom `0.05 mm`, (3) korrekt omloppsriktning (`(exactArea > 0) === wantCCW`), (4) areaavvikelse inom `max(0.5 mm², 2 %)` och ingen självkorsning (`!hasPolygonSelfIntersection`), samt (5) bounding box inom `0.25 mm` på alla fyra sidor.
   - Vid topologisplit (t.ex. smal midja som delar sig i två öar) eller misslyckad validering faller motorn sömlöst tillbaka till Clipper2-polygonerna.

#### Rough + Finish (`finishAllowance`)
Om `finishAllowance > 1e-4` i CAM-offsetläge kompilerar `applyContourLayerOp` rekursivt två delpass:
1. **Grovfräsning**: Körs med effektiv diameter `toolD + 2 * finishAllowance` och fullt `passCount`.
2. **Finfräsning**: Fortsätter från grovfräsningens slutposition (`finishInitialPos`) med nominell `toolD` och `passCount: 1` (ett helhöjdspass).

#### 3D-kontursänkning, Lead-in/out & Holding Tabs (`contour-lead.ts`)
`shouldCompileContour3D(contour)` avgör om konturen ska sänkas till en komplett 3D-bana med snabbmatningar och Z-pass (aktiveras vid lead-in/out, explicit `topZ`/`retractZ`/`clearanceZ`, `startHint`, `approachPoint` eller `tabs.count > 0`).

- **Startpunktsval (`rotateClosedLoopStart`)**: Om `startHint` anges delas/roteras slingan vid närmaste projicerade punkt. Utan `startHint` väljs automatiskt mittpunkten på den längsta raka linjen utan `cornerFeature` (`length > 0.5 mm`), så att ingången aldrig hamnar i ett skarpt hörn eller klyver en radie/fas.
- **Ingångsplan (`entryPlane`)**:
  - `'above-part'` (standard): Verktyget snabbmatar till förposition `P_pre` (bakåt kollinjärt med starttangenten `tStart`), aktiverar `G41`/`G42` (`RL`/`RR`) på en linjär XY-rörelse till `P_start` i luften på `retractZ`, och dyker sedan vertikalt på den redan kompenserade startpunkten. För slutna slingor hålls kompenseringen aktiv över alla Z-pass och lyfts vertikalt tillbaka till `retractZ` innan `G40`/`R0`-avaktivering.
  - `'cut-plane'`: Verktyget dyker vertikalt vid fri `P_pre` med `comp: 'none'` (`G40`/`R0`) ned till `passZ`, kör sedan vald lead-in (`tangent-line`, `normal-line`, eller `arc` med linjär aktivering + 90°-tangentbåge) i skärplanet, avslutar med eventuell `overlapMm` på sluten slinga, kör lead-out som alltid slutar med `comp: 'none'` på en linjär XY-rörelse, och lyfter till `retractZ`.
- **Säkerhetsvalidering för Controller CRC**: Vid `compMode === 'controller'` är standardläget `leadIn.mode = 'tangent-line'` med automatisk längd `max(R * 1.25, 2) mm` och bågradie `max(R * 1.25 + 1, 3) mm`. Manuella värden som underskrider verktygsradien genererar varningar; `leadInArcR`/`leadOutArcR` klampas upp till minst `R + 0.5 mm`.
- **Manuell `approachPoint`**: I `'cut-plane'` används punkten direkt som `P_pre`. I `'above-part'` används den direkt om riktningen `approachPoint -> P_start` är kollinjär med `tStart` (`dot > 0.995` och avstånd `> R`); annars snabbmatar banan först till `approachPoint` och linjerar sedan in via `P_pre -> P_start`.
- **Holding tabs (`applyHoldingTabsToPass`)**: När `passZ < tabTopZ` (där `tabTopZ = min(topZ, cutZ + tabHeightMm)`) placeras `tabCount` jämnt fördelade bryggor längs slingans båglängd. Raka linjesegment som skär ett tab-intervall delas upp i: skärning på `passZ` → vertikalt lyft till `tabTopZ` → skärning över bryggan → vertikal neddykning (`plungeFeed`) tillbaka till `passZ`.

---

### 4.2 Pocket (`pocket-2d.ts`, `pocket-detect.ts`)

`generateContourPocket(inputSegments, options, layerId)` utför 2.5D-fickfräsning av godtyckliga konkava konturer och nästlade öar med `clipper2-ts` vid `CLIPPER_PRECISION = 3` (1 µm):

1. **Loopextraktion & ö-identifiering**: `extractClosedLoops` samplar linjer, bågar, Bézier och splines (med `arcToleranceMm = 0.025`, `closeToleranceMm = 0.05`) och kedjar slutna polygoner. Öppna konturer hoppas över med varning. Samtliga loopar normaliseras med `Clipper.unionD(..., FillRule.EvenOdd)` — positiv area representerar yttre ficka, negativ area representerar **ö** (`islandCount`).
2. **Verktygscentrum & finmån**: `finishRegion = inflateRegion(normalized, -toolR)` med rundade hörn (`JoinType.Round`) och mikrosegmentförenkling (`0.005 mm`). Vid `finishAllowance > 1e-4` beräknas `roughRegion = inflateRegion(normalized, -(toolR + finishAllowance))` och ett separat väggfinpass läggs till på varje Z-nivå.
3. **Rensningsstrategier**:
   - `'offset'` (standard): Iterativ inåtoffset med `-stepOverMm` (upp till 200 nivåer). Nivåerna vänds (`levels.reverse()`) så att fickan bearbetas **inifrån och ut**. Omloppsriktningen anpassas per tecknad area så att både ytterväggar och öar bibehåller konsekvent Climb (`!clockwise`) eller Conventional (`clockwise`).
   - `'zigzag'`: `buildZigZagSpans` beräknar horisontella scanlines med `stepOverMm`-delning klippta mot både yttervägg och öar, med varannan rad vänd för minimal tomgång, följt av ett konturrenspass runt `roughRegion` (om separat finpass saknas).
4. **Ingångsstrategier (`entry`)**:
   - `'plunge'`: Vertikal neddykning vid `plungeFeed` i slingans startpunkt.
   - `'ramp'`: Snabbmatning till `min(retractZ, prevZ + 0.5)`, linjär ramp längs första kanten ned till `z` (`plungeFeed`), varv runt slingan på `z`, samt plan efterskärning av första kanten för att ta bort rampkilen.
   - `'helix'`: 360° helikal nedgång proportionell mot båglängden längs hela den slutna slingan från `min(retractZ, prevZ + 0.5)` ned till `z` (`plungeFeed`), följt av ett plant rensvarv på fullt djup `z`.

#### Semantisk cykeldetektering (`pocket-detect.ts`)
När `compileCamOperations` ser en ficka utan öar och med exakt en yttre slinga (`islandCount === 0 && loopCount === 1`) anropas `detectSemanticPocketCycle(targetSegments, pocketOpts)` (tolerans `SHAPE_DETECT_TOL = 0.01 mm`):
- **`circ_pocket`**: Ensamt XY-helcirkelsegment där `diameter >= toolD + 2 * finish`.
- **`slot`**: 2 parallella linjer + 2 halvcirkelbågar med lika radie (`±0.02 rad`), lika centrumavstånd som linjelängd, motsatta sidoförskjutningar `±r` och normaliserad vinkel `angleDeg ∈ (-90°, 90°]`.
- **`rect_pocket`**: Axeljusterad rektangel med 4 linjer (2 horisontella, 2 vertikala) samt antingen 0 bågar (skarp) eller 4 lika kvartsbågar med hörnradie `cornerRadius` placerade i de fyra förväntade hörncentrumen.

Detekterad `IgmCycleSpec` lagras på `CompiledCamLayer.semanticCycle` så att dialekter som stödjer inbyggda cykler (t.ex. Heidenhain `CYCL DEF 4/5/251/252`, ProtoTRAK `G105`/`G106`) kan emittera semantiska cykler när det begärs.

---

### 4.3 Drill (`drill-op.ts`)

- **Hålcentrumextraktion (`extractDrillCenters`)**:
  - Läser explicita `PointSegment` (bär valfri `diameter`-hint).
  - Läser XY-helcirkelbågar (`isFullCircleArc`).
  - Kedjar övriga segment via `chainContourSegments` för att även känna igen slutna **flerbågscirklar** (t.ex. två 180°-bågar från DXF/SVG) där samtliga bågar delar centrum och radie inom `0.05 mm`.
  - Filtrerar på `minHoleDiameter` / `maxHoleDiameter` (`±0.01 mm` marginal); rena CAD-punkter med `diameter === 0` passerar alltid diameterfiltret.
  - Deduplicerar hålcentrum inom `0.05 mm`.
- **Verktygsbana (`generateDrillToolpath`)**:
  - Mellan hål: lyft till `travelZ = max(curPos.z, clearanceZ)`, XY-snabbmatning, snabbmatning ned till `retractZ`.
  - `'simple'`: Enkel matning till `surfaceZ - depth` vid `plungeFeed`, snabbåtergång till `retractZ`.
  - `'peck'`: Spånbrytande stegborrning i `ceil(depth / peckDepth)` steg med full snabbåtergång till `retractZ` efter varje steg, avslutad med lyft till `clearanceZ`.
- **Semantiska borrcykler**: `compileCamOperations` fäster alltid `semanticCycle` (`'drill'` med valfri `dwellSec`, eller `'peck_drill'` när `peckStep < depthAbs`) samt `semanticCyclePositions` (alla hålkoordinater) på lagret.

---

### 4.4 Move / Safe Transfer

En operation med `kind: 'move'` kräver ingen CAD-målgeometri utan tar en ordnad lista `move.waypoints: CamMoveWaypoint[]`.
- Varje waypoint kan specificera valfri delmängd av `{ x?, y?, z? }` — utelämnade axlar behåller aktuell koordinat.
- `rapid: true` emitterar `kind: 'rapid'`; `rapid: false` emitterar `kind: 'cut'` med `wp.feed` (eller `jobDefaults.feedRate`).
- `compileCamOperations` spårar verktygets slutposition i `lastPos` över samtliga operationer och skickar vidare `initialPos` till nästföljande Contour-, Pocket- eller Drill-operation. Därmed kan t.ex. ett högt `Safe Transfer`-lyft över en skruvklämma (`Z=40`) garantera att nästföljande operation reser på `max(curPos.z, clearanceZ)` innan den sänker ned.

---

## 5. Optimering, 9-punkts WCS & verktygshantering

### `optimizeIgm(doc, options)` (`optimizer.ts`)
Immutabel 6-stegs geometritransformator som alltid returnerar ett nytt `IgmDocument` med omberäknade `bounds`:
1. **Lagerfiltrering**: `filterVisibleLayers` (standard `true`) och valfri `includeLayerIds`.
2. **Skalning, spegling & Z-rotation**: Transformar linjer, bågar (inkl. `cornerFeature` och vändning av `clockwise` när `sx * sy < 0`), punkter, Bézier- och spline-kontrollpunkter.
   - **Odd-axis spegling med `preserveCutDirection`** (standard `true`): När ett udda antal axlar speglas (`sx * sy < 0`, dvs. `mirrorX !== mirrorY`) skulle medfräsning annars bli motfräsning och `G41`/`G42`-sida inverteras. Optimeraren grupperar sammanhängande icke-rapid-kedjor (inom `contourToleranceMm`, standard `1e-3 mm`) och vänder traverseringsordningen (`reverseSegment` baklänges) så att både fräsriktning och radiekompenseringssida bevaras. Eventuell `semanticCycle` släpps vid skalning/spegling/rotation.
3. **9-punkts WCS (`workOrigin`) & offset**:
   - `CamWorkOriginPreset` stöder `'cad'` (oförändrad) samt 9 ankarpunkter på dokumentets bounding box: `bottom-left`, `bottom-center`, `bottom-right`, `middle-left`, `center`, `middle-right`, `top-left`, `top-center`, `top-right`.
   - `workOrigin` har företräde framför äldre boolesk `translateToOrigin`. Vid ren translation uppdateras även `centerX`/`centerY`/`surfaceZ`/`retractZ` på bevarade `semanticCycle`-objekt.
4. **Singularitetsrensning (`removeSingularities`)**: Tar bort degenererade nollängdssegment (`<= singularityToleranceMm`, standard `1e-4 mm`), men bevarar alltid explicita `PointSegment`.
5. **Sammanslagning (`joinAdjacent`)**: Slår samman angränsande kollinjära linjesegment (`dot > 1 - 1e-6`, samma `kind` och `layer`).
6. **Kortaste väg (`shortestPath`)**: Delar upp segment per lager i sammanhängande kedjor och ordnar dem girigt med nearest-neighbor från `startPoint`, med tillåten kedjevändning om slutpunkten ligger närmare än startpunkten. (Sätter `executable: false` när `shortestPath` eller `joinAdjacent` körs.)

### 4-nivåers verktygssammanslagning (`tool-merge.ts`)
`mergeToolTables({ parsedTools, machineTools, compiledTools })` löser verktygsdefinitioner deterministiskt från lägsta till högsta prioritet:

| Prioritet | Källa | Exempel |
| :---: | :--- | :--- |
| 1 (lägst) | Härledda platshållare från parsad NC (`!tool.definedInProgram`) | Gissad Ø6 på en ensam `TOOL CALL` / `T1` |
| 2 | Maskinens verktygstabell (`machineTools`) | KMotionX `Default.tbl` |
| 3 | CAM-kompilerade per-op-verktyg (`compiledTools`) | Automatiskt tilldelade `T1`/`T2` från `compileCamOperations` |
| 4 (högst) | Explicita programdeklarationer (`tool.definedInProgram === true`) | Heidenhain `TOOL DEF 1 L+0 R+3` |

Resultatet sorteras stigande på `tool.number`.

### Körtidsestimering & 2D-ordningsöverlagring (`cam-pipeline.ts`)
- **`estimateOperationTimes(optimizedIgm, defaultCutFeedMmPerMin = 600, rapidFeedMmPerMin = 3000)`**: Summerar `(computeSegmentLength(seg) / feed) * 60` per synligt bearbetningsbart lager (`byOpId`) och totalt (`totalSec`), med `rapidFeedMmPerMin` för `kind === 'rapid'` och segmentets `feedRate` (fallback `defaultCutFeedMmPerMin`) för skärsegment.
- **`extractCamOrderOverlay(optimizedIgm)`**: Extraherar numrerade markörer (`1, 2, 3, ...`) vid första skärstarten per operation (eller sista slutpunkten för `Move`) samt XY-förflyttningslinjer (`transfers`) mellan på varandra följande operationer när avståndet överstiger `0.1 mm`.

---

## 6. Kompilering till `IgmProgram` (`cam-to-program.ts`)

`compiledDocumentToProgram(doc, jobDefaults, options)` överbryggar det kompilerade CAM-dokumentet till den dialektneutrala mellanrepresentationen `IgmProgram` (`sourceDialect: 'cam'`).

### Transient `CompiledCamLayer`
För att hålla `@kmxcnc/igm` helt rent från CAM-tillstånd utökar `cam-to-program.ts` `IgmLayer` lokalt med `CompiledCamLayer`:
- `cutZ?`, `clearanceZ?`, `passCount?`
- `spindleSpeed?`, `coolant?: 'off' | 'flood' | 'mist'`
- `arcFormat?: 'auto' | 'cartesian' | 'polar' | 'ijk' | 'r'`
- `semanticCycle?: IgmCycleSpec`, `semanticCyclePositions?: Array<{ x: number; y: number }>`

### Emissionsflöde
1. **Programhuvud**: Emitterar `units`, `plane: 'XY'`, `distance_mode: 'absolute'` samt valfri `transform: { kind: 'mirror', axes }` vid native spegling.
2. **Per operation/lager**:
   - Hoppar över osynliga lager och `role === 'reference'`.
   - Emitterar `{ type: 'operation_marker', operationId, name, arcFormat? }` (där `'r'`/`'ijk'` förs vidare för RS274-postprocessorer).
   - **Modal synkronisering (`syncToolSpindleCoolant`)**:
     - Vid verktygsbyte lyfts Z först till `clearanceZ` (och eventuell `radius_comp` nollställs), sedan emitteras `tool_change` med önskad `spindleSpeed`.
     - Vid ändrat varvtal på samma verktyg emitteras `{ type: 'spindle', state: 'cw', speed }`.
     - Kylvätska (`'off'`, `'flood'` / `M8`, `'mist'` / `M7`) emitteras endast vid tillståndsändring.
   - **Semantiska cykler**:
     - Borrcykler (`emitSemanticDrillCycles`, standard `true`): Lyfter till `layer.clearanceZ ?? clearanceZ` och emitterar `{ type: 'cycle', cycle, at: { x, y } }` för varje position i `semanticCyclePositions`.
     - Fick-/spårcykler (`emitSemanticPocketCycles`, standard `false`): Lyfter till operationens `clearanceZ` och emitterar `{ type: 'cycle', cycle }`.
   - **Per-lager 3D vs. 2D-sänkning**: `layerHasExplicitZ` utvärderas **per lager** (`preserveExecutableZ && doc.executable && layer.segments.some(s => s.kind === 'rapid' || s.kind === 'cut')`). Blandade dokument (t.ex. en 2.5D-ficka + en enkel 2D-kontur) hanteras därmed korrekt: 3D-lager emitteras direkt, medan 2D-lager sänks över `computeContourPassDepths(layer.elevationZ ?? 0, targetCutZ, passes)`.
   - **Diskontinuitetshantering**: Om ett skärsegment inte ansluter till aktuell `(curX, curY)` emitteras automatiskt retract till `clearanceZ`, XY-rapid, ev. snabbmatning ned till `clearanceZ` (om man befinner sig högre, t.ex. efter en `Safe Transfer`), och vertikal plunge vid `defaultPlungeFeed`.
   - **Kurvor & bågar**: Bézier och splines linjäriseras (`flattenSegment`, `0.05 mm`). För XY-bågar utan `cornerFeature` gäller `activeLayerArcFormat`:
     - `'polar'` eller (`'auto'` med `seg.polarHint`): Emitterar `{ type: 'pole', x, y }` + `{ type: 'polar_arc', clockwise, angle }` (`CP IPA` / `CP PA`). Dialekter utan polärt stöd sänker automatiskt dessa i `lowerIgmProgram`.
     - Övriga lägen: Emitterar kartesisk `{ type: 'arc', centerMode: 'offset', center: { x: i, y: j }, plane }`.
3. **Säkert programslut**: Stänger av aktiv `radius_comp` (`'none'`), kylvätska (`'off'`), lyfter till `clearanceZ`, stänger av spindel (`'off'`), nollställer ev. `mirror`-transform och avslutar med `M30`.

### Hjälpfunktioner
- `compileCamOperationsToProgram(doc, operations, jobDefaults, options)`: Kombinerar `compileCamOperations` och `compiledDocumentToProgram` i ett anrop.
- `resolvePostJobDefaults(params)`, `resolvePostProgramName(doc, params)`, `resolvePostToolNumber(params)`: Delad normalisering för alla postprocessorplugins.

---

## 7. Pluggbar radiekompensering (`radius-comp.ts`)

`applyRadiusCompensation(doc, options)` implementerar 2D G17-verktygsradiekompensering (`G41`/`G42`/`G40` samt Heidenhain `RL`/`RR`/`R0`) för både förhandsvisning/skärsimulering av styrningskompenserad NC-kod och ren CAM-geometrioffset.

### `RadiusCompStrategy` & ingångsstilar
Styrningsskillnader injiceras via gränssnittet `RadiusCompStrategy`:
- `entryStyle: 'diagonal'` (`DEFAULT_RADIUS_COMP_STRATEGY`, Heidenhain TNC / Fanuc): Första kompenserade linjära blocket rampar diagonalt från den okompenserade startpunkten direkt till slutpunkten på första offset-segmentet.
- `entryStyle: 'emc-tangent'` (RS274NGC / LinuxCNC / KFLOP `convert_straight_comp1`): Första linjära blocket går rakt från nuvarande position till **tangentpunkten** på en cirkel med radie $R$ kring målkoordinaten (`theta = acos(R / moveDist)`, `alpha = baseAngle ∓ theta`).
- `formatWarning?(kind, info)`: Valbar styrningsspecifik formattering (eller undertryckning via `null`) för de sex varningstyperna i `RadiusCompWarningKind`:
  - `'lead-in-too-short'`, `'lead-in-on-arc'`, `'comp-not-cancelled'`, `'concave-gouge'`, `'arc-radius-too-small'`, `'arc-endpoint-mismatch'`.

### Geometrisk motor & stack-baserad hörntrimning
1. **Kedjeindelning**: Samlar sammanhängande segment med `comp === 'left' | 'right'`. Vid ren CAM-offset (`includeLeadInOut: false`) bryts kedjor även vid XY-diskontinuiteter (`> 0.05 mm`) och helcirklar.
2. **Segmentoffset (`buildOffsetEntry`)**:
   - Linjer förskjuts längs vänster-/högernormalen `(-ty, tx) * side * r`; rena Z-rörelser (`len < EPS`) behåller senaste kompenserade XY.
   - XY-bågar justeras radiellt (`rOff = R + radialSign * r`); om innerradien blir mindre än `0.05 mm` klampas den och `'arc-radius-too-small'` emitteras.
3. **Stack-baserad hörntrimning**: För att förhindra inverterade "fluga"-segment i snäva konkava hörn (t.ex. invändiga radier mindre än verktygsradien) trimmas segment på en stack:
   - **Innerhörn (`side * cross > 1e-4`)**: Beräknar exakt analytisk skärning mellan oförkortade offsetprimitiver (`intersectLines2D`, `intersectLineCircle2D`, `intersectCircles2D`). Om trimning skulle invertera översta segmentet poppas det från stacken inom samma konkava sektion (med `'concave-gouge'`-varning); om inkommande segment sväljs helt hoppas det över.
   - **Ytterhörn (`side * cross < -1e-4`)**: Rullar mjukt runt det programmerade hörnet med en G17-båge med radie $r$ (`makeCornerArc`) när de ursprungliga segmenten delar hörnvertex.
   - **Sluten CAM-slinga (`includeLeadInOut: false`)**: Sluter även skarven mellan sista och första segmentet i en sluten 2D-slinga med exakt innerhörnstrimning eller ytterhörnsbåge.
4. **Utgång & `programmed-contour`-lager**:
   - När `includeLeadInOut !== false` (standard) uppdateras startpunkten för efterföljande okompenserade linjesegment (`G40`/`R0`) till sista kompenserade slutpunkten för en mjuk avslutningsramp.
   - När `includeProgrammedContourLayer !== false` (standard) skapas lagret `programmed-contour` (`PROGRAMMED_CONTOUR_LAYER_ID`, `kind: 'geometry'`) med alla ursprungliga okompenserade kontursegment.

---

## 8. NC-till-CAD/CAM-extraktion (`nc-to-cam.ts`)

`extractCamFromIgm(doc, options)` rekonstruerar ett redigerbart 2D CAD-dokument (`executable: false`), en ordnad lista `CamOperation[]` och härledda `jobDefaults` från godtycklig parsad NC-kod (RS274, Heidenhain, ProtoTRAK m.fl.). Extraktionen arbetar i två kompletterande lager:

### 1. Direkt rekonstruktion från semantiska `IgmProgram`-cykler
När `options.program` (parsat via dialektens `parseToProgram`) skickas med traverserar extraktorn `program.main` med parameterutvärdering (`evalIgmExpr`) och enhetskonvertering (`in -> mm`):
- **Fickor & spår (`rect_pocket`, `circ_pocket`, `slot`)**: Skapar en äkta parametrisk `IgmShapeObject` (`rect`, `circle`, `slot`) via `buildParametricPocketContour` på ett eget CAD-lager samt en matchande `kind: 'pocket'`-operation med återställda parametrar (`surfaceZ`, `depth`, `stepDown`, `retractZ`, `finishAllowance`, `clockwise`, `feed`, `plungeFeed`, `toolNumber`/`toolDiameter`).
- **Borrning & bultcirklar (`drill`, `peck_drill`, `bolt_circle`)**: Expanderar bultcirklar till individuella hålkoordinater, grupperar på varandra följande borrcykler med samma verktyg och cykelparametrar till `PointSegment`-lager och skapar en `kind: 'drill'`-operation.
- **Deduplicering via `cycleSourceLines`**: Alla källrader (`sourceRef.line`) som konsumerats som semantiska cykler samlas i `cycleSourceLines` så att den efterföljande segmentheuristiken hoppar över deras expanderade banor.

### 2. Z-höjdsheuristik för konturer, pass och borrplunge
Övriga synliga bearbetningssegment (`role !== 'reference'`) analyseras mot referensplanet `topZ` (`options.topZ ?? doc.stock.max.z ?? 0`):
- **Luft- vs. skärsegment**: Snabbmatningar och segment med `start.z >= topZ - 1e-3 && end.z >= topZ - 1e-3` klassas som luftrörelser och används för att härleda global `clearanceZ` samt för att detektera om radiekompensering aktiverades i luften (`abovePartCompActive`).
- **Borrdetektering**: Rena vertikala neddykningar (`dxy <= 1e-3`, `end.z < topZ`) som följs av en återgång eller luftrörelse utan mellanliggande XY-skärning registreras som borrhål. Upprepade pecks i samma XY (`<= 0.05 mm`) slås ihop till `pecks`-räknare och `peckDepth = depth / maxPecks`. Närliggande hål med samma verktyg och djup (`±0.05 mm`) grupperas till ett `PointSegment`-lager + en `Drill`-operation.
- **Kontursegmentering & flerpass-kollaps**: Horisontella skärsegment under `topZ` grupperas till `RawContourRun` (samma verktyg, samma `comp`, samma `cutZ` inom `0.02 mm` och XY-kontinuitet inom `0.1 mm`). Varje körning får en geometrisk signatur (`computeRunSignature`: antal segment, bbox samt start-/slutpunkt kvantiserade till `0.05 mm`). På varandra följande körningar med identisk signatur, verktyg och `comp` men sjunkande `cutZ` kollapsas till **ett** 2D-lager (`projectSegmentTo2D`, `z = 0`) och **en** `Contour`-operation med aggregerat `passCount`, `cutZ = deepestZ`, samt bevarad `compMode: 'controller'` och `entryPlane: 'above-part'` när `left`/`right`-kompensering förekom.
- Synliga referenslager (`role === 'reference'`) kopieras oförändrade till det extraherade dokumentet.

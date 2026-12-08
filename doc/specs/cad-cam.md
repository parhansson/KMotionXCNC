# CAD & CAM-arbetsbänk — Specifikation & Design

Detta dokument beskriver **CAD & CAM-delsystemet** i KMotionXCNC: hur **IGM** fungerar som ett redigerbart arbetsdokument, hur 2D CAD-ritning och parametriska generatorer samspelar med importörer och postprocessorer, samt hur ansvaret skiljs från den renodlade **CNC Control**-vyn.

- För övergripande systemarkitektur, se [architecture.md](../architecture.md).
- För den strukturerade program-IR:en vid dialektkonvertering, se [igm-program.md](./igm-program.md).

---

## 1. Grundprincip: Renodling mellan CAD & CAM och CNC Control

Systemet skiljer tydligt mellan **förberedelse av jobb** och **körning av maskin**:

| Vy | Syfte | Ansvar |
| :--- | :--- | :--- |
| **CAD & CAM** | Skapa, importera, redigera & förbereda | Nytt/Öppna/Spara `.igm.json`-projekt, importera vektor-/CNC-filer in i modellen, rita/mäta/redigera i 2D, infoga parametriska generatorer, verifiera i 3D (råämne + cut-sim), välja postprocessor och exportera till fil eller skicka till körvyn. |
| **CNC Control** | Köra maskinen säkert (operatörsvy) | DRO, Jog, Controls, Logs, enkel programvisning med aktiv rad samt 3D-vy i **`run`-läge** (verktygsbana, maskinram, verktygsposition — utan råämnesredigering, cut-sim-kontroller eller dialektkonverteringsmenyer). |

---

## 2. Dokumentcentrerat dataflöde

Till skillnad från en enkelriktad "import → direkt G-kod"-pipeline äger CAD & CAM-arbetsbänken ett **aktivt, redigerbart `IgmDocument`** med Undo/Redo-historik:

```mermaid
flowchart LR
    subgraph Input["Källor (Skapa / Importera / Generera)"]
        NEW["Tomt IGM-dokument"]
        PROJ["Öppna .igm.json"]
        IMP["CAD/CNC-import\n(SVG, DXF, PDF/AI, G-kod, .h)"]
        GEN["Parametriska generatorer\n(Mitre Box, Text, Jigsaw, ...)"]
    end

    subgraph Workbench["CAD & CAM-arbetsbänk (workingIgm + Undo/Redo)"]
        CAD["2D CAD-editor (@kmxcnc/cad-editor)\nRita, Snappa, Mäta, Sätta längder/radier, Lager"]
        SAVE["Spara projekt (.igm.json)"]
        OPT["CAM-optimering\n(Skala, Origo, Join, Shortest Path)"]
        POST["Postprocessor\n(RS274 Mill, Laser PPI, Heidenhain, ProtoTRAK)"]
    end

    subgraph Output["Verifiering & Export"]
        V3D["3D Toolpath Preview\n(Viewer3DPanel mode='cam')"]
        FILE["Exportera till fil\n(.ngc / .h / .mx3 / ...)"]
        RUN["Skicka till CNC Control"]
    end

    NEW --> CAD
    PROJ --> CAD
    IMP -->|"Ersätt eller Lägg till som lager"| CAD
    GEN -->|"Infoga som redigerbart lager"| CAD
    CAD <--> SAVE
    CAD --> OPT --> POST
    POST --> V3D
    POST --> FILE
    POST --> RUN
```

---

## 3. Datamodell & Projektformat (`.igm.json`)

### 3.1 Redigerbar IGM (`@kmxcnc/igm`)
För att kunna markera, redigera, snappa och spåra enskilda segment deterministiskt har `LineSegment` och `ArcSegment` ett valfritt stabilt `id?: string`, och `SourceRef` har utökats med `{ kind: 'cad'; id: string }`. `ensureSegmentIds()` garanterar att importerad och skapad geometri alltid har unika ID:n och uppdaterade yttergränser (`bounds`).

### 3.2 Projektfil (`.igm.json`)
För att kunna spara sitt arbete och fortsätta senare serialiseras ett **`IgmProjectFile`** (lokal fil i webbläsaren):

```json
{
  "format": "kmxcnc-igm-project",
  "version": 1,
  "name": "bracket-v2",
  "savedAt": "2026-12-06T20:00:00.000Z",
  "document": { "...": "IgmDocument (version 1, units: mm, layers, bounds, stock, tools)" },
  "cam": {
    "selectedPostId": "mill",
    "jobDefaults": { "safeZ": 5, "cutZ": -3, "passCount": 2, "feedRate": 600, "plungeFeedRate": 120, "spindleSpeed": 12000 },
    "postParamsById": { "mill": { "supportArcs": true, "unit": "mm" } },
    "layerPresetIds": {},
    "operations": [
      {
        "id": "op-center-pocket",
        "name": "Center Pocket",
        "enabled": true,
        "kind": "pocket",
        "target": { "type": "layer", "layerId": "center-pocket" },
        "pocket": { "toolDiameter": 6, "strategy": "offset", "depth": 4, "stepDown": 2, "stepOverPct": 50 }
      },
      {
        "id": "op-outer-frame",
        "name": "Outer Frame",
        "enabled": true,
        "kind": "contour",
        "target": { "type": "layer", "layerId": "outer-frame" },
        "contour": { "cutSide": "outside", "compMode": "controller", "toolNumber": 1, "cutZ": -4, "passCount": 2 }
      }
    ],
    "optimize": { "scale": 1, "translateToOrigin": false, "joinAdjacent": true, "shortestPath": true }
  }
}
```

`parseIgmProject()` accepterar både fullständiga `.igm.json`-projektfiler och rena `IgmDocument`-JSON-filer som fallback.

---

## 4. Ramverksoberoende CAD-kärna (`@kmxcnc/cad-editor`)

All geometri-, snapping- och redigeringslogik ligger i ett eget paket (`packages/cad-editor`) utan beroenden till React eller DOM:

1. **Geometri & Mått (`geometry.ts`)**:
   - Exakt avståndsberäkning från punkt till linje och partiell/hel cirkelbåge (`hitTestDocument`, `hitTestMarquee`) samt sluten kontur-spårning vid dubbelklick (`findConnectedContourIds`).
   - Segmentmått (`getSegmentMetrics`): längd (2D/3D), vinkel, `ΔX`/`ΔY`, radie, diameter, båglängd, svepvinkel, mittpunkt och helcirkelstatus.
   - Primitivkonstruktörer: linje, 3-punkts cirkelbåge (`createArcFrom3Points`, med automatisk CW/CCW-orientering), helcirkel och rektangel.
   - Hjälpare för orto-låsning (`45°`-steg) och exakt längdprojektion (`pointAtDistance`).
2. **Snapping-motor (`snap.ts`)**:
   - Prioriterad objektsnapping (Osnap): **Ändpunkt → Centrum → Mittpunkt**, följt av konfigurerbart **Rutnät (Grid)**.
   - Snap-radien skalas automatiskt från skärmpixlar till millimeter efter aktiv zoom.
3. **Oföränderliga redigeringsoperationer (`operations.ts`)**:
   - **Parametrisk redigering**: `setLineLength` (med valbart ankare `start` / `center` / `end`), `setLineAngle`, `setLineEndpoints`, `setArcRadius`, `setArcCenter`, `toggleArcDirection`.
   - **Markeringstransformer**: `moveSegments`, `rotateSegments`, `scaleSegments`, `scaleSelectionToSize` (skala till exakt bredd/höjd i `mm` med valfri aspektlåsning), `duplicateSegments`, `deleteSegments`.
   - **Lager & Sammanslagning**: `createLayer`, `renameLayer`, `deleteLayer`, `toggleLayerVisibility`, `moveSegmentsToLayer`, samt `mergeDocumentInto` (infogar importerad fil eller generatorgeometri med unika lager- och segment-ID:n samt valfri XY-offset).
4. **Undo/Redo (`history.ts`)**:
   - Ren funktionell historikstack (`createHistory`, `pushHistory`, `undoHistory`, `redoHistory`).

---

## 5. 2D CAD-vy, Inspektor & Parametriska Generatorer

### 5.1 Interaktiv 2D-canvas (`CadCanvas2D`)
- **Viewport**: Högupplöst 2D-canvas (Y-upp i `mm`) med pan (mittenknapp eller `H`), zoom mot muspekaren, dynamiskt rutnät, maskinram och `Fit`-knapp.
- **Ritverktyg**: Markera (`V`, inkl. dubbelklick för hel sluten kontur), Linje (`L`), Polylinje (`P`), 3-punktsbåge (`A`), Cirkel (`C`), Rektangel (`R`), Mätverktyg (`M`) och Pan (`H`).
- **Bearbetningsöverlägg**: 2.5D Pocket-lager visas med halvtransparent cyan fyllnad (med öar utsparade via `evenodd`) och `Ignore`-lager ritas som streckade referenslinjer.
- **Se & sätta längder direkt**:
  - Live-HUD under ritning visar längd (`L`), vinkel (`θ`) eller radie (`R` / `Ø`).
  - **Direkt tangentbordsinmatning**: under ritning av linje, polylinje eller cirkel kan man skriva ett tal (t.ex. `50`) + `Enter` för att placera exakt längd/radie i pekarens riktning.
  - Måttetiketter visas direkt på markerade objekt i ritningen.

### 5.2 Geometri-inspektor (`CadInspectorPanel`)
- **1 markerad linje**: ändra exakt **Längd (mm)** (med ankare `Start`/`Center`/`End`), **Vinkel (°)** samt start- och slutkoordinater.
- **1 markerad båge/cirkel**: ändra **Radie**, **Diameter**, **Centrum (X, Y)** och riktning (`CW`/`CCW`), samt läs av båglängd och svepvinkel.
- **Flera markerade segment**: skala till exakt **Bredd/Höjd (mm)**, flytta (`ΔX`, `ΔY`), rotera (°), duplicera, byt lager, **flytta markering till nytt 2.5D Pocket-lager** eller ta bort.

### 5.3 CAM Job Defaults, Per-lager bearbetning & Skärdata-presets (CAD-fliken)
- **CAM Job Defaults** (dialektoberoende): `Safe Z`, `Cut Z`, `Passes`, `Feed`, `Plunge`, `Spindle (RPM)` samt banoptimering (`Origin (0,0)`, `Join`, `Shortest Path`) ligger på projektnivå i `cam.jobDefaults` så att inställningarna följer med när man byter mellan RS274, Heidenhain och ProtoTRAK.
- Under lagerlistan i **CAD**-fliken konfigureras bearbetning för det aktiva lagret som **Contour** (valfritt eget `Cut Z`, `Passes`, verktyg, matning, med-/motfräsning, **Cut Side** `On Center` / `Inside` / `Outside` samt **Comp Mode** `In CAM (Offset)` eller `Controller (G41/G42 · RL/RR · TC1/TC2)`), **2.5D Pocket** (Nivå 2 i [pocketing.md](./pocketing.md)) eller **Ignore (Ref)**.
- Inbyggda och egensparade **Mill Cutting Presets** (`@kmxcnc/cam-engine` `mill-presets.ts`, sparade i `localStorage`) fyller snabbt i material- och verktygsdata (verktygsdiameter, spindelvarvtal, matning, dykmatning, stegdjup, sidosteg, fräsriktning och finskäretillägg).

### 5.4 Integrerade parametriska generatorer & fickor (`CadGeneratorsPanel`, `CadPocketPanel`)
- Alla registrerade generatorer i `@kmxcnc/plugin-generators` (t.ex. *Mitre Box*, *Text Path*, *Jigsaw Puzzle*, *Pattern*, *Cipher Wheel*) fungerar som avancerade verktyg direkt inuti CAD-sidopanelen.
- Fliken **Pocket** (Nivå 1 i [pocketing.md](./pocketing.md)) skapar parametriska rektangulära fickor, cirkulära fickor och spår kopplade mot verktygstabellen och lagrar både 3D-segment och `semanticCycle` på lagret.
- Genererad geometri infogas med valfri XY-offset direkt in i `workingIgm` som nya redigerbara lager och blir omedelbart markerad för vidare justering.

---

## 6. Postprocessning & Export

När modellen och CAM-bearbetningen är färdigjusterade väljs postprocessor och dialektspecifika parametrar under fliken **Post**:
- **Renodlad postprocessor**: Schemana (`MILL_POSTPROCESSOR_FIELDS`, `HEIDENHAIN_POSTPROCESSOR_FIELDS`, `PROTOTRAK_POSTPROCESSOR_FIELDS`) innehåller enbart maskin-/dialektval (`Unit`, `Native Arcs`, `Controller Flavour`, `Default Tool Number`) — ingen `Export Scale` och inga duplicerade CAM-fält. (Laser använder sin egen inbäddade `LaserPostAssistant`.)
- Lager med `semanticCycle` (både Nivå 1 parametriska fickor och automatiskt igenkända Nivå 2 rektanglar/cirklar utan öar) emitteras som nativa fickcykler (`CYCL DEF 251–253`, `CYCL DEF 3–5` eller `G105`/`G106`). Rundade rektangulära fickor på `TNC 155`/`TNC 145` använder automatiskt hybrid inskriven `CYCL DEF 4` + rundade `L`/`CC`/`C`-finskärsvarv.
- Valda verktygsnummer på 2D-konturlager emitterar verktygsbyte (`T<n> M6` i RS274, `TOOL CALL <n> Z` i Heidenhain), `Controller`-radiekompensation emitterar `G41`/`G42`/`G40`, `RL`/`RR`/`R0` resp. `TC1`/`TC2`/`TC0`, och blandade jobb med både 2.5D-pocketlager och 2D-konturlager sänks automatiskt via `walkIgmDocument` med `preserveExecutableZ: true` så pocket-Z bevaras samtidigt som 2D-konturlager följer `jobDefaults` eller egna `cutZ`/`passCount`.
- Växla till **3D Toolpath Preview** för full verifiering med råämne och materialavverkningssimulering (`Viewer3DPanel` i `mode="cam"`).
- Två explicita exportvägar:
  1. **Export to File** — laddar ner den postprocessade filen lokalt med rätt filändelse (`.ngc`, `.h`, `.mx3`, etc.).
  2. **Send to CNC Control** — laddar programmet direkt i körvyn redo för körning.

---

## 7. Planerade vidareutvecklingar

- **Avancerade 2D CAD-operationer**: Trim/Extend, Fillet/Chamfer (hörnradie/fasning), Spegling, Skärningspunkt-Osnap och punktredigering genom att dra enskilda ändpunkter.
- **CAM-operationer på IGM**: Helikal ramp-inmatning, borrcykler per punktlager och hållbryggor (tabs).
- **Backend-lagring av projekt**: Valfritt spara/öppna `.igm.json` på kontrollern (via `FileStorage`) så CAD-projekt delas över LAN mellan datorer.

# CAD & CAM-arbetsbänk — Specifikation & Design

Detta dokument beskriver **CAD- och CAM-delsystemen** i KMotionXCNC: hur **IGM** fungerar som ett redigerbart arbetsdokument, hur den separata **CAD**-vyn och **CAM**-vyn delar samma aktiva projekt, hur 2D CAD-ritning och parametriska generatorer samspelar med importörer och postprocessorer, samt hur ansvaret skiljs från den renodlade **CNC Control**-vyn.

- För övergripande systemarkitektur, se [architecture.md](../architecture.md).
- För den strukturerade program-IR:en vid dialektkonvertering, se [igm-program.md](./igm-program.md).

---

## 1. Grundprincip: Renodling mellan CAD, CAM och CNC Control

Toppnavigeringen delar upp arbetsflödet i tre tydliga vyer (plus **KFLOP & Config**):

| Vy | Syfte | Ansvar |
| :--- | :--- | :--- |
| **CAD** | Skapa, importera & redigera 2D-geometri | Nytt/Öppna/Spara `.igm.json`-projekt, rymlig **Import-modal** (SVG, DXF, PDF/AI, G-kod, `.h`), full 2D CAD-canvas med ritverktyg, hörn (Fillet/Chamfer), Trim/Extend, kurvor, CAD-spegling, gruppering, lager/objekt och parametriska generatorer. Inga CAM- eller postinställningar. |
| **CAM** | Bearbetning, 3D-simulering & postprocessning | **CAM Job Defaults** (`Safe Z`, `Cut Z`, `Passes`, `Feed`, `Plunge`, `Spindle`, `Origin`, `Join`, `Shortest Path`, `CAM Mirror X/Y`), ordnade **CAM Operations** (Pocket, Contour, Drill + materialpresets), **3D Toolpath & Cut-Sim**, read-only **2D Target Picker**, samt **Postprocessor & Export** (`.ngc`, `.h`, `.mx3`, …) eller **Send to CNC Control**. |
| **CNC Control** | Köra maskinen säkert (operatörsvy) | DRO, Jog, Controls, Logs, enkel programvisning med aktiv rad samt 3D-vy i **`run`-läge** (verktygsbana, maskinram, verktygsposition — utan råämnesredigering, cut-sim-kontroller eller dialektkonverteringsmenyer). |

**CAD** och **CAM** delar samma monterade projektstate (`workingIgm`, Undo/Redo, `operations`, `jobDefaults`, `postParamsById`) så växling mellan dem är omedelbar och förlustfri.

---

## 2. Dokumentcentrerat dataflöde

Till skillnad från en enkelriktad "import → direkt G-kod"-pipeline äger arbetsbänken ett **aktivt, redigerbart `IgmDocument`** med Undo/Redo-historik:

```mermaid
flowchart LR
    subgraph Input["Källor (Skapa / Importera / Generera)"]
        NEW["Tomt IGM-dokument"]
        PROJ["Öppna .igm.json"]
        IMP["Import-modal\n(SVG, DXF, PDF/AI, G-kod, .h)"]
        GEN["Parametriska generatorer\n(Mitre Box, Text, Jigsaw, Cycloid, ...)"]
    end

    subgraph CadView["CAD-vy (workingIgm + Undo/Redo)"]
        CAD["2D CAD-editor (@kmxcnc/cad-editor)\nRita, Kurvor, Fillet/Chamfer, Trim/Extend,\nCAD-spegling, Gruppering, Lager"]
        SAVE["Spara projekt (.igm.json)"]
    end

    subgraph CamView["CAM-vy (Bearbetning & Post)"]
        OPT["CAM Job Defaults & Optimering\n(Origin, Join, Shortest Path, CAM Mirror X/Y)"]
        OPS["CAM Operations\n(Pocket, Contour, Drill + Presets)"]
        POST["Postprocessor\n(RS274 Mill, Laser PPI, Heidenhain, ProtoTRAK)"]
    end

    subgraph Output["Verifiering & Export"]
        V3D["3D Toolpath & Sim\n(Viewer3DPanel mode='cam')"]
        FILE["Exportera till fil\n(.ngc / .h / .mx3 / ...)"]
        RUN["Skicka till CNC Control"]
    end

    NEW --> CAD
    PROJ --> CAD
    IMP -->|"Ersätt eller Lägg till som lager"| CAD
    GEN -->|"Infoga direkt som IGM-lager"| CAD
    CAD <--> SAVE
    CAD --> OPT --> OPS --> POST
    POST --> V3D
    POST --> FILE
    POST --> RUN
```

---

## 3. Datamodell & Projektformat (`.igm.json`)

### 3.1 Redigerbar IGM (`@kmxcnc/igm`)
- **First-class primitiv**: `LineSegment`, `ArcSegment` (med dialektneutralt `ArcPlane`: `'XY' | 'ZX' | 'YZ'`), `BezierSegment` (kubisk) och `SplineSegment` (B-spline/NURBS med `degree`, `controlPoints`, `knots`, `weights`, `closed`).
- **Parametriska 2D-former (`IgmShapeObject`)**: Neutrala 2D-former (`rect`, `circle`, `slot`, `polygon`) som ritas direkt i `CadCanvas2D` (`R`, `C`, `O`, `G`), visas i det utfällbara geometriträdet (`CadGeometryTree`), redigeras parametriskt i `CadInspectorPanel`, synkas vid transform och automatiskt bryts ner till en vanlig `shapeId`-grupp vid individuell hörn-/kantredigering.
- **Spårbarhet & gruppering**: Varje segment har ett valfritt stabilt `id?: string`, `shapeId?: string` för objekt-/konturgruppering (som ärvs vid Fillet/Chamfer), och `SourceRef` inkl. `{ kind: 'cad'; id: string }`. `ensureSegmentIds()` garanterar unika ID:n och uppdaterade yttergränser (`bounds`).
- **First-class hörnmetadata (`cornerFeature`)**: `LineSegment` (chamfer) och `ArcSegment` (fillet) kan bära `IgmCornerFeature` (`{ kind: 'fillet', radius, cornerX, cornerY }` eller `{ kind: 'chamfer', size, cornerX, cornerY }`) för parametrisk omredigering i CAD och native `RND`/`CHF`-emittering i Heidenhain.
- **Kurvor & SVG-export**: Kurvor bevaras förlustfritt i CAD-modellen och vid DXF-import (`preserveSplines: true`), och plattas adaptivt via `flattenCurves(doc, { toleranceMm })` vid ingången till CAM-motorn och postprocessorer. `igmToSvg(doc)` renderar hela IGM-modellen (inkl. exakta `<circle>` och nativa `C`-Bézier-kommandon) 1:1 i mm.
- **Delad hörnlösare (`corner-fillet.ts`)**: Exakt analytisk `solveCornerFillet` (Line↔Line, Arc↔Line, Line↔Arc, Arc↔Arc) och `solveCornerChamfer` delas mellan `@kmxcnc/cad-editor` och `plugins/heidenhain`.

### 3.2 Projektfil (`.igm.json`)
För att kunna spara sitt arbete och fortsätta senare serialiseras ett **`IgmProjectFile`** (lokal fil i webbläsaren + lokal autosave):

```json
{
  "format": "kmxcnc-igm-project",
  "version": 1,
  "name": "bracket-v2",
  "savedAt": "2026-12-09T18:00:00.000Z",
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
    "optimize": { "scale": 1, "translateToOrigin": false, "joinAdjacent": true, "shortestPath": true, "mirrorX": false, "mirrorY": false }
  }
}
```

`parseIgmProject()` accepterar både fullständiga `.igm.json`-projektfiler och rena `IgmDocument`-JSON-filer som fallback.

---

## 4. Ramverksoberoende CAD-kärna (`@kmxcnc/cad-editor`)

All geometri-, skärnings-, snapping- och redigeringslogik ligger i ett eget paket (`packages/cad-editor`) utan beroenden till React eller DOM:

1. **Geometri & Mått (`geometry.ts`)**:
   - Exakt avståndsberäkning från punkt till linje, båge, Bézier och spline (`hitTestDocument`, `hitTestMarquee`) samt sluten kontur-spårning vid dubbelklick (`findConnectedContourIds`).
   - Segmentmått (`getSegmentMetrics`): längd (2D/3D), vinkel, `ΔX`/`ΔY`, radie, diameter, båglängd, svepvinkel, mittpunkt, helcirkelstatus samt kurvlängd/kontrollpunktsantal.
   - Primitivkonstruktörer: `createLineSegment`, `createArcFrom3Points`, `createCircleSegment`, `createRectSegments`, `createBezierSegment`, `createSplineSegment`.
   - Hjälpare för orto-låsning (`45°`-steg) och exakt längdprojektion (`pointAtDistance`).
2. **Skärningar & Snapping (`intersections.ts`, `snap.ts`)**:
   - 2D-skärningar för Line↔Line, Line↔Arc, Arc↔Arc samt strålskärning (`intersectRaySegment2D`).
   - Prioriterad objektsnapping (Osnap): **Ändpunkt → Skärningspunkt (`×`) → Centrum → Mittpunkt**, följt av konfigurerbart **Rutnät (Grid)**.
   - Snap-radien skalas automatiskt från skärmpixlar till millimeter efter aktiv zoom.
3. **Oföränderliga redigeringsoperationer (`operations.ts`)**:
   - **Parametrisk redigering**: `setLineLength` (`start` / `center` / `end`), `setLineAngle`, `setLineEndpoints`, `setArcRadius`, `setArcCenter`, `toggleArcDirection`, `setBezierPoint`, `setSplineControlPoint`, `toggleSplineClosed`.
   - **Hörn & Trim/Extend**: `filletCorner`, `chamferCorner`, `updateCornerFeature`, `trimSegmentAtPoint`, `extendSegmentToBoundary`.
   - **Markeringstransformer & Gruppering**: `moveSegments`, `rotateSegments`, `scaleSegments`, `scaleSelectionToSize`, `mirrorSegments` (X, Y eller godtycklig linje + `keepOriginal`), `duplicateSegments`, `deleteSegments`, `groupSegments`, `ungroupSegments`, `joinAdjacentSegments`.
   - **Lager & Sammanslagning**: `createLayer`, `renameLayer`, `deleteLayer`, `toggleLayerVisibility`, `moveSegmentsToLayer`, samt `mergeDocumentInto`.
4. **Undo/Redo (`history.ts`)**:
   - Ren funktionell historikstack (`createHistory`, `pushHistory`, `undoHistory`, `redoHistory`).

---

## 5. CAD-vyn (`workspaceMode="cad"`)

### 5.1 Interaktiv 2D-canvas (`CadCanvas2D`, `mode="cad"`)
- **Viewport**: Högupplöst 2D-canvas (Y-upp i `mm`) med pan (mitten-/högerdrag eller `H`), mjuk zoom mot muspekaren, dynamiskt rutnät, maskinram och `Fit`-knapp.
- **Rit- & redigeringsverktyg**: Markera (`V`, enkelklick väljer `shapeId`-grupp, `Alt`-klick isolerar delsegment, dubbelklick väljer sluten kontur), Linje (`L`), Polylinje (`P`), 3-punktsbåge (`A`), Bézier (`B`), Spline (`S`), Cirkel (`C`), Rektangel (`R`), Fillet (`F`), Chamfer (`K`), Trim (`T`), Extend (`E`), Mätverktyg (`M`) och Pan (`H`).
- **Interaktiva kurvhandtag**: När en enskild Bézier- eller spline-kurva är markerad i `Select`-läget ritas styrpolygonen och dragbara kontrollpunkter med live-förhandsgranskning och snapping.
- **Direkt måttinmatning**: Live-HUD under ritning samt direkt tangentbordsinmatning (t.ex. `50` + `Enter`) för linje, polylinje och cirkel.

### 5.2 Geometri-inspektor (`CadInspectorPanel`)
Renodlad CAD-inspektor utan CAM-knappar:
- **1 markerad linje**: ändra exakt **Längd (mm)** (med ankare `Start`/`Center`/`End`), **Vinkel (°)** samt start-/slutkoordinater.
- **1 markerad båge/cirkel**: ändra **Radie**, **Diameter**, **Centrum (X, Y)** och riktning (`CW`/`CCW`).
- **1 markerad Bézier / Spline**: redigera kontrollpunktskoordinater (`Start`, `CP 1`, `CP 2`, `End` resp. `P1..Pn`) och `Open`/`Closed`.
- **Hörnsegment (`cornerFeature`)**: parametrisk redigering av befintlig **Fillet Radius (RND)** eller **Chamfer Size (CHF)** mot det ursprungliga skarpa hörnet.
- **Markering & Grupper**: tydlig `Group (N segs)`-indikator med `shapeId`-badge när en grupp är markerad; kontextkänsliga **Group** / **Ungroup** / **Join Lines**-knappar, **Mirror X/Y** (+ `Copy`), **Move**, **Rotate**, **Scale to Size** och **Move to Layer**.

### 5.3 Import-modal & Parametriska generatorer
- **Import-modal**: `Import`-knappen i projektraden öppnar en rymlig modal (`max-w-xl`) för drag-and-drop / filval av SVG, DXF, PDF/AI, G-kod, Heidenhain `.h` och `.igm.json`, med **Replace / Add as Layer**, DXF-enhets-/skalaval och PDF-sid-/textinställningar.
- **Parametriska generatorer & fickor**: Alla 6 generatorer i `@kmxcnc/plugin-generators` (*Mitre Box*, *Text Path*, *Jigsaw Puzzle*, *Geometric Pattern*, *Cipher Wheel* med vektoriserad graveringstext och *Cycloidal Drive* med $C^1$ kubiska Hermite-Bézier-lober) bygger `IgmDocument` direkt och infogas som redigerbara lager via verktygsradens **Pocket**- och **Plugins**-menyer.

---

## 6. CAM-vyn (`workspaceMode="cam"`) & Postprocessning

CAM-vyn samlar all bearbetningsplanering, simulering och kodexport:
- **Huvudyta**: Växlar mellan **3D Toolpath & Sim** (default, med råämne och materialavverkningssimulering i `Viewer3DPanel`) och **2D Target Picker** (`CadCanvas2D` i `mode="cam"` — renodlat urvalsläge med endast `Select`, `Measure`, `Pan`, `Dims` och `Fit`, utan ritverktyg, snap eller oavsiktlig dragning).
- **CAM Job Defaults**: Dialektoberoende inställningar (`Safe Z`, `Cut Z`, `Passes`, `Feed`, `Plunge`, `Spindle`) samt banoptimering (`Origin (0,0)`, `Join`, `Shortest Path`, `CAM Mirror X`, `CAM Mirror Y`).
- **CAM Operations (`CamOperationsPanel`)**: Ordnad lista av **Pocket**-, **Contour**- och **Drill**-operationer kopplade till lager, objekt eller valda segment, med material- och verktygspresets (`mill-presets.ts`).
- **Postprocessor & Export**:
  - **Renodlade postprocessorer**: `RS274 Mill`, `Heidenhain Klartext (.h)`, `ProtoTRAK (.mx3)` och `Laser PPI`.
  - **Nativa dialektfunktioner**:
    - Fickcykler (`CYCL DEF 251–253`, `CYCL DEF 3–5`, `G105`/`G106`) från `semanticCycle`.
    - Heidenhain `nativeCorners`: emitterar native `RND R<r>` / `CHF <d>` för first-class `cornerFeature`-segment (med valbar fallback till explicita `CC`/`C`/`L`-block).
    - Heidenhain `nativeMirroring`: emitterar native `CYCL DEF 8.0 MIRRORING` / `CYCL DEF 8.1 X|Y` när CAM-spegling är aktiv (och avbryter med `CYCL DEF 8.1` före `END PGM`). För RS274/övriga speglar `optimizeIgm` verktygsbanan och vänder konturriktningen automatiskt så medfräsning och `G41`/`G42` bevaras.
  - **Två exportvägar**: **Export to File** (lokal nedladdning) och **Send to CNC Control** (laddar direkt i körvyn).

---

## 7. Planerade vidareutvecklingar

- **Import & Export**: DXF-export (linjer, bågar, cirklar och `SPLINE`), STEP-import (fixturer, råämne och B-REP/NURBS) samt STEP-export.
- **CAM-operationer på IGM**: Helikal ramp-inmatning, borrcykler per punktlager och hållbryggor (tabs).
- **Backend-lagring av projekt**: Valfritt spara/öppna `.igm.json` på kontrollern (via `FileStorage`) så projekt delas över LAN mellan datorer.

# CAD-kärna (`@kmxcnc/igm`, `@kmxcnc/cad-editor`, `@kmxcnc/cad-importers`, `external-plugins/`)

Detta dokument beskriver KMotionXCNC:s plattformsoberoende, headless CAD-kärna: datamodeller, geometrimotor, redigeringsoperationer, vektorimport/-export och parametriska generatorer.

> **Relaterad dokumentation:**
> - Användarguide för 2D CAD i webbappen (verktyg, kortkommandon, paneler): [`../guides/cad-guide.md`](../guides/cad-guide.md)
> - CAM-pipeline och beredning ovanpå CAD-geometri: [`./cam-core.md`](./cam-core.md)
> - Systemarkitektur och 3-modellsseparation (CAD / CAM / NC): [`../architecture.md`](../architecture.md)

---

## 1. Översikt & paketgränser

CAD-lagret i KMotionXCNC är uppdelat i fyra fristående TypeScript-paket helt utan React- eller DOM-beroenden. All CAD-geometri lever i kanoniska millimeter (`units: 'mm'`) i ett högerhänt koordinatsystem med `+Y` uppåt, utan inbakade bearbetningsparametrar eller CAM-cykler på lager- eller segmentnivå.

| Paket | Mapp | Ansvar | Kärnberoenden |
| :--- | :--- | :--- | :--- |
| **`@kmxcnc/igm`** | `packages/igm/` | Kanonisk geometri-IR (`IgmDocument`), 8-axlig `Vec8`, kurv- och hörnlösare (`bounds.ts`, `curves.ts`, `corner-fillet.ts`), SVG-export (`igmToSvg`) och `.igm.json`-projektformat (`project.ts`). | Inga (0 runtime-beroenden) |
| **`@kmxcnc/cad-editor`** | `packages/cad-editor/` | Headless 2D CAD-motor: hit-test, riktad marquee, konturkedjning, Osnap, selektionsanalys (`analyzeSelection`), nästlade grupper, parametriska former, transformering/spegling, trim/extend/join och oföränderlig undo/redo (`history.ts`). | `@kmxcnc/igm` |
| **`@kmxcnc/cad-importers`** | `packages/cad-importers/` | Headless import/export av SVG och DXF till/från `IgmDocument` (kanoniska mm). *(PDF/AI ligger som fristående extern formatplugin i `external-plugins/formats/pdf-importer/`.)* | `@kmxcnc/igm`, `svg-path-parser`, `dxf-parser` |
| **Externa CAD-plugins** | `external-plugins/{formats,generators}/` | Självbärande externa ESM-plugins: `formats/pdf-importer/` (PDF/AI med PDF.js + `opentype.js`) och 6 parametriska generator-plugins (`generators/*`) som producerar ren `IgmDocument`-data. | Host-injicerad `KmxExternalPluginSdk` (0 bundlade `@kmxcnc/*`) |

### Gräns mot CAM och UI

- **Ren CAD utan CAM-koppling:** `IgmLayer` beskriver geometri, struktur och 2.5D-höjdplan (`elevationZ`, `role`), inte bearbetningsoperationer. CAM-beredning (`CamOperation[]`) lagras separat i projektfilens `cam`-sektion och kompileras av `@kmxcnc/cam-engine` (se [`./cam-core.md`](./cam-core.md)).
- **Oföränderlig (immutable) dataflödesmodell:** Varje redigeringsfunktion i `@kmxcnc/cad-editor` tar ett `IgmDocument` och returnerar ett nytt `IgmDocument` med omräknade `bounds`. Detta gör motorn trivialt testbar i Node/Vitest och kompatibel med snapshot-baserad undo/redo och valfritt UI-ramverk.

---

## 2. IGM CAD-datamodell (`@kmxcnc/igm`)

Grundtyperna definieras i `packages/igm/src/types.ts` och projektserialiseringen i `packages/igm/src/project.ts`.

### 2.1 Dokument och lager (`IgmDocument`, `IgmLayer`)

```text
IgmDocument (version: 1, units: 'mm', executable: boolean)
├── bounds: Bounds8                   # 8-axlig omslutningsbox inkl. bågextrema & kurvor
├── stock?: IgmStock                  # box | cylinder | mesh (referensämne)
├── tools?: IgmTool[]                 # verktygsdefinitioner (vid program-/projektutbyte)
├── metadata?: Record<string, unknown>
└── layers: IgmLayer[]
    ├── id, name, visible, color?
    ├── elevationZ?: number           # 2.5D-referensplan i mm (3D-vy & default CAM topZ/surfaceZ)
    ├── role?: 'geometry' | 'reference'  # 'geometry' (default, bearbetningsbar) | 'reference' (fixtur/konstruktion)
    ├── groups?: IgmGroupObject[]     # Hierarkiska grupper (parentGroupId)
    ├── shapes?: IgmShapeObject[]     # Parametriska 2D-objekt (rect | circle | slot | polygon)
    └── segments: IgmSegment[]        # Line | Arc | Bezier | Spline | Point
```

- **`executable: false`** markerar ett rent CAD-dokument (ritad eller importerad geometri), medan `executable: true` används för kompilerade/evaluerade verktygsbanor.
- **`elevationZ`** på `IgmLayer` anger ett 2.5D-referensplan i millimeter som används för 3D-visualisering och ärvs som standardvärde för `topZ`/`surfaceZ` när CAM-operationer genereras.
- **`role: 'geometry' | 'reference'`** skiljer bearbetningsbar geometri (`'geometry'`, standard när fältet utelämnas) från konstruktions- och fixturlager (`'reference'`). Referenslager skärs aldrig av CAM och används vid preflight-kollisionskontroll (se [`./cnc-and-3d-core.md`](./cnc-and-3d-core.md)).

### 2.2 Hierarkiska grupper (`IgmGroupObject`)

`IgmGroupObject` möjliggör godtyckligt djup nästling inom ett lager utan att skriva över parametriska formkopplingar:

- `id: string`, `name: string`, `parentGroupId?: string`.
- Parametriska former tillhör en grupp via `IgmShapeObject.groupId`, medan fria segment tillhör en grupp via `IgmSegment.groupId`.
- Grupper har inget eget geometriduplikat; medlemskap härleds deterministiskt genom att följa `parentGroupId`, `shape.groupId` och `segment.groupId`.

### 2.3 Parametriska 2D-former (`IgmShapeObject`, `IgmParametricShape`)

En `IgmShapeObject` (`{ id, name, shape, groupId? }`) lagrar det parametriska receptet för en form samtidigt som dess genererade kontursegment ligger i `layer.segments` taggade med `segment.shapeId === shape.id`. Detta ger omedelbar kompatibilitet med alla segmentbaserade konsumenter (rendering, export, CAM) utan extra tessellering.

| `shape.kind` | Parametrar (mm / grader) |
| :--- | :--- |
| `'rect'` | `centerX`, `centerY`, `lengthX`, `widthY`, `cornerRadius` |
| `'circle'` | `centerX`, `centerY`, `diameter` |
| `'slot'` | `centerX`, `centerY`, `length`, `width`, `angleDeg` |
| `'polygon'` | `centerX`, `centerY`, `sides` (3–64), `radius` (omskriven radie; nyckelvidd = $2 r \cos(\pi/n)$), `angleDeg`, `cornerRadius` |

### 2.4 De 5 segmenttyperna (`IgmSegment`)

Alla segment delar baskontraktet `id?: string`, `kind: MoveKind` (`'geometry' | 'rapid' | 'cut'`), `start: Vec8`, `end: Vec8`, `layer: string`, `shapeId?: string`, `groupId?: string` samt formatneutral `sourceRef?: SourceRef` (`{ source, key, label?, line?, callStack? }`). `Vec8` representerar 8 kanoniska axlar (`x, y, z, u, v` i mm; `a, b, c` i grader).

1. **`LineSegment` (`type: 'line'`)** — Rät linje från `start` till `end`. Kan bära `cornerFeature` när linjen utgör en fas (`chamfer`).
2. **`ArcSegment` (`type: 'arc'`)** — Cirkelbåge eller helcirkel (`start === end`) definierad av absolut `center: { x, y, z? }`, riktning `clockwise: boolean` och dialektneutralt plan **`plane: ArcPlane`** (`'XY' | 'ZX' | 'YZ'`).
   - Kan bära **`polarHint?: ArcPolarHint`** (`{ mode: 'incremental' | 'absolute', angleDeg: number }`), vilket bevarar polär vinkelavsikt (t.ex. Heidenhain `CP IPA±...` / `CP PA...`) genom rundresan NC → CAD → CAM.
   - Kan bära `cornerFeature` när bågen utgör en hörnradie (`fillet`).
3. **`BezierSegment` (`type: 'bezier'`)** — Kubisk Bézierkurva med två 3D-kontrollpunkter `cp1: Vec3` och `cp2: Vec3` mellan `start` och `end`.
4. **`SplineSegment` (`type: 'spline'`)** — B-spline / rationell NURBS med `degree: number` (vanligen 2 eller 3), `controlPoints: Vec3[]`, valfri knutvektor `knots?: number[]` (clamped uniform härleds automatiskt om den saknas eller har ogiltig längd), valfria vikter `weights?: number[]` och `closed?: boolean`.
5. **`PointSegment` (`type: 'point'`)** — Enskild 2D/3D-punkt där `end` speglar `start` för enhetlig ändpunktsåtkomst. Kan bära valfri borrhint `diameter?: number` och etikett `label?: string` (t.ex. `'M6 tap'`).

### 2.5 Förstaklassig hörnmetadata (`IgmCornerFeature`)

`LineSegment` och `ArcSegment` kan bära `cornerFeature?: IgmCornerFeature`:

- `{ kind: 'fillet', radius, cornerX, cornerY }` (på `ArcSegment`)
- `{ kind: 'chamfer', size, cornerX, cornerY }` (på `LineSegment`)

Eftersom det ursprungliga skarpa hörnet `(cornerX, cornerY)` bevaras kan CAD-editorn parametriskt ändra radie eller fasstorlek i efterhand (`updateCornerFeature`), och dialektpostprocessorer (t.ex. Heidenhain) kan valfritt emittera nativa `RND`-/`CHF`-block.

### 2.6 Projektformatet `.igm.json` (`project.ts`)

`packages/igm/src/project.ts` definierar det självbärande projektformatet `IgmProjectFile`:

```json
{
  "format": "kmxcnc-igm-project",
  "version": 1,
  "name": "bracket",
  "savedAt": "2026-01-01T12:00:00.000Z",
  "document": { "...IgmDocument..." },
  "cam": { "...IgmProjectCamSettings (valfri)..." }
}
```

- **`serializeIgmProject`** normaliserar dokumentet via `ensureSegmentIds` (garanterar unika, icke-tomma `id` på varje segment och räknar om `bounds`) och serialiserar till JSON.
- **`parseIgmProject`** validerar `format`/`version`, lagerfält (`elevationZ`, `role`, `shapes`, `groups`), normaliserar segment-ID:n och accepterar dessutom ett naket `IgmDocument` som fallback.
- **`cloneIgmDocument`** utför djupkloning av lager, grupper, parametriska former, alla 5 segmenttyper (inkl. `controlPoints`, `knots`, `weights`, `cornerFeature`, `sourceRef`), `stock`, `tools` och `metadata` för isolerade undo/redo-snapshots.

---

## 3. Geometrimotor & kurvor (`packages/igm/src/`)

### 3.1 Omslutningsbox & båggeometri (`bounds.ts`)

- **`getArcPlaneAxes(plane: ArcPlane)`** mappar varje dialektneutralt plan till ett högerhänt `(u, v, w)`-system:
  - `'XY'` → `(x, y, z)`
  - `'ZX'` → `(z, x, y)`
  - `'YZ'` → `(y, z, x)`
- **`getArcGeometry(seg)`** beräknar centrum `(cu, cv)`, radie, `startAngle`, `endAngle` och tecknad svepvinkel `sweep` (negativ för medurs, positiv för moturs; $\pm 2\pi$ för helcirkel).
- **`computeBounds(input, { visibleOnly? })`** ackumulerar exakt 8-axlig `Bounds8` över ett `IgmDocument`, en lista med `IgmLayer` eller `IgmSegment`:
  - För `ArcSegment` testas de fyra kardinalvinklarna ($0, \pi/2, \pi, 3\pi/2$) mot bågens svep så att sanna bågextrema inkluderas.
  - För `BezierSegment` och `SplineSegment` samplas kurvan adaptivt (`0.05 mm` tolerans) innan extrema ackumuleras.
- **`computeSegmentLength(seg)`** beräknar 5-axlig euklidisk längd för linjer, helisk längd $\sqrt{(r|\text{sweep}|)^2 + \Delta w^2}$ för bågar, adaptiv polylinjelängd för kurvor och `0` för punkter.

### 3.2 Bézier-, B-spline- och NURBS-motor (`curves.ts`)

`curves.ts` implementerar evaluering, adaptiv sampling och linjärisering för fria kurvor:

- **Kubisk Bézier (`evaluateBezierPoint`, `sampleBezier`):** Rekursiv **De Casteljau**-delning vid $t = 0.5$. Subdividing avbryts när båda kontrollpunkternas kvadrerade kordavstånd till sekanten `p0–p3` understiger `toleranceMm²` (standard `0.02 mm`) eller när `maxBezierDepth` (standard `10`) nås.
- **B-spline / rationell NURBS (`evaluateSplinePoint`, `sampleSpline`):** Evaluering med **Cox-de Boor**-rekursion och rationell viktning ($\sum w_i N_{i,p}(u) P_i / \sum w_i N_{i,p}(u)$). Om `knots` saknas eller inte har längd $n + p + 1$ genereras en clamped uniform knutvektor via `buildClampedUniformKnots`.
  - Adaptiv sampling seedas vid unika knutvärden (minst 4 spann) och förfinas rekursivt genom mittpunktstest mot `toleranceMm` med tak på `maxSplineSegments` (standard `512`). För slutna splines (`closed: true`) garanteras att slutet sluter mot startpunkten.
- **Linjärisering (`flattenSegment`, `flattenCurves`):** Plättar ut `BezierSegment` och `SplineSegment` till `LineSegment[]` med deterministiska del-ID:n (`${seg.id}:${i}`), medan `LineSegment` och `ArcSegment` passeras orörda och `PointSegment` returnerar `[]`. Används av konsumenter som kräver rena linjer/bågar (t.ex. CAM-kompilering och postprocessorer).

### 3.3 Exakt hörnlösare (`corner-fillet.ts`)

`corner-fillet.ts` löser 2D-hörnradier (`RND` / Fillet) och faser (`CHF` / Chamfer) för alla kombinationer av `LineElement2D` och `ArcElement2D`:

- **`solveCornerFillet(el1, el2, requestedRadius)`:**
  - Beräknar enhetstangenterna `t1`, `t2` i hörnet; kryssprodukten `t1 × t2` avgör bågriktning (`clockwise`) och förkastar redan tangentiella/kollinjära element.
  - **Line → Line:** Sluten analytisk lösning med automatisk radie-clamping till `99.9%` av kortaste linjens längd om den begärda radien inte får plats.
  - **Arc → Line, Line → Arc, Arc → Arc:** Generell offset-skärningslösare (`intersectLineCircle` / `intersectCircleCircle`) som väljer den kandidat vars tangenspunkter ligger strikt inom båda elementen och närmast hörnet.
- **`solveCornerChamfer(el1, el2, requestedSize)`:** Symmetrisk fasning mellan två konsekutiva linjer med automatisk clamping till `99.9%` av den kortare linjen.

---

## 4. Headless CAD-editor (`@kmxcnc/cad-editor`)

Alla interaktiva 2D CAD-operationer är implementerade som rena TypeScript-funktioner i `packages/cad-editor/src/`.

### 4.1 Hit-test, riktad marquee & konturkedjning (`geometry.ts`)

- **`hitTestDocument(doc, point, toleranceMm)`:** Beräknar exakt 2D-avstånd från `point` till varje synligt segment (`distancePointToLine2D`, `distancePointToArc2D` med svepvinkelkontroll, adaptiv polylinjeförfining för Bézier/Spline, euklidiskt avstånd för `PointSegment`) och returnerar närmaste träff inom `toleranceMm`.
- **`hitTestMarquee(doc, p1, p2, mode?)`:** Riktad urvalsrektangel enligt klassisk CAD-konvention:
  - **Window (`'window'`, vänster → höger):** Kräver att segmentets (eller hela `shapeId`-gruppens) omslutningsbox ligger helt inuti rektangeln.
  - **Crossing (`'crossing'`, höger → vänster):** Träffar varje segment som skär eller ligger inuti rektangeln (exakt linje–box-skärning för `LineSegment`, box-överlapp för övriga; för `shapeId`-grupper räcker det att något delsegment träffas).
- **`findConnectedContourIds(doc, seedSegmentId, toleranceMm = 0.05)`:** Bredden-först-sökning (BFS) på samma lager som samlar alla segment som transitivt möts i ändpunkter inom `toleranceMm` (t.ex. dubbelklick på en sluten DXF-kontur).
- **Mätning & konstruktionshjälpare:** `getSegmentMetrics` (returnerar `LineMetrics`, `ArcMetrics`, `CurveMetrics` eller `PointMetrics`), primitivkonstruktorer (`createLineSegment`, `createCircleSegment`, `createArcFrom3Points` med linjefallback vid kollinjäritet, `createBezierSegment`, `createSplineSegment`, `createPointSegment`, `createRectSegments`), `applyOrthoConstraint` (45°-snappning) och `pointAtDistance`.

### 4.2 Osnap-prioritetsmatris (`snap.ts`, `intersections.ts`)

`findSnapPoint(doc, worldPt, options)` söker först objektsnap bland synliga segment (exkl. `excludeSegmentIds`) inom `snapRadiusMm`, och faller därefter tillbaka på rutnätet (`gridStepMm`). Varje objektsnap-kandidat poängsätts med `score = dist + priorityBias` så att högre prioritet vinner vid lika avstånd:

| Prioritet | `SnapKind` | `priorityBias` | Detaljer |
| :---: | :--- | :---: | :--- |
| 1 | `'endpoint'` | `0.000` | `start` och `end` på alla segment; `PointSegment` snappar med `bias = 0` (`'center'`). |
| 2 | `'intersection'` | `0.010` | Parvisa 2D-skärningar (`intersectSegments2D`: Line–Line, Line–Arc, Arc–Arc) bland upp till 32 närliggande linje-/bågsegment vars box överlappar `snapRadiusMm`. |
| 3 | `'tangent'` | `0.015` | Exakta tangenspunkter på cirklar/bågar sedda från `options.anchorPoint` ($\phi = \arccos(r/d)$), filtrerade mot bågens svep. |
| 4 | `'center'` | `0.020` | Båg- och cirkelcentrum (`ArcSegment.center`) samt `PointSegment`. |
| 5 | `'midpoint'` | `0.050` | Mittpunkt på linje, båge (`startAngle + sweep/2`), Bézier ($t = 0.5$) eller Spline. |
| 6 | `'grid'` | *(fallback)* | Närmaste multipel av `gridStepMm` om ingen objektsnap hittades och avståndet är $\le \max(\text{snapRadiusMm}, 0.75 \cdot \text{gridStepMm})$. |

### 4.3 Selektionsanalys, kapabilitetsmatris & lagerträd (`selection.ts`)

- **`resolveClickSelectionIds(doc, layerId, segmentId, isolateSegment?)`:** Upplöser klickurval till yttersta omslutande `IgmGroupObject` (via `getOutermostGroupId` → `getGroupSegmentIds`), annars ägande `shapeId`, annars `[segmentId]`. Med `isolateSegment = true` (t.ex. `Alt+klick`) väljs alltid endast det enskilda segmentet.
- **`buildLayerHierarchy(layer)`:** Bygger ett deterministiskt träd (`LayerHierarchy`) för ett lager med `rootGroups`, `childGroupsByParent`, `shapesByGroup`, `looseSegsByGroup`, `rootShapes`, `legacyGroups` (segment med `shapeId` som saknar motsvarande `IgmShapeObject`) och `looseSegments`.
- **`analyzeSelection(doc, selectedIds)`:** Sammanställer `singleEntry`, `singleMetrics`, eventuell helt markerad `selectedShapeEntry`, `bounds`, `groupInfo` (`anyGrouped`, `isSingleGroup`, `singleGroupId`, `hasMultipleLines`) och **`SelectionCapabilities`**:

| Urvalstyp | `Move` | `Rotate` | `FlipInPlace` | `MirrorLine` | `Scale` | `Group` / `Ungroup` | `JoinLines` | `Pocket` / `Contour` / `Drill` |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| Enskild `cornerFeature` | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ / ✗ | ✗ | ✗ / ✗ / ✗ |
| Enskild `PointSegment` | ✓ | ✗ | ✗ | ✓ | ✗ | ✗ / ✗ | ✗ | ✗ / ✗ / ✓ |
| Cirkel (parametrisk eller 360°-båge) | ✓ | ✗ | ✗ | ✓ | ✗ | ✗ / ✗ | ✗ | ✓ / ✓ / ✓ |
| Annan parametrisk form (`rect`/`slot`/`polygon`) | ✓ | ✓ | `≠ rect` | ✓ | ✗ | ✗ / ✗ | ✗ | ✓ / ✓ / ✗ |
| Enskilt löst segment (linje/båge/kurva) | ✓ | ✓ | ✓ | ✓ | `kurva` | ✗ / ✗ | ✗ | `sluten spline` / ✓ / ✗ |
| Flera segment / grupper | ✓ | ✓ | ✓ | ✓ | `2D & !allPts` | `>1 & !1grp` / `anyGrp` | `>1 linje` | `!allPts` / `!allPts` / `har pt/cirkel` |

### 4.4 Parametrisk clamping, synkronisering & detach (`selection.ts`, `operations.ts`)

- **`sanitizeParametricShape(shape)`** klämmer dimensioner till geometriskt giltiga intervall (min `0.1 mm` bredd/höjd/diameter, `length >= width` för `slot`, `sides` 3–64 för `polygon`, och `cornerRadius` kläms mot $\min(L_x, W_y)/2$ resp. $r \cos(\pi/n)$). Hjälpfunktionerna `polygonRadiusToFlatToFlat` och `polygonFlatToFlatToRadius` konverterar mellan omskriven radie och nyckelvidd.
- **Livscykel:** `addShapeToLayer`, `updateShapeObject` (regenererar enbart formens egna segment i befintligt lager), `detachShapeObject` (tar bort `IgmShapeObject` och flyttar ev. `groupId` ner på de fria segmenten) och `deleteShapeObject`.
- **Automatisk synk vs. auto-detach vid redigering:**
  - `moveSegments` flyttar hela formens `centerX`/`centerY`; delvis flytt av enskilt segment droppar receptet men bevarar `shapeId` som grupp.
  - `rotateSegments` uppdaterar `center` och `angleDeg` för `circle`, `slot` och `polygon`, samt byter `lengthX`/`widthY` för `rect` vid jämna 90°-rotationer; sned rotation av `rect` auto-detachar formen.
  - `scaleSegments` synkar likformig skalning (och axelparallell skalning av skarp `rect`), medan icke-bevarande skalning auto-detachar.
  - `mirrorSegments` synkar `circle` över alla axlar samt `rect`/`slot`/`polygon` över `X`/`Y` (med speglad `angleDeg`); diagonal spegling av `rect`/`slot`/`polygon` auto-detachar.
  - `trimSegmentAtPoint`, `extendSegmentToBoundary` och hörnoperationer på ett enskilt formsegment droppar det parametriska receptet (`dropParametricShapes`) så att recept och segment aldrig driver isär.

### 4.5 Nästlad gruppering, transformering, trim/extend/join & historik (`operations.ts`, `history.ts`)

- **Nästlade grupper (`groupSegments`, `ungroupSegments`, `renameShapeGroup`, `moveSegmentsToLayer`):**
  - `groupSegments` nästlar endast grupper vars *samtliga* segment ingår i urvalet, behåller parametriska `shapeId`-kopplingar intakta och placerar den nya gruppen under en gemensam `parentGroupId` om alla markerade syskon delar förälder.
  - `ungroupSegments` löser upp enbart de yttersta helt markerade grupperna (`getSelectedGroupIds`) — eller vid delurval den direkta gruppen — och lyfter barn (`childGroups`, `shapes`, `segments`) upp till överlevande `parentGroupId`. Tomma grupper rensas automatiskt (`pruneEmptyGroups`).
  - `moveSegmentsToLayer` flyttar intakta `IgmShapeObject` och `IgmGroupObject` när alla deras segment flyttas tillsammans, och frigör delvis flyttade segment.
- **Transformering & spegling:**
  - `moveSegments`, `rotateSegments` (uppdaterar även absolut `polarHint` och `cornerFeature`-hörn), `scaleSegments`, `scaleSelectionToSize`, `duplicateSegments` och `mergeDocumentInto`.
  - **`mirrorSegments(doc, segmentIds, { axis, pivot?, keepOriginal? })`:** Speglar över `'x'`, `'y'` eller godtycklig 2D-linje `{ p1, p2 }`. Inverterar bågriktning (`clockwise = !clockwise`), speglar Bézier-/Spline-kontrollpunkter samt `cornerFeature`-hörn och kan med `keepOriginal: true` skapa symmetrikopior med nya ID:n.
- **Parametrisk segmentredigering & hörn:** `setPointPosition`, `setPointMetadata`, `setLineLength`, `setLineAngle` (med `anchor: 'start' | 'center' | 'end'`), `setLineEndpoints`, `setArcRadius`, `setArcSweepAngle` (stämplar `polarHint: { mode: 'incremental', angleDeg }`), `setArcCenter`, `toggleArcDirection`, `setBezierPoint`, `setSplineControlPoint`, `toggleSplineClosed`, samt `filletCorner`, `chamferCorner` och `updateCornerFeature`.
- **Trim, Extend & Join:**
  - `trimSegmentAtPoint` samlar alla strikta inre skärningar mot övriga synliga linjer/bågar och tar bort det klickade spannet (trimmar ändpunkt eller splittar till två segment; helcirklar kräver $\ge 2$ skärningar och behåller komplementbågen).
  - `extendSegmentToBoundary` skickar en stråle (`intersectRaySegment2D`) från den närmast klickade ändpunkten på en `LineSegment` till närmaste synliga linje eller båge.
  - `joinAdjacentSegments` slår iterativt ihop kollinjära, angränsande `LineSegment` i urvalet (inom `toleranceMm`, standard `1e-3 mm`) utan att röra segment med `cornerFeature`, och bevarar delat `shapeId`/`groupId`.
- **Oföränderlig Undo/Redo (`history.ts`):** Generisk `HistoryState<T>` (`past`, `present`, `future`, `maxEntries = 100`) med `createHistory`, `pushHistory` (ignorerar identiska referenser via `Object.is`, rensar `future`), `undoHistory`, `redoHistory`, `canUndo` och `canRedo`.

---

## 5. Import, export & NC-till-CAD-brygga

### 5.1 SVG-import (`packages/cad-importers/src/svg-to-igm.ts`)

`parseSvgToIgm(svgText, options?)` parsar SVG helt utan DOM-API:er med en egen XML-parser och `svg-path-parser`:

- **Enheter & koordinatsystem:** Läser `width`, `height` (`mm`, `cm`, `in`, `pt`, `pc`, `px` vid `dpi = 96`) och `viewBox`, applicerar `extraScale` och vänder som standard Y-axeln (`flipY: true`) från SVG Y-nedåt till CNC Y-uppåt.
- **Transformkedja & bågbevarande:** Ackumulerar 2D-affina matriser (`matrix`, `translate`, `scale`, `rotate`, `skewX`, `skewY`) rekursivt genom `<g>`-hierarkier. Kontrollerar om `toMm ∘ matrix` är en likformighetstransformation (`analyzeCircleTransform`) så att cirklar och cirkelbågar bevaras som exakta `ArcSegment` med korrekt `clockwise`-teckenvändning vid spegling, medan skjuvade/elliptiska bågar tesselleras (`curveSubdivisions`, standard `16`).
- **Lager:** Grupper (`<g>`) och element organiseras till namngivna `IgmLayer` med färg- och ID-spårning (`sourceRef: { source: 'svg', key: elementId, label }`).

### 5.2 DXF-import (`packages/cad-importers/src/dxf-to-igm.ts`)

`parseDxfToIgm(dxfText, options?)` använder `dxf-parser` för att konvertera DXF till kanoniska mm:

- **Enhetshantering (`$INSUNITS`):** Läser header-variabeln `$INSUNITS` (`1` tum, `2` fot, `4` mm, `5` cm, `6` m; hjälpmetod `getDxfInsUnitsLabel`) eller tillämpar explicit `options.units` (`'mm' | 'in' | 'cm' | 'm' | 'ft' | 'pt' | 'px96'`) samt valfri `scale`.
- **`INSERT`-block & rekursion:** Expanderar `INSERT`-entiteter rekursivt (inkl. `columnCount`/`rowCount`-matriser, `xScale`/`yScale`/`zScale`, `rotation`, blockets baspunkt och lagerarv för lager `'0'`) med cykelskydd (`blockStack`, max djup `32`). Likformig 2D-transform bevarar `CIRCLE`/`ARC` som exakta `ArcSegment` och speglar `clockwise` vid negativ determinant; icke-likformig skalning samplar till polylinjer.
- **Entiteter & `SPLINE`:** Stöder `LINE`, `LWPOLYLINE`/`POLYLINE` (inkl. bulge-konvertering `bulge = tan(θ/4)` till `ArcSegment`), `CIRCLE`, `ARC`, `ELLIPSE` och `SPLINE`.
  - Med `preserveSplines: true` (standard) importeras DXF `SPLINE` direkt som förstaklassiga `SplineSegment` med `degree`, transformerade `controlPoints` och bevarad knutvektor `knots` (vid `preserveSplines: false` tesselleras varje spann via `splineSubdivisions`, standard `32`).
- **Lager & metadata:** Läser DXF `LAYER`-tabellen för lagernamn, hex-färg och synlighet (`visible && !frozen`) samt stämplar `sourceRef: { source: 'dxf', key: handle, label }`.

### 5.3 PDF & Adobe Illustrator `.ai` (`pdf-to-igm.ts`, `pdf.worker.ts`)

`parsePdfToIgm(pdfData, options?)` och den rena funktionen `operatorListToIgm(input)` importerar vektorer och textkonturer från PDF samt PDF-kompatibla `.ai`-filer (legacy PostScript/EPS `.ai` utan `%PDF-`-header avvisas med ett tydligt felmeddelande). Koordinater konverteras från PDF user-space points (`1/72 in`, dvs. `25.4 / 72 mm`) med stöd för sidval (`pageNumber`), `rotation` och `scale`.

- **OCG-lager (Optional Content Groups):** När `useOptionalContentLayers: true` (standard) läses `pdfDoc.getOptionalContentConfig()` så att CAD- och Illustrator-lager (`beginMarkedContentProps` / `endMarkedContent`) mappas direkt till namngivna `IgmLayer` med bibehållen synlighet. Om OCG saknas grupperas vektorgeometri efter färg/stroke-fill.
- **Worker-paketering (`pdf.worker.ts`):** En tunn TypeScript-entry importerar `pdfjs-dist/legacy/build/pdf.worker.min.mjs` så att Vite/Rolldown bundlar workern som en vanlig `.js`-fil — detta undviker `.mjs` MIME-type-avvisningar på enklare HTTP-servrar (t.ex. Mongoose i `kmxWeb`).
- **PDF-textkonturer, `standard_fonts`-bundling & `opentype.js`-fallbackkedja:**
  - Webbappen levererar PDF.js:s `standard_fonts`-resurser och tillhörande licenser från det installerade `pdfjs-dist`-paketet. Vite serverar dem i utveckling, emitterar dem under `standard_fonts/` i produktion och PWA:n precachar katalogen för offline-stöd.
  - Biblioteksanropare kan skicka `standardFontDataUrl` (absolut URL med avslutande `/`, eller absolut filsystemsökväg i Node); webbappen löser sökvägen relativt dokumentets bas-URL för att stödja underkatalogs-deployment.
  - Importören anropar `pdfjs.getDocument` med `useSystemFonts: false`, `disableFontFace: true` och `fontExtraProperties: true` så att PDF.js behåller råa typsnittsdata i `page.commonObjs`, vilka sedan parsas med `opentype.js`.
  - PDF.js-konverterade typsnitt använder varje glyfs `fontChar`-mappning, medan externa TTF/OTF-ersättningar använder Unicode. Befintliga PDF-avanceringar och textmatriser styr alltid placering och millimeterkoordinater.
  - **Upplösningsordning för typsnitt:**
    1. **PDF.js-typsnittsdata** (`page.commonObjs`: inbäddat typsnitt eller PDF.js standardersättning).
    2. **Anroparens asynkrona `loadFont(fontName)`** (t.ex. hämtning från maskinrotens `settings/fonts/`).
    3. **Valt `fallbackFontBuffer`** (extern TTF/OTF).
    4. **Inbyggd enkelstrecks-font (stroke font)** som sista garanti.
  - Externa ersättningar och standardersättningar genererar varningar i `PdfImportResult.warnings` — verifiera alltid textkonturer före maskinbearbetning. Pipeline:n omfattar inte OS-font-upptäckt, godtyckliga Type3-fonter, vertikal skrift eller alla sammansatta accentvarianter.

### 5.4 SVG-export (`packages/igm/src/svg-export.ts`)

`igmToSvg(doc, options?)` exporterar ett `IgmDocument` till en 1:1 millimeter-SVG (`width="...mm" height="...mm" viewBox="..."`) med konvertering från CNC Y-uppåt till SVG Y-nedåt:

- Konfigurerbar via `IgmToSvgOptions`: `padding` (4 mm), `strokeWidth` (0.3 mm), `visibleOnly` (true), `includeRapids` (false), `defaultStroke` (`#000000`), `layerStyles` per lager-ID och `splineToleranceMm` (0.05 mm).
- Helcirklar emitteras som rena `<circle>`-element; partiella bågar som SVG `A`-kommandon (med korrigerad `sweepFlag` för Y-inverteringen); kubiska Bézierkurvor som nativa `C`-kommandon; splines via `sampleSpline`; och `PointSegment` som kryssmarkeringar. Sammanhängande segment kedjas i gemensamma `<path>`-element per `<g id="..." data-layer-name="...">`.

### 5.5 Kontaktyta mot NC-till-CAD-bryggan (`extractCamFromIgm`)

För att importera befintliga NC-program (RS274/G-kod, Heidenhain Klartext m.fl.) till redigerbar CAD-geometri + CAM-operationer passerar programmet genom dialektparsern till `IgmDocument` (och valfritt strukturerat `IgmProgram`), varpå `extractCamFromIgm(doc, options)` i `@kmxcnc/cam-engine` (`packages/cam-engine/src/nc-to-cam.ts`) producerar ett `ExtractedCamProject`:

- **Utdata till CAD-kärnan:** Ett rent 2D CAD-dokument (`executable: false`) med ett namngivet `IgmLayer` per extraherad feature/Z-nivå. När `options.program` skickas med rekonstrueras semantiska cykler (`rect_pocket`, `circ_pocket`, `slot`, `drill`, `peck_drill`, `bolt_circle`) direkt som parametriska `IgmShapeObject` och `PointSegment`.
- **Utdata till CAM-kärnan:** Matchande `CamOperation[]` och `jobDefaults` som refererar till de extraherade CAD-lagren. Full specifikation av heuristiken och cykelrekonstruktionen finns i [`./cam-core.md`](./cam-core.md).

---

## 6. Parametriska generatorer (`external-plugins/generators/`)

Alla sex parametriska CAD-generatorer byggs som fristående externa ESM-plugins under `external-plugins/generators/<namn>/` (varje plugin har sin egen `plugin.json`, `vite.config.ts` och `src/index.ts`, och upptäcks automatiskt via `plugins/index.json`).

### 6.1 `PluginGenerator`-kontraktet & rent IGM-flöde

Kontraktet definieras i `packages/plugin-sdk/src/types.ts`:

```ts
export interface GeneratorOptions {
  fontBuffer?: ArrayBuffer;
}

export interface GeneratorResult {
  igm: IgmDocument;
  suggestedFilename?: string;
  warnings?: string[];
}

export interface PluginGenerator<TParams extends Record<string, unknown> = Record<string, unknown>> {
  id: string;
  name: string;
  description?: string;
  category?: string;
  params: ParamField[];
  generate: (params: TParams, options?: GeneratorOptions) => GeneratorResult | Promise<GeneratorResult>;
}
```

Alla 6 generator-plugins returnerar **enbart ren strukturerad IGM-data**:

1. Geometrin konstrueras direkt som typade `IgmSegment`-primitiver (`LineSegment`, `ArcSegment`, `BezierSegment`) i kanoniska millimeter med valfri `layer.color` och paketeras i ett `IgmDocument` med beräknade `bounds`.
2. **Ingen SVG i plugins:** Generatorer har inget beroende till `igmToSvg` — värdappen (`CadGeneratorsPanel.tsx`) genererar själv eventuell SVG-förhandsgranskning lokalt med sin egen betrodda `igmToSvg(result.igm)` (vilket även eliminerar XSS-risker från tredjepartsplugins).
3. När resultatet infogas i ett CAD-dokument används `result.igm` direkt (via `mergeDocumentInto` i `@kmxcnc/cad-editor`) utan förlustbringande SVG-rundresa.

### 6.2 De 6 externa generator-pluginerna

| Generator-ID (Kategori) | Plugin-mapp | Beskrivning & nyckelparametrar | Primitiver & lagerstruktur |
| :--- | :--- | :--- | :--- |
| `mitre-box` (*Enclosures*) | `external-plugins/generators/mitre-box/` | Fingerskarvad låda med valfritt lock (`width`, `depth`, `height`, `materialThickness`, `tabWidth`, `kerf`, `lid`). | `LineSegment`; skärlager med kerf-kompenserade tappkonturer. |
| `text-path` (*Typography*) | `external-plugins/generators/text-path/` | Vektoriserad text med flerradsstöd (`text`, `fontSize`, `letterSpacing`, `lineHeight`, `fontStyle`). | Kubiska `BezierSegment` + `LineSegment` via egen `opentype.js` när `options.fontBuffer` ges, annars `sdk.igm.buildCenteredStrokeTextSegments`. |
| `jigsaw` (*Puzzles*) | `external-plugins/generators/jigsaw/` | Pusselrutnät med deterministisk slumpgenerator (`width`, `height`, `rows`, `cols`, `tabSize`, `seed`). | Kubiska `BezierSegment` för pusseltappar + `LineSegment` för ytterram. |
| `pattern` (*Patterns*) | `external-plugins/generators/pattern/` | Geometriska mönster: `'grid'`, `'hex'` (bivaxkaka), `'concentric'` och `'spirograph'` (hypotrokoid) (`width`, `height`, `cellSize`, `rings`, `spiroR`, `spiroSmallR`, `spiroD`). | `LineSegment` och `ArcSegment`. |
| `cipher-wheel` (*Puzzles*) | `external-plugins/generators/cipher-wheel/` | Koncentriska chifferringar med valfri nyckelurtagning (`outerRadius`, `innerRadius`, `alphabet`, `rings`, `includeKeyCutout`). | `ArcSegment` + `LineSegment`, kombinerat med `sdk.igm.buildCenteredStrokeTextSegments` för graverade tecken. |
| `cycloidal-drive` (*Mechanical*) | `external-plugins/generators/cycloidal-drive/` | Komplett cykloidväxel med två layoutlägen: `'assembly'` (överlagrad sammanställning med färgkodade lager) och `'cut-sheet'` (delar sida vid sida). Parametrar: utväxling/lober `reductionRatio` ($N$), `ringPitchRadius`, `pinDiameter`, `eccentricity` ($E$), `clearance`, `centerBoreDiameter`, `shaftDiameter`, utgångspinnar (`outputPinCount`, `outputPitchRadius`, `outputPinDiameter`), `segmentsPerLobe`, `dualDisk`, `includeRingHousing`, `includeOutputDisk`, `includeEccentric`. | Epitrokoid-/cykloidprofil som `BezierSegment` + exakta `ArcSegment` för hål, ringpinnar, excenter och hus, uppdelat på separata lager per komponent. |

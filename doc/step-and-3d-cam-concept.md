# KMotionXCNC – Koncept: STEP Import/Export & 2.5D/3D-ytfräsning i CAM

Detta dokument beskriver konceptet och den rekommenderade arkitekturen för att lägga till **STEP (`.step` / `.stp`) import & export** samt **snabb 2.5D- och 3D-ytfräsning direkt från 3D-modeller** i KMotionXCNC.

> **Grundprincip:** KMotionXCNC ska inte bli ett tungt 3D-CAD-modelleringsprogram. Fokus är **snabbt och enkelt i verkstaden** — ta emot en `.step`-fil, klicka på en yta eller ett hål, generera 2.5D- eller 3D-fräsbanor, verifiera i Cut Sim och kör på maskinen.

---

## 1. Hybridmodell i IGM (Varför vi inte gör IGM till ett fullt B-Rep-format)

IGM ([`packages/igm/src/types.ts`](../packages/igm/src/types.ts)) stöder redan 1D-kurvor i 3D (linjer, bågar, Bézier och rationella NURBS-splines), men STEP (ISO 10303 AP214/AP242) innehåller även 2D-ytor (Plane, Cylinder, Cone, Sphere, Torus, NURBS-ytor), B-Rep-topologi (`Solid → Shell → Face → Wire → Edge → Vertex`), assemblies med 4×4-transformationer samt PMI/färgmetadata.

Att spegla hela STEP/B-Rep-standarden i IGM JSON vore både tungt och onödigt. Istället använder vi samma **hybridmodell** som professionella CAM-system (och samma lagringsmönster som vi redan använder för 3D-verktygsmodeller):

1. **IGM förblir lätt och rent** (2D/3D-kurvor, lager, verktyg, CAM-operationer).
2. **Original-STEP sparas som blob i IndexedDB** (eller projektfil), och `IgmDocument` håller bara en lätt referens:
   ```ts
   export interface IgmSolidRef {
     id: string;
     name: string;
     format: 'step' | 'brep';
     /** Referensnyckel till råfilen i projektets/IndexedDB:s blob-lager. */
     blobId: string;
     /** Valbar placering/nollpunktsjustering i arbetskoordinater (mm). */
     offset?: Vec3;
   }
   ```
3. **Förlustfri round-trip & full CAM-koppling:**
   - **STEP → STEP:** Original-B-Rep:en hålls 100 % intakt i OpenCASCADE (inga tappade ytor, färger, assemblies eller toleranser).
   - **STEP → CAM:** Extraherade kanter, cirklar och fickor lagras som vanliga IGM-segment med `sourceRef: { source: 'step', key: 'face-12' }`.
   - **2D CAD / CAM → STEP:** IGM-konturer + råämnestjocklek/fickdjup extruderas till en äkta B-Rep-solid i OpenCASCADE och exporteras som `.step`.

---

## 2. Plugin- & WASM-kärnarkitektur (Strikt ansvarsseparering)

Eftersom OpenCASCADE WASM är tung (~5–10 MB gzip) ska den **aldrig** ligga i basappen — den laddas helt lazy som en egen kärnplugin. Samtidigt håller vi format, kärna och simulering i **separata paket** utan tvär-plugin-importer via ett generiskt tjänstekontrakt i `@kmxcnc/plugin-sdk`:

### Inbyggt i kärnan (0 WASM, små generiska kontrakt)
- **`@kmxcnc/igm`:** `IgmSolidRef` (hybrid-pekare till rå STEP/STL/B-Rep-blob i IndexedDB).
- **`@kmxcnc/viewer-3d`:**
  - Inbyggd, 0-beroendes **binär/ASCII STL-kodare & -avkodare** (`meshToBinaryStl` / `parseStlBuffer`) — fungerar på alla simulatorer (inkl. `webgpu-raymarch` via `StockSimEngine.extractMesh?()`).
  - `faceIds?: Uint32Array` på `MeshGeometryData` + `setReferenceModel?()` & `pickFaceAt?()` på `ToolpathRenderer`.
- **`@kmxcnc/plugin-sdk`:** Generiskt tjänstekontrakt **`CadKernelService`** (`registerService('cad-kernel', ...)` / `getService('cad-kernel')`):
  - `importStep(bytes) → { solidId, mesh (med faceIds), faces: StepFaceInfo[] }`
  - `exportStep(solidId) → Uint8Array`
  - `extrudeIgmToSolid(doc, thicknessMm) → solidId`
  - `extractFaceContours(solidId, faceId) → IgmSegment[]`
  - `booleanSubtract(stockSolidId, toolVolume) → solidId`
  - `disposeSolid(solidId)`

### Externa plugins (3 fristående paket, 0 korsberoenden)
1. **`external-plugins/kernels/occt-brep/`** — Äger *enbart* minimal **OpenCASCADE WASM** (körs i egen Web Worker via `sdk.pluginBaseUrl`) och registrerar `CadKernelService`. Kan i framtiden bytas mot en annan B-Rep-kärna eller backend-tjänst utan att övriga plugins ändras.
2. **`external-plugins/formats/step/`** — Pytteliten (~3 kB, 0 byte WASM) formatplugin som registrerar `.step`/`.stp` `PluginImporter` + `PluginExporter`, options-UI och anropar `sdk.getService('cad-kernel')`.
3. **`external-plugins/simulators/brep-csg/`** *(valfri exakt verifierare)* — Registrerar `StockSimEngine` (`brep-csg-3d`) och konsumerar samma `sdk.getService('cad-kernel')`.

### Val av WASM-bibliotek
| Bibliotek | Storlek (ca) | STEP Import | STEP Export | Exakt B-Rep (ytor/hål) | Snabb CSG |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **`occt-import-js`** | ~4 MB | ✅ | ❌ | Begränsat (främst mesh) | ❌ |
| **`opencascade.js`** *(custom minimal build)* | ~5–10 MB | ✅ | ✅ | ✅ Full B-Rep | ⚠️ Långsam vid många G1 |
| **`manifold-3d`** | ~1 MB | ❌ | ❌ | ❌ (bara mesh) | ✅ Mycket snabb |

**Rekommendation:** Bygg STEP-pluginen kring en minimal **`opencascade.js`**-build (endast STEP-I/O, B-Rep-topologi och tessellering). Om vi senare vill ha blixtsnabb exakt mesh-CSG kan den kompletteras med `manifold-3d`.

---

## 3. 3-fasplan & nuvarande status

### ✅ Fas 1 — STEP-import + 3D-visning med klickbara ytor (*Implementerad*)
- **Import:** Dra in / öppna `.step`/`.stp` (och `.stl`) direkt i 3D-vyn eller via Fil → Importera (`external-plugins/kernels/occt-brep` + `external-plugins/formats/step`).
- **Per-Face tessellering & Face-picking:** OpenCASCADE genererar en 3D-mesh med `faceIds: Uint32Array` + `BRepFaceInfo[]` (`plane`, `cylinder`, `cone`, `sphere`, `torus`, `freeform`). Både `NativeWebGpuRenderer` och `ThreeToolpathRenderer` stöder `pickFaceAt(x, y)` (CPU ray-triangle picking + highlight av klickad yta) och **Auto-Stock** direkt från modellens bounding box.

---

### ✅ Fas 2 — 1-klicks 2.5D CAM från STEP-ytor & Modellorientering (*Implementerad*)
- **✅ Klick på plan yta (`plane`):** Extraherar exakta ytterkonturer/öar via OCCT (`extractFaceContours`) och skapar 1-klicks **Pocket**, **Contour** eller **Face** med automatiskt djup från `stock.max.z`.
- **✅ Klick på cylindriskt hål (`cylinder`):** Läser ut exakt centrum `(X, Y)`, diameter och djup samt erbjuder **`+ Drill`** eller **`+ Drill alla N`** för alla lika hål i modellen.
- **✅ Modellorientering (Setup) & IndexedDB-persistens:** Lägg vald plan STEP-yta som **Topp (`Z = 0`)**, rotera 90°/Flip, välj arbetsnollpunkt (hörn / centrum) och spara både rå 3D-blob och Setup-transform i IndexedDB (`IgmDocument.solids[]`) så modellen återställs automatiskt vid omladdning.

---

### ✅ Fas 3 — 3D-ytfräsning (`3D Surface` CAM), Fixturkollision & STEP-export (*Implementerad*)
- **✅ Region-grupperad Z-Level / Waterline Roughing (`3D Rough`):** Implementerad i [`packages/cam-engine/src/surface-3d.ts`](../packages/cam-engine/src/surface-3d.ts) med planfräs (`flat`), säker G1-plunge per fickregion, `stepDownMm` och `finishAllowanceMm`.
- **✅ 3D Parallel / Raster Finishing (`3D Finish`):** Exakt 2D-spatial-grid Drop-Cutter (`ball` / `flat` / `bullnose`) mot hela modellen eller enskilda valda `faceIds`, med Douglas–Peucker 3D-förenkling, live-redigerbara parametrar i CAM-panelen (`Surface3dOperationEditor`) och on-the-fly 3D-kompilering i `cam-compiler.ts` (utan att skräpa ner CAD-geometrin).
- **✅ Verktygshållare, Skruvstycke & Extruderade 2D-fixturer:** Brick-centrisk 0-atomic WebGPU Raymarch-kollisionsdetektering (inkl. Safari/WebKit-stöd), parametriskt skruvstycke med lokaliserade krockzoner samt `FIX`-extrudering av 2D CAD-objekt till 3D-fixturer.
- **✅ STEP-export:** Extrudering av 2D/2.5D IGM-ritningar till äkta B-Rep-solid och export som ISO-10303 `.step`.
- **✅ Skulpterad testmodell:** [`doc/samples/demo-3d-surface.step`](./samples/demo-3d-surface.step) (`60 × 45 × 16 mm` med kupol, skål, plant däck och 2× Ø 6 mm hål).

---

## 4. Nästa steg & kvarvarande förbättringar (Backlog)

1. **Flera 3D-modeller samtidigt (`doc.solids[]`):** Utöka `use3dModelLoader` och `ToolpathRenderer` från en aktiv modell till flera samtidiga 3D-modeller med individuell `Setup`-orientering, synlighet och roll (`part` / `fixture` / `stock`) — t.ex. flera detaljer på bordet eller egen importerad STEP/STL-fixtur.
2. **Play / Pause i Cut Sim:** Lägg till uppspelningsknapp och hastighetsreglage (`1×`, `2×`, `5×`) bredvid `Cut Progress`-slidern (bygger direkt på vår 0-VRAM framåt-inkrementella WebGPU-simulering).
3. **Tydligare Export-meny (namngiven efter *vad* man får ut):** Gör exportvalen självförklarande i varje vy — **NC-kod (`.h`/`.nc`)**, **Projekt (`.igm.json`)**, **CAD-ritning/modell (`DXF`/`SVG`/`STEP`)** och **Fräst Cut Sim-bit (`STL`/`STEP`)**.
4. **CAD-vs-Fräst avvikelsekarta (Gouge / Rest-material Heatmap):** Färglägg Cut Sim-ytan mot laddad STEP/STL-referensmodell (**Grönt** inom tolerans, **Blått** restmaterial kvar, **Rött** överfräsning/gouge) — se även [`doc/stock-simulation-engines.md`](./stock-simulation-engines.md#44-cad-vs-fräst-avvikelsekarta-gouge--rest-material-heatmap).
5. **Fler 3D-strategier & Rest-machining:**
   - **Rest-machining:** Låt en mindre kulfräs enbart bearbeta kvarvarande material som grovfräsen inte kom åt.
   - **2D-begränsningskontur (Boundary):** Begränsa `3D Rough`/`3D Finish` till en ritad 2D-kontur i IGM (utöver valda `faceIds`).
   - **Pencil / Hörnstädning** samt exponera befintlig **`crossPass` (`0° + 90°`)** i `Surface3dOperationEditor`.
6. **Exportera fräst Cut Sim-bit som `.step` (Exakt B-Rep CSG):** Lägg en on-demand **`STEP`**-knapp bredvid **`STL`** i Cut Sim med verklig B-Rep-subtraktion via `external-plugins/kernels/occt-brep` (`brep-csg-3d`).
7. **Kollisionsdetektering i CPU `voxel-sdf-3d`:** Lägg till stock-/hållarkollisionsdetektering som fallback för webbläsare utan WebGPU (idag görs stock-/hållarkoll bara i `webgpu-raymarch`).
8. **Extrudera 2D CAD-kontur till anpassat råämne (Custom Stock):** Utöver box/cylinder och `FIX`-fixturer, låt en ritad 2D-kontur extruderas till formskuret råämne i CAM & Cut Sim.
9. **WASM-cache & offline-stöd:** Håll `replicad_single.wasm` utanför basappens PWA-precache och cacha separat on-demand så basappens laddning förblir blixtsnabb men STEP fungerar helt offline i verkstaden.

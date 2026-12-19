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

## 3. Föreslagen 3-fasplan

### Fas 1 — STEP-import + 3D-visning med klickbara ytor
- **Import:** Dra in / öppna en `.step`/`.stp`-fil i CAD/CAM-vyn.
- **Per-Face tessellering:** OpenCASCADE genererar en 3D-mesh där varje triangel har ett `faceId`, plus en lätt metadata-tabell per yta:
  ```ts
  export interface StepFaceInfo {
    faceId: number;
    surfaceType: 'plane' | 'cylinder' | 'cone' | 'sphere' | 'torus' | 'freeform';
    normal?: Vec3;       // För plana ytor
    axis?: Vec3;         // För cylindrar/hål
    center?: Vec3;
    radius?: number;     // Exakt hålradie i mm
    minZ: number;
    maxZ: number;
  }
  ```
- **3D-vyn (`ToolpathRenderer`):** Visar STEP-modellen som referensmodell (och kan auto-sätta råämne `IgmStock` runt modellens bounding box + valfri bearbetningsmån). Klick på en yta i 3D-vyn markerar `faceId` och visar snabbinfo (t.ex. *"Plan yta, Z = -8.0 mm"* eller *"Cylindriskt hål Ø 10.0 mm, djup 15.0 mm"*).

---

### Fas 2 — 1-klicks 2.5D CAM från STEP-ytor
Gör 2.5D-programmering från 3D-modeller lika snabb som vår befintliga 2D-CAM:
- **Klick på plan fickbotten / toppyta:**
  - OCCT extraherar exakt ytterkontur och eventuella öar (med riktiga linjer & cirkelbågar, inte hackiga polygoner!).
  - Räknar automatiskt ut djupet från `stock.max.z` ner till ytans `Z`.
  - 1 klick → skapar en vanlig **Pocket**- eller **Contour**-operation i befintliga `CamOperationsPanel`.
- **Klick på cylindriskt hål (eller "Hitta alla lika hål"):**
  - Läser ut centrum `(X, Y)`, exakt diameter och djup (`maxZ → minZ`).
  - 1 klick → skapar en **Drill**-operation (eller cirkelinterpolerad Pocket om håldiametern är större än tillgänglig borr).
- **Modellorientering (Setup):** Enkel verkstadsdialog för att lägga en vald plan yta som **Topp (`Z = 0`)** och välja nollpunkt (hörn eller centrum), precis som när man spänner upp biten i skruvstycket.

---

### Fas 3 — 3D-ytfräsning (`3D Surface` CAM-operation) + STEP-export
För rundade, lutande, skålformade och skulpterade 3D-ytor som inte går att beskriva med 2.5D:

1. **Z-Level / Waterline Roughing (Grovfräsning):**
   - Skär 3D-modellen i horisontella Z-skikt (`stepDown`) och grovfräser ut materialet med planfräs (`flat`) och valbar `finishAllowance` (t.ex. `0.3 mm` kvar till finfräsning).
2. **3D Parallel / Raster Finishing (Drop-Cutter):**
   - Sveper parallella linjer i valbar vinkel (`0°`, `45°`, `90°` eller korsad `0° + 90°`) med valbar `stepOver` över valda `faceId`:s (eller hela modellen).
   - För varje punkt `(x, y)` längs banan beräknas exakt verktygsspets-Z med **Drop-Cutter** mot ytans trianglar för **kulfräs (`ball`)** eller **bullnose (`bullnose`)** — kan återanvända vår befintliga radiella verktygsprofil (`evaluateRadialProfileZ`).
   - Kan köras i befintlig Web Worker och vid behov accelereras med en **WebGPU Compute Shader** (samma mönster som våra WebGPU-simulatorer!).
   - Genererar vanliga 3D G1-segment (`X, Y, Z`) i IGM → fungerar direkt med alla befintliga postprocessorer (RS274, Heidenhain, ProtoTRAK) och kan verifieras direkt i **Cut Sim** (WebGPU Heightmap / Voxel SDF / Tri-Dexel)!
3. **STEP-export:**
   - Exportera både importerade STEP-modeller och 2D/2.5D-ritningar från CAD-editorn till `.step`.

---

## 4. Öppna designfrågor inför implementation

1. **WASM-cache & offline-stöd:** Hur stor blir den minimala `opencascade.js`-WASM-filen och bör den cachas separat (inte i PWA precache) så att appens grundladdning förblir blixtsnabb?
2. **Visuell samexistens i 3D-vyn:** Hur visar vi samtidigt **STEP-referensmodellen** (t.ex. grön/blå halvgenomskinlig måldetalj) och **Cut Sim-stocken** så man direkt ser kvarvarande material / avvikelser?
3. **Face-picking i båda renderarna:** Både `ThreeToolpathRenderer` (WebGL) och `NativeWebGpuRenderer` behöver stödja `pickFaceAt(x, y)` (t.ex. via BVH/ray-triangle-test på CPU eller ID-buffer på GPU) så att klick på STEP-ytor fungerar identiskt oavsett renderer.
4. **Rest-machining / 3D-gränser:** Ska 3D Surface-operationen kunna begränsas både av valda STEP-ytor (`faceIds`) *och* av en vanlig 2D-kontur i IGM (t.ex. en ritad begränsningsbox)?

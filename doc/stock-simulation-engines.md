# KMotionXCNC – 3D Stock Simulation Engines (Cut Sim)

Detta dokument sammanfattar samtliga **materialborttagningsmotorer (Stock Simulation / Cut Sim)** i KMotionXCNC — de **4 aktiva motorerna** (efter konsolidering till Direct GPU Raymarching som enda WebGPU-motor) samt **framtida algoritmer** och styrkor/svagheter.

---

## 1. Arkitekturöversikt

Alla stock-simulatorer följer kontraktet `StockSimEngine` i [`packages/viewer-3d/src/types.ts`](../packages/viewer-3d/src/types.ts):

- **Inbyggt vs externt:** `NativeWebGpuRenderer` ([`packages/viewer-3d/src/builtin/native-webgpu/`](../packages/viewer-3d/src/builtin/native-webgpu/)) och `heightmap-25d` ([`packages/viewer-3d/src/builtin/heightmap-25d/`](../packages/viewer-3d/src/builtin/heightmap-25d/)) är inbyggda bas-plugins. Three.js WebGL ([`external-plugins/renderers/three-webgl/`](../external-plugins/renderers/three-webgl/)) och övriga simulatorer är externa lazy-laddade ESM-plugins.
- **Mesh-spår (Web Worker, alla renderare):** [`stock-sim.worker.ts`](../packages/viewer-3d/src/stock-sim.worker.ts) laddar simulator-plugins dynamiskt via ESM (`import(engineEntryUrl)`), kör beräkningen utanför UI-tråden och returnerar `MeshGeometryData` (`positions`, `normals`, `indices`) med zero-copy `Transferable ArrayBuffer`. Fungerar med både **Native WebGPU** och **Three.js WebGL**.
- **GPU-direktspår (WebGPU-only, 0 trianglar, 0 CPU-readback):** Motorer som implementerar `simulateGpuVolume?(device, doc, options)` delar `GPUDevice` med `NativeWebGpuRenderer` och lämnar över en `texture_3d<f32>` (`r16float`) via `renderer.setSdfVolume(volume)` för direkt fragment-shader-raymarching (med automatisk fallback till `MeshGeometryData` i WebGL-läge).
- **Gemensamma verktygs- & skrubbfunktioner i samtliga motorer:**
  - **Roterade custom 3D-profiler (`R(z)` + `z(r)`):** Stöder T-spår, laxstjärtar (dovetails), lollipop och godtyckliga formfräsar via `normalizeToolMesh` (auto-axel, skaft-centrering för 1/3-skärs fräsar, `fluteLengthMm` för att ignorera verktygshållare). Används enbart för `tool.type === 'custom'`.
  - **Parametriska verktyg & axiell plunge:** Fullt stöd för `flat`, `ball`, `bullnose`, `vbit` och `drill` (t.ex. 118° borrspets) inklusive exakt axiellt plunge-svep och mjuk del-segments-skrubbning (`progress`).
  - **Livscykel:** `signal?: AbortSignal`, `onProgress?: (fraction) => void` och `dispose?()`.

---

## 2. Snabb jämförelsetabell

**T-spår och laxstjärt:** Ange huvudets största diameter, huvudhöjd och halsdiameter i verktygsbiblioteket. Laxstjärten smalnar av linjärt upp till halsen. Bara huvudet avverkar. Om skaftet sticker ut under hållaren, välj **Exposed shank above neck** och ange halslängd och skaftdiameter. Annars sträcker sig halsen till hållaren.

Välj **Center cutting** enligt verktygets datablad. Vid **No** eller **Unknown** varnar CAM för raka vertikala instick utan att stoppa genereringen. Varningen visas också för det aktuella steget i Cut Sim med fast XYZ. Ett tidigare snitt kan redan ha frigjort materialet. Detta är inte en uppmätt kollision. Se [delplan 4C](./step-export-plan.md#how-to-continue).

Välj **Auto** för att använda en volymmotor med `undercuts`. Höjdkarta och cylindrisk projektion kan inte bevara material ovanför snittet. Raymarch och Voxel kontrollerar hals, exponerat skaft och hållare mot kvarvarande material samt huvudet vid G0. Spola ända till slutet för att kontrollera sista retraktionen. Resultatet beror på upplösningen och hållarens förenklade omslutning. Utebliven träff garanterar inte frigång. STEP stöder raka horisontella och vertikala rörelser i fast XYZ, inte ramper, bågar eller roterande axlar.

| Motor / Algoritm | Status | Axlar & Undercuts | Max upplösning | Renderarkrav | GPU/CPU |
| :--- | :---: | :--- | :--- | :--- | :--- |
| **3D WebGPU Raymarch SDF** (`webgpu-raymarch-3d`) | ✅ Plugin *(Auto på WebGPU)* | 3/4/5-axel + undercuts | `512³` **Sparse 8×8×8 Brick-Grid**, **0 trianglar** | **Native WebGPU** (+ CPU-fallback) | WebGPU Compute + Fragment Shader |
| **2.5D Heightmap** (`heightmap-25d`) | ✅ Inbyggd *(Auto på WebGL)* | 3-axel | `512 × 512` | Alla (WebGL + WebGPU) | CPU |
| **4-Axis Cylindrical** (`cylindrical-4axis`) | ✅ Plugin *(Auto för 4-axel A)* | 4-axel (A-axel) | `360 × 256` | Alla (WebGL + WebGPU) | CPU |
| **3D Voxel SDF** (`voxel-sdf-3d`) | ✅ Plugin *(Auto 5-axel på WebGL)* | 3/4/5-axel + undercuts | `384³` (sparse) | Alla (WebGL + WebGPU) | CPU |
| **Sparse Brick-Grid / Octree SDF** | ⬜ Förslag | 3/4/5-axel + undercuts | `512³–1024³` | WebGPU-only (Raymarch) | WebGPU Compute |
| **Exakt B-Rep / CSG (Manifold / OCCT)** | ⬜ Förslag | Full 3D CAD-exakt | Analytisk (oändlig) | Alla (WebGL + WebGPU) | WASM (CPU) |

> **Avvecklade WebGPU-mesh-motorer:** Tidigare `webgpu-voxel-sdf`, `webgpu-heightmap` och `webgpu-tridexel` har rensats bort eftersom `webgpu-raymarch-3d` täcker full 3/4/5-axlig 3D-simulering + undercuts snabbare och snyggare (0 trianglar, 0 CPU-readback). Framtida **STL-export** byggs istället som en fristående exporter på `MeshGeometryData` som fungerar med samtliga motorer (inkl. on-demand mesh-extraktion från `webgpu-raymarch-3d`).

---

## 3. Aktiva motorer (4 st)

### 3.1. 3D WebGPU Direct Raymarching / Sparse Brick-Grid SDF (0 trianglar — Standard på WebGPU)

**Med vald kinematikmodell:** välj Native WebGPU och WebGPU Raymarch manuellt. Stäng av cylindrisk A-projektion. Auto med vald modell prioriterar fortfarande Voxel SDF. Heightmap och Cylindrical A använder inte modellernas `tool-pose`.

Raymarch använder samma modell och standardparametrar som verktygsmarkören, även vid STL-uttag. GPU:n har en fast axel per delsegment. Därför delas programmerad ABC-rotation upp i steg om högst en grad sammanlagt per delsegment innan axlarna medelvärdesbildas. Det är en approximation, inte en kontinuerlig kollisionsgaranti. Modellbyte nollställer återanvändningen av den skurna volymen.
- **Kod:** [`external-plugins/simulators/webgpu-raymarch/`](../external-plugins/simulators/webgpu-raymarch/src/webgpu-raymarch-sim.ts) + fragment-shader i [`packages/viewer-3d/src/builtin/native-webgpu/shaders.ts`](../packages/viewer-3d/src/builtin/native-webgpu/shaders.ts)
- **Presets:** `scrub: 128`, `fast: 224`, `high: 384`, `ultra: 512`
- **Hur den fungerar:** Använder ett **Sparse 8×8×8 Brick-Grid (NanoVDB-stil)** direkt på `NativeWebGpuRenderer`:s delade `GPUDevice` — en kompakt indirection-tabell (~1 MB vid `512³`) pekar enbart ut `8 × 8 × 8`-block där fräsbanor faktiskt skär, medan orört råämne utvärderas analytiskt i 1 minnesläsning (0 VRAM). Varje voxel lagrar både kvantiserat SDF-avstånd och 8-bitars `toolId`/kollisions-metadata i ett enda `i32` (`packed = q * 256 + voxelMeta`). Fragment-shadern läser direkt ur storage-buffertarna (noll texturkopiering, noll brick-skarvar, 0 byte CPU-readback, 0 trianglar) med kvintisk filtrering, 6-stegs bisektion, live-snittplan och `@builtin(frag_depth)`.
- **Styrkor:**
  - **0 trianglar, 0 ms mesh-bygge, 0 byte CPU-readback** → silkeslen 60 fps live-scrubbing.
  - **Perfekt släta hål, borrkäglor och 3D-radier** utan triangel-facettering.
  - **Knivskarpa analytiska ytterhörn** och **0 ms live-snittplan** med CAD-skraffering.
- **Svagheter:**
  - Kräver **Native WebGPU**-renderaren för direkt 3D-texturrendering (i WebGL-läge eller vid STL-export faller `simulate()` tillbaka på `voxel-sdf-3d`).
- **Bäst för:** All daglig 3/4/5-axlig simulering på datorer med WebGPU (väljs automatiskt av `Auto`).

---

### 3.2. 2.5D Heightmap (CPU — Inbyggd basmotor)
- **Kod:** [`packages/viewer-3d/src/builtin/heightmap-25d/stock-sim-heightmap.ts`](../packages/viewer-3d/src/builtin/heightmap-25d/stock-sim-heightmap.ts)
- **Presets:** `scrub: 96`, `fast: 160`, `high: 256`, `ultra: 512`
- **Hur den fungerar:** Ett 2D-rutnät lagrar högsta kvarvarande Z-värde för varje `(x, y)`-cell och sänker Z utifrån verktygets radiella profil.
- **Styrkor:** Alltid tillgänglig (inbyggd, noll externa beroenden), skarpa 90°-hörn, ~1 MB RAM.
- **Svagheter:** Endast 3-axlig 2.5D (inga undercuts eller 4/5-axlig tilt).
- **Bäst för:** Standard 2.5D/3-axlig fräsning på WebGL / maskiner utan WebGPU.

---

### 3.3. 4-Axis Cylindrical Heightmap (CPU)
- **Kod:** [`external-plugins/simulators/cylindrical-4axis/`](../external-plugins/simulators/cylindrical-4axis/src/index.ts)
- **Presets:** `scrub: 120`, `fast: 180`, `high: 256`, `ultra: 360`
- **Hur den fungerar:** Lagrar kvarvarande radie `r(θ, x)` på ett cylindriskt polärt rutnät runt A-axeln.
- **Styrkor:** Skräddarsydd för rundstav / 4-axlig rotationsfräsning (väljs automatiskt av `Auto` när 4-axel A är aktivt).
- **Svagheter:** Endast cylindriska råämnen runt A-axeln; körs på CPU.

---

### 3.4. 3D Voxel SDF (CPU — 4/5-axlig WebGL-fallback)
- **Kod:** [`external-plugins/simulators/voxel-sdf-3d/`](../external-plugins/simulators/voxel-sdf-3d/src/index.ts)
- **Presets:** `scrub: 64`, `fast: 128`, `high: 256`, `ultra: 384`
- **Hur den fungerar:** Sparse 3D Signed Distance Field + Sharp Dual Contouring på CPU med full 4/5-axlig kinematik och undercuts.
- **Styrkor:** Full 3D + undercuts helt utan WebGPU (även mesh-fallback för `webgpu-raymarch-3d`).
- **Svagheter:** Långsammare än GPU-raymarching vid höga upplösningar.

---

## 4. Framtida magiska funktioner & nästa steg

Nu när vi har en ren **0-triangels WebGPU Raymarching SDF**-pipeline öppnar sig flera verkstadsfunktioner som annars bara finns i dyra CAM-system (Fusion 360 / Mastercam / Vericut) — och som är förvånansvärt smidiga att bygga ovanpå samma 3D-volym:

### 4.1. ✅ Färgkodning per verktyg (`toolId`-volym) — *Implementerad*
- **Hur det fungerar:** Varje fräst voxel lagrar ett 1-baserat `toolSlot` (`1..254`) race-fritt i de lägsta 8 bitarna av den kvantiserade `i32` SDF-volymen (`packed = q * 256 + meta`), som packas till en parallell `r8uint` 3D-textur (`metaTexture`).
- **Effekt i verkstaden:** En 0 ms-knapp (**Tool Colors**) i Cut Sim-raden färgar varje yta efter vilket verktyg (`T1`, `T2`, `T3`…) som skar den, komplett med färgkodad verktygslegend.

### 4.2. ✅ G0-krasch- & skaft-/hållarkollisionsdetektion på GPU — *Implementerad*
- **Hur det fungerar:** Kronologiskt GPU-kollisionspass (`CHECK_COLLISIONS_WGSL`) som testar:
  - **G0-snabbmatningar** mot det exakta mellanstadiet av råämnet i det ögonblick de körs.
  - **Ogängat skaft/hållare** ovanför verktygets skärlängd (`fluteLen`) mot solid metall.
- **Effekt i verkstaden:** Kollisionsställen målas automatiskt knallröda (`meta = 255`) direkt på 3D-biten (oavsett om *Tool Colors* är på eller av), och en klickbar röd varningsbadge (**`⚠ N Collisions (G0 L42)`**) hoppar direkt till den felande G-kodraden. (Under live-scrubbing skippas readback så 60 fps behålls.)

### 4.3. ✅ Fristående STL-export & -import (simulator-oberoende) — *Implementerad*
- **Hur det fungerar:** Inbyggd, 0-beroendes binär/ASCII STL-kodare/avkodare ([`stl-codec.ts`](../packages/viewer-3d/src/stl-codec.ts)) + **STL**-knapp i Cut Sim-raden som fungerar med samtliga 4 motorer. För `webgpu-raymarch-3d` anropas `extractMesh()` (on-demand Surface Nets direkt ur vår Sparse 8×8×8 Brick-Grid) enbart i det ögonblick användaren klickar **STL**.
- **Effekt i verkstaden:** Exportera färdigfräst bit från Op 1 och ladda direkt som 3D-referens / Setup 2 (och `.stl`-laddning kräver inte längre Three.js-chunken).

### 4.4. CAD-vs-Fräst avvikelsekarta (Gouge / Rest-Material Heatmap)
- **Idé:** Jämför det frästa Sparse SDF-fältet mot en laddad referens-STL eller STEP-modell direkt i raymarch-shadern:
  - **Grönt** = inom tolerans (±0.05 mm)
  - **Blått** = restmaterial kvar (ej färdigfräst, t.ex. efter `3D Rough` före `3D Finish`)
  - **Rött** = överfräst / gouge (verktyget skar in i färdig detalj)
- **Komplexitet:** Medel (kräver SDF-konvertering av referensmeshen till ett referensfält / andra 3D-textur).

### 4.5. ✅ Sparse Brick-Grid SDF (NanoVDB-stil på GPU, `512³`) & TDR-säker chunkning — *Implementerad*
- **Hur det fungerar:** Indirection-grid (`u32`) + `8 × 8 × 8` brick pool (upp till `48 000` aktiva block = 93,75 MiB < 128 MiB WebGPU-gränsen). Orörda block kostar 0 VRAM och utvärderas analytiskt; aktiva block allokeras lock-free på GPU och trilinjär-/kvintisk-interpoleras sömlöst över blockgränser direkt i `RAYMARCH_SDF_WGSL`.
- **TDR-säker chunkad GPU-submit:** Stora verktygsbanor (tusentals 3D Surface-segment) delas upp i små GPU-chunks (`64–512` segment per `submit()` beroende på upplösning) med `onSubmittedWorkDone()` och 8-voxel empty-brick-skip, vilket eliminerar GPU-watchdog-krascher även på täta 3D-finfräsningsprogram.
- **Effekt i verkstaden:** Når **`512³`** effektiv 3D-upplösning (4,8× fler voxlar än tidigare `304³`, men med **lägre** VRAM-topp och snabbare scrubbing).

### 4.6. ✅ Exakt B-Rep / STEP-kärna (`occt-brep` WASM) — *Implementerad (Import/Export/Face-picking)*
- **Status:** `external-plugins/kernels/occt-brep` + `external-plugins/formats/step` hanterar redan förlustfri STEP-import/export, B-Rep-ytmetadata och 2D/3D-konturextraktion (se [`doc/step-and-3d-cam-concept.md`](./step-and-3d-cam-concept.md)).
- **Plan:** [STEP-export av CAD-modell och bearbetat material](./step-export-plan.md) skiljer konstruktionen från resultatet av verktygsbanorna. Jämförelse mellan soliderna är en separat möjlig verifieringsfunktion, inte en realtidssimulator.

### 4.7. Fixtur- & skruvstyckekollision (Fixture & Holder Crash Detection)
- **Idé:** Ladda en extra STEP/STL som fixtur, spännjärn eller skruvstycke i 3D-vyn och låt GPU-kollisionspasset flagga krockar mellan verktyg/skaft/hållare och fixturen — med samma klickbara röda kraschbadge som G0-/skaftkollisioner.
- **Effekt i verkstaden:** Fångar skruvstyckekrascher innan biten spänns upp på riktigt.

---

## 5. Rekommenderad roadmap

1. **Klart idag:**
   - 4 renodlade motorer utan överlapp — `webgpu-raymarch-3d` (Auto på WebGPU, 0 trianglar, **Sparse Brick-Grid upp till `512³`**, **TDR-säker chunkad GPU-submit**, live-snittplan, **färgkodning per verktyg**, **kronologisk GPU G0-/skaftkollisionsdetektion** och **on-demand STL-export** via Surface Nets), plus CPU-motorerna `heightmap-25d`, `cylindrical-4axis` och `voxel-sdf-3d` för WebGL / 4-axel.
   - Samtidig **STEP/STL-referensmodell** i 3D-vyn + **B-Rep face-picking**, **Auto-Stock**, **1-klicks 2.5D CAM** och **3D Surface CAM (`3D Rough` + `3D Finish`)**.
2. **Nästa stora verkstads-vinst:** **CAD-vs-Fräst avvikelsekarta (Gouge / Rest-material Heatmap)** — direkt jämförelse mellan fräst Sparse SDF och laddad STEP/STL-referensmodell.
3. **Nästa CAM-lyft:** **Redigerbara 3D Surface-parametrar** i CAM-inspektorn, **Modellorientering (Setup)**, **Rest-machining / 2D-gränskontur** och **Fixtur-/skruvstyckekollision** (se även [`doc/step-and-3d-cam-concept.md`](./step-and-3d-cam-concept.md)).

# KMotionXCNC – 3D Stock Simulation Engines (Cut Sim)

Detta dokument sammanfattar samtliga **materialborttagningsmotorer (Stock Simulation / Cut Sim)** i KMotionXCNC — både de **6 motorer som är implementerade idag** och de **4 framtida algoritmer** vi analyserat, inklusive för- och nackdelar, styrkor, svagheter, minneskrav och arkitekturpåverkan.

---

## 1. Arkitekturöversikt

Alla stock-simulatorer följer kontraktet `StockSimEngine` i [`packages/viewer-3d/src/types.ts`](../packages/viewer-3d/src/types.ts):

- **Körning i Web Worker:** [`stock-sim.worker.ts`](../packages/viewer-3d/src/stock-sim.worker.ts) laddar externa simulator-plugins dynamiskt via ESM (`import(engineEntryUrl)`), kör beräkningen utanför UI-tråden och skickar tillbaka `MeshGeometryData` (`positions`, `normals`, `indices`) med zero-copy `Transferable ArrayBuffer`.
- **Livscykel & responsivitet:** Kontraktet stöder avbrytning (`signal?: AbortSignal`), löpande förlopp (`onProgress?: (fraction) => void`) samt städning av GPU-resurser (`dispose?()`).
- **Frikoppling från renderare:** Eftersom nuvarande motorer returnerar ren `MeshGeometryData` fungerar **alla 6 implementerade simulatorer** sömlöst med både **Three.js WebGL** och **Native WebGPU** (inklusive WebGPU Compute-simulatorer i WebGL-läge).
- **Framtida WebGPU-only-spår:** Motorer som helt skippar CPU-readback (GPU-meshing och Direct Raymarching) kräver att simulatorn och renderaren delar samma `GPUDevice` / `GPUBuffer` / 3D-textur, vilket innebär att de enbart kan köras tillsammans med **Native WebGPU**-renderaren.

---

## 2. Snabb jämförelsetabell

| Motor / Algoritm | Status | Axlar & Undercuts | Max upplösning | Renderarkrav | GPU/CPU |
| :--- | :---: | :--- | :--- | :--- | :--- |
| **2.5D Heightmap** (`heightmap-25d`) | ✅ Inbyggd | 3-axel | `512 × 512` | Alla (WebGL + WebGPU) | CPU |
| **2.5D WebGPU Heightmap** (`webgpu-heightmap-25d`) | ✅ Plugin | 3-axel | `1024 × 1024` | Alla (WebGL + WebGPU) | WebGPU Compute (+ CPU fallback) |
| **4-Axis Cylindrical** (`cylindrical-4axis`) | ✅ Plugin | 4-axel (A-axel) | `360 × 256` | Alla (WebGL + WebGPU) | CPU |
| **3D Voxel SDF** (`voxel-sdf-3d`) | ✅ Plugin | 3/4/5-axel + undercuts | `160³` | Alla (WebGL + WebGPU) | CPU |
| **3D WebGPU Voxel SDF** (`webgpu-voxel-sdf-3d`) | ✅ Plugin | 3/4/5-axel + undercuts | `256³` (~64 MB) | Alla (WebGL + WebGPU) | WebGPU Compute (+ CPU fallback) |
| **3D WebGPU Tri-Dexel** (`webgpu-tridexel-3d`) | ✅ Plugin | 3/4/5-axel + undercuts | `384³` (~56 MB) | Alla (WebGL + WebGPU) | WebGPU Compute (+ CPU fallback) |
| **Sparse Brick-Grid / Octree SDF** | ⬜ Förslag | 3/4/5-axel + undercuts | `512³–1024³` | Alla (eller WebGPU-only) | WebGPU Compute |
| **GPU Dual Contouring / Marching Cubes** | ⬜ Förslag | 3/4/5-axel + undercuts | `256³–384³` @ 60 fps | **Endast WebGPU** | WebGPU Compute + Indirect Draw |
| **Direct GPU Raymarching (Sphere Tracing)** | ⬜ Förslag | 3/4/5-axel + undercuts | Pixel-exakt (0 trianglar) | **Endast WebGPU** | WebGPU Compute + Fragment Shader |
| **Exakt B-Rep / CSG (Manifold / OCCT)** | ⬜ Förslag | Full 3D CAD-exakt | Analytisk (oändlig) | Alla (WebGL + WebGPU) | WASM (CPU) |

---

## 3. Implementerade motorer (6 st)

### 3.1. 2.5D Heightmap (CPU — Inbyggd basmotor)
- **Kod:** [`packages/viewer-3d/src/stock-sim-heightmap.ts`](../packages/viewer-3d/src/stock-sim-heightmap.ts)
- **Presets:** `scrub: 96`, `fast: 160`, `high: 256`, `ultra: 512`
- **Hur den fungerar:** Ett 2D-rutnät lagrar högsta kvarvarande Z-värde för varje `(x, y)`-cell. Varje frässegment sänker Z-värdet utifrån verktygets exakta radiella profil (planfräs, kulfräs, V-bit, borr, bullnose eller uppladdad 3D-verktygsmesh).
- **Styrkor:**
  - Alltid tillgänglig (inbyggd fallback, noll externa beroenden, funkar i alla webbläsare).
  - Mycket skarpa 90°-hörn och vertikala fickväggar.
  - Låg minnesåtgång (`512 × 512 × 4 B ≈ 1 MB`).
- **Svagheter:**
  - Kan inte representera **undercuts** (T-spår, laxstjärtar), horisontella hål eller 4/5-axlig verktygstilt.
  - Blir märkbart långsammare på CPU vid `ultra` (`512 × 512`) och mycket långa 3D-reliefprogram.
- **Bäst för:** Standard 2.5D/3-axlig fräsning när WebGPU saknas.

---

### 3.2. 2.5D WebGPU Compute Heightmap
- **Kod:** [`external-plugins/simulators/webgpu-heightmap/`](../external-plugins/simulators/webgpu-heightmap/src/webgpu-heightmap-sim.ts)
- **Presets:** `scrub: 256`, `fast: 384`, `high: 640`, `ultra: 1024`
- **Hur den fungerar:** Kör samma 2.5D-höjdkarta parallellt i en WGSL Compute Shader med race-free `atomicMin` (via float-till-ordnad-int-kodning), vilket tillåter miljoner celluppdateringar på några millisekunder. Faller tillbaka på CPU-kärna om `navigator.gpu` saknas.
- **Styrkor:**
  - Extremt snabb och knivskarp — `1024 × 1024` (~1 miljon celler) ger nästan CAD-skarp gravyr, text och små fickor.
  - Minimal VRAM-förbrukning (~4 MB vid `1024²`).
- **Svagheter:**
  - Samma geometriska begränsning som CPU-heightmap: endast 3-axlig 2.5D (inga undercuts eller 4/5-axlig tilt).
  - Kräver CPU-readback (`mapAsync`) + triangelbygge på CPU efter GPU-passet.
- **Bäst för:** Standard 3-axlig fräsning, 3D-reliefer och detaljrik gravyr på datorer med WebGPU.

---

### 3.3. 4-Axis Cylindrical Heightmap (CPU)
- **Kod:** [`external-plugins/simulators/cylindrical-4axis/`](../external-plugins/simulators/cylindrical-4axis/src/index.ts)
- **Presets:** `scrub: 120`, `fast: 180`, `high: 256`, `ultra: 360`
- **Hur den fungerar:** Lagrar kvarvarande radie `r(θ, x)` på ett cylindriskt polärt rutnät runt A-axeln och sveper fräsbanor med rotationsvinkel.
- **Styrkor:**
  - Skräddarsydd för rundstav / 4-axlig indexerad och kontinuerlig rotationsfräsning.
  - Kompakt minne och jämn upplösning runt hela cylinderns omkrets.
- **Svagheter:**
  - Endast cylindriska råämnen runt A-axeln; klarar inte godtyckliga 5-axliga undercuts.
  - Körs på CPU.
- **Bäst för:** 4-axliga svarv-/fräsjobb i rundstav (t.ex. kamskivor, spiraler, axlar).

---

### 3.4. 3D Voxel SDF (CPU)
- **Kod:** [`external-plugins/simulators/voxel-sdf-3d/`](../external-plugins/simulators/voxel-sdf-3d/src/index.ts)
- **Presets:** `scrub: 48`, `fast: 72`, `high: 112`, `ultra: 160`
- **Hur den fungerar:** Representerar hela råämnet som ett 3D Signed Distance Field (SDF) i ett tätt voxel-grid och subtraherar svepta 3D-verktygsvolymer (med full 4/5-axlig verktygsvektor och kinematik).
- **Styrkor:**
  - Full 3D: stöder 4/5-axlig tilt, sidohål, T-spår och alla typer av undercuts.
  - Fungerar överallt (ingen GPU krävs).
- **Svagheter:**
  - CPU-begränsad: `160³` (~4 miljoner voxlar) tar märkbar tid (använder progressiv 2-stegs förfining i UI:t).
  - Lägre upplösning än GPU-motorerna ger mjukare/grövre kanter på små detaljer.
- **Bäst för:** 4/5-axliga program och undercuts på maskiner utan WebGPU.

---

### 3.5. 3D WebGPU Voxel SDF + Sharp Dual Contouring
- **Kod:** [`external-plugins/simulators/webgpu-voxel-sdf/`](../external-plugins/simulators/webgpu-voxel-sdf/src/webgpu-voxel-sim.ts)
- **Presets:** `scrub: 64`, `fast: 96`, `high: 160`, `ultra: 256`
- **Hur den fungerar:** Initierar och fräser ett tätt 3D SDF-grid direkt i två WGSL Compute Shaders (`cs_init` + `cs_carve` med race-free `atomicMax` på ordnade floats). Extraherar sedan ytan med **Sharp Dual Contouring** (8-iterations QEF-tangentplansprojektion) och 35° crease-aware normaler.
- **Styrkor:**
  - Full 3/4/5-axel + undercuts med mycket högre fart och upplösning (`256³`) än CPU-varianten.
  - QEF Dual Contouring + crease-normaler bevarar skarpa 90°-hörn och kanter istället för rundade Surface Nets-fillets.
  - Robust, vattentät yta även på komplexa lutande 5-axliga ytor.
- **Svagheter:**
  - Minnesåtgången växer kubiskt ($O(N^3)$): `256³ × 4 B = 64 MB` VRAM — att gå till `512³` kräver `512 MB` (över WebGPU:s standardgräns på 128 MB per storage buffer).
  - CPU-readback av 64 MB + Dual Contouring på CPU är flaskhalsen vid `ultra`.
- **Bäst för:** 4/5-axliga program, fasningar, rundade 3D-ytor och undercuts när man vill ha jämn, vattentät 3D-kvalitet.

---

### 3.6. 3D WebGPU Tri-Dexel (Ortogonala X/Y/Z-strålar)
- **Kod:** [`external-plugins/simulators/webgpu-tridexel/`](../external-plugins/simulators/webgpu-tridexel/src/webgpu-tridexel-sim.ts)
- **Presets:** `scrub: 96`, `fast: 160`, `high: 256`, `ultra: 384`
- **Hur den fungerar:** Istället för en tät 3D-kub lagras råämnet som tre ortogonala 2D-rutnät av 1D-intervall (dexel-spans, upp till `MAX_SPANS = 16` per stråle) längs X-, Y- och Z-axeln. En lock-free WGSL Compute Shader (en tråd per stråle, inga atomics!) skär bort verktygssegment exakt längs varje stråle (med halva-cell-offset och exakt 2D-kapselanalys för X/Y-strålar).
- **Styrkor:**
  - Minnesåtgången växer kvadratiskt ($O(N^2)$) istället för kubiskt — når **`384³`** effektiv upplösning i ~56 MB VRAM (och kan skalas ännu högre).
  - Lock-free på GPU (inga atomic-krockar) → mycket bra skalning på moderna GPU:er.
  - Exakta matematiska snitt längs axlarna ger rakare och skarpare kanter än täta voxlar.
  - Stöder full 3/4/5-axel och undercuts.
- **Svagheter:**
  - Har ett fast tak för antal segment per stråle (`MAX_SPANS = 16`, dvs. max ~15 separata hål/spår i rad längs samma stråle).
  - Mesh-rekonstruktion från tre ortogonala dexel-fält är mer känslig för kantfall än ett homogent SDF-fält.
  - Fortfarande CPU-readback + CPU-meshing i nuvarande version.
- **Bäst för:** Högupplöst 3D-simulering (`256³–384³`) med skarpa kanter, fickor, hål och undercuts.

---

## 4. Föreslagna framtida motorer (4 st)

### 4.1. Sparse Brick-Grid / Octree SDF (NanoVDB-stil på GPU)
- **Idé:** Dela in 3D-volymen i små block (t.ex. `8 × 8 × 8` voxlar = "bricks") som bara allokeras där råämnets yta eller verktygsbanor faktiskt passerar. Insidan av solid metall och tom luft tar nästan noll minne.
- **Styrkor:**
  - Kan nå **`512³` till `1024³`** effektiv 3D-upplösning inom WebGPU:s 128 MB buffergräns.
  - Samma fulla stöd för 3/4/5-axel och undercuts som tät Voxel SDF.
  - Kan fortsatt producera vanlig `MeshGeometryData` (kompatibel med WebGL) *eller* kombineras med GPU-meshing/raymarching.
- **Svagheter:**
  - Betydligt mer komplex WGSL-implementation (spatial hash-tabell, brick-allokering i två pass, hantering av grannblock vid gradient/normalberäkning).
  - Om man fortfarande gör CPU-readback och CPU-meshing kan triangelantalet bli mycket stort vid `512³+`.
- **När det är värt att bygga:** När man vill ha `512³+` full 3D-upplösning på stora detaljer med små gravyr-/borrdetaljer.

---

### 4.2. GPU Dual Contouring / Marching Cubes (`Indirect Draw`, WebGPU-only)
- **Idé:** Flytta även själva **triangelgenereringen** (Dual Contouring eller Marching Cubes) till en WGSL Compute Shader som skriver vertex-/index-buffertar direkt i VRAM och ritar dem med `drawIndexedIndirect()` i `NativeWebGpuRenderer`.
- **Styrkor:**
  - **Eliminerar CPU-readback helt** (`mapAsync` + CPU-loop står idag för lejonparten av tiden vid `256³`/`384³`).
  - Ger **5–10× snabbare** total simuleringstid — i praktiken **60 fps live-scrubbing** även på `High`/`Ultra`.
  - Återanvänder exakt samma PBR-triangelpipeline, skuggning, genomskinlighet och djupbuffert som `NativeWebGpuRenderer` redan har.
- **Svagheter:**
  - **WebGPU-only:** Fungerar inte med Three.js WebGL-renderaren (om man inte faller tillbaka på readback).
  - Kräver arkitekturändring: simulatorn och renderaren måste dela `GPUDevice` (t.ex. köra compute på renderarens device eller via `OffscreenCanvas`), istället för helt isolerad Worker-device.
- **När det är värt att bygga:** När man vill göra `webgpu-voxel-sdf` och `webgpu-tridexel` blixtsnabba vid live-scrubbing utan att byta renderingsteknik.

---

### 4.3. Direct GPU Raymarching / Sphere Tracing (WebGPU-only, 0 trianglar)
- **Idé:** Hoppa över mesh/trianglar helt! Compute-shadern skriver 3D SDF-volymen (eller Sparse Brick-Grid) till en `texture_3d<f32>` i VRAM, och en specialiserad fragment-shader i `NativeWebGpuRenderer` raymarchar varje skärmpixel direkt mot SDF-fältet (med `@builtin(frag_depth)` för korrekt djupklippning mot verktygsbanor och verktyg).
- **Styrkor:**
  - **0 trianglar, 0 ms mesh-byggtid, 0 byte CPU-readback:** Så fort compute-shadern är klar syns den färdigfrästa biten direkt på nästa bildruta.
  - **Perfekt släta hål, cylindrar och radier** utan triangel-facettering oavsett hur långt du zoomar in.
  - Öppnar enkelt för avancerade CNC-funktioner som annars är svåra med meshes:
    - **Live-snittplan (cross-section)** för att titta inuti djupa hål, kanaler och gängor.
    - **Färgkodning per verktyg/operation** (t.ex. grönt för T1 grovfräs, blått för T2 finfräs) via en extra 8-bitars `toolId`-volym.
    - **Kollisions-/gouge-markering** direkt per pixel.
- **Svagheter:**
  - **WebGPU-only** och kräver delad `GPUDevice` / 3D-textur mellan simulator och `NativeWebGpuRenderer`.
  - Per-pixel-kostnad vid stora 4K-fönster (kräver bounding-box-start och gärna brick-skipping för att hålla 60–120 fps även på svagare integrerade GPU:er).
  - Kan inte exporteras direkt som STL-mesh utan ett separat extraktionspass.
- **När det är värt att bygga:** För "nästa generations" CNC-visualisering med snittplan, verktygsfärger och noll lagg vid live-simulering.

---

### 4.4. Exakt B-Rep / CSG (Manifold / OpenCASCADE i WASM)
- **Idé:** Matematiskt exakta booleanska subtraktioner (solid block minus svepta analytiska verktygsvolymer) med en CAD-kärna kompilerad till WebAssembly (t.ex. `manifold-3d` eller `opencascade.js`).
- **Styrkor:**
  - **100% CAD-exakta** ytor, skarpa kanter och toleranser — inga voxel- eller rutnätsartefakter alls.
  - Resultatet kan exporteras direkt som exakt STL/STEP för mätning, avvikelseanalys (CAD-vs-fräst) eller vidare bearbetning.
- **Svagheter:**
  - Skalar dåligt på riktiga CNC-program med 10 000–100 000 korta G1-segment (varje segment eller batch blir en tung boolean-operation).
  - Stor WASM-laddning (2–15 MB) och helt olämplig för snabb live-scrubbing.
  - Numerisk känslighet vid tangent- och nästan-koplanära skärningar.
- **När det är värt att bygga:** Endast som en separat "Verifiera / Exportera CAD-solid"-funktion på slutet, inte som interaktiv realtidssimulator.

---

## 5. Rekommenderad väg framåt

1. **Idag (redan klart):** De 6 befintliga motorerna täcker i praktiken alla vanliga CNC-behov — `webgpu-heightmap-25d` (`1024²`) för knivskarp 2.5D/3-axel och `webgpu-tridexel-3d` (`384³`) / `webgpu-voxel-sdf-3d` (`256³`) för full 3D, 4/5-axel och undercuts.
2. **Nästa stora prestandalyft (WebGPU-only):** Om live-scrubbing i full 3D ska kännas ögonblicklig, introducera en valfri **delad `GPUDevice`-brygga** mellan `NativeWebGpuRenderer` och WebGPU-simulatorerna — då kan man bygga antingen:
   - **Direct GPU Raymarching** (för 0 ms mesh-tid + snittplan + färgkodning per verktyg), eller
   - **GPU Dual Contouring (`indirect draw`)** (för 5–10× snabbare triangel-rendering med befintlig PBR-pipeline).
3. **Nästa stora upplösningslyft:** **Sparse Brick-Grid SDF** om man behöver `512³–1024³` i full 3D.

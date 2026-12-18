# KMotionXCNC – 3D Stock Simulation Engines (Cut Sim)

Detta dokument sammanfattar samtliga **materialborttagningsmotorer (Stock Simulation / Cut Sim)** i KMotionXCNC — både de **7 motorer som är implementerade** och de **3 framtida algoritmer** vi analyserat, inklusive för- och nackdelar, styrkor, svagheter, minneskrav och arkitekturpåverkan.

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

| Motor / Algoritm | Status | Axlar & Undercuts | Max upplösning | Renderarkrav | GPU/CPU |
| :--- | :---: | :--- | :--- | :--- | :--- |
| **2.5D Heightmap** (`heightmap-25d`) | ✅ Inbyggd | 3-axel | `512 × 512` | Alla (WebGL + WebGPU) | CPU |
| **2.5D WebGPU Heightmap** (`webgpu-heightmap-25d`) | ✅ Plugin | 3-axel | `1024 × 1024` | Alla (WebGL + WebGPU) | WebGPU Compute (+ CPU fallback) |
| **4-Axis Cylindrical** (`cylindrical-4axis`) | ✅ Plugin | 4-axel (A-axel) | `360 × 256` | Alla (WebGL + WebGPU) | CPU |
| **3D Voxel SDF** (`voxel-sdf-3d`) | ✅ Plugin | 3/4/5-axel + undercuts | `160³` | Alla (WebGL + WebGPU) | CPU |
| **3D WebGPU Voxel SDF** (`webgpu-voxel-sdf-3d`) | ✅ Plugin | 3/4/5-axel + undercuts | `256³` (~64 MB) | Alla (WebGL + WebGPU) | WebGPU Compute (+ CPU fallback) |
| **3D WebGPU Tri-Dexel** (`webgpu-tridexel-3d`) | ✅ Plugin | 3/4/5-axel + undercuts | `384³` (~56 MB) | Alla (WebGL + WebGPU) | WebGPU Compute (+ CPU fallback) |
| **3D WebGPU Raymarch SDF** (`webgpu-raymarch-3d`) | ✅ Plugin | 3/4/5-axel + undercuts | `256³` `r16float` (~32 MB), **0 trianglar** | **Native WebGPU** (+ fallback) | WebGPU Compute + Fragment Shader |
| **Sparse Brick-Grid / Octree SDF** | ⬜ Förslag | 3/4/5-axel + undercuts | `512³–1024³` | Alla (eller WebGPU-only) | WebGPU Compute |
| **GPU Dual Contouring / Marching Cubes** | ⬜ Förslag | 3/4/5-axel + undercuts | `256³–384³` @ 60 fps | **Endast WebGPU** | WebGPU Compute + Indirect Draw |
| **Exakt B-Rep / CSG (Manifold / OCCT)** | ⬜ Förslag | Full 3D CAD-exakt | Analytisk (oändlig) | Alla (WebGL + WebGPU) | WASM (CPU) |

---

## 3. Implementerade motorer (7 st)

### 3.1. 2.5D Heightmap (CPU — Inbyggd basmotor)
- **Kod:** [`packages/viewer-3d/src/builtin/heightmap-25d/stock-sim-heightmap.ts`](../packages/viewer-3d/src/builtin/heightmap-25d/stock-sim-heightmap.ts)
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

### 3.7. 3D WebGPU Direct Raymarching / Sphere Tracing (0 trianglar)
- **Kod:** [`external-plugins/simulators/webgpu-raymarch/`](../external-plugins/simulators/webgpu-raymarch/src/webgpu-raymarch-sim.ts) + fragment-shader i [`packages/viewer-3d/src/builtin/native-webgpu/shaders.ts`](../packages/viewer-3d/src/builtin/native-webgpu/shaders.ts)
- **Presets:** `scrub: 96`, `fast: 128`, `high: 192`, `ultra: 256`
- **Hur den fungerar:** Kör `cs_init` + `cs_carve` (med fullt stöd för `R(z)`-undercuts, 118° borrplunge, 5-axliga lutningar och box/cylinder-stock) direkt på `NativeWebGpuRenderer`:s delade `GPUDevice`, packar SDF-fältet till `r16float` (`pack2x16float`) och kopierar på GPU till en `texture_3d<f32>` (0 byte CPU-readback, 0 trianglar). Fragment-shadern klipper strålen analytiskt mot råämnets exakta ytterväggar (knivskarpa 90°-hörn!), sphere-tracar frästa ytor med hårdvaru-trilinjär filtrering + 5-stegs bisektion och skriver `@builtin(frag_depth)`.
- **Styrkor:**
  - **0 trianglar, 0 ms mesh-bygge, 0 byte CPU-readback** → silkeslen 60 fps live-scrubbing.
  - **Perfekt släta hål, borrkäglor och 3D-radier** utan triangel-facettering.
  - **Knivskarpa analytiska ytterhörn** på råämnet + subtil visuell kontrast mellan råyta och fräst yta.
  - Halva VRAM-åtgången jämfört med `f32` (`256³` `r16float` = 32 MB).
- **Svagheter:**
  - Kräver **Native WebGPU**-renderaren för direkt 3D-texturrendering (i WebGL-läge faller motorn tillbaka på vanlig mesh-simulering).
  - Exporterar ingen direkt STL-mesh utan ett separat extraktionspass.
- **Bäst för:** Daglig interaktiv 3D-simulering och live-scrubbing med snyggast möjliga ytor.

---

## 4. Föreslagna framtida motorer (3 st)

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

### 4.3. Exakt B-Rep / CSG (Manifold / OpenCASCADE i WASM)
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

1. **Idag (klart):** 7 motorer täcker hela spannet — `webgpu-raymarch-3d` (0 trianglar, 60 fps live-scrubbing), `webgpu-tridexel-3d` (`384³`), `webgpu-voxel-sdf-3d` (`256³`), `webgpu-heightmap-25d` (`1024²`), samt CPU-motorerna för WebGL/icke-WebGPU.
2. **Nästa stora verkstadslyft på Raymarch-spåret:** Lägg till **live-snittplan (X/Y/Z cross-section)** för att se inuti T-spår och borrhål, samt en 8-bitars **`toolId`-volym** för färgkodning per verktyg (`T1`/`T2`/`T3`).
3. **Nästa stora upplösningslyft:** **Sparse Brick-Grid SDF** (`512³–1024³`) kopplad direkt till Raymarch-renderaren för stora detaljer med mikrodetaljer.

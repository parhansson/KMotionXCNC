# 4/5-axlig & 3D Voxel Cut Simulation

En 4/5-axlig Voxel Cut Simulation kompletterar 2.5D-höjdkartan med en riktig 3D-volymmodell av råämnet — så att verktyget kan skära från godtycklig vinkel, inte bara rakt uppifrån längs Z. Se även [cnc-and-3d-core.md](./cnc-and-3d-core.md), [architecture.md](../architecture.md) och [tech-stack.md](../tech-stack.md).

> **Status:** `heightmap-25d`, `cylindrical-4axis` och `voxel-sdf-3d` (gles 3D-SDF + Dual Contouring) samt `StockSimEngineRegistry` och `ToolpathRendererRegistry` är **implementerade** (se [Avsnitt 4](#4-vad-som-är-implementerat)). WebGPU compute, WASM-acceleration och verktygshållar-kollisionsdetektering är **ogjorda** (se [Avsnitt 5](#5-möjliga-nästa-steg)).

## 1. Bakgrund: Varför en 2.5D-höjdkarta inte räcker ensam

En 2.5D-höjdkarta (`stock-sim.ts`) lagrar ett enda Z-värde per `(x, y)`-ruta (som en spikmatta ovanifrån). Det är blixtsnabbt för 3-axlig fräsning, men kan per definition inte representera:

- **Underskärningar & överhäng** (t.ex. T-spår, laxstjärt, borrade sidohål).
- **4-axlig bearbetning (`A`-axel)**: fräsning runt en roterande cylinder eller indexerad 4-sidig fräsning (`A0 / A90 / A180 / A270`).
- **5-axlig bearbetning (`A/B/C`)**: när spindeln eller bordet lutar så verktygsaxeln inte längre pekar längs Z.

## 2. Designprincip: Hur 3D-voxel- och cylindermotorerna fungerar

Istället för en 2D-tabell `heights[x, y]` representeras råämnet som en 3D-volym:

### Gles 3D-SDF (Signed Distance Field) i block/chunks (vald implementation)
- Ämnet delas in i små 3D-kuber (`8×8×8` voxels per block). Bara block som faktiskt träffas av ytan/verktyget allokeras i minnet.
- Varje voxel lagrar avståndet till ytan (`< 0` = material kvar, `> 0` = bortfräst).
- För varje skärsegment räknas verktygets position och lutningsvektor `(i, j, k)` ut från `X, Y, Z, A, B, C` via maskinens kinematik, och alla voxels i verktygets svepvolym dras bort (`sdf = max(sdf, -toolDist)`).
- **Dual Contouring** (med QEF-tangentplansprojektion) skapar sedan en skarp 3D-triangelmesh (utan avrundade hörn eller "Minecraft-kuber") som skickas till Three.js.
- *Framtida bonus:* Eftersom även verktygshållaren/spindeln kan testas mot SDF-volymen ger modellen grunden för kollisionsdetektering (gouge / holder crash).

### Alternativ (ej valt): Tri-Dexel
Lagrar material-intervall `[z1..z2]` längs X, Y och Z samtidigt. Mindre minne än en tät 3D-voxelgrid, men mer komplext att bygga snygga ytor från än SDF + Dual Contouring.

### Lättviktsmotor för 4-axlig rundfräsning (`cylindrical-4axis`)
För 4-axlig rundfräsning runt `A`-axeln används en **cylindrisk 2.5D-höjdkarta** `radius[x, theta]` (en höjdkarta lindad runt cylindern). Den kostar nästan lika lite i CPU/minne som 2.5D-motorn men klarar kontinuerlig 4-axlig gravyr/fräsning.

## 3. Tekniska avvägningar

| Del | Krav | Hantering |
| :--- | :--- | :--- |
| **Maskinkinematik** | Veta hur `A/B/C` är byggda på maskinen (t.ex. roterande bord runt X, trunnion A+B eller lutande huvud B+C) + rotationscentrum. | Läses från `Kinematics.txt` via `KINEMATICS_MODELS` i `@kmxcnc/cnc-core` (se [cnc-and-3d-core.md](./cnc-and-3d-core.md)). |
| **Minne & CPU** | Tät `256³`-grid = 16,7M voxels (~64 MB); `512³` = 134M (~512 MB). | Gles `8×8×8`-chunklagring i Web Worker + 2-stegs progressiv förfining (framtida steg: WebGPU compute / WASM). |
| **Renderargränssnitt** | Kunna byta motor utan att koppla om 3D-vyn. | `StockSimEngineRegistry` levererar indicerad `Float32Array`/`Uint32Array`-mesh direkt till `ToolpathRenderer.setStock()`. |


---

## 4. Vad som är implementerat

### Pluggbar simuleringsarkitektur (`@kmxcnc/viewer-3d`)
- **`StockSimEngineRegistry`** (`packages/viewer-3d/src/stock-sim-registry.ts`): Pluggbart register för materialborttagningsmotorer med `Auto`-läge (`resolveAutoStockSimEngineId`) som väljer motor utifrån maskinkinematik och aktiva rotationsaxlar (och möjlighet att registrera egna motorer via `registerStockSimEngine`).
- **Befintlig 2.5D-motor kvar oförändrad (`heightmap-25d`)**: `packages/viewer-3d/src/stock-sim.ts` ligger kvar som snabb standardmotor för 3-axlig fräsning (`scrub: 160`, `fast: 200`, `high: 384`, `ultra: 512`).
- **4-axlig cylindrisk höjdkarta (`cylindrical-4axis`)**: `packages/viewer-3d/src/stock-sim-cylindrical.ts` implementerar `radius[x, theta]` runt X/A-axeln, linjerad med `tessellate.ts` (`scrub: 128`, `fast: 160`, `high: 256`, `ultra: 384`).
- **Gles 3D-SDF + skarp Dual Contouring (`voxel-sdf-3d`)**: `packages/viewer-3d/src/stock-sim-voxel.ts`:
  - Gles `8×8×8`-chunklagring med platta TypedArray-tabeller (`Float32Array` / `Int32Array`) utan JS `Map`-overhead.
  - Stöd för box- och cylinderråämnen (X/Y/Z), underskärningar, sidohål, 4-axlig A samt 5-axlig kinematik (`5AxisTableAC`, `Kinematics5AxisTableAB`, `5AxisTableBC`, `Kinematics5AxisTableAGimbalB`, `5AxisGimbalAB`, `5AxisGimbalCB`).
  - Dual Contouring QEF-tangentplansprojektion för skarpa 90°-kanter och hörn + trilinjära SDF-gradient-normaler.
  - Kompakt indicerad geometri (`Uint32Array`) med zero-copy `Transferable` från `stock-sim.worker.ts` direkt till `ThreeToolpathRenderer.setStock()`.
  - Kvalitetssteg upp till `384` i UI (`Scrub: 64`, `Fast: 128`, `High: 256`, `Ultra: 384`, API-max `512`).
- **2-stegs progressiv förfining i UI** (`apps/web/src/components/cnc/Viewer3DPanel.tsx`): Visar en snabb förhandsvisning (`80`) direkt och förfinar automatiskt till full upplösning i bakgrunden i Web Workern.

### Pluggbar 3D-renderare (WebGL / framtida WebGPU)
- **`ToolpathRendererRegistry`** (`packages/viewer-3d/src/renderer-registry.ts`): Abstraherar 3D-renderaren bakom `ToolpathRenderer` med `three-webgl` (aktiv) och `three-webgpu` (förberedd med `isWebGpuSupported()` och automatisk fallback till WebGL).
- **UI-väljare** i `Viewer3DPanel.tsx` för både simuleringsmotor (`Auto`, `2.5D`, `4-Axis Cyl`, `3D Voxel`) och renderar-backend (`WebGL` / `WebGPU (Planned)`), samt kinematik-koppling från `CncWorkspaceView.tsx`.
- **Verifiering**: Enhetstester i `packages/viewer-3d/src/stock-sim-engines.test.ts` (4-axlig gravyr, 3-axliga och 5-axliga underskärningar, skarpa 90°-hörn, indicerad geometri, motorregister och WebGPU→WebGL-fallback).

---

## 5. Möjliga nästa steg

1. **WebGPU Compute Shaders / SDF Raymarching** *(närmast bokstavlig 1-1)*:
   - Aktivera en riktig `three-webgpu`-provider i `ToolpathRendererRegistry`.
   - Flytta 3D-SDF-karvningen till WebGPU Compute Shaders för `512³–1024³` i realtid, eller rendera SDF-volymen direkt via raymarching utan triangelmesh.
2. **WASM (Rust/C++)-acceleration för CPU-läget**:
   - Port av `SparseSdfGrid` + Dual Contouring till WASM för 5–10× snabbare `512³`-simulering i webbläsare utan WebGPU.
3. **Kollisionsdetektering (Gouge & Holder Crash)**:
   - Testa skaft/verktygshållare/spindel och rapid-rörelser (`G0`) mot 3D-SDF-volymen och markera kollisioner direkt i 3D-vyn och G-kodseditorn.
4. **Spatial segment-acceleration för stora 3D-program**:
   - Gruppera/culla tiotusentals korta G1-segment (t.ex. 3D-relief/ballnose-ytor) per chunk-AABB för snabbare körning vid mycket stora filer.
5. **Anpassade 3D-verktygsprofiler i `voxel-sdf-3d`**:
   - Utnyttja `RadialToolProfile` (från laddade `.wrl`/`.stl`/`.obj`-verktyg) direkt i `evaluateToolSdf3D` så formfräsar/T-spårsfräsar skär exakt även i 3D-voxelmotorn.
6. **Plugin-SDK-stöd för externa simuleringsmotorer**:
   - Exponera `stockSimEngines` och `rendererProviders` i `@kmxcnc/plugin-sdk` om externa plugins ska kunna bidra med egna motorer.

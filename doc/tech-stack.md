# KMotionXCNC – Teknikstack & Webbimplementation

Detta dokument beskriver **hur den här webbimplementationen av KMotionXCNC** realiserar den plattformsoberoende arkitekturen i [architecture.md](./architecture.md) och funktionsspecifikationen i [features.md](./features.md) — inklusive **vilka alternativ som övervägts**, **varför vi valt respektive teknik**, samt **hur arkitekturdomänerna mappar till repots paket- och dokumentationsstruktur**.

---

## 1. Utgångspunkter för denna implementation

- **Kärnan i ren TypeScript**: Alla kärnpaket har noll UI-ramverksberoenden och körs i webbläsare, Web Workers och Node/Vitest.
- **Liten och snabb PWA**: Tunga bibliotek (3D-motor, PDF-parser, fonthantering, kod-editor) är tree-shakable, delas upp i deterministiska vendor-chunks och lazy-loadas först när användaren öppnar respektive funktion.
- **Responsiv realtids-UI**: Binär statusavkodning, IGM-tessellering, materialavverkningssimulering och PDF-parsning körs i Web Workers så att Feed Hold / E-Stop aldrig blockeras.
- **Utbytbara ytterkanter**: Alla större tredjepartsbibliotek sitter bakom egna gränssnitt (`KmxTransport`, `FileStorage`, `ToolpathRenderer`, `StockSimEngine`, `KmxPlugin`).

---

## 2. Teknikval, alternativ och motivering

### 2.1 Språk, monorepo, byggkedja och CI/CD

| Område | Valt i denna app | Vettiga alternativ | Varför vi valt detta |
| :--- | :--- | :--- | :--- |
| **Språk** | **TypeScript 7 (`strict` mode)** | — | Strikta datakontrakt för `IgmDocument`, `IgmProgram`, `CamOperation`, `MAIN_STATUS`, `MOTION_PARAMS` och `KmxPlugin` minskar risken för fel vid refaktorering. |
| **Monorepo** | **npm workspaces** (**Node 24**) | `pnpm workspaces`, Turborepo | Noll extra verktygskrav utöver standard Node/npm (enkelt för användare som bygger lokalt ihop med KMotionX). |
| **Bundler (Web)** | **Vite 8 (Rolldown)** | Rsbuild, esbuild | Förstklassigt stöd för ES-moduler, Web Workers (`new Worker(new URL(..., import.meta.url))`), relativ `base: './'` för host-oberoende PWA samt `rolldownOptions.output.codeSplitting` med 5 explicita vendor-chunks: **`vendor-three`**, **`vendor-react`**, **`vendor-dockview`**, **`vendor-codemirror`** och **`vendor-radix`**. |
| **Testning** | **Vitest 5** + **Python `unittest`** | Jest, Node test runner, Playwright (E2E) | Vitest delar Vite-konfiguration och är blixtsnabbt för enhetstester av alla TS-paket (inkl. `verifyDialectContract`). Python `unittest` testar installationsskriptet utan extra beroenden. |
| **Typkoll / CI** | **`tsc --noEmit`** + **GitHub Actions** (`.github/workflows/deploy-pages.yml`) | Biome, ESLint + Prettier | CI på **Node 24** kör `./build-web.sh test` (typecheck + Vitest + installer-tester) och `./build-web.sh prod`, och publicerar automatiskt PWA-demon till GitHub Pages vid push till `main`. |

### 2.2 UI-ramverk, layout och styling (`apps/web`)

| Område | Valt i denna app | Vettiga alternativ | Varför vi valt detta |
| :--- | :--- | :--- | :--- |
| **UI-ramverk** | **React 19** | Svelte 5, SolidJS | Starkast ekosystem för verktygs-/IDE-liknande gränssnitt (Dockview, Radix UI, CodeMirror 6) och lång livslängd. Granulära store-prenumerationer håller DRO-uppdateringar snabba. |
| **Panel-layout** | **Dockview 8 (`dockview-react`)** + **CSS Grid** | FlexLayout, GoldenLayout | Ramverksoberoende kärna med flikar, split-paneler, eget `DockviewTheme` och JSON-serialisering i `localStorage`. För pekskärmsprofilen (`touch-big-jog`) används rent CSS Grid för låsta, stora knappar. |
| **Styling & Teman** | **Tailwind CSS v4** + CSS-variabler | CSS Modules, Vanilla Extract | Snabbt att bygga verkstadsvänligt mörkt/ljust tema med hög kontrast utan tungt komponentramverk. |
| **UI-primitiver** | **Radix UI** | Headless UI, Ariakit | Tillgängliga, tangentbordsvänliga modaler (ersätter `alert`/`confirm`), dropdowns, switchar och tooltips utan påtvingad visuell design. |
| **Ikoner** | **Lucide** | Heroicons, Phosphor | Tree-shakable SVG-ikoner som bara inkluderar använda ikoner. |

### 2.3 Tillståndshantering, FSM, validering och matematik

| Område | Valt i denna app | Vettiga alternativ | Varför vi valt detta |
| :--- | :--- | :--- | :--- |
| **State Store** | **`zustand/vanilla`** | Egen `Store<T>`, Redux Toolkit, MobX | Ca 1 kB, noll React-beroende (fungerar i Node, Workers och valfritt UI-lager) och enkelt att prenumerera på enskilda slices. |
| **Vy-persistens & Lokal arbetsytelagring** | **Keep-alive vyer** + **IndexedDB** (`cam-workspace-storage.ts`) + `localStorage` | `localStorage` enbart, OPFS | Huvudvyerna lazy-mountas och hålls vid liv (`hidden`) vid flikbyte (med `isActive`-vakt för globala kortkommandon). Pågående CAD/CAM-projekt (`.igm.json` + UI-läge) autosparas asynkront i **IndexedDB** (utan `localStorage`:s ~5 MB-gräns), medan små preferenser (tema, profil, Dockview-layout, presets) ligger i `localStorage`. |
| **Tillståndsmaskin** | **Egen ren TS-FSM** | XState | För 8 operativa CNC-tillstånd och `activeClientControl` är en explicit övergångstabell + `canExecute()` enklare, snabbare och mer transparent än ett stort FSM-ramverk. |
| **Validering** | **Zod v4** | Valibot, TypeBox | Mogen runtime-validering och typsäkerhet för `machine.json`, `CoordinateSystemConfig` och `*.kmxjob.json`. |
| **Enhetskonvertering** | **`decimal.js-light`** | `big.js`, ren IEEE-754 | Används enbart vid I/O- och UI-gränsen (`mm ↔ in`) för att undvika flyttalsartefakter som `99.99999999999999`. |

### 2.4 3D-visualisering, Cut Simulation och Kod-editor

| Område | Valt i denna app | Vettiga alternativ | Varför vi valt detta |
| :--- | :--- | :--- | :--- |
| **3D-motor** | **Three.js (r187+)** | Babylon.js, ren WebGL2/WebGPU | Moget för CAD/verktygsbanor, färdiga tree-shakable loaders (`STL`, `3MF`, `VRML`/`.wrl` kompatibelt med `KMotionCNC`, `OBJ`), `BufferGeometry` och on-demand-rendering. Bakom `ToolpathRendererRegistry` så WebGL- och framtida WebGPU-adaptrar kan registreras och falla tillbaka automatiskt. |
| **Cut Simulation** | **Egna TS-motorer i Web Worker** (`2.5D`, `4-axis cyl`, `3D Voxel SDF`) | Boolean CSG-bibliotek, WASM (Rust/C++), WebGPU Compute | Undviker tung och instabil mesh-CSG; gles `8×8×8`-SDF med Dual Contouring ger skarpa 90°-hörn i ren TS utan byggkomplexitet. *WASM* och *WebGPU Compute* är planerade prestandasteg för `512³+` (se [core/voxel-cut-sim.md](./core/voxel-cut-sim.md)). |
| **STEP-import** | *(Ej infört)* | `occt-import-js` (OpenCASCADE WASM) | Kan lazy-loadas i Web Worker (0 kB i grundbundlen) vid behov. |
| **Kod-editor** | **CodeMirror 6** | Monaco Editor | Liten bundle, starkt touch-/surfplattestöd, virtuell rendering för 100 000+ rader och enkel API för egna lättvikts-highlighters (RS274, Klartext, ProtoTRAK MX3) + `@codemirror/lang-cpp`. |

### 2.5 CAD-import, Font-pipeline, CAM, Transport och PWA

| Område | Valt i denna app | Vettiga alternativ | Varför vi valt detta |
| :--- | :--- | :--- | :--- |
| **2D CAD-viewport** | **HTML5 Canvas 2D** + **`@kmxcnc/cad-editor`** | SVG DOM, Three.js ortografisk | Skarpare måttlinjer, noll DOM-overhead vid tusentals segment, exakt pixel-skalad Osnap (inkl. skärningar & tangenter) och helt frikopplad TS-kärna (`@kmxcnc/cad-editor`) för geometri, editering och Undo/Redo. |
| **2.5D Polygon-offset** | **`clipper2-ts`** | `clipper2-wasm`, `martinez-polygon-clipping` | Ren TypeScript med noll sub-beroenden/WASM-laddning och robust mikrometerprecision för 2.5D kontur-offset, ö-detektion och zig-zag-klippning i `@kmxcnc/cam-engine`. |
| **SVG-import** | **`svg-path-parser` + egen DOM-fri XML-parser** | Webbläsarens `DOMParser` | Helt DOM-fri så den fungerar i Web Workers och Node/Vitest; emitterar nativa `ArcSegment` för cirklar och cirkulära bågar. |
| **DXF-import** | **`dxf-parser`** (lazy) | `dxf` | Ren JS/TS, fungerar i Worker/Node; stöder `INSERT`-block, per-span splines och `$INSUNITS`-skalning. |
| **PDF-import & Font-pipeline** | **Extern plugin** (`external-plugins/formats/pdf-importer/`): **`pdfjs-dist` v6** + **`opentype.js` v2** | PDF → SVG-konvertering | Helt fristående extern plugin med egna `pdf.worker.js` och `standard_fonts/` lösta via `sdk.pluginBaseUrl` (cross-origin `Blob`-worker-fallback); `page.getOperatorList()` + `getOptionalContentConfig()` ger direkt vektorgeometri i `mm` med riktiga OCG-/Illustrator-lager. |
| **Transport & Workers** | Standard **`WebSocket` + `fetch`** + typade `postMessage`/`Transferable` | Comlink, Socket.IO | Noll externa runtime-beroenden; `Transferable` `ArrayBuffer`/`Float32Array` ger noll-kopieringsöverföring till 3D-vyn. |
| **PWA** | **`vite-plugin-pwa` v2 (Workbox)** | Handskriven Service Worker | Precache av statiskt appskal med strikt `registerType: 'prompt'`, `navigateFallbackDenylist` för alla maskin-API:er och noll Background Sync. |

#### PDF textvektorisering (`external-plugins/formats/pdf-importer/`)
Den externa PDF/AI-formatpluginen (`external-plugins/formats/pdf-importer/`) skeppar själv `pdfjs-dist`:s `standard_fonts`-filer, licenser och `pdf.worker.js` bredvid `pdf-importer.mjs` (kopieras av pluginens egen `vite.config.ts` och speglas till `apps/web/public/plugins/formats/pdf-importer/` av `build:plugins`). Huvudappen (`apps/web`) saknar helt beroende till `pdfjs-dist` och `opentype.js`.

- **Extraktion**: Importören behåller PDF.js fontdata (`fontExtraProperties: true`) och parsar glyfkonturer med **`opentype.js`**. PDF.js-konverterade fonter använder varje glyfs `fontChar`-mappning, medan externa `.ttf`/`.otf`-ersättningar använder Unicode. Befintliga PDF-advances och matriser styr exakt placering i `mm`.
- **Konfiguration**: Pluginen härleder `standardFontDataUrl` och `workerUrl` automatiskt från host-injicerade `sdk.pluginBaseUrl` (stödjer både lokal server, underkataloger på GitHub Pages och jsDelivr CDN med cross-origin `Blob`-worker-wrapper).
- **Upplösningsordning**: (1) PDF.js fontdata (inbäddad eller standardersättning) → (2) anroparens font-loader → (3) användarvald fallback-font → (4) inbyggd single-line stroke-font. Externa ersättningar och standardersättningar (fria substitut, ej garanterat identiska med originalkonturer) loggar varningar så operatören kan verifiera geometrin före fräsning. *(OS-fontupptäckt, Type3-fonter och vertikal skrift ingår inte.)*

---

## 3. Paketstruktur (Mappning: Arkitektur → Kodbas)

Så här mappar de konceptuella domänerna i [architecture.md](./architecture.md) till paketen, pluginsen och dokumentationen i detta monorepo:

```text
KMotionXCNC/
├── .github/
│   └── workflows/
│       └── deploy-pages.yml # CI/CD på Node 24: typecheck, Vitest, installer-test & GitHub Pages-deploy
├── packages/
│   ├── kmx-protocol/        # Transport & lagringskontrakt: status.worker.ts, WebSocketTransport, HttpFileStorage (apiVersion 2), MockTransport/Simulator
│   ├── cnc-core/            # CNC-kärna: CncController, FSM (fsm.ts), activeClientControl, CoordinateSystemConfig, zustand/vanilla store, 13 kinematikklasser, pre-flight inkl. fixturkollision
│   ├── igm/                 # Gemensam modell: IgmDocument (Line/Arc/Bezier/Spline/Point, ArcPlane, IgmGroupObject, IgmShapeObject, cornerFeature, polarHint), IgmProgram, .igm.json, SourceRef, IgmStock, IgmTool
│   ├── cad-editor/          # Ramverksoberoende 2D CAD-motor (deps: @kmxcnc/igm): Osnap (inkl. skärning/tangent), Trim/Extend, Fillet/Chamfer, Mirror, nästlade grupper, Undo/Redo
│   ├── cad-importers/       # DOM-fria CAD-importörer & exportörer: SVG, DXF (import + exportIgmToDxf), PDF (opkoder, OCG, opentype.js + pdf.worker.ts) ↔ IgmDocument
│   ├── cam-engine/          # Ren CAM-motor (deps: @kmxcnc/igm, clipper2-ts, zod):
│   │   └── src/
│   │       ├── cam-pipeline.ts      # 3-stegs headless pipeline (evaluateCamGeometry → generateCamCode → evaluateCamPreview)
│   │       ├── cam-compiler.ts      # compileCamOperations, resolveOperationSegments, verktygsupplösning
│   │       ├── cam-operations.ts    # Headless CRUD, målval, presets
│   │       ├── cam-to-program.ts    # Kompilering till IgmProgram IR (operation_marker, polar arcs, per-op overrides)
│   │       ├── contour-op.ts        # 2D-konturoperationer (Cut Side, offset vs. CRC, tabs, rough+finish)
│   │       ├── contour-lead.ts      # Lead-in/lead-out (above-part / cut-plane)
│   │       ├── pocket-2d.ts         # Clipper2 offset/zig-zag, öar, plunge/ramp/helix
│   │       ├── pocket-detect.ts     # Semantisk cykeldetektering (rect_pocket, circ_pocket, slot)
│   │       ├── drill-op.ts          # Borroperationer (PointSegment + cirklar, diameterfilter, simple/peck)
│   │       ├── radius-comp.ts       # Pluggbar RadiusCompStrategy (diagonal / emc-tangent) & gouge-kontroll
│   │       ├── nc-to-cam.ts         # NC-till-CAD/CAM-extraktion från IgmProgram
│   │       ├── optimizer.ts         # 9-punkts WCS, spegling, join, shortest-path, körtidsestimat
│   │       ├── tool-merge.ts        # 4-nivåers deterministisk verktygsupplösning
│   │       ├── mill-presets.ts      # Skärdata-presets
│   │       ├── program-evaluator.ts # Gemensam IgmProgram-evaluator & lowering
│   │       └── post-sdk.ts          # Delat PostProcessor-SDK (modal state, formatering, M-kod-timing)
│   ├── viewer-3d/           # Visualisering & Cut Sim: tessellate.worker.ts, ToolpathRendererRegistry (Three.js), ToolPreviewRenderer, StockSimEngineRegistry (2.5D/4-axlig/Voxel SDF)
│   └── plugin-sdk/          # Enhetlig lazy plugin-plattform: KmxPlugin/Manifest, PluginImporter/Exporter, flavourManifestSchema (*.flavour.json), KmxExternalPluginSdk, createIsolatedWorkerPlugin, defineDialectPlugin, compileBetweenDialects, PluginRegistry
├── dialects/
│   └── rs274/               # Nativ RS274-bas & flavours (@kmxcnc/dialect-rs274): 8-fils struktur + flavour.ts + src/flavours/{kmotion,grbl}.ts + rs274-motion-base.ts
├── plugins/
│   ├── kflop/               # KFLOP/Kogna-modul (@kmxcnc/plugin-kflop): MOTION_PARAMS, I/O-pinouts, ADC/DAC/PWM, trådar, C-programeditor
│   └── laser/               # Laser-modul (@kmxcnc/plugin-laser): PPI-kalkylator, materialpresets, LaserPostProcessor (per-lager overrides)
├── external-plugins/        # Självbärande externa ESM-plugins (byggs till apps/web/public/plugins/<kategori>/<namn>/ + index.json via build:plugins)
│   ├── dialects/            # Externa CNC-dialekter & postprocessorer: heidenhain/, prototrak/
│   ├── formats/             # Externa CAD-formatplugins (import/export): pdf-importer/ (pdf.worker.js + standard_fonts/)
│   └── generators/          # Externa parametriska generatorer: cipher-wheel/, cycloidal-drive/, jigsaw/, mitre-box/, pattern/, text-path/
├── apps/
│   └── web/                 # React 19 + Tailwind v4 + Dockview 8 + CodeMirror 6 PWA-skal (ExternalPluginsModal i TopBar)
├── scripts/                 # Bygg- & paketeringsskript (build-external-plugins.mjs, install-web.py + test_install_web.py)
└── doc/
    ├── architecture.md      # Språk- & plattformsoberoende systemarkitektur (SV)
    ├── tech-stack.md        # Detta dokument: webbstack & paketkarta (SV)
    ├── features.md          # Funktionsspecifikation: klart vs. planerat (EN)
    ├── core/                # Tekniska kärn- & specifikationsdokument (SV)
    │   ├── cad-core.md
    │   ├── cam-core.md
    │   ├── dialects-and-postprocessors.md
    │   ├── cnc-and-3d-core.md
    │   ├── voxel-cut-sim.md
    │   └── pwa-lan-deployment.md
    └── guides/              # Användarguider för appen (EN)
        ├── cad-guide.md
        ├── cam-guide.md
        └── cnc-and-machine-guide.md
```

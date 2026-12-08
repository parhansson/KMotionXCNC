# KMotionXCNC – Teknikstack & Webbimplementation

Detta dokument beskriver **hur den här webbimplementationen av KMotionXCNC** realiserar den plattformsoberoende arkitekturen i [architecture.md](./architecture.md) och funktionsspecifikationen i [features.md](./features.md) — inklusive **vilka alternativ som övervägts**, **varför vi valt respektive teknik**, samt **hur arkitekturdomänerna mappar till repots paketstruktur**.

---

## 1. Utgångspunkter för denna implementation

- **Kärnan i ren TypeScript**: Alla kärnpaket har noll UI-ramverksberoenden och körs i webbläsare, Web Workers och Node/Vitest.
- **Liten och snabb PWA**: Tunga bibliotek (3D-motor, PDF-parser, fonthantering, kod-editor) är tree-shakable och lazy-loadas först när användaren öppnar respektive funktion.
- **Responsiv realtids-UI**: Binär statusavkodning, IGM-tessellering, materialavverkningssimulering och PDF-parsning körs i Web Workers så att Feed Hold / E-Stop aldrig blockeras.
- **Utbytbara ytterkanter**: Alla större tredjepartsbibliotek sitter bakom egna gränssnitt (`KmxTransport`, `FileStorage`, `ToolpathRenderer`, `StockSimEngine`, `KmxPlugin`).

---

## 2. Teknikval, alternativ och motivering

### 2.1 Språk, monorepo och byggkedja

| Område | Valt i denna app | Vettiga alternativ | Varför vi valt detta |
| :--- | :--- | :--- | :--- |
| **Språk** | **TypeScript 7 (strict mode)** | — | Strikta datakontrakt för `IGM`, `IgmProgram`, `MAIN_STATUS`, `MOTION_PARAMS` och `KmxPlugin` minskar risken för fel vid refaktorering. |
| **Monorepo** | **npm workspaces** (Node 24) | `pnpm workspaces`, Turborepo | Noll extra verktygskrav utöver standard Node/npm (enkelt för användare som bygger lokalt ihop med KMotionX). `pnpm` ger striktare beroendeisolering och kan enkelt införas om repot växer kraftigt. |
| **Bundler (Web)** | **Vite 8 (Rolldown)** | Rsbuild, esbuild | Förstklassigt stöd för ES-moduler, Web Workers (`new Worker(new URL(..., import.meta.url))`), `rolldownOptions.output.codeSplitting` och relativ `base: './'` för host-oberoende PWA. |
| **Testning** | **Vitest 5** + **Python `unittest`** | Jest, Node test runner, Playwright (E2E) | Vitest delar Vite-konfiguration och är blixtsnabbt för enhetstester av alla TS-paket. Python `unittest` testar installationsskriptet utan extra beroenden. *Playwright* mot `MockTransport` är ett bra framtida komplement för E2E. |
| **Typkoll / Lint** | **`tsc --noEmit`** | Biome, ESLint + Prettier | Håller verktygskedjan minimal idag; **Biome** är förstahandsvalet om vi vill lägga till automatisk lint/formatering i CI. |

### 2.2 UI-ramverk, layout och styling (`apps/web`)

| Område | Valt i denna app | Vettiga alternativ | Varför vi valt detta |
| :--- | :--- | :--- | :--- |
| **UI-ramverk** | **React 19** | Svelte 5, SolidJS | Starkast ekosystem för verktygs-/IDE-liknande gränssnitt (Dockview, Radix UI, CodeMirror 6) och lång livslängd. Granulära store-prenumerationer håller DRO-uppdateringar snabba. *Svelte 5* eller *SolidJS* vore starka alternativ om minimal bundle-storlek vägde tyngre än ekosystemets bredd. |
| **Panel-layout** | **Dockview 8 (`dockview-react`)** + **CSS Grid** | FlexLayout, GoldenLayout | Ramverksoberoende kärna med flikar, split-paneler, eget `DockviewTheme` och JSON-serialisering i `localStorage`. För pekskärmsprofilen (`touch-big-jog`) används rent CSS Grid för låsta, stora knappar. |
| **Styling & Teman** | **Tailwind CSS v4** + CSS-variabler | CSS Modules, Vanilla Extract | Snabbt att bygga verkstadsvänligt mörkt/ljust tema med hög kontrast utan tungt komponentramverk. |
| **UI-primitiver** | **Radix UI** | Headless UI, Ariakit | Tillgängliga, tangentbordsvänliga modaler (ersätter `alert`/`confirm`), dropdowns och popovers helt utan påtvingad visuell design. |
| **Ikoner** | **Lucide** | Heroicons, Phosphor | Tree-shakable SVG-ikoner som bara inkluderar använda ikoner (ersätter tunga ikonfonter). |

### 2.3 Tillståndshantering, FSM, validering och matematik

| Område | Valt i denna app | Vettiga alternativ | Varför vi valt detta |
| :--- | :--- | :--- | :--- |
| **State Store** | **`zustand/vanilla`** | Egen `Store<T>`, Redux Toolkit, MobX | Ca 1 kB, noll React-beroende (fungerar i Node, Workers och valfritt UI-lager) och enkelt att prenumerera på enskilda slices. |
| **Vy-persistens & Lokal arbetsytelagring** | **Keep-alive vyer** + **IndexedDB** (`cam-workspace-storage.ts`) + `localStorage` | `localStorage` enbart, OPFS | Huvudvyerna lazy-mountas och hålls vid liv (`hidden`) vid flikbyte (med `isActive`-vakt för globala kortkommandon). Pågående CAD/CAM-projekt (`.igm.json` + UI-läge) autosparas asynkront i **IndexedDB** (klarar stora DXF/PDF/IGM-modeller utan `localStorage`:s ~5 MB-gräns eller blockering av UI-tråden), medan små preferenser (tema, profil, Dockview-layout, presets) ligger i `localStorage`. |
| **Tillståndsmaskin** | **Egen ren TS-FSM** | XState | För 8 operativa CNC-tillstånd är en explicit övergångstabell + `canExecute()` enklare, snabbare och mer transparent än ett stort FSM-ramverk. |
| **Validering** | **Zod v4** | Valibot, TypeBox | Mogen runtime-validering och typsäkerhet för `machine.json` och `*.kmxjob.json`. *Valibot* är ett lättare alternativ om bundle-storleken behöver krympas ytterligare. |
| **Enhetskonvertering** | **`decimal.js-light`** | `big.js`, ren IEEE-754 | Används enbart vid I/O- och UI-gränsen (`mm ↔ in`) för att undvika flyttalsartefakter som `99.99999999999999`. |

### 2.4 3D-visualisering, Cut Simulation och Kod-editor

| Område | Valt i denna app | Vettiga alternativ | Varför vi valt detta |
| :--- | :--- | :--- | :--- |
| **3D-motor** | **Three.js (r187+)** | Babylon.js, ren WebGL2/WebGPU | Moget för CAD/verktygsbanor, färdiga tree-shakable loaders (`STL`, `3MF`, `VRML`/`.wrl` kompatibelt med `KMotionCNC`, `OBJ`), `BufferGeometry` och on-demand-rendering. Bakom `ToolpathRendererRegistry` så en ren WebGPU- eller WebGL2-adapter kan läggas till senare. |
| **Cut Simulation** | **Egna TS-motorer i Web Worker** (`2.5D`, `4-axis cyl`, `3D Voxel SDF`) | Boolean CSG-bibliotek, WASM (Rust/C++), WebGPU Compute | Undviker tung och instabil mesh-CSG; gles `8×8×8`-SDF med Dual Contouring ger skarpa 90°-hörn i ren TS utan byggkomplexitet. *WASM* och *WebGPU Compute* är planerade prestandasteg för `512³+` (se [specs/voxel-cut-sim.md](./specs/voxel-cut-sim.md)). |
| **STEP-import** | *(Ej infört)* | `occt-import-js` (OpenCASCADE WASM) | Kan lazy-loadas i Web Worker (0 kB i grundbundlen) vid behov. |
| **Kod-editor** | **CodeMirror 6** | Monaco Editor | Liten bundle, starkt touch-/surfplattestöd, virtuell rendering för 100 000+ rader och enkel API för egna lättvikts-highlighters (RS274, Klartext, ProtoTRAK MX3) + `@codemirror/lang-cpp`. *Monaco* är för tung för en PWA och svagare på touch. |

### 2.5 CAD-import, CAM, Transport och PWA

| Område | Valt i denna app | Vettiga alternativ | Varför vi valt detta |
| :--- | :--- | :--- | :--- |
| **2D CAD-viewport** | **HTML5 Canvas 2D** + **`@kmxcnc/cad-editor`** | SVG DOM, Three.js ortografisk | Skarpare måttlinjer, noll DOM-overhead vid tusentals segment, exakt pixel-skalad Osnap och helt frikopplad TS-kärna (`@kmxcnc/cad-editor`) för geometri, snapping och Undo/Redo. |
| **2.5D Polygon-offset (Pocketing)** | **`clipper2-ts`** | `clipper2-wasm`, `martinez-polygon-clipping` | Ren TypeScript med noll sub-beroenden/WASM-laddning och robust mikrometerprecision för 2.5D kontur-offset, ö-detektion och zig-zag-klippning i `@kmxcnc/cam-engine`. |
| **SVG-import** | **`svg-path-parser` + egen DOM-fri XML-parser** | Webbläsarens `DOMParser` | Helt DOM-fri så den fungerar i Web Workers och Node/Vitest; emitterar nativa `ArcSegment` för cirklar och cirkulära bågar. |
| **DXF-import** | **`dxf-parser`** (lazy) | `dxf` | Ren JS/TS, fungerar i Worker/Node utan native-beroenden. |
| **PDF-import** | **`pdfjs-dist` v6** (`legacy`-bygge, direkt opkoder i worker, lazy) | PDF → SVG-konvertering | `page.getOperatorList()` + `getOptionalContentConfig()` ger direkt vektorgeometri i `mm` utan DOM/SVG-omväg, med riktiga PDF-/Illustrator-lager (OCG), fallback till färglager och valfritt textlager via lazy **`opentype.js` v2**. Använder `pdfjs-dist/legacy/build/` (endast ~19 kB extra gzippat, lazy-laddat) för att polyfilla ES2025-metoder (`Uint8Array.prototype.toHex`) i Node 24 och på äldre verkstadsplattor/webbläsare utan dubbel-bundling. |
| **Transport & Workers** | Standard **`WebSocket` + `fetch`** + typade `postMessage`/`Transferable` | Comlink, Socket.IO | Noll externa runtime-beroenden; `Transferable` `ArrayBuffer`/`Float32Array` ger noll-kopieringsöverföring till 3D-vyn. *Comlink* behövs inte för ett litet antal väldefinierade worker-meddelanden. |
| **PWA** | **`vite-plugin-pwa` v2 (Workbox)** | Handskriven Service Worker | Beprövad precache av statiskt appskal med strikt `registerType: 'prompt'`, `navigateFallbackDenylist` för alla maskin-API:er och noll Background Sync. |

---

## 3. Paketstruktur (Mappning: Arkitektur → Kodbas)

Så här mappar de konceptuella domänerna i [architecture.md](./architecture.md) till paketen i detta monorepo:

```text
KMotionXCNC/
├── packages/
│   ├── kmx-protocol/        # Transport & lagringskontrakt: status.worker.ts, WebSocketTransport, HttpFileStorage (apiVersion 2), MockTransport/Simulator
│   ├── cnc-core/            # CNC-kärna: CncController, FSM (fsm.ts), zustand/vanilla store, 13 kinematikklasser, enhetskonvertering
│   ├── igm/                 # Gemensam modell: IgmDocument, IgmProgram (program.ts), .igm.json projekt (project.ts), SourceRef, IgmStock, IgmTool, pre-flight
│   ├── cad-editor/          # Ramverksoberoende 2D CAD-motor (deps: @kmxcnc/igm): geometri, Osnap/grid, längd-/radieredigering, transformer, lager, Undo/Redo
│   ├── cad-importers/       # DOM-fria CAD-importörer: SVG (nativa bågar), DXF, PDF (opkoder + pdf.worker.ts) → IGM
│   ├── cam-engine/          # Ren CAM-motor (deps: @kmxcnc/igm, clipper2-ts, zod): Post-SDK, program-evaluator/lowering, 2D-radiekomp, Nivå 1 & 2 pocketing, mill-presets, optimizer, job-schema
│   ├── viewer-3d/           # Visualisering & Cut Sim: tessellate.worker.ts, ToolpathRendererRegistry (Three.js), StockSimEngineRegistry (2.5D/4-axlig/Voxel SDF)
│   └── plugin-sdk/          # Plugin-kontrakt: KmxPlugin, PluginDialect, PluginPostProcessor, PluginGenerator, PluginRegistry
├── plugins/
│   ├── rs274/               # Inbyggd måldialekt (@kmxcnc/plugin-rs274): parser, IgmProgram-emitter/compileProgramToRs274, RS274_KMOTIONX_CAPABILITIES, MillPostProcessor, CM6-syntax
│   ├── heidenhain/          # Heidenhain Klartext (@kmxcnc/plugin-heidenhain): AST, parser, evaluator, program-bridge (IgmProgram), postprocessor, CM6-syntax
│   ├── prototrak/           # ProtoTRAK MX3 (@kmxcnc/plugin-prototrak): AST, parser, evaluator, program-bridge (IgmProgram), postprocessor, CM6-syntax (preliminär ASCII .mx3/.cam)
│   ├── kflop/               # KFLOP/Kogna-modul (@kmxcnc/plugin-kflop): MOTION_PARAMS, I/O-pinouts, ADC/DAC/PWM, trådar, C-programeditor
│   ├── laser/               # Laser-modul (@kmxcnc/plugin-laser): PPI-kalkylator, materialpresets, LaserPostProcessor (per-lager overrides)
│   └── generators/          # Parametriska generatorer (@kmxcnc/plugin-generators): Mitre Box, Text Path, Jigsaw, Pattern, Cipher Wheel
├── apps/
│   └── web/                 # React 19 + Tailwind v4 + Dockview + CodeMirror 6 PWA-skal (inkl. inbäddad LaserPostAssistant)
├── scripts/                 # Lokal paketering & atomisk installation (install-web.py + test_install_web.py)
└── doc/
    ├── architecture.md      # Språk- & plattformsoberoende systemarkitektur
    ├── features.md          # Funktionsspecifikation (klart vs. planerat)
    ├── tech-stack.md        # Detta dokument (webbimplementationens stack & paketkarta)
    └── specs/               # Detaljspecifikationer för signifikanta delsystem
        ├── cad-cam.md
        ├── pocketing.md
        ├── igm-program.md
        ├── voxel-cut-sim.md
        └── pwa-lan-deployment.md
```

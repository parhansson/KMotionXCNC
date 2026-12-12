# Specifikation — Dialektkontrakt, Validering & Återanvändbar RS274-bas

Detta dokument beskriver den konkreta tekniska designen för hur CNC-dialektplugins (RS274, Heidenhain, ProtoTRAK samt framtida språk som GRBL, Fanuc, LinuxCNC och Siemens Sinumerik) kopplas mot `IgmProgram` / `IgmDocument` i **KMotionXCNC**.

För den ramverksoberoende, generella arkitekturen, se [architecture.md](../architecture.md).

---

## 1. Mål

1. **Hub-and-Spoke (`N + N`)**: Inget språkplugin ska behöva importera ett annat språkplugin (t.ex. ska `plugin-heidenhain` och `plugin-prototrak` inte importera `@kmxcnc/plugin-rs274`). Alla översättningar (`A → B`) går genom `IgmProgram`.
2. **Tydlig gräns mellan krav och fallback**: Det ska vara uppenbart vad ett nytt språk *måste* implementera (Tier 1) och vad kärnan löser automatiskt via `lowerIgmProgram` (Tier 2).
3. **Central in/ut-validering**: Ogiltig IGM (NaN, cirkeländpunktsfel, brutna subrutinanrop, ogiltiga radiekomp-övergångar) ska fångas på ett ställe med strukturerade `IgmDiagnostic`-objekt (kod, allvarlighetsgrad, källrad, meddelande).
4. **Komponerbar RS274-bas**: Kontrollerspecifika RS274-varianter (t.ex. GRBL, LinuxCNC, Fanuc, Haas, Mach3) ska kunna skapas genom att överstyra `PostCapabilities` och valfria emitter-hooks utan kodduplicering.
5. **Verifierbart kontrakt**: Alla språkplugins ska kunna verifieras med en delad kontraktstestsvit (`runDialectContractTests`).

---

## 2. Implementeringsnivåer för nya språkplugins

| Nivå | Obligatoriskt i pluginet | Vad Core ger gratis |
| :--- | :--- | :--- |
| **Tier 1a (Read-only dialekt)** | `id`, `name`, `extensions`, `capabilities`, `parseToProgram(source)` | `parseToIgm`, `compileBetweenDialects` (till RS274 m.fl.), 3D-preview, Cut-Sim, Preflight, NC → CAD+CAM-import |
| **Tier 1b (Läs + Skriv)** | `emitFromProgram(program, opts)` för platta rörelser (`rapid`, `linear`, `arc`, `tool_change`, `spindle`) | Automatisk fallback-utrullning av cykler, subrutiner, parametrar, villkor, polärt, transforms och `RND`/`CHF` |
| **Tier 2 (Native-stöd)** | Slå på flaggor i `capabilities` + hantera dem i `emitFromProgram` | Bevarad struktur i koden (t.ex. `CYCL DEF`, `M98`, `Q`-parametrar, `RND`/`CHF`) utan utrullning |
| **Tier 3 (Editor-UX)** | `editorLanguage`, `applyStockToSource` | Syntaxfärgning och nativ stock-header (`BLK FORM` etc.) |

---

## 3. Utökad `PostCapabilities` (`@kmxcnc/igm`)

Utöver kontrollflödes- och cykelflaggor beskriver `PostCapabilities` även geometriska och maskinnära begränsningar:

```ts
export interface ArcCapabilities {
  /** Supported arc planes (default: ['XY']). */
  planes: readonly ('XY' | 'ZX' | 'YZ')[];
  /** Whether 360° full circles (start === end) are valid in a single block. */
  fullCircle: boolean;
  /** Whether radius-format arcs (G2/G3 R / Heidenhain CR) are supported. */
  radiusFormat: boolean;
  /** Whether helical interpolation (Z change during XY arc) is supported. */
  helical: boolean;
  /** Max allowed |rStart - rEnd| in mm before controller alarms (e.g. 0.01 for TNC 155). */
  endpointToleranceMm: number;
}

export interface CornerCapabilities {
  /** Native corner rounding block (e.g. Heidenhain RND). */
  fillet: boolean;
  /** Native chamfer block (e.g. Heidenhain CHF). */
  chamfer: boolean;
}

export interface RadiusCompCapabilities {
  /** Supported cutter compensation sides (empty = no controller comp). */
  modes: readonly ('left' | 'right')[];
  /** True when controller alarms if tool radius >= inner arc radius (e.g. TNC 155). */
  requireToolSmallerThanInnerArc?: boolean;
}

export interface PostCapabilities {
  subroutines: boolean;
  namedSubroutines: boolean;
  params: boolean;
  zeroParamMapsTo?: number;
  conditionals: boolean;
  mixedAbsIncPerBlock: boolean;
  polar?: boolean;
  transforms?: boolean;
  incrementalArcs?: boolean;
  cycles: readonly IgmCycleKind[];
  // Extended physical/geometric contract fields (optional for backwards compatibility)
  arcs?: ArcCapabilities;
  nativeCorners?: CornerCapabilities;
  radiusComp?: RadiusCompCapabilities;
  maxAxes?: number;
  coolant?: readonly ('flood' | 'mist')[];
}
```

---

## 4. Strukturerad diagnostik & gränsvalidering (`@kmxcnc/igm`)

```ts
export type IgmDiagnosticCode =
  | 'INVALID_NUMBER'
  | 'CIRCLE_END_POS_INCORRECT'
  | 'ARC_MISSING_CENTER_OR_RADIUS'
  | 'UNKNOWN_SUBROUTINE'
  | 'COMP_ON_RAPID'
  | 'TOOL_RADIUS_TOO_LARGE'
  | 'UNSUPPORTED_PLANE'
  | 'UNSUPPORTED_HELICAL_ARC'
  | 'UNSUPPORTED_FEATURE_LOWERED';

export interface IgmDiagnostic {
  code: IgmDiagnosticCode;
  severity: 'error' | 'warning' | 'info';
  line?: number;
  message: string;
}
```

`validateIgmProgram(program, targetCapabilities?)`:
1. Kontrollerar alltid universella IR-invarianter:
   - Inga `NaN` / `Infinity` i taluttryck, verktyg eller stock.
   - Varje `arc` har antingen `center` (`offset`/`absolute`) eller `radius` (`radius`).
   - Varje statisk `arc` klarar `endpointToleranceMm` (default `0.01` mm om ej annat anges i `targetCapabilities.arcs`).
   - Varje `sub_call` refererar en definierad subrutin (eller giltig section-repeat).
   - `rapid` har aldrig aktiv `comp: 'left' | 'right'`.
2. När `targetCapabilities` anges kontrolleras dessutom måldialektens begränsningar (bågplan, helikal interpolering, stödda cykler) så anroparen får tydlig diagnostik *innan* eller *under* lowering.

---

## 5. Generell dialektkompilator & pluginfabrik (`@kmxcnc/plugin-sdk`)

### 5.1 `compileBetweenDialects`
Ersätter dialektspecifika `compileToRs274`-kedjor med en enda generell motor:

```ts
export function compileBetweenDialects(args: {
  source: string;
  fromDialect: string;
  toDialect: string;
  pluginRegistry: PluginRegistry;
  mode?: 'structured' | 'flattened';
  fractionalDigits?: number;
}): CompileBetweenDialectsResult;
```

Flöde:
1. `fromPlugin.parseToProgram(source)` → `IgmProgram`
2. `validateIgmProgram(program, toPlugin.capabilities)` → `diagnostics`
3. `lowerIgmProgram(program, mode === 'flattened' ? FLAT_ONLY_CAPABILITIES : toPlugin.capabilities)`
4. `toPlugin.emitFromProgram(lowered, { fractionalDigits })` → `{ code, lineMap, warnings, diagnostics }`

### 5.2 `defineDialectPlugin`
Fabriksfunktion som härleder `parseToIgm` (via `evaluateIgmProgram`) automatiskt från `parseToProgram` och kapslar in validering, så ett nytt språkplugin bara behöver skriva sin egen parser + `capabilities` (+ valfri emitter).

---

## 6. Komponerbar RS274-bas (`@kmxcnc/plugin-rs274`)

`createRs274Dialect(config)` låter nya G-kodsdialekter återanvända RS274-parsern och RS274-emittern:

```ts
export interface Rs274EmitterHooks {
  emitHeader?: (ctx: Rs274HookContext) => string[] | void;
  emitFooter?: (ctx: Rs274HookContext) => string[] | void;
  emitSubroutineStart?: (id: number | string) => string;
  emitSubroutineEnd?: (id: number | string) => string;
  emitSubroutineCall?: (target: number | string, repeat: number) => string;
  emitCycle?: (cycle: IgmCycleSpec, ctx: Rs274HookContext) => string[] | null;
}

export function createRs274Dialect(config: {
  id: string;
  name: string;
  badge?: string;
  nativeTarget?: boolean;
  extensions?: readonly string[];
  capabilities: PostCapabilities;
  hooks?: Rs274EmitterHooks;
}): PluginDialect;
```

- **Avaktivera funktioner** (t.ex. GRBL utan subrutiner, parametrar och borrcykler): ändra bara `capabilities` — `lowerIgmProgram` rullar automatiskt ut allt som inte stöds.
- **Lägga till eller ändra block** (t.ex. LinuxCNC `O100 sub`, Haas `G13`, Fanuc `G68`): skicka enbart in motsvarande hook.

---

## 7. Gemensam kontraktstestsvit (`@kmxcnc/plugin-sdk`)

`runDialectContractTests(dialect, samples)` körs i varje dialektplugins testfil och verifierar:
1. Giltig `capabilities`-deklaration.
2. `parseToProgram` → `validateIgmProgram` ger noll `INVALID_NUMBER` / `ARC_MISSING_CENTER_OR_RADIUS`.
3. `parseToIgm` lyckas och ger giltiga `bounds`.
4. Om `emitFromProgram` finns: rundtripp `IgmProgram → emit → parse → evaluate` bevarar bounding box och antal skärsegment.
5. `lowerIgmProgram(complexProgram, dialect.capabilities)` + `emitFromProgram` kraschar aldrig ens när `complexProgram` innehåller funktioner som dialekten har `false` för.

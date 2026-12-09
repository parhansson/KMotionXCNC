# IgmProgram — Strukturerad CNC-IR ovanpå platt IGM

## 1. Mål & Grundprincip

`IgmDocument` är en **platt, utvärderad 3D-geometrimodell** (`LineSegment | ArcSegment` i `mm`). Den förblir exakt sådan, eftersom `viewer-3d`, `stock-sim`, `preflight`, `bounds`, `radius-comp`, `optimizer` och 2D-CAD-import (`SVG`/`DXF`/`PDF`) bygger på att IGM är snabb, deterministisk och fri från kontrollflöde.

För att stödja **subrutiner, parametrar/uttryck, cykler och förlustfri kors-transpilering** (t.ex. `RS274 ↔ Heidenhain Klartext ↔ framtida dialekter`) finns ett strukturerat lager **ovanpå** `IgmDocument`: **`IgmProgram`**.

```mermaid
flowchart TD
    subgraph Dialects["Dialekt-parsers (Källa → IgmProgram)"]
        G["RS274 G-kod\n(O/M98/M99, #, G81-G89)"]
        H["Heidenhain Klartext\n(LBL/CALL LBL, Q/FN, CYCL DEF)"]
        F["Framtida dialekter\n(Sinumerik, Fanuc, ...)"]
    end

    subgraph IR["packages/igm (Tvånivå-IR)"]
        Prog["IgmProgram\n(Strukturerad IR: subrutiner, uttryck, cykler)"]
        Lower["Capability-baserad Lowering\n(Rullar bara ut det målet saknar)"]
        Eval["Gemensam Evaluator\n(IgmProgram → IgmDocument)"]
        Flat["IgmDocument\n(Platt 3D-geometri i mm + sourceRef/callStack)"]
    end

    subgraph Consumers["Konsumenter & Postprocessorer"]
        View["viewer-3d · stock-sim · preflight · radius-comp"]
        PostStruct["Strukturerade Postprocessorer\n(Mill RS274, Heidenhain .h, ...)"]
        PostFlat["Platta Postprocessorer\n(Laser PPI, enkel G-kod)"]
    end

    G --> Prog
    H --> Prog
    F --> Prog

    Prog --> Eval --> Flat
    Prog --> Lower --> PostStruct
    Flat --> View
    Flat --> PostFlat
```

---

## 2. Datamodell i `packages/igm/src/program.ts`

### 2.1 Uttryck (`IgmExpr`)
Gemensamt uttrycksträd som täcker både RS274 (`#1`, `[#1 + 10]`, `SIN[45]`) och Heidenhain (`Q1`, `FN 1: Q2 = Q1 + 10`, `FN 6: SIN`):

```ts
export type IgmUnaryOp = '+' | '-';
export type IgmBinaryOp = '+' | '-' | '*' | '/' | 'mod' | 'pow';
export type IgmMathFn = 'sin' | 'cos' | 'tan' | 'asin' | 'acos' | 'atan' | 'sqrt' | 'abs' | 'round' | 'floor' | 'ceil' | 'hypot';

export type IgmExpr =
  | { type: 'number'; value: number }
  | { type: 'param'; id: number | string }                  // #10 eller Q10 (namngivna i framtida dialekter)
  | { type: 'unary'; op: IgmUnaryOp; operand: IgmExpr }
  | { type: 'binary'; op: IgmBinaryOp; left: IgmExpr; right: IgmExpr }
  | { type: 'call'; fn: IgmMathFn; args: IgmExpr[] };

export interface IgmAxisExpr {
  value: IgmExpr;
  incremental?: boolean;                                    // per-axel abs/inc (täcker både G90/G91 och Heidenhain IX/IY/IZ)
}
```

### 2.2 Operationer (`IgmOp`)
En platt sekvens av strukturerade operationer för huvudprogram + namngivna/numrerade subrutiner:

```ts
export type IgmCompareOp = '==' | '!=' | '<' | '<=' | '>' | '>=';

export type IgmOp =
  // Rörelser
  | {
      type: 'rapid' | 'linear';
      axes: Partial<Record<AxisName, IgmAxisExpr>>;
      feed?: IgmExpr;
      comp?: RadiusCompMode;
      mCodes?: number[];
      sourceRef?: SourceRef;
    }
  | {
      type: 'arc';
      axes: Partial<Record<'x' | 'y' | 'z', IgmAxisExpr>>;
      /** Antingen centrum-offset (I/J/K), absolut centrum (CC) eller radie (R/CR). */
      centerMode: 'offset' | 'absolute' | 'radius';
      center?: Partial<Record<'x' | 'y' | 'z', IgmExpr>>;
      radius?: IgmExpr;
      clockwise: boolean;
      plane?: ArcPlane;
      feed?: IgmExpr;
      comp?: RadiusCompMode;
      mCodes?: number[];
      sourceRef?: SourceRef;
    }

  // Modalt tillstånd & maskin
  | { type: 'units'; unit: 'mm' | 'in'; sourceRef?: SourceRef }
  | { type: 'plane'; plane: ArcPlane; sourceRef?: SourceRef }
  | { type: 'distance_mode'; mode: 'absolute' | 'incremental'; sourceRef?: SourceRef }
  | { type: 'tool_change'; tool: number | string; spindleSpeed?: IgmExpr; feed?: IgmExpr; sourceRef?: SourceRef }
  | { type: 'spindle'; state: 'cw' | 'ccw' | 'off'; speed?: IgmExpr; sourceRef?: SourceRef }
  | { type: 'radius_comp'; mode: RadiusCompMode; toolOffset?: number; sourceRef?: SourceRef }
  | { type: 'm_code'; code: number; timing?: MCodeTiming; params?: Record<string, IgmExpr>; sourceRef?: SourceRef }
  | { type: 'comment'; text: string; sourceRef?: SourceRef }

  // Parametrar & kontrollflöde
  | { type: 'param_assign'; target: number | string; expr: IgmExpr; sourceRef?: SourceRef }
  | {
      type: 'sub_call';
      target: number | string;
      /** Antal exekveringar (1 = en gång, 5 = fem gånger; mappar M98 L5 och CALL LBL REP 4). */
      repeat?: IgmExpr;
      sourceRef?: SourceRef;
    }
  | { type: 'label'; id: number | string; sourceRef?: SourceRef }
  | {
      type: 'if_goto';
      left: IgmExpr;
      op: IgmCompareOp;
      right: IgmExpr;
      targetLabel: number | string;
      sourceRef?: SourceRef;
    }

  // Semantiska cykler (dialektoberoende)
  | {
      type: 'cycle';
      cycle: IgmCycleSpec;
      /** Valfritt positionering före cykelanrop (t.ex. G81 X10 Y20 Z-15 R2). */
      at?: Partial<Record<'x' | 'y' | 'z', IgmAxisExpr>>;
      sourceRef?: SourceRef;
    };
```

### 2.3 Semantiska cykler (`IgmCycleSpec`)
Neutrala cykler med kanoniska enheter (`mm`, `mm/min`, `s`):

- **Implementerat:** `drill` (`G81`/`G82` ↔ `CYCL DEF 200` utan peck), `peck_drill` (`G83`/`G73` ↔ `CYCL DEF 200` med `Q202`), `bolt_circle` (`CYCL DEF 220` ↔ `G100`), `rect_pocket` (`CYCL DEF 4/251` ↔ ProtoTRAK), `circ_pocket` (`CYCL DEF 5/252` ↔ ProtoTRAK).
- **Planerat:** gängning (`G84`/`CYCL DEF 207`), uppborrning (`G85–G89`).

### 2.4 Programcontainer (`IgmProgram`)
```ts
export interface IgmSubroutine {
  id: number | string;
  body: IgmOp[];
  sourceRef?: SourceRef;
}

export interface IgmProgram {
  version: 1;
  name?: string;
  units: 'mm' | 'in';
  sourceDialect?: string;                                   // 'rs274' | 'heidenhain' | ...
  stock?: IgmStock;
  tools?: IgmTool[];
  main: IgmOp[];
  subroutines: IgmSubroutine[];
  warnings?: string[];
  metadata?: Record<string, unknown>;
}
```

### 2.5 Modalt tillstånd & M-kodstiming (`packages/igm/src/modals.ts`)
För att undvika redundanta modala koder vid transpilering (t.ex. upprepad `G42`, `F`, `M3`, `M8`) och garantera korrekt exekveringsordning kring rörelseblock innehåller `@kmxcnc/igm`:

- **`STANDARD_MCODE_SPECS`**, **`getMCodeTiming(code, dialect?, customTimings?)`** och **`partitionMCodesByTiming(codes, dialect?, customTimings?)`**: klassificerar M-koder i `before` (`M3/M4/M6/M7/M8/M13/M14`), `during` (`M62–M67`, `M90–M92`, `M126/M128/M129`) och `after` (`M0/M1/M2/M5/M9/M30/M89/M99`), med stöd för dialekt-overrides och maskinspecifik `timing` i `machine.json`.
- **`IgmModalTracker`**: gemensam modal-spårare för `units`, `plane`, `distanceMode`, `motion`, `radiusComp`, `toolLengthComp`, `feed`, `spindle`, `spindleSpeed`, `coolant`, `tool`, `retractMode` samt modala M-koder (`shouldEmitMCode`), med `resetForSubroutine()` vid subrutin-gränser.

---

## 3. Kapabiliteter & Partiell Utrullning (*Lowering*)

Varje strukturerad dialekt/postprocessor deklarerar vad målformatet klarar nativt:

```ts
export interface PostCapabilities {
  subroutines: boolean;                                     // O/M98/M99 eller LBL/CALL LBL
  namedSubroutines: boolean;                                // true i Klartext, false i KMotionX RS274
  params: boolean;                                          // #1..5399 eller Q0..Q1999
  zeroParamMapsTo?: number;                                 // Q0 -> #4900 i RS274
  conditionals: boolean;                                    // IF/GOTO (true i Klartext, false i KMotionX RS274)
  mixedAbsIncPerBlock: boolean;                             // true i Klartext (L X+10 IY-5), false i RS274
  cycles: readonly IgmCycleKind[];                          // t.ex. ['drill', 'peck_drill']
}
```

Med `lowerIgmProgram(program, targetCapabilities)`:
- Konstruktioner som stöds → **bevaras strukturerat** (`O10` ↔ `LBL 10`, `#1` ↔ `Q1`, `G83` ↔ `CYCL DEF 200`).
- En enskild cykel som *inte* stöds av målet → **rullas bara den cykeln ut** på plats till `rapid`/`linear`-rörelser, medan subrutiner och övrigt program förblir intakta.
- Konstruktioner som kräver full utvärdering (t.ex. subrutiner till ett platt mål, `IF/GOTO` till KMotionX RS274) → **deterministisk utrullning** via `evaluateIgmProgram` med tydlig varning.

---

## 4. Tvåvägs-mappning (RS274 ↔ Heidenhain Klartext)

| Begrepp i `IgmProgram` | KMotionX RS274 (`.ngc`) | Heidenhain Klartext (`.h`) |
| :--- | :--- | :--- |
| `subroutine { id: 10 }` | `O10` … `M99` | `LBL 10` … `LBL 0` |
| `sub_call { target: 10, repeat: 5 }` | `M98 P10 L5` | `CALL LBL 10 REP 4` |
| `param_assign { target: 1, expr: #2 + 5 }` | `#1 = [#2 + 5]` | `FN 1: Q1 = Q2 + +5` |
| `cycle { kind: 'peck_drill', ... }` | `G83 Z-20 R2 Q5 F200` + `G80` | `CYCL DEF 200 DRILLING` + `L ... M99` / `CYCL CALL` |
| `tool_change { tool: 3, spindleSpeed: 6000 }` | `T3 M6` / `S6000 M3` | `TOOL CALL 3 Z S6000` |
| `radius_comp { mode: 'left' }` | `G41` | `RL` |

---

## 5. N-till-N-konvertering mellan alla dialektplugins

`PluginDialect` i `packages/plugin-sdk/src/types.ts` exponerar tre valfria fält på `IgmProgram`-nivå:

```ts
export interface PluginDialect {
  // ... befintliga fält (id, name, badge, extensions, modes, parseToIgm, compileToRs274, ...)
  capabilities?: PostCapabilities;
  parseToProgram?: (source: string) => IgmProgram;
  emitFromProgram?: (
    program: IgmProgram,
    options?: { fractionalDigits?: number },
  ) => { code: string; lineMap: Record<number, number>; warnings: string[] };
}
```

Den generiska motorn `convertProgramBetweenDialects` (`apps/web/src/lib/dialect-converter.ts`) hanterar konvertering mellan RS274 och *vilka* registrerade dialektplugins som helst (`Källa → IgmProgram → lowerIgmProgram → Måldialekt`), direkt via **`Convert`**-menyn i CNC-editorn (`GcodeEditorPanel`) och i `CadCamWorkspaceView`.

---

## 6. Implementeringsstatus & Roadmap

### Fas 1 — Klart ✅
1. **Kärnkontrakt, Evaluator & Lowering:**
   - `packages/igm/src/program.ts` (`IgmProgram`, `IgmOp`, `IgmExpr`, `IgmCycleSpec`, `PostCapabilities`, `documentToFlatProgram`)
   - `packages/cam-engine/src/program-evaluator.ts` (`evalIgmExpr`, `evaluateIgmProgram`, `lowerIgmProgram`)
2. **RS274 Dialect Plugin (`@kmxcnc/plugin-rs274`):**
   - `plugins/rs274/src/gcode-to-program.ts` (`parseGcodeToProgram`)
   - `plugins/rs274/src/rs274-emitter.ts` (`RS274_KMOTIONX_CAPABILITIES`, `emitRs274FromProgram`) + `plugins/rs274/src/mill-postprocessor.ts` (`MillPostProcessor.generateFromProgram`)
3. **Heidenhain Dialect Plugin (`@kmxcnc/plugin-heidenhain`):**
   - `plugins/heidenhain/src/program-bridge.ts` (`HEIDENHAIN_KLARTEXT_CAPABILITIES`, `heidenhainAstToProgram`, `emitHeidenhainFromProgram`)
   - Kopplat till `heidenhainDialect` i `plugins/heidenhain/src/plugin.ts`
4. **ProtoTRAK MX3 Dialect Plugin (`@kmxcnc/plugin-prototrak`, preliminär ASCII `.mx3`/`.cam`):**
   - `plugins/prototrak/src/program-bridge.ts` (`PROTOTRAK_MX3_CAPABILITIES`, `prototrakAstToProgram`, `emitPrototrakFromProgram`)
   - Kopplat till `prototrakDialect` i `plugins/prototrak/src/plugin.ts` (bevarar `drill`/`peck_drill` som `G100` och rullar automatiskt ut subrutiner/parametrar vid export till MX3)
5. **Generisk N-till-N-konvertering i webbappen:**
   - `apps/web/src/lib/dialect-converter.ts` (`listConvertTargets`, `convertProgramBetweenDialects`)
   - **`Convert`**-meny i `GcodeEditorPanel` / `CncWorkspaceView` samt strukturerad `.ngc → .h` i `CadCamWorkspaceView`

### Fas 2 & 3 — Klart ✅
6. **Generisk RS274-kompilering & borttagna dialekt-transpilers:**
   - `compileProgramToRs274` i `plugins/rs274/src/rs274-emitter.ts` ersätter både `plugins/prototrak/src/transpiler.ts` och `plugins/heidenhain/src/transpiler.ts` (båda filerna borttagna).
7. **Semantiska cykler i `IgmProgram`:**
   - `bolt_circle`, `rect_pocket` och `circ_pocket` i `packages/igm/src/program.ts`, `packages/cam-engine/src/program-evaluator.ts` (utvärdering + partiell in-place lowering), Heidenhain (`CYCL DEF 4/5/220/251/252`) och ProtoTRAK.
8. **Polära rörelser, villkorligt flöde & koordinattransformationer:**
   - `pole` (`CC`), `polar_linear` (`LP`), `polar_arc` (`CP`) med strukturerad `#4901–#4910`-emission till KMotionX RS274.
   - `label`, `if_goto` (`FN 9–12`), `sub_call.sectionRepeat` (bakåt-upprepning `CALL LBL n REP m`) och `transform` (`datum_shift` / `mirror` / `rotation` — `CYCL DEF 7/8/10`) med automatisk lowering när måldialekten saknar stöd.
9. **Central modal spårning & M-kodstiming:**
   - `packages/igm/src/modals.ts` (`IgmModalTracker`, `STANDARD_MCODE_SPECS`, `partitionMCodesByTiming`) inkopplat i både `plugins/rs274` och `plugins/heidenhain`, inklusive `arc.mCodes` och `m_code.timing`.

### Kvar till senare faser (Roadmap)
- **Fler cykler:** gängning (`G84` / `CYCL DEF 207`), uppborrning (`G85–G89`), `WHILE [...] DO/END`-loopar och skalning (`CYCL DEF 11` / `G51`).
- **Nya dialektplugins (t.ex. `@kmxcnc/plugin-fanuc`):** Fanuc Macro B (`O<n>`, `M98 P.. L..`, `G65 P.. A.. B..`, `#1–#33` lokala argument, `WHILE/DO/END`, `G81–G84`) kopplas direkt på samma `PluginDialect`-kontrakt utan ändringar i kärnan eller UI:t.

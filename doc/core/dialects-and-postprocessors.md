# Dialekter, `IgmProgram` IR & Postprocessorer

Detta dokument är den samlade tekniska referensen för den strukturerade CNC-mellanrepresentationen **`IgmProgram`**, validering och kapacitetssänkning (*lowering*), **Hub-and-Spoke**-arkitekturen mellan CNC-dialekter, den enhetliga **8-fils plugin-strukturen** samt hur nya dialekter och postprocessorer byggs och kontraktsverifieras i **KMotionXCNC**.

För den övergripande systemarkitekturen, se [architecture.md](../architecture.md). För CAM-kompileringen fram till `IgmProgram` (`cam-to-program.ts`) och pluggbar radiekompensering (`RadiusCompStrategy`), se [cam-core.md](./cam-core.md).

---

## 1. `IgmProgram` — Strukturerad High-Level IR

KMotionXCNC använder en **tvånivå-IR** i `@kmxcnc/igm`:

- **`IgmDocument`** (`packages/igm/src/types.ts`) är en **platt, utvärderad 3D-geometrimodell** i kanoniska millimeter (`mm`, grader för A/B/C). Den saknar kontrollflöde och parametrar, vilket håller 3D-rendering (`viewer-3d`), voxelsimulering (`stock-sim`), preflight, bounds-beräkning och radiekompensering snabba och deterministiska.
- **`IgmProgram`** (`packages/igm/src/program.ts`) är ett **strukturerat högnivålager** ovanpå `IgmDocument` som bevarar subrutiner, parametrar, matematiska uttryck, villkor, polära rörelser, koordinattransformationer och dialektoberoende semantiska cykler — för förlustfri kors-transpilering och strukturerad kodgenerering från CAM.

```mermaid
flowchart TD
    subgraph Sources["Källor (Dialekt-parsers & CAM)"]
        G["RS274 G-kod\n(O/M98/M99, #, G81-G89)"]
        H["Heidenhain Klartext\n(LBL/CALL LBL, Q/FN, CYCL DEF)"]
        P["ProtoTRAK MX3\n(G100-G107, TC0-TC2)"]
        CAM["CAM-kompilator\n(compiledDocumentToProgram)"]
    end

    subgraph IR["@kmxcnc/igm & @kmxcnc/cam-engine (Tvånivå-IR)"]
        Prog["IgmProgram\n(Strukturerad IR: IgmOp, IgmExpr, 10 cykler)"]
        Val["validateIgmProgram\n(IgmDiagnostic)"]
        Lower["lowerIgmProgram\n(Partiell vs. full sänkning)"]
        Eval["evaluateIgmProgram\n(IgmProgram -> IgmDocument)"]
        Flat["IgmDocument\n(Platt 8-axlig geometri i mm + SourceRef)"]
    end

    subgraph Targets["Konsumenter & Emitters"]
        View["viewer-3d · stock-sim · preflight · radius-comp"]
        EmitStruct["Strukturerade Emitters\n(RS274, GRBL, Heidenhain TNC 640/155/145, ProtoTRAK)"]
        PostProc["Process-postprocessorer\n(Laser PPI via createRs274MotionBase)"]
    end

    G --> Prog
    H --> Prog
    P --> Prog
    CAM --> Prog

    Prog --> Val
    Prog --> Eval --> Flat
    Prog --> Lower --> EmitStruct
    Flat --> View
    Flat --> PostProc
```

### 1.1 Programcontainer & Subrutiner

```ts
export interface IgmSubroutine {
  id: number | string;
  body: IgmOp[];
  sourceRef?: SourceRef;
  endSourceRef?: SourceRef;
}

export interface IgmProgram {
  version: 1;
  name?: string;
  units: 'mm' | 'in';
  sourceDialect?: string;   // t.ex. 'rs274' | 'heidenhain' | 'prototrak'
  stock?: IgmStock;
  tools?: IgmTool[];
  main: IgmOp[];
  subroutines: IgmSubroutine[];
  warnings?: string[];
  metadata?: Record<string, unknown>;
}
```

Hjälpfunktionen `documentToFlatProgram(doc, name?)` konverterar ett platt `IgmDocument` (synliga lager, linjäriserade Bézier-/Spline-segment, verktygsbyten och bågplan) till ett platt `IgmProgram` utan subrutiner, parametrar eller cykler.

### 1.2 Uttrycksträd (`IgmExpr` & `IgmAxisExpr`)

`IgmExpr` representerar gemensamma uttryck för både RS274 (`#1`, `[#1 + 10]`, `SIN[45]`) och Heidenhain Klartext (`Q1`, `FN 1: Q2 = Q1 + +10`, `FN 6: SIN`):

```ts
export type IgmUnaryOp = '+' | '-';
export type IgmBinaryOp = '+' | '-' | '*' | '/' | 'mod' | 'pow';
export type IgmMathFn =
  | 'sin' | 'cos' | 'tan'
  | 'asin' | 'acos' | 'atan'
  | 'sqrt' | 'abs' | 'round' | 'floor' | 'ceil' | 'hypot';

export type IgmExpr =
  | { type: 'number'; value: number }
  | { type: 'param'; id: number | string }
  | { type: 'unary'; op: IgmUnaryOp; operand: IgmExpr }
  | { type: 'binary'; op: IgmBinaryOp; left: IgmExpr; right: IgmExpr }
  | { type: 'call'; fn: IgmMathFn; args: IgmExpr[] };

export interface IgmAxisExpr {
  value: IgmExpr;
  /** True när axelordet är inkrementellt (t.ex. G91 eller Heidenhain IX/IY/IZ). */
  incremental?: boolean;
}
```

Alla trigonometriska funktioner i `IgmMathFn` arbetar i **grader**, i linje med både RS274NGC och Heidenhain TNC. `IgmAxisExpr.incremental` tillåter per-axel-val mellan absolut och inkrementellt i ett och samma block (t.ex. Klartext `L X+10 IY-5`).

### 1.3 Operationer (`IgmOp`)

Varje program och subrutin består av en sekvens av typade `IgmOp`-noder:

| Kategori | `IgmOp['type']` | Fält & syfte |
| :--- | :--- | :--- |
| **Kartesiska rörelser** | `rapid` \| `linear` | `axes: Partial<Record<AxisName, IgmAxisExpr>>`, `feed?`, `comp?`, `mCodes?`, `cornerFeature?: IgmCornerFeature` (`fillet` / `chamfer`), `sourceRef?` |
| **Bågar** | `arc` | `axes` (`x`/`y`/`z`), `centerMode: 'offset' \| 'absolute' \| 'radius'`, `center?`, `radius?`, `clockwise`, `plane?: ArcPlane`, `feed?`, `comp?`, `mCodes?`, `cornerFeature?`, `sourceRef?` |
| **Polära rörelser** | `pole` | Polpunkt (`CC`): `x?: IgmAxisExpr`, `y?: IgmAxisExpr` |
| | `polar_linear` | Polär linjär/snabbtransport (`LP`): `rapid?`, `radius?`, `angle?`, `z?`, `feed?`, `comp?`, `mCodes?` |
| | `polar_arc` | Polär båge (`CP PA` / `CP IPA`): `angle?`, `clockwise`, `z?`, `feed?`, `comp?`, `mCodes?` |
| **Transformationer** | `transform` | Diskriminerad på `kind`: `'datum_shift'` (`x/y/z/reset`), `'mirror'` (`axes: Array<'x' \| 'y'>`), `'rotation'` (`angleDeg`, `incremental?`), `'scale'` (`factor`, `x/y/z`) |
| **Modalt & maskin** | `units` | `unit: 'mm' \| 'in'` |
| | `plane` | `plane: 'XY' \| 'ZX' \| 'YZ'` |
| | `distance_mode` | `mode: 'absolute' \| 'incremental'` |
| | `tool_change` | `tool: number \| string`, `spindleSpeed?`, `feed?` |
| | `spindle` | `state: 'cw' \| 'ccw' \| 'off'`, `speed?` |
| | `radius_comp` | `mode: 'none' \| 'left' \| 'right'`, `toolOffset?` |
| | `tool_length_comp` | `active: boolean`, `offsetIndex?` (`G43 H<n>` / `G49`) |
| | `coolant` | `mode: 'flood' \| 'mist' \| 'off'` (`M8` / `M7` / `M9`) |
| | `dwell` | `seconds: IgmExpr` (`G4` / `CYCL DEF 9`) |
| | `work_offset` | `system: string` (`G54`–`G59.3`) |
| | `home` | `reference: 28 \| 30`, `axes?` (`G28` / `G30`) |
| | `m_code` | `code: number`, `timing?: MCodeTiming`, `params?: Record<string, IgmExpr>` |
| | `comment` | `text: string` |
| | `operation_marker` | CAM-operationsgräns: `operationId`, `name`, `kind?`, samt valfri per-operationsstyrning `arcFormat?: 'ijk' \| 'r'` |
| **Kontrollflöde** | `param_assign` | `target: number \| string`, `expr: IgmExpr` |
| | `sub_call` | `target`, `repeat?: IgmExpr` (totalt antal exekveringar: `M98 L5` = `CALL LBL REP 4` = `5`), `sectionRepeat?: boolean` (bakåt-upprepning mot in-line `label`) |
| | `label` | `id: number \| string` |
| | `if_goto` | `left`, `op: '==' \| '!=' \| '<' \| '<=' \| '>' \| '>='`, `right`, `targetLabel` |
| **Semantiska cykler** | `cycle` | `cycle: IgmCycleSpec`, `at?` (valfri positionering före anrop), `repeat?` (`G91 L<n>`), `incrementalZ?: boolean` (RS274 `G91`-cykel) |

### 1.4 Alla 10 semantiska cykler (`IgmCycleKind`)

`IgmCycleSpec` definierar 10 dialektoberoende cykler (där `drill` och `peck_drill` även bildar delmängden `IgmDrillCycleSpec` som bäddas in i mönstercykler):

| `IgmCycleKind` | Nyckelfält | Exempel på dialektmappning |
| :--- | :--- | :--- |
| `drill` | `surfaceZ`, `depth`, `retractZ`, `feed`, `dwellSec?`, `retractMode?` | RS274 `G81`/`G82`, Heidenhain `CYCL DEF 200`/`1`, ProtoTRAK `G100` |
| `peck_drill` | `surfaceZ`, `depth`, `retractZ`, `peckDepth`, `feed`, `chipBreakOnly?`, `retractMode?` | RS274 `G83`/`G73`, Heidenhain `CYCL DEF 200`/`1`, ProtoTRAK `G100` |
| `tap` | `surfaceZ`, `depth`, `retractZ`, `feed`, `pitch?`, `leftHand?`, `retractMode?` | RS274 `G84`, Heidenhain `CYCL DEF 207` |
| `bore` | `surfaceZ`, `depth`, `retractZ`, `feed`, `dwellSec?`, `retractFeed?`, `stopSpindleAtBottom?`, `retractMode?` | RS274 `G85`–`G89`, Heidenhain `CYCL DEF 202` |
| `slot` | `centerX`, `centerY`, `length`, `width`, `angleDeg?`, `surfaceZ`, `depth`, `retractZ`, `stepDown?`, `feed`, `plungeFeed?`, `clockwise?` | Heidenhain `CYCL DEF 253` / `CYCL DEF 3` |
| `hole_grid` | `startX`, `startY`, `spacingX`, `spacingY`, `countX`, `countY`, `angleDeg?`, `drill: IgmDrillCycleSpec` | Heidenhain `CYCL DEF 221`, ProtoTRAK hålmatris |
| `frame` | `shape: 'rect' \| 'circle'`, `centerX`, `centerY`, `lengthX?`, `widthY?`, `radius?`, `cornerRadius?`, `surfaceZ`, `depth`, `retractZ`, `stepDown?`, `clockwise?`, `comp?`, `feed`, `plungeFeed?` | ProtoTRAK `G105`/`G106`-ramar |
| `bolt_circle` | `centerX`, `centerY`, `radius`, `startAngleDeg`, `holeCount`, `angleStepDeg?`, `drill: IgmDrillCycleSpec` | Heidenhain `CYCL DEF 220`, ProtoTRAK bultcirkel |
| `rect_pocket` | `centerX`, `centerY`, `lengthX`, `widthY`, `surfaceZ`, `depth`, `retractZ`, `stepDown?`, `stepOver?`, `cornerRadius?`, `clockwise?`, `feed`, `plungeFeed?`, `toolDiameter?`, `finishAllowance?` | Heidenhain `CYCL DEF 251`/`4`, ProtoTRAK rektangelficka |
| `circ_pocket` | `centerX`, `centerY`, `radius`, `surfaceZ`, `depth`, `retractZ`, `stepDown?`, `stepOver?`, `clockwise?`, `feed`, `plungeFeed?`, `toolDiameter?`, `finishAllowance?` | Heidenhain `CYCL DEF 252`/`5`, ProtoTRAK cirkelficka |

### 1.5 8-axlig `Vec8`, `SourceRef` & `lineMap`

- **8-axlig `Vec8`** (`packages/igm/src/types.ts`): Alla kanoniska koordinater använder `AxisName = 'x' | 'y' | 'z' | 'a' | 'b' | 'c' | 'u' | 'v'`. Linjära axlar (`x`, `y`, `z`, `u`, `v`) lagras i **mm** och roterande axlar (`a`, `b`, `c`) i **grader**. Endast `x`, `y`, `z` är obligatoriska på `Vec8`; `a`–`v` är valfria.
- **`SourceRef`**: Varje `IgmOp` och `IgmSegment` kan bära en formatneutral, självbeskrivande källreferens `{ source: string, key: string, label?: string, line?: number, callStack?: number[] }` (med hjälpfunktionerna `createLineSourceRef`, `sourceRefEquals` och `formatSourceRefLabel`). Varje dialektplugin och importör sätter själv `source`, `key` och visningstext `label` vid skapandet, så kärnan, 3D-vyn och GUI:t aldrig behöver känna till specifika filformat eller dialektnamn. Äldre `.igm.json`-filer med `kind`-baserad `SourceRef` normaliseras automatiskt vid inläsning.
- **`lineMap`** (`Record<number, number>`): Samtliga emitters och `PostWriter` bygger en 1-baserad mappning `utrad → källrad` (hämtad via `getSourceLine(sourceRef)`). I CNC-editorn används `lineMap` för att synkronisera aktiv exekveringsrad från KMotionX RS274 tillbaka till användarens ursprungliga Klartext-/ProtoTRAK-rad och 3D-segmentmarkering.

### 1.6 Central modal spårning & M-kodstiming (`packages/igm/src/modals.ts`)

För att undvika redundanta modala ord vid emission (t.ex. upprepad `G42`, `F`, `M3`, `M8`) och garantera korrekt exekveringsordning kring rörelseblock tillhandahåller `@kmxcnc/igm`:

- **`STANDARD_MCODE_SPECS`**, **`getMCodeTiming(code, dialect?, customTimings?)`** och **`partitionMCodesByTiming(...)`**: klassificerar M-koder i `before` (`M3/M4/M6/M7/M8/M13/M14`), `during` (`M62–M67`, `M90–M92`, `M126/M128/M129`) och `after` (`M0/M1/M2/M5/M9/M30/M89/M99`), med stöd för dialekt-overrides och maskinspecifik timing.
- **`IgmModalTracker`**: spårar `units`, `plane`, `distanceMode`, `motion`, `radiusComp`, `toolLengthComp`, `feed`, `spindle`, `spindleSpeed`, `coolant`, `tool`, `retractMode` samt modala M-koder (`shouldEmitMCode`), och erbjuder `resetForSubroutine()` vid subrutin-gränser.

---

## 2. Validering, Evaluering & Kapacitetssänkning

### 2.1 Gränsvalidering (`validateIgmProgram` & `IgmDiagnostic`)

`validateIgmProgram(program, targetCapabilities?)` i `packages/igm/src/program.ts` kontrollerar både universella IR-invarianter och måldialektens begränsningar innan sänkning eller emission, och returnerar `{ ok, diagnostics, errors, warnings }`:

| `IgmDiagnosticCode` | Allvarlighetsgrad | Vad som kontrolleras |
| :--- | :--- | :--- |
| `INVALID_NUMBER` | `error` | `NaN` / `Infinity` i `IgmExpr`, verktygsdiameter (`< 0`) eller axel-/matningsvärden |
| `ARC_MISSING_CENTER_OR_RADIUS` | `error` | `arc` med `centerMode: 'radius'` utan giltig `radius`, eller `offset`/`absolute` utan centrumkoordinater |
| `CIRCLE_END_POS_INCORRECT` | `error` | Statisk XY-båge där `\|rStart - rEnd\|` överskrider `targetCapabilities.arcs.endpointToleranceMm` (default `0.01` mm) |
| `UNKNOWN_SUBROUTINE` | `error` | `sub_call` (ej `sectionRepeat`) som refererar ett odefinierat subrutin-ID |
| `COMP_ON_RAPID` | `warning` | `rapid` med aktiv `comp: 'left' \| 'right'` |
| `TOOL_RADIUS_TOO_LARGE` | `error`/`warning` | Verktygsradie för stor mot innerbåge (kontrollerspecifik radiekomp-diagnostik) |
| `UNSUPPORTED_PLANE` | `warning` | Bågplan som saknas i `targetCapabilities.arcs.planes` |
| `UNSUPPORTED_HELICAL_ARC` | `warning` | XY-båge med Z-förändring när `targetCapabilities.arcs.helical === false` |
| `UNSUPPORTED_FEATURE_LOWERED` | `info` | Informerar om att `sub_call`, `cycle`, `polar_*` eller `transform` kommer sänkas för måldialekten |

### 2.2 Evaluering (`evalIgmExpr` & `evaluateIgmProgram`)

`packages/cam-engine/src/program-evaluator.ts` tillhandahåller den gemensamma interpreteraren som omvandlar ett godtyckligt `IgmProgram` till ett platt `IgmDocument`:

- **`evalIgmExpr(expr, params)`**: evaluerar uttrycksträd mot aktuell parameterkarta (divisionsskydd vid `|r| <= 1e-12`, trigonometri i grader).
- **`evaluateIgmProgram(program, options?)`**: exekverar `main`, subrutinanrop, bakåt-upprepningar (`sectionRepeat`), `if_goto`-hopp, polära rörelser (`pole`/`polar_linear`/`polar_arc`), koordinattransformationer (`datum_shift`, `mirror`, `rotation`, `scale`) och alla 10 cykler till platta 8-axliga `LineSegment`/`ArcSegment` i millimeter.
- **Skyddsgränser (`EvaluateProgramOptions`)**:
  - `layerId` (default `'program'`)
  - `maxIterations` (default `20_000`) — skydd mot oändliga loopar
  - `maxCallDepth` (default `32`) — skydd mot oändlig subrutinrekursion
  - `initialParams` — valfria startvärden för parametrar
  - `toolDiameter` (default `6` mm) — reservdiameter vid fickcykler som saknar `toolDiameter`/`stepOver`

### 2.3 Kapacitetssänkning (`lowerIgmProgram`)

`lowerIgmProgram(program, caps, options?)` i `packages/cam-engine/src/program-evaluator.ts` anpassar ett `IgmProgram` till måldialektens `PostCapabilities` och returnerar `{ program, warnings, lowered, fullyFlattened }`. Sänkningen arbetar i två lägen:

1. **Partiell sänkning (in-place)** — bevarar subrutiner, parametrar och övrig programstruktur:
   - Endast statiska cykler vars `kind` saknas i `caps.cycles` expanderas på plats via `lowerCycleOpToMoves`.
   - För mönstercykler (`bolt_circle`, `hole_grid`) gäller smart delvis sänkning: om måldialekten saknar mönstercykeln men stöder den inre borrcykeln (`drill` / `peck_drill`), sänks mönstret till positionerade `drill`/`peck_drill`-cykler (t.ex. Heidenhain `CYCL DEF 220` → RS274 `G81`/`G83` per hål) i stället för råa linjära rörelser.
2. **Full deterministisk sänkning (`fullyFlattened: true`)** — utlöses när något i programmet kräver full utvärdering mot målets `PostCapabilities`:
   - Subrutiner (`!caps.subroutines`) eller namngivna subrutiner (`!caps.namedSubroutines`).
   - Parametrar/uttryck (`!caps.params`) eller ostödda parametriserade cykler.
   - Villkorliga hopp (`if_goto`) eller bakåt-upprepningar (`sectionRepeat`) när `!caps.conditionals`.
   - Blandade absolut-/inkrementellaxlar i samma block (`!caps.mixedAbsIncPerBlock`).
   - Polära rörelser (`!caps.polar`), koordinattransformationer (`!caps.transforms`) eller inkrementella bågändpunkter (`!caps.incrementalArcs`).
   - Då anropas `evaluateIgmProgram(program, options)` följt av `documentToFlatProgram(...)` med en tydlig samlad varning om anledningarna.

### 2.4 Statisk polär sänkning (`lowerStaticPolarOps`)

RS274-emittern stöder dynamiska polära rörelser (`polar: true`) genom att emittera trigonometriska beräkningar i temporära parametrar (`#4901–#4910`). För att undvika onödigt komplex G-kod när ett program enbart innehåller **statiska** polära block (`CC` + `LP`/`CP` utan dynamiska Q-parametrar eller polära subrutiner) kör `emitRs274FromProgram` först **`lowerStaticPolarOps(program)`** (`@kmxcnc/cam-engine`). Den konverterar statiska `pole`/`polar_linear`/`polar_arc`-sekvenser i `main` direkt till rena kartesiska `rapid`/`linear`/`arc`-operationer, vilket ger kompakt och lättläst `G0`/`G1`/`G2`/`G3`-kod utan att enskilda dialekter behöver bero på `@kmxcnc/dialect-rs274`.

---

## 3. Hub-and-Spoke-arkitektur & `PostCapabilities`

### 3.1 `N + N`-arkitektur via `IgmProgram`

Varje dialektplugin pratar mot `IgmProgram` — aldrig direkt mot andra dialektplugins för konvertering (`A → B`). Med `N` dialekter krävs alltså `N` parsers och `N` emitters i stället för `N × (N - 1)` parvisa transpilers:

- **Konvertering (`@kmxcnc/plugin-sdk/src/dialect-converter.ts`)**:
  - `compileBetweenDialects({ source, fromDialect, toDialect, pluginRegistry, mode, fractionalDigits, programName })`: kör den enhetliga kedjan `parseToProgram(A) → validateIgmProgram(B.capabilities) → lowerIgmProgram(B.capabilities | FLAT_ONLY_CAPABILITIES) → emitFromProgram(B)`. Returnerar `code`, `lineMap`, `requestedMode`, `usedMode`, `fellBack`, `warnings` och `diagnostics`.
  - `convertProgramBetweenDialects(...)` och `listConvertTargets(currentDialect, pluginRegistry)`: driver **`Convert`**-menyn i editorn och faller vid behov tillbaka till en matchande `PluginPostProcessor` via platt IGM.
- **Headless NC-utvärdering (`@kmxcnc/plugin-sdk/src/nc-pipeline.ts`)**:
  - `evaluateNcProgram(options)` är den centrala pipeline-funktionen som tar källkod i vilken registrerad dialekt som helst och:
    1. Parsar till `IgmDocument` (samt validerar till `IgmDiagnostic[]`).
    2. För icke-nativa dialekter (`!activeDialect.nativeTarget`): skuggkompilerar till måldialekten (`targetDialect`, default `'gcode'`) via `compileToRs274` eller `compileBetweenDialects` med bibehållen `lineMap`.
    3. Slår samman programdefinierade verktyg och maskinens verktygstabell (`mergeToolTables`).
    4. Applicerar radiekompensering (`applyRadiusCompensation`) med dialektens `radiusCompStrategy` och skapar `programmed-contour`-lagret.
    5. Konverterar maskinens gränser (`buildMachineBoundsFromConfig`) och kör `analyzePreflight`.

### 3.2 `PostCapabilities`

Utöver kontrollflöde och cykler beskriver `PostCapabilities` (`packages/igm/src/program.ts`) även fysiska och geometriska begränsningar (`ArcCapabilities`, `CornerCapabilities`, `RadiusCompCapabilities`, `maxAxes`, `coolant`). Konstanten `FLAT_ONLY_CAPABILITIES` används när en dialekt saknar deklaration eller när användaren uttryckligen väljer läget `'flattened'`.

### 3.3 Komplett kapabilitetsmatris

Tabellen nedan är verifierad direkt mot respektive plugins `emitter.ts`:

| Kapabilitet | RS274 / KMotionX | GRBL | Heidenhain TNC 640 | Heidenhain TNC 155 | Heidenhain TNC 145 | ProtoTRAK MX3 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `subroutines` | `true` (`O`/`M98`) | `false` | `true` (`LBL`) | `true` (`LBL`) | `true` (`LBL`) | `false` |
| `namedSubroutines` | `false` | `false` | `true` | `false` | `false` | `false` |
| `params` | `true` (`#1..`) | `false` | `true` (`Q0..`) | `true` (`Q0..`) | `true` (`Q0..`) | `false` |
| `zeroParamMapsTo` | `4900` (`Q0 → #4900`) | `4900` *(ej aktiv)* | — | — | — | — |
| `conditionals` | `false` | `false` | `true` (`FN 9–12`) | `true` (`FN 9–12`) | `true` (`FN 9–12`) | `false` |
| `mixedAbsIncPerBlock` | `false` | `false` | `true` (`X`/`IX`) | `true` (`X`/`IX`) | `true` (`X`/`IX`) | `false` |
| `polar` | `true` (`#4901–4910`) | `false` | `true` (`CC`/`LP`/`CP`) | `true` | `true` | `false` |
| `transforms` | `false` | `false` | `true` (`CYCL 7/8/10`) | `true` | `true` | `false` |
| `incrementalArcs` | `false` | `false` | `true` | `true` | `true` | `false` |
| `cycles` | `drill`, `peck_drill`, `tap`, `bore` | `[]` | `drill`, `peck_drill`, `tap`, `bore`, `slot`, `hole_grid`, `bolt_circle`, `rect_pocket`, `circ_pocket` | `drill`, `peck_drill`, `rect_pocket`, `circ_pocket`, `slot` | `drill`, `peck_drill`, `rect_pocket` | `drill`, `peck_drill`, `bolt_circle`, `rect_pocket`, `circ_pocket`, `frame`, `hole_grid` |
| `arcs.planes` | `XY`, `ZX`, `YZ` | `XY`, `ZX`, `YZ` | `XY` | `XY` | `XY` | `XY` |
| `arcs.fullCircle` | `true` | `true` | `true` | `true` | `true` | `true` |
| `arcs.radiusFormat` | `true` (`R`) | `true` (`R`) | `true` (`CR`) | `false` | `false` | `false` |
| `arcs.helical` | `true` | `true` | `true` | `true` | `true` | `false` |
| `arcs.endpointToleranceMm` | `0.01` | `0.01` | `0.01` | `0.01` | `0.01` | `0.02` |
| `nativeCorners` (`fillet` / `chamfer`) | `false` / `false` | `false` / `false` | `true` / `true` (`RND`/`CHF`) | `true` / `true` | `true` / `true` | `false` / `false` |
| `radiusComp.modes` | `left`, `right` | `[]` | `left`, `right` | `left`, `right` | `left`, `right` | `left`, `right` |
| `radiusComp.requireToolSmallerThanInnerArc` | `false` | `false` | `true` | `true` | `true` | `false` |
| `maxAxes` | `8` | `3` | `5` | `4` | `3` | `3` |
| `coolant` | `flood`, `mist` | `flood`, `mist` | `flood`, `mist` | `flood`, `mist` | `flood`, `mist` | `[]` |

### 3.4 Begreppsmappning mellan dialekter

| `IgmProgram`-konstruktion | KMotionX RS274 (`.ngc`) | Heidenhain Klartext (`.h`) | ProtoTRAK MX3 (`.mx3`) |
| :--- | :--- | :--- | :--- |
| `subroutine { id: 10 }` | `O10` … `M99` | `LBL 10` … `LBL 0` | *(sänks automatiskt)* |
| `sub_call { target: 10, repeat: 5 }` | `M98 P10 L5` | `CALL LBL 10 REP 4` | *(sänks automatiskt)* |
| `param_assign { target: 1, expr: #2 + 5 }` | `#1 = [#2 + 5]` | `FN 1: Q1 = Q2 + +5` | *(sänks automatiskt)* |
| `cycle { kind: 'peck_drill' }` | `G83 Z-20 R2 Q5 F200` + `G80` | `CYCL DEF 200` (TNC 640) / `CYCL DEF 1` (155/145) | `G100` |
| `tool_change { tool: 3, spindleSpeed: 6000 }` | `T3 M6` / `S6000 M3` | `TOOL CALL 3 Z S6000` | `T3` på eventrad |
| `radius_comp { mode: 'left' }` | `G41` (`G40` av) | `RL` (`R0` av) | `TC1` (`TC0` av) |
| `cornerFeature` (`fillet`/`chamfer`) | *(explicit båge/linje)* | `RND R...` / `CHF ...` | *(explicit båge/linje)* |

---

## 4. Enhetlig 8-fils dialektplugin-struktur

Alla språkfamiljer (`dialects/rs274`, `external-plugins/dialects/heidenhain`, `external-plugins/dialects/prototrak`) följer samma **8-fils konvention** i `src/` (plus syntaxfärgning samt `flavours/` för kontrollspecifika profiler som `kmotion.ts`, `grbl.ts`, `tnc640.ts`, `tnc155.ts`, `tnc145.ts`):

| Fil | Ansvar |
| :--- | :--- |
| `ast.ts` | Dialektspecifika AST-typer (block, ord, cykler, metadata) |
| `parser.ts` | Ren lexing/parsning av källtext till dialektens AST (utan sidoeffekter) |
| `to-program.ts` | Översättning från dialekt-AST till strukturerad `IgmProgram` (t.ex. `parseGcodeToProgram`, `heidenhainAstToProgram` + `lowerStaticPolarOps`, `prototrakAstToProgram`) |
| `emitter.ts` | `PostCapabilities`-konstanter och strukturerad emission `IgmProgram → PostProcessorResult` (inkl. `lowerIgmProgram` och `IgmModalTracker`) |
| `evaluator.ts` | Direkt utvärdering av dialektkod till platt `IgmDocument` (`parseGcodeToIgm`, `evaluateHeidenhainToIgm`, `evaluatePrototrakToIgm`) |
| `postprocessor.ts` | `PluginPostProcessor`-klass, `paramsSchema` (`PostParamField[]`), `compiledDocumentToProgram(...)` och `generateFromProgram(...)` |
| `plugin.ts` | `PluginDialect` + `RadiusCompStrategy` + `KmxPlugin`-manifest (samt ev. dialektfabriker som `createRs274Dialect`) |
| `index.ts` | Barrel-exporter av alla publika moduler |
| `language.ts` *(UX)* | CodeMirror 6 `StreamLanguage`-extension för mörkt och ljust tema i editorn |

### Process-plugins ovanpå `createRs274MotionBase`: `plugins/laser`

En **process-plugin** som inte definierar ett nytt NC-språk utan genererar RS274 G-kod för en särskild bearbetningsprocess (t.ex. laser, plasma, svarv) behöver **inte** 8-fils dialektstrukturen. `plugins/laser/src/` innehåller endast:

- `ppi-calculator.ts` — PPI-beräkning (pulser per tum, pulslängd, energitäthet).
- `materials.ts` — inbyggt materialpreset-bibliotek för laserskärning.
- `postprocessor.ts` — `LaserPostProcessor` (`id: 'laser-ppi'`, `dialect: 'rs274'`, `processType: 'laser'`, `fileExtension: '.ngc'`) som delegerar all G0/G1/G2/G3-formatering, `I/J/K` vs. `R`-bågar, enhetsskalning och `lineMap`-hantering till **`createRs274MotionBase`** från `@kmxcnc/plugin-rs274`. Själva laserkoden fokuserar enbart på processlogiken: `M100 P... Q...` (PPI), automatisk `M3`/`M5`-tändning/släckning runt snabbtransporter, multipass med `zStepPerPassMm` samt per-lager-overrides (`LaserLayerOverride`).
- `plugin.ts` & `index.ts` — registrerar `laserPlugin` med `capabilities: ['laser']`, rutter/paneler för PPI-kalkylatorn och materialbiblioteket samt `laserPostProcessor`.

---

## 5. Skapa nya dialekter & postprocessorer

### 5.1 Implementeringsnivåer

| Nivå | Vad pluginet implementerar | Vad kärnan ger automatiskt |
| :--- | :--- | :--- |
| **Tier 1a (Read-only)** | `id`, `name`, `extensions`, `capabilities`, `parseToProgram(source)` | `parseToIgm` (via `defineDialectPlugin`), `compileBetweenDialects`, 3D-preview, Cut-Sim, Preflight, NC → CAD+CAM |
| **Tier 1b (Läs + Skriv)** | `emitFromProgram(program, opts)` för platta rörelser (`rapid`, `linear`, `arc`, `tool_change`, `spindle`) | Automatisk sänkning av cykler, subrutiner, parametrar, villkor, polärt, transforms och `RND`/`CHF` |
| **Tier 2 (Native-stöd)** | Flaggor i `capabilities` + motsvarande emission i `emitFromProgram` | Bevarad hög-nivåstruktur i utdata (`CYCL DEF`, `M98`, `Q`-parametrar, `RND`/`CHF`) |
| **Tier 3 (Editor-UX)** | `editorLanguage`, `applyStockToSource`, `stockSupport`, `radiusCompStrategy` | Syntaxfärgning, deklarativ stock-header & UI-etikett (`BLK FORM` / `G-Code`), kontrollspecifik CRC-strategi och varningstext |

### 5.2 `defineDialectPlugin` (`@kmxcnc/plugin-sdk`)

För nya icke-RS274-språk (t.ex. Siemens Sinumerik, Mazatrol) tar `defineDialectPlugin(config)` bort all boilerplate och härleder automatiskt `parseToIgm` genom att kedja `parseToProgram → validateIgmProgram → evaluateIgmProgram`:

```ts
import { defineDialectPlugin } from '@kmxcnc/plugin-sdk';

export const myDialect = defineDialectPlugin({
  id: 'sinumerik',
  name: 'Siemens Sinumerik',
  badge: 'SINUMERIK',
  extensions: ['.mpf', '.spf'],
  capabilities: SINUMERIK_CAPABILITIES,
  parseToProgram: (source) => sinumerikToProgram(parseSinumerik(source)),
  emitFromProgram: (program, opts) => emitSinumerikFromProgram(program, opts),
  editorLanguage: (theme) => sinumerikLanguage(theme),
});
```

### 5.3 `createRs274Flavour` & deklarativa `*.flavour.json` (`@kmxcnc/dialect-rs274`)

För RS274-besläktade styrningar (KMotion, GRBL, LinuxCNC, Fanuc, Haas, Mach3) återanvänds RS274-parsern, RS274-emittern och syntaxfärgningen direkt via `Rs274FlavourSpec` (`createRs274Flavour` / `createRs274PostProcessor`) — eller helt utan kod via en `settings/dialects/*.flavour.json`-fil som valideras med `flavourManifestSchema` och laddas via `pluginRegistry.loadJsonFlavour(...)`:

```ts
import {
  createRs274Dialect,
  GRBL_CAPABILITIES,
  RS274_FANUC_COMP_STRATEGY,
} from '@kmxcnc/plugin-rs274';

export const grblDialect = createRs274Dialect({
  id: 'grbl',
  name: 'GRBL G-Code',
  badge: 'GRBL',
  extensions: ['.nc', '.gcode'],
  capabilities: GRBL_CAPABILITIES,
  radiusCompStrategy: RS274_FANUC_COMP_STRATEGY,
  hooks: {
    emitHeader: () => ['(GRBL 1.1)'],
  },
});
```

Eftersom `GRBL_CAPABILITIES` har `subroutines: false`, `params: false`, `polar: false`, `cycles: []` och `radiusComp.modes: []` rullar `lowerIgmProgram` automatiskt ut allt som GRBL inte stöder.

### 5.4 `createRs274MotionBase` (`@kmxcnc/plugin-rs274`)

Process-postprocessorer som skriver RS274 (t.ex. laser, plasma, vattenskärning, svarv) skapar en rörelsebas via `createRs274MotionBase({ unit, fractionalDigits, arcFormat, writer })`. Den exponerar färdiga metoder:
- `emitHeader`, `emitInitLines`, `emitFeed`, `emitRapid`, `emitLinear`, `emitArc` (med `G17/G18/G19`-byte och automatisk `I/J/K` vs. `R` inkl. helcirkel-fallback), `emitComment`, `emitFooter` och `build()`.
- Delade formaterare: `linearFmt` (skalad för mm/tum), `rawFmt` (grader A/B/C), `intFmt` samt `writer: PostWriter`.

### 5.5 Deklarativa postprocessorer & `generateFromProgram`

Varje postprocessor implementerar `PostProcessor` (`@kmxcnc/cam-engine`) / `PluginPostProcessor` (`@kmxcnc/plugin-sdk`) med deklarativ metadata som driver CAM-UI:t utan hårdkodning:

- **`processType`**: `'mill' | 'laser' | 'lathe' | 'plasma'` — styr vilka CAM-parametrar och förhandsvisningslägen som visas.
- **`paramsSchema`**: `readonly PostParamField[]` (`FormFieldSchema`) med `type` (`'number' | 'string' | 'boolean' | 'select' | 'textarea'`), `defaultValue`, `min`/`max`/`step`, `unit`, `options`, `order` och villkorlig visning via `visibleWhen: { field, values }`.
- **`supportsNativeMirroring`**: `true` på t.ex. `HeidenhainPostProcessor` — informerar CAM-pipelinen att postprocessorn kan emittera nativ spegling (`CYCL DEF 8.0 MIRRORING`) i stället för att spegla koordinater i CAM.
- **`generateResult(doc, params)` & `generateFromProgram(program, params)`**:
  - Moderna dialekt-postprocessorer (`MillPostProcessor`, `HeidenhainPostProcessor`, `PrototrakPostProcessor`) konverterar `IgmDocument` till `IgmProgram` med `compiledDocumentToProgram(...)` (se [cam-core.md](./cam-core.md)) och anropar sedan sin dialekt-emitter, medan `generateFromProgram` tar ett färdigt `IgmProgram` direkt utan omväg via platt geometri.
  - Platta process-postprocessorer som `LaserPostProcessor` implementerar `generateFromProgram` genom att först anropa `evaluateIgmProgram(program)` och sedan sin `generateResult`.

### 5.6 Primitiver i `post-sdk.ts` (`@kmxcnc/cam-engine`)

`packages/cam-engine/src/post-sdk.ts` erbjuder återanvändbara byggstenar inspirerade av Fusion 360:s postprocessor-API:

- **`createFormat(opts)`**: noll-säker talformaterare (emitterar aldrig `-0`) med `decimals`, `scale` (t.ex. `1 / MM_PER_INCH`), `prefix`, `suffix`, `trimZeros` och `forceSign` (t.ex. `+` i Heidenhain Klartext).
- **`createModalVariable(opts, format)`** & **`createModalGroup(opts, format)`**: undertrycker oförändrade axel-, matnings- och modala G-/M-ord, med `reset()` och `forceNext()`.
- **`PostWriter`**: ackumulerar rader via `writeLine(text, sourceLine?)` och `writeBlock(parts, sourceLine?)`, filtrerar tomma ord, samlar `warn(msg)` och bygger `PostProcessorResult` (`{ code, lineMap, warnings }`).
- **Geometri- & traverseringshjälpare**: `getSourceLine(sourceRef)`, `linearizeArc(seg, stepsPerQuadrant)`, `computePassDepths(params)`, `isPreserveExecutable(doc, params)` samt `walkIgmDocument` / `IgmPostWalker` (event-driven traversering med `IgmPostHooks`: `onOpen`, `onPassStart`, `onLayerStart`, `onToolChange`, `onRapid`, `onLinear`, `onCircular`, `onLayerEnd`, `onPassEnd`, `onClose`).

---

## 6. Kontraktsverifiering & Inbyggda Plugins

### 6.1 `verifyDialectContract` (`@kmxcnc/plugin-sdk/src/contract-suite.ts`)

Varje dialektplugin verifieras i sin testsvit med `verifyDialectContract(dialect, sampleSource)`, som returnerar `{ passed, checksRun, failures }` över fyra kontrollgrupper:

1. **Metadata & `capabilities`**: icke-tomt `id`, `name`, filändelser med inledande `.` och definierad `PostCapabilities`.
2. **`parseToIgm(sampleSource)`**: producerar minst ett lager och ändliga, icke-tomma `bounds`.
3. **`parseToProgram(sampleSource)` + `validateIgmProgram`**: får inte producera några fatala `INVALID_NUMBER`- eller `ARC_MISSING_CENTER_OR_RADIUS`-fel.
4. **`emitFromProgram` (om implementerad)**:
   - **Rundtripp**: emitterar ett kanoniskt testprogram (linje + 90° båge), parsar tillbaka utdata med `parseToIgm` och kontrollerar att `bounds.max.x` och `bounds.max.y` stämmer inom `0.1 mm`.
   - **Kapacitetsfallback**: kör `lowerIgmProgram(complex, dialect.capabilities)` följt av `emitFromProgram` på ett komplext program med `rect_pocket`-cykel + `sub_call` och verifierar att det aldrig kastar undantag samt ger icke-tom kod oavsett vilka flaggor som är `false`.

### 6.2 Översikt över inbyggda plugins

| Plugin | Dialekt-ID & ändelser | Postprocessor-ID (`processType`) | Särdrag & strategier |
| :--- | :--- | :--- | :--- |
| **`@kmxcnc/dialect-rs274`** | `gcode` (`nativeTarget: true`, `.ngc`, `.nc`, `.gcode`, `.gco`, `.tap`, `.cnc`) | `mill` (`mill`, `.ngc`) | Full KMotion RS274NGC (8 axlar, `O`/`M98`, `#`-parametrar, `(MSG/USR/CMD/BUF)`, `G81–G89`, `#4901–#4910` polärt); exporterar `KMOTION_CAPABILITIES`, `GRBL_CAPABILITIES`, `createRs274Flavour`, `createRs274Dialect`, `createRs274MotionBase`, `RS274_EMC_COMP_STRATEGY` (`emc-tangent`) och `RS274_FANUC_COMP_STRATEGY` (`diagonal`). |
| **`@kmxcnc/plugin-heidenhain`** *(extern plugin i `external-plugins/dialects/heidenhain/`)* | `heidenhain` (`.h`) | `heidenhain` (`mill`, `.h`, `supportsNativeMirroring: true`) | Stöd för TNC 640 / iTNC 530 (`CYCL DEF 200+`), TNC 155 (`CYCL DEF 1–5`) och TNC 145 (`CYCL DEF 1, 4`); nativa `RND`/`CHF`, `CYCL DEF 8` spegling, `CC`/`LP`/`CP IPA`, `applyBlkFormStock` (Box + TNC 640 CYLINDER) och `HEIDENHAIN_COMP_STRATEGY` (`diagonal`). |
| **`@kmxcnc/dialect-prototrak`** *(laddas som extern plugin via `external-plugins/dialects/prototrak/`)* | `prototrak` (`.mx3`, `.cam`) | `prototrak` (`mill`, `.mx3`) | Konversationell MX3-dialekt (`G100`–`G107`, `TC0`–`TC2`), bevarar 7 nativa cykler (`drill`, `peck_drill`, `bolt_circle`, `rect_pocket`, `circ_pocket`, `frame`, `hole_grid`), sänker subrutiner/parametrar/helikala bågar automatiskt, `PROTOTRAK_COMP_STRATEGY` (`diagonal`). Byggs som fristående `.mjs`-plugin med `sdk.editor.createStreamLanguage` och `PluginPostProcessorManifest`. |
| **`@kmxcnc/plugin-laser-ppi`** *(extern plugin i `external-plugins/dialects/laser-ppi/`)* | *(ingen — använder `rs274`)* | `laser-ppi` (`laser`, `.ngc`) | Verktygsdriven KMotionX PPI-laserpostprocessor: läser `laserPpi` (`P`) och `laserPulseUs` (`Q`) direkt från `IgmTool` / `Default.tbl` (`M100 P... Q...`), automatisk `M3`/`M5`, full kompatibilitet med vanliga Contour- och Pocket-operationer utan special-UI. |

### 6.3 Fristående externa ESM-plugins (`external-plugins/`)

Externa och tredjepartsplugins byggs som helt självbärande ES-moduler (`.mjs` + `plugin.json`) via `npm run build:plugins` ([build-external-plugins.mjs](../../scripts/build-external-plugins.mjs)) och speglas till `apps/web/public/plugins/<kategori>/<namn>/` tillsammans med ett generiskt upptäcktsindex `plugins/index.json` (gitignorerat). Användaren kan även lägga till egna manifest-URL:er (LAN, GitHub Pages, jsDelivr CDN) via **Plugins**-knappen i `TopBar` (`ExternalPluginsModal`).

- **`external-plugins/dialects/heidenhain/`**, **`external-plugins/dialects/prototrak/`** & **`external-plugins/dialects/laser-ppi/`** — externa dialekt-, postprocessor- och editor-plugins (`dialects` + `postProcessors` i manifest, lazy-laddas vid filöppning, dialektkonvertering eller CAM-postprocessorval).
- **`external-plugins/formats/pdf-importer/`** — binär CAD-formatplugin för `.pdf`/`.ai` med egna statiska assets (`standard_fonts/` + `pdf.worker.js`) lösta via `sdk.pluginBaseUrl` och cross-origin `Blob`-worker-fallback.
- **`external-plugins/generators/`** — fristående parametriska generator-plugins: `cipher-wheel`, `cycloidal-drive`, `jigsaw`, `mitre-box`, `pattern`, `text-path`.

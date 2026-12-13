# Specifikation — Separation av CAD (`IgmDocument`) och CAM-exekvering (`IgmProgram`)

Detta dokument beskriver den långsiktiga målarkitekturen för att skilja **CAD-geometri** från **kompilerade CAM-verktygsbanor** i **KMotionXCNC**, så att `IgmDocument` förblir ett rent ritningsformat och `IgmProgram` blir den enda exekverbara mellanrepresentationen (IR) mot alla dialekter, postprocessorer och simulatorer.

Relaterade specifikationer:
- [igm-program.md](./igm-program.md) — `IgmProgram`-IR (loopar, subrutiner, parametrar, cykler, transforms)
- [dialect-contracts.md](./dialect-contracts.md) — `PostCapabilities`, `validateIgmProgram` och Hub-and-Spoke-dialekter
- [cad-cam.md](./cad-cam.md) & [cad-cam-operations.md](./cad-cam-operations.md) — CAD-objektmodell och CAM-operationer

---

## 1. Bakgrund & Problem i nuläget

Idag går exekverbar NC-kod genom **två parallella vägar**:

1. **NC-import & dialektöversättning:**
   `NC-kod → parseToProgram → IgmProgram → lowerIgmProgram / emitFromProgram → NC-kod`
   samt `evaluateIgmProgram(program) → 3D-preview & stock-sim`.
2. **CAD → CAM → Postprocessor:**
   `IgmDocument (CAD) + CamOperation[] → compileCamOperations → IgmDocument (executable: true) → PostProcessor.generate(doc) → NC-kod`.

Dubbelrollen på `IgmDocument` / `IgmLayer` ger tre konkreta problem:
- **CAM-läckage i CAD-modellen:** `IgmLayer` bär fält som bara gäller kompilerade CAM-operationer (`cutZ`, `passCount`, `spindleSpeed`, `coolant`, `semanticCycle`, `semanticCyclePositions`, `toolDiameter`, `toolNumber`, `toolName`). De hör inte hemma i en ren CAD-ritning.
- **Dubbla kodgeneratorer per dialekt:** RS274, Heidenhain, ProtoTRAK och Laser måste underhålla både `generate(IgmDocument)` och `emitFromProgram(IgmProgram)`.
- **Ojämn validering och Z-hantering:** `cutZ`/`passCount`-fallback i `generate(doc)` behövs enbart när 2D-lager inte har utbakade 3D-rörelser, medan `IgmProgram` redan har explicita Z-koordinater, cykler och central `validateIgmProgram`-validering.

---

## 2. Målarkitektur: Tre rena domänmodeller

```
  ┌─────────────────────┐      ┌─────────────────────┐
  │    IgmDocument      │      │   CamOperation[]    │
  │  (Ren CAD-geometri) │  +   │  + CamJobDefaults   │
  └──────────┬──────────┘      └──────────┬──────────┘
             │                            │
             └──────────────┬─────────────┘
                            ▼
              compileCamOperationsToProgram()
                            │
                            ▼
                 ┌─────────────────────┐
                 │     IgmProgram      │  ◄──── parseToProgram() (NC-import)
                 │  (Enda exekverbara  │
                 │      maskin-IR)     │
                 └──────────┬──────────┘
                            │
       ┌────────────────────┼────────────────────┐
       ▼                    ▼                    ▼
validateIgmProgram   evaluateIgmProgram   dialect.emitFromProgram
+ lowerIgmProgram    (2D/3D-vy, CRC-sim,  (RS274, Heidenhain,
(gräns- & CRC-koll)   stock-sim, tid)      ProtoTRAK, Laser, …)
```

### 2.1 `IgmDocument` — enbart CAD (`@kmxcnc/igm`)
Representerar ritningen (det som redigeras i CAD och sparas som `.igm.json`):
- `layers`: `id`, `name`, `visible`, `color`, `elevationZ`, `role: 'geometry' | 'reference'`.
- `groups`: `IgmGroupObject[]` (hierarkiska, nästlade grupper via `parentGroupId`).
- `shapes`: `IgmShapeObject[]` (parametriska former: `rect`, `circle`, `slot`, `polygon`).
- `segments`: ren 2D/3D-geometri (`line`, `arc`, `bezier`, `spline`, `point`, valfri `cornerFeature`).
- `stock` och `bounds`.

**Tas bort från `IgmLayer` på sikt:** `cutZ`, `passCount`, `spindleSpeed`, `coolant`, `semanticCycle`, `semanticCyclePositions`, `toolDiameter`, `toolNumber`, `toolName`.

### 2.2 `CamOperation[]` + `CamJobDefaults` — parametriskt CAM-recept
Oförändrat koncept i `@kmxcnc/igm` / `@kmxcnc/cam-engine`:
- Peker på `layer`, `shapes` (inkl. nästlade `IgmGroupObject`-ID:n) eller `segments` i `IgmDocument`.
- Lagrar användarens bearbetningsval: `contour`, `pocket`, `drill`, `move`, verktyg, djup/Z-stack, lead-in/out, tabs, spindelvarvtal, kylning, spegling, ordning.

### 2.3 `IgmProgram` — enda exekverbara maskin-IR
Alla bearbetningssteg uttrycks som ordnade `ProgramOp`-instruktioner:
- `tool_change` (verktygsnummer, spindelvarvtal, matning)
- `coolant` (`flood` | `mist` | `off`)
- `spindle` (`cw` | `ccw` | `off`, varvtal)
- `rapid`, `linear`, `arc` (inkl. `radiusComp`, `cornerFeature`)
- `cycle_def` + `cycle_call` (borrning, peck-drilling, gängning, fickor, spår)
- `transform` (`mirror`, `rotate`, `datum_shift`)
- **Kontrollflöde & parametrar (fullt bevarat!):** `subroutine`, `call`, `while`, `if`, `param_set`, `IgmExpr`
- **Nytt spårbarhetsstöd:** `{ type: 'operation_marker', operationId: string, name: string, kind: CamOperationKind }` så 2D/3D-vy, tidsestimat och preflight alltid kan mappa varje genererad verktygsbana och NC-rad tillbaka till exakt rätt `CamOperation`.

---

## 3. Loopar, subrutiner, parametrar & cykler — fullt bevarat och framtidssäkrat

Inget stöd för loopar, funktioner/subrutiner eller parametrisk NC-kod försvinner — tvärtom sitter allt detta redan i `IgmProgram` ([igm-program.md](./igm-program.md)):
- **NC-import och översättning** (t.ex. Heidenhain `LBL` / `CALL LBL REP` / `Q`-parametrar / `CYCL DEF 10` rotation / `IF`/`FN`, eller RS274 `O-sub` / `M98` / `#100` / `WHILE`) fortsätter att parsas direkt till `IgmProgram` och emitteras nativt eller rullas ut via `lowerIgmProgram` baserat på måldialektens `PostCapabilities`.
- **Framtida CAM-vinst:** När CAM kompilerar direkt till `IgmProgram` kan framtida CAM-funktioner (t.ex. *Circular Pattern*, *Linear Array*, identiska fickor eller upprepade Z-pass) emittera riktiga `subroutine` + `call` + `transform` (`rotate` / `mirror` / `datum_shift`). Styrningar som stöder dem (t.ex. Heidenhain TNC 155/640, LinuxCNC) får kompakt, idiomatisk NC-kod, medan enklare styrningar (t.ex. GRBL, Laser) automatiskt får utrullad kod via `lowerIgmProgram` utan ett enda specialfall i CAM-motorn.

---

## 4. Simulering, 3D-vy och Preflight

- `evaluateIgmProgram(program, opts)` producerar den utvärderade verktygsbanan (`ToolpathEvalResult` — platta `rapid`/`cut`-segment med `sourceRef`, `operationId`, modalt verktyg, radiekomp och per-kontroller CRC-strategi).
- 2D CAM-preview, 3D-viewer, Voxel Cut-Sim, tidsestimat och `analyzePreflight` konsumerar samma utvärderade resultat oavsett om källan var CAD+CAM eller en importerad NC-fil.
- Laser-postprocessorn (som bygger på RS274-basen) får en `emitFromProgram`-implementation med `PostCapabilities` för laser (`arcs`, `subroutines: false`, `cycles: false`, effekt via `S`/spindel-mappning) och passar rakt in i samma pipeline.

---

## 5. Inkrementell migreringsplan

Migreringen görs i fyra fristående, testbara steg så att inga befintliga tester eller arbetsflöden bryts under vägen:

### Steg 1 — Lägg till `operation_marker` i `IgmProgram` (`@kmxcnc/igm`)
- Utöka `ProgramOp` med `{ type: 'operation_marker', operationId: string, name: string, kind?: string }`.
- Ignorera `operation_marker` tyst i `lowerIgmProgram` / `emitFromProgram` (eller emittera valfri kommentar) och propagera `operationId` i `evaluateIgmProgram`.

### Steg 2 — Implementera `compileCamOperationsToProgram(...)` (`@kmxcnc/cam-engine`)
- Skapa en kompilator som tar `(doc: IgmDocument, ops: CamOperation[], defaults: CamJobDefaults)` och returnerar `{ program: IgmProgram, warnings: string[] }`.
- Emitterar `operation_marker`, modal `tool_change` (med `spindleSpeed`), modal `coolant`, `cycle_def`/`cycle_call` för borrcykler/fickor samt `rapid`/`linear`/`arc` med `radiusComp` och `cornerFeature`.
- Verifiera med rundtripptester mot RS274, Heidenhain och ProtoTRAK att genererad NC-kod matchar eller överträffar nuvarande `generate(doc)`.

### Steg 3 — Koppla om `cam-pipeline.ts` och dialekt-postprocessorer
- Uppdatera `runCamPipeline` i `@kmxcnc/cam-engine` så den kör `compileCamOperationsToProgram → validateIgmProgram → dialect.emitFromProgram(program)`.
- Ge Laser-dialekten stöd för `emitFromProgram` via `createRs274Dialect`.
- Låt `PostProcessor.generate(doc)` finnas kvar som tunn bakåtkompatibilitets-wrapper under övergången (t.ex. för fristående generatorer som anropar `post.generate(doc)` direkt).

### Steg 4 — Rensa `IgmLayer` till rent CAD
- Ta bort de deprekerade CAM-utdatafälten (`cutZ`, `passCount`, `spindleSpeed`, `coolant`, `semanticCycle`, `semanticCyclePositions`, `toolDiameter`, `toolNumber`, `toolName`) från `IgmLayer` i `packages/igm/src/types.ts` och `project.ts`.
- Uppdatera eventuella kvarvarande tester/hjälpfunktioner så `IgmDocument` enbart representerar ren CAD-geometri.

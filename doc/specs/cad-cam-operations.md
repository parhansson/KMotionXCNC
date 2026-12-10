# CAD-objekt & Ordnade CAM-operationer — Arkitekturspecifikation

> **Status:** Implementerad (ersätter `layerOps`-modellen helt).

Detta dokument beskriver separationen mellan **CAD-geometri (lager & objekt)** och **CAM-bearbetning (ordnad operationslista)** i KMotionXCNC.

Relaterade dokument:
- [cad-cam.md](./cad-cam.md) — övergripande CAD & CAM-arbetsbänk
- [cam-leadin-heights.md](./cam-leadin-heights.md) — Lead-in/Lead-out, Z-höjdstack, lagerhöjder & `Move`-operationer
- [pocketing.md](./pocketing.md) — 2.5D-fickfräsning och cykeldetektion
- [igm-program.md](./igm-program.md) — semantiska cykler i `IgmProgram`

---

## 1. Principer & Mål

1. **Tre separata koncept:**
   - **CAD-objekt (Geometri):** Vad som finns på ritningen — fria segment (`Line`/`Arc`) samt namngivna, redigerbara objekt (`Rect`, `Circle`, `Slot`).
   - **CAD-lager (Gruppering):** Ren ritningsstruktur för synlighet, färg och organisation (t.ex. `outer-frame`, `mounting-holes`, `Features`, `Reference`). Ett lager äger inga skärdata.
   - **CAM-operationer (Bearbetning):** En **ordnad lista** över *hur*, med *vilket verktyg* och *i vilken ordning* geometrin ska fräsas.
2. **Noll påverkan på `IgmProgram`, Postprocessorer, 3D Viewer och Cut Sim:**
   - CAM-motorn kompilerar `IgmDocument (CAD)` + `CamOperation[]` → en **exekverbar `IgmDocument`** där varje aktiv operation i exakt listordning blir ett utvärderat lager (inkl. automatisk `semanticCycle` för Heidenhain/ProtoTRAK).
   - Alla befintliga postprocessorer (`RS274`, `Heidenhain`, `ProtoTRAK`, `Laser`) fortsätter fungera oförändrat.
3. **Ren modell utan legacy-lager:**
   - `layerOps` och per-lager CAM-fält (`IgmLayer.cutZ`, `IgmLayer.passCount`, `IgmLayer.parametricShape`) tas bort till förmån för den nya modellen.

---

## 2. Datamodell

### 2.1 CAD-geometri i `@kmxcnc/igm`

Segment kan valfritt tillhöra ett namngivet objekt via `shapeId`:

```ts
export interface IgmShapeObject {
  id: string;
  name: string;
  shape: IgmParametricShape; // 'rect' | 'circle' | 'slot' | 'polygon'
}

export interface IgmLayer {
  id: string;
  name: string;
  visible: boolean;
  color?: string;
  segments: IgmSegment[];          // varje segment kan ha `shapeId?: string`
  shapes?: IgmShapeObject[];       // redigerbara parametriska objekt på lagret
  semanticCycle?: IgmCycleSpec;    // används endast på kompilerad/utvärderad CAM-IGM
}
```

- Flera redigerbara former (t.ex. tre olika fickor och ett spår) kan bo på samma CAD-lager utan att tvinga fram nya lager för varje objekt.
- Klickar användaren på ett segment med `shapeId` markeras hela objektet som en sammanhållen enhet i 2D-canvasen.
- Flytt av objektet uppdaterar både dess segment och `shape.centerX / centerY`. `Detach` tar bort `shapeId` och `IgmShapeObject` och lämnar kvar fri 2D-geometri.

### 2.2 Ordnade CAM-operationer i `@kmxcnc/igm` & `@kmxcnc/cam-engine`

I `IgmProjectCamSettings` ersätts `layerOps` med en ordnad array `operations`:

```ts
export type CamOperationTarget =
  | { type: 'layer'; layerId: string }
  | { type: 'shapes'; shapeIds: string[] }
  | { type: 'segments'; segmentIds: string[] };

export interface CamOperation {
  id: string;
  name: string;
  enabled: boolean;
  kind: 'pocket' | 'contour' | 'drill';
  target: CamOperationTarget;
  presetId?: string;
  pocket?: ContourPocketOptions;
  contour?: ContourLayerOptions;
}

export interface IgmProjectCamSettings {
  selectedPostId?: string;
  jobDefaults?: IgmProjectJobDefaults;
  postParamsById?: Record<string, Record<string, number | string | boolean>>;
  layerPresetIds?: Record<string, string>; // Laser per-layer presets
  operations?: CamOperation[];
  optimize?: {
    scale?: number;
    translateToOrigin?: boolean;
    joinAdjacent?: boolean;
    shortestPath?: boolean;
  };
}
```

### 2.3 CAM-kompilering (`compileCamOperations`)

I `@kmxcnc/cam-engine` ersätter `compileCamOperations(doc, operations, jobDefaults)` nuvarande `applyLayerCamOperations`:

1. Om `operations` är tom/saknas: fall tillbaka till att skicka synliga 2D-lager direkt som tidigare (t.ex. vid ren laser/SVG-import).
2. Annars itereras `operations` i **exakt array-ordning**:
   - Hoppa över operationer med `enabled === false`.
   - Lös upp `target` till en samling 2D-segment från `doc`:
     - `layer`: alla segment på det synliga lagret `layerId`.
     - `shapes`: alla segment vars `shapeId` ingår i `shapeIds` (och ligger på synliga lager).
     - `segments`: alla segment vars `id` ingår i `segmentIds`.
   - Kör respektive bearbetningsmotor (`generateContourPocket` + `detectSemanticPocketCycle`, eller `applyContourLayerOp`).
   - Lägg resultatet som ett eget utvärderat `IgmLayer` i den kompilerade output-IGM:en (i operationsordning).
3. Returnera `{ document, warnings, warningsByOpId }` så att eventuella varningar (t.ex. för stort verktyg eller öppen kontur) kan visas direkt på rätt operation i UI:t.

---

## 3. GUI & Job Tree (`apps/web`)

Vänsterpanelen under fliken **`CAD`** delas upp i tre tydliga, sammanhängande delar:

```text
┌─ CAD ──────────────────────────┬─ Post ──────────┐
│                                                   │
│ ▾ GEOMETRY (CAD-lager & objekt)         [+ Layer] │
│   👁 outer-frame  (8 segs)                        │
│   👁 mounting-holes  (4 circles)                  │
│   👁 Features                                     │
│      ├─ □ Rect 40×25   (-75, 125)                 │
│      ├─ ○ Circle Ø30   (-240, 75)                 │
│      └─ ▭ Slot 35×10   (30°)                      │
│                                                   │
│ ▾ CAM OPERATIONS (körordning)           [+ Op ▾]  │
│   ☑ 1. Pocket · Rect 40×25    T1 Ø6  -6 mm   ▲ ▼ │
│   ☑ 2. Pocket · Circle Ø30    T1 Ø6  -6 mm   ▲ ▼ │
│   ☑ 3. Contour · Holes        T2 Ø3  -8 mm   ▲ ▼ │
│   ☑ 4. Contour · Outer Frame  T1 Ø6  -10 mm  ▲ ▼ │
│                                                   │
│ ▾ INSPECTOR (kontextuell)                         │
│   • Valt CAD-objekt / segment →                   │
│     mått, hörnradie, koordinater +                │
│     snabbknapp [+ Pocket Op] / [+ Contour Op]     │
│   • Vald CAM-operation →                          │
│     Namn, Typ, Target, Mill Preset, Verktyg,      │
│     Djup, StepDown, StepOver, Feed, Plunge m.m.   │
└───────────────────────────────────────────────────┘
```

### Interaktion & Arbetsflöde
- **Ordningskontroll:** Varje operation i `CAM OPERATIONS` har `▲` / `▼` (samt checkbox för på/av, duplicera och radera). Ordningsnumret `1, 2, 3, ...` motsvarar exakt ordningen i genererad G-kod / Klartext.
- **Verktygsöversikt:** Varje rad visar verktyg (`T1 Ø6`), typ (`PKT` / `CNT`) och djup (`-6`), så verktygsbyten och skärdjup syns direkt i listan.
- **1-klicks-skapa med `Pocket ▾` i 2D-verktygsraden:**
  - Skapar ett `IgmShapeObject` i aktivt lager (eller ett default `Features`-lager) **och** lägger automatiskt till en kopplad `Pocket`-operation sist i `CAM OPERATIONS` med valda skärdata.
- **Flera operationer på samma form / flera former i samma operation:**
  - Markera ett eller flera objekt/segment i 2D-canvasen → klicka `+ Pocket` eller `+ Contour` för att skapa en ny operation med dem som `target`.
  - Redigera en befintlig operations `target` (t.ex. *"Use Current Selection"* eller välj ett helt lager).
- **Visuell återkoppling i 2D-canvasen:**
  - Alla former som ingår i en aktiv `pocket`-operation visas med halvtransparent cyan fickfyllnad (med utsparade öar).
  - Markering av en operation i `CAM OPERATIONS` markerar/highlightar dess målgeometri på 2D-canvasen.

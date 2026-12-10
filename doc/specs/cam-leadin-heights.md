# CAM Lead-in/Lead-out, Z-höjdstack & Förflyttningar — Specifikation

Detta dokument beskriver hur KMotionXCNC hanterar **radiekompenserad in-/utfart (Lead-in / Lead-out)**, **2.5D Z-höjder per operation och per CAD-lager**, **interaktiv startpunktsplacering i CAM** samt **explicita förflyttningsoperationer (`Move`)** mellan olika Z-plan — utformat för både **RS274 (G41/G42/G40)** och **Heidenhain Klartext (TNC 145/155/640 med `RL`/`RR`/`R0`)**.

Relaterade dokument:
- [cad-cam-operations.md](./cad-cam-operations.md) — CAD-objekt & ordnade CAM-operationer
- [cad-cam.md](./cad-cam.md) — CAD & CAM-arbetsbänk
- [pocketing.md](./pocketing.md) — 2.5D-fickfräsning och cykeldetektion

---

## 1. Grundprinciper

1. **Lead-in, lead-out och transportbanor ägs av CAM — inte av CAD-ritningen.**
   2D CAD-geometrin beskriver detaljens verkliga mått. Lead-in/lead-out beror på verktygsdiameter, skärsida, fräsriktning och styrning och kompileras därför i `@kmxcnc/cam-engine`.
2. **CAM-operationen äger alltid sina bearbetningshöjder (4-nivåers Z-stack).**
   En 2D-kontur kan användas av flera operationer på olika Z-nivåer (grov, fin, fasning).
3. **CAD-lager får valfri referenshöjd (`elevationZ`) och roll (`role: 'geometry' | 'reference'`).**
   I 2.5D-ritningar representerar lager naturligt plan/nivåer (`Topp Z0`, `Trappsteg Z-6`, `Spännjärn Z+15`). Lagrets `elevationZ` förifyller `topZ`/`surfaceZ` när en ny CAM-operation skapas och placerar lagret på rätt Z-plan i 3D-vyn, medan referenslager (`role: 'reference'`) ritas streckat och aldrig genererar oavsiktlig skärkod.
4. **Universell kod för TNC 155 och RS274.**
   All radiekompenserad in- och utfart kompileras till explicita 3D-segment (`L`/`C` + `RL`/`RR`/`R0` resp. `G1`/`G2`/`G3` + `G41`/`G42`/`G40`), så samma modell fungerar direkt på Heidenhain TNC 155 (utan `APPR`/`DEP`), TNC 640, KMotionCNC/RS274 och ProtoTRAK samt rundtrip-simuleras exakt i `applyRadiusCompensation`.

---

## 2. Z-höjdstack för `Contour` (och enhetligt med `Pocket`)

Varje `Contour`-operation i `CamOperationContourParams` har upp till fyra Z-nivåer:

| Nivå | Fält | Default | Syfte |
| :--- | :--- | :--- | :--- |
| **Clearance Z** | `clearanceZ` | `jobDefaults.safeZ` | Säker transporthöjd vid ingång/utgång ur operationen (över spännjärn/hinder). |
| **Retract Z** | `retractZ` | `topZ + 2` (minst `topZ + 1`, klampas mot `clearanceZ` om högre) | Lokal lyfthöjd mellan pass och mellan konturer inom samma operation, samt `leadInZ` vid `entryPlane: 'above-part'`. |
| **Top Z** | `topZ` | `0` (förifylls från `layer.elevationZ` vid nyskapande) | Materialytan där denna feature börjar. Pass fördelas jämnt mellan `topZ` och `cutZ` (inga luftskär!). |
| **Cut Z** | `cutZ` | `jobDefaults.cutZ` | Slutdjup för konturen. |

För `passCount = N` beräknas passdjupen för $i = 1 \dots N$:

$$Z_i = \text{topZ} + \frac{(\text{cutZ} - \text{topZ}) \cdot i}{N}$$

---

## 3. Radiekompenserad Lead-in & Lead-out

### 3.1 Två infartsplan (`entryPlane`)

1. **`'above-part'` (default vid `compMode: 'controller'`):**
   Verktyget aktiverar `RL`/`RR` (`G41`/`G42`) på en **rak tangentiell XY-rörelse ovanför materialet** (`Z = retractZ`), i exakt förlängning bakåt av första kontursegmentets starttangent:
   1. `Rapid` till `(P_pre.x, P_pre.y, clearanceZ)` med `R0`/`G40`.
   2. `Rapid` ner till `(P_pre.x, P_pre.y, retractZ)` med `R0`/`G40`.
   3. `Cut` (linjär XY på `retractZ`) till `(P_start.x, P_start.y, retractZ)` med `RL`/`RR` (`G41`/`G42`).
      Eftersom `P_pre → P_start` har identisk riktning som första skärsegmentets starttangent landar verktygscentrum **exakt** på den radiekompenserade startpunkten.
   4. `Cut` (rak vertikal plunge) till `(P_start.x, P_start.y, passZ)` med **`RL`/`RR` (`G41`/`G42`) bibehållen** och `plungeFeed`.
   5. Skär hela konturen på `passZ` med `RL`/`RR` (`G41`/`G42`) och ev. `overlapMm` på sluten kontur.
   6. Om fler pass kvarstår (eller vid sista passet): valfri lead-out i skärplanet (eller direkt lyft till `retractZ` med `RL`/`RR`), följt av linjär XY-utgång till `P_exit` med **`R0`/`G40`** så kompenseringen alltid avaktiveras på en linjär XY-rörelse.
   7. `Rapid` lyft till `clearanceZ` vid operationens slut.

2. **`'cut-plane'` (infart i skärplanet):**
   1. `Rapid` till `(P_pre.x, P_pre.y, clearanceZ)` → `(P_pre.x, P_pre.y, retractZ)` med `R0`/`G40`.
   2. `Cut` (rak plunge) till `(P_pre.x, P_pre.y, passZ)` med `R0`/`G40` (fritt från detaljväggen).
   3. `Cut` (lead-in på `passZ`) till `P_start` med `RL`/`RR` (`G41`/`G42`):
      - `tangent-line`: rak tangentiell förlängning bakåt av längd `L`.
      - `normal-line`: rak vinkelrät infart utifrån skärsidan av längd `L`.
      - `arc`: kort rakt aktiveringssteg (längd ≥ `R + 0.5 mm`, så både RS274 och TNC 155 aldrig larmar på kompensering på båge) följt av tangentiell båge in till `P_start`.
   4. Skär konturen på `passZ`.
   5. Lead-out på `passZ` (valfri tangentiell båge + linjärt XY-utgångssteg med `R0`/`G40`).
   6. `Rapid` lyft till `retractZ` / `clearanceZ`.

### 3.2 Säkerhetsregler & automatisk startpunkt

- **Auto-längd:** När `leadIn.lengthMm` utelämnas används `max(toolRadius * 1.25, 2)` mm. Om användaren anger en längd `≤ toolRadius` i `controller`-läge emitteras en tydlig varning på operationen.
- **Smart startpunkt på slutna konturer:** Om ingen manuell `startHint` är satt roteras slutna konturer automatiskt så bearbetningen startar vid **mittpunkten på längsta raka sidosegmentet** (aldrig i ett skarpt hörn när en rak sida finns!).
- **Styrningssäker RS274-emittering:** `MillPostProcessor` emitterar `G41 D<n>`/`G42 D<n>` och `G40` på själva `G1`-blocket (inte fristående utan XY-rörelse) och avbryter aldrig med `G40` före en planerad vertikal plunge inom samma kompenserade kedja.

---

## 4. CAD-lager: Referenshöjd (`elevationZ`) & Referensroll (`role`)

```ts
export type IgmLayerRole = 'geometry' | 'reference';

export interface IgmLayer {
  id: string;
  name: string;
  visible: boolean;
  color?: string;
  /** Optional 2.5D reference plane elevation in mm (used for 3D preview & default CAM topZ). */
  elevationZ?: number;
  /** 'geometry' (default) = machinable part geometry; 'reference' = construction/fixture lines. */
  role?: IgmLayerRole;
  segments: IgmSegment[];
  // ...
}
```

---

## 5. Interaktiv start- & infartspunkt i CAM 2D Target Picker

På `CamOperationContourParams`:
- `startHint?: { x: number; y: number }` — klickad punkt på konturen (närmaste segment delas vid projektionspunkten för slutna konturer, och loopen roteras att börja där).
- `approachPoint?: { x: number; y: number }` — valfri manuell förpositioneringspunkt `P_pre`.

I `CadCanvas2D` (`mode="cam"`) visas en live-overlay för vald konturoperation: skärriktningens pil, infarts-/utfartslinje samt halvtransparent verktygsdiametercirkel vid `P_pre` och `P_start`.

---

## 6. Explicit `Move`-operation i CAM

För planerade förflyttningar runt fixturer/spännjärn eller mellan olika Z-plan finns operationstypen `kind: 'move'` i `CAM Operations`:

```ts
export interface CamMoveWaypoint {
  x?: number;
  y?: number;
  z?: number;
  rapid: boolean;
  feed?: number;
}

export interface CamOperationMoveParams {
  waypoints: CamMoveWaypoint[];
}
```

`compileCamOperations` kompilerar en `move`-operation i exakt listordning till 3D-segment (`rapid` eller `cut` med `comp: 'none'`) från föregående operations slutposition.

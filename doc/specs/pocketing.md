# 2.5D Fickfräsning (Pocketing) — Funktionsspecifikation

> **Status:** Både **Nivå 1 (Parametriska fickor)** och **Nivå 2 (Godtycklig 2.5D-fickfräsning på fria IGM-konturer med öar)** är **implementerade**.

Detta dokument beskriver hur **fickfräsning (pocketing)** fungerar i KMotionXCNC:s CAD & CAM-arbetsbänk och hur det bygger på `@kmxcnc/igm`, `@kmxcnc/cam-engine` (`clipper2-ts`) och `@kmxcnc/cad-editor`.

- För övergripande CAD & CAM-arbetsbänk, se [cad-cam.md](./cad-cam.md).
- För befintliga semantiska cykler i `IgmProgram`, se [igm-program.md](./igm-program.md).

---

## 1. Översikt & Tvånivådesign

Systemet stödjer fickfräsning på två kompletterande nivåer — dels som parametriska former med bevarad cykelsemantik, och dels som 2.5D-rensning av valfria ritade eller importerade konturer.

### Nivå 1 — Parametriska fickor i CAD & CAM *(Implementerad)*
Utnyttjar befintliga `rect_pocket`-, `circ_pocket`- och `slot`-motorer i `@kmxcnc/cam-engine` via [packages/cam-engine/src/pocket.ts](../../packages/cam-engine/src/pocket.ts) och [CadPocketPanel.tsx](../../apps/web/src/components/cad/CadPocketPanel.tsx):
* Placera en parametrisk **rektangulär ficka** (bredd, höjd, hörnradie, centrum), **cirkulär ficka** (diameter, centrum) eller **spår/slot** direkt via fliken **Pocket** i CAD & CAM-vyn.
* Koppla parametrar för **verktygsdiameter** (förvalt från maskinens verktygstabell), **slutdjup (`Z`)**, **stegdjup (`stepDown`)**, **sidosteg (`stepOver` %)**, **matning**, **dykmatning**, **fräsriktning (med-/motfräsning)** och **finskäretillägg**.
* **Bevarad semantik (`IgmLayer.semanticCycle`) hela vägen till Post-fliken**:
  * När fickan infogas i IGM sparas både de utvärderade 3D-segmenten (för 2D CAD, 3D-förhandsvisning, Cut Sim och RS274) **och** den semantiska cykeln (`semanticCycle`) på lagret — den sparas med i `.igm.json` och flyttas automatiskt med lagret i 2D CAD och vid `Origin (0,0)`.
  * **RS274 Mill (`.ngc`)**: emitterar exakta `G0`/`G1`/`G2`/`G3`-rörelser med alla Z-pass.
  * **Heidenhain Klartext (`.h`) med `Controller Flavour`**:
    * **`TNC 640 / iTNC 530`**: emitterar nativa `CYCL DEF 251` (Rect), `CYCL DEF 252` (Circ) och `CYCL DEF 253` (Slot).
    * **`TNC 155`**: emitterar legacy `CYCL DEF 4` (Rect), `CYCL DEF 5` (Circ) och `CYCL DEF 3` (Slot). För rundade rektanglar (`cornerRadius > toolRadius`) används automatiskt en minnessnål **hybrid**: största inskrivna 90°-rektangeln grovrensas med `CYCL DEF 4`, följt av rundade `L`/`CC`/`C`-finskärsvarv per Z-djup.
    * **`TNC 145`**: emitterar legacy `CYCL DEF 4` (Rect, inkl. hybrid för rundade hörn) och faller automatiskt tillbaka på utvärderade `L`/`CC`/`C`-rörelser för cirkulära fickor och spår.
  * **ProtoTRAK MX3 (`.mx3`)**: emitterar automatiskt nativa `G105` (Rect, inkl. hörnradie `CR`) och `G106` (Circ), medan spår rullas ut till `G101`/`G102`/`G103`.

### Nivå 2 — Godtycklig 2.5D-fickfräsning på ritade/importerade IGM-konturer *(Implementerad)*
Implementerad i [packages/cam-engine/src/pocket-2d.ts](../../packages/cam-engine/src/pocket-2d.ts) med hjälp av `clipper2-ts` (ren TypeScript med mikrometerprecision, noll WASM/DOM-beroenden):
1. **Sluten kontur- & ö-detektion (*Loop & Island Detection*)**:
   * Grupperar sammanhängande `LineSegment`/`ArcSegment` på ett lager till slutna konturer och linjäriserar cirkelbågar med fin kordtolerans.
   * Identifierar automatiskt inre konturer som **öar (*islands*)** via `even-odd`-fyllnadsregel (`FillRule.EvenOdd`), så att material lämnas kvar runt öar.
   * I 2D CAD-vyn (`CadCanvas2D`) kan användaren dubbelklicka på valfri sluten kontur för att markera hela slingan (`findConnectedContourIds`) och med ett klick flytta den till ett nytt **2.5D Pocket**-lager i `CadInspectorPanel`.
2. **Verktygsbanestrategier (`generateContourPocket`)**:
   * **Konturparallell offset (`offset`)**: Upprepad inåt-offset med `stepOverPct` av verktygsdiametern (grovrensning + valfritt finskärpass längs yttervägg och öar vid `finishAllowance > 0`).
   * **Linjär rensning (`zigzag`)**: Parallella skär som klipps mot den reducerade fickregionen + avslutande konturpass längs yttervägg och öar.
3. **Inmatning i material (`entry`)**:
   * **Linjär ramp (`ramp`)**: Sicksack/linjär nedgång längs första segmentet ner till varje Z-pass.
   * **Rakt dyk (`plunge`)**: Vertikal nedgång vid `plungeFeed` för centrumskärande fräsar eller förborrat hål.
4. **Automatisk formigenkänning för nativa cykler (`detectSemanticPocketCycle`)**:
   * Om ett Nivå 2-pocketlager består av en enda sluten kontur utan öar som bildar en axelparallell rektangel (skarp eller rundad) eller en helcirkel fäster `applyLayerCamOperations` automatiskt en `semanticCycle` (`rect_pocket` / `circ_pocket`) på lagret, så att Heidenhain och ProtoTRAK emitterar nativa fickcykler även för ritade/importerade former.
5. **Säkerhet, visuell återkoppling & blandade lager**:
   * Varnar när öppna segment saknar sluten kontur eller när verktygsdiametern är för stor för fickan/kanalen.
   * `CadCanvas2D` ritar pocket-lager med halvtransparent cyan fyllnad (med utsparade öar) och `ignore`-lager med streckade referenslinjer.
   * `walkIgmDocument` i [packages/cam-engine/src/post-sdk.ts](../../packages/cam-engine/src/post-sdk.ts) hanterar automatiskt **blandade dokument** (`preserveExecutableZ: true`) där 2.5D-pocketlager (3D-verktygsbanor) blandas med vanliga 2D-konturlager (`kind: 'geometry'`), så att 2D-konturlagren alltid får säkra `G0`-ansatser, `safeZ`-retract och `cutZ`-plunge (från `jobDefaults` eller per-lager `cutZ`/`passCount`).

---

## 2. Integration i CAD & CAM, Presets och `.igm.json`

Per-lager bearbetningsinställningar lagras i `IgmProjectCamSettings.layerOps` (se [packages/igm/src/project.ts](../../packages/igm/src/project.ts)) med typen `LayerCamOperation` från [packages/cam-engine/src/pocket-2d.ts](../../packages/cam-engine/src/pocket-2d.ts):

```ts
export interface LayerCamOperation {
  kind: 'contour' | 'pocket' | 'ignore';
  contour?: {
    toolNumber?: number;
    toolDiameter?: number;
    feed?: number;
    clockwise?: boolean;
    cutSide?: 'on' | 'inside' | 'outside';
    compMode?: 'cam' | 'controller';
    cutZ?: number;
    passCount?: number;
  };
  pocket?: ContourPocketOptions;
}
```

* **Arbetsflöde i CAD-fliken**: I [ImportCamView.tsx](../../apps/web/src/views/ImportCamView.tsx) konfigureras det aktiva lagrets bearbetning (**Contour**, **2.5D Pocket** eller **Ignore (Ref)**) direkt under lagerlistan i **CAD**-fliken — inklusive val av **Mill Cutting Preset** ([packages/cam-engine/src/mill-presets.ts](../../packages/cam-engine/src/mill-presets.ts)) som fyller i skärdata (verktygsdiameter, matning, dykmatning, stegdjup, sidosteg, fräsriktning, finskäretillägg och spindelvarvtal) och kan sparas lokalt i `localStorage`.
* **Exempel på flerlagerjobb**:
  * Lager `outer-frame` → **`contour`** (valfritt eget verktyg `T<n>` och matning)
  * Lager `center-pocket` → **`pocket`** (offset, djup 4 mm, `stepDown` 2 mm, `stepOverPct` 50 %)
  * Lager `construction` → **`ignore`** (visas streckat i 2D CAD, skickas inte till postprocessorn)

---

## 3. Arkitektur & Paketplacering

* **`packages/cam-engine/src/pocket.ts` + `pocket.test.ts`**: Nivå 1 parametriska fickor (`rect_pocket`, `circ_pocket`, `slot`) med bevarad `semanticCycle`.
* **`packages/cam-engine/src/pocket-2d.ts` + `pocket-2d.test.ts`**: Nivå 2 godtycklig 2.5D-fickfräsning med `clipper2-ts`, ö-detektion och `applyLayerCamOperations`.
* **`packages/cam-engine/src/mill-presets.ts` + `mill-presets.test.ts`**: Zod-validerade skärdata-presets för fräsning (`DEFAULT_MILL_PRESETS`).
* **`packages/cam-engine/src/post-sdk.ts`**: Stöd i `walkIgmDocument` för blandade 3D-pocketlager och 2D-konturlager.
* **`apps/web`**: Per-lager bearbetning + Cutting Presets i **CAD**-fliken i [ImportCamView.tsx](../../apps/web/src/views/ImportCamView.tsx), parametriska fickor i [CadPocketPanel.tsx](../../apps/web/src/components/cad/CadPocketPanel.tsx), samt dubbelklick-slingmarkering och pocket/ignore-visualisering i [CadCanvas2D.tsx](../../apps/web/src/components/cad/CadCanvas2D.tsx).

---

## 4. Planerad vidareutveckling

* **Helikal ramp-inmatning (`helix`)** för 2.5D-konturfickor (spiralformad `G2`/`G3` + `Z`).
* **Hållbryggor (*tabs*)** för genomskärning av ytterkonturer.
* **Borrcykel-operation (`drill`)** för punkt-/cirkelhålslager.

# Gemensam bearbetningsgeometri

**In short:** Verktyget ska följa samma bana relativt detaljen i visning, simulering och STEP. Motorerna får beräkna resultatet på olika sätt.

**Status:** Välj själv en lokal modell för livevyn under maskinens kinematikinställningar. Kontrollera riktningen mot maskinen. Valet styr varken maskinen eller avverkningssimuleringen.

I **CAD/CAM → Cut Sim → Model** finns ett separat val för avverkning och verktygsriktning vid uppspelning. Webbläsaren minns valet mellan jobb, inte i projektfilen. Kontrollera därför modellen när du byter jobb. Rotationsaxlar i synliga snitt kräver en modell som deklarerar dem, förutom explicit cylindrisk A-projektion. STEP använder inte valet.

[Regressionstestet för B0° → B90°](../packages/viewer-3d/src/rotary-sweep.test.ts) kontrollerar att Head AB skär mot +X, Table B mot −X och att XYZ avvisas. Den tillfälliga demonstrationen finns inte i CAM.

- Beskriv verktyget en gång och skilj skärande delar från hållare och skaft.
- Låt maskinmodellen beräkna verktygets läge, inte varje simulator för sig.
- Kontrollera även lutande verktyg och material som ska finnas kvar ovanför ett underskär.

---

<details>
<summary>Agent context: evidence and working detail, for AI agents and anyone verifying the summary above</summary>

## Agent context

### Context

En bearbetning kan börja med CAD och CAM eller ett importerat NC-program. Båda vägarna ska ge samma beräkningsunderlag när de beskriver samma rörelse. `IgmDocument`, `CamOperation[]` och `IgmProgram` behåller sina ansvarsområden. Underlaget härleds vid behov och kan återskapas. Det ska inte bli en fjärde redigerbar projektmodell.

### Evidence

Nuläge 2026-12-21:

- **4B.3a:** [machining-geometry/tools](../packages/machining-geometry/src/tools/sampling.ts) äger `RadialToolProfile` och interpolation av `R(z)` och `Z(r)`. `viewer-3d` återexporterar samma funktioner. Externa plugins kan använda `sdk.machiningGeometry` när värden erbjuder det.
- **4B.3b.1:** [Normalisering](../packages/machining-geometry/src/tools/normalize.ts) och [profilutvinning](../packages/machining-geometry/src/tools/mesh-profile.ts) arbetar på trianglar utan beroende till visningen. Normalisering roterar även normalerna och bevarar triangelordning och källans yt-ID:n. Profilutvinning behöver bara positioner och eventuella index. Filformat och rendering ligger utanför paketet.
- **4B.3b:** [Parametriska profiler](../packages/machining-geometry/src/tools/parametric.ts) delar konens lutning och hörnradie med IGM, paketets enda beroende. Beräkna direkt från parametrarna utan att bygga profildelar per mätpunkt. Sampla över den angivna skärlängden, även när den understiger diametern. Noll hörnradie ger en plan spets. Raymarch får fortsatt 64 värden per profil. Detta migrerar inte övriga pluginers egna formler.

- [CNC-kärnan](../packages/cnc-core/src/kinematics.ts) har 13 klassbeskrivningar för KMotionX, konfigurationshantering och äldre beräkningsfunktioner. Maskinparametrar kan vara i KMotionX:s egna enheter. `ToolPose` finns i IGM: spets i mm och enhetsvektor mot spindeln.
- **4B.3d:** [Plugin-SDK](../packages/plugin-sdk/src/types.ts) har `kinematicsModels` i manifest och laddade plugins. [Registret](../packages/plugin-sdk/src/registry.ts) listar metadata med `getKinematicsManifests()` utan att ladda kod. Välj med `{ pluginId, id }`. `loadKinematicsModel` kräver rätt leverantör och modell och avvisar okända val. Detta ändrar inte den äldre parsningen av `Kinematics.txt`.
- **4B.3e, reviderat:** [Generisk kinematik](../external-plugins/kinematics/generic/src/manifest.ts) erbjuder 16 fristående modeller utan KFLOP. Vite genererar `plugin.json` ur samma metadata. [Integrationsprovet](../packages/plugin-sdk/src/simulation-kinematics.test.ts) laddar byggd ESM utan maskinplugin och kontrollerar mellanlägen under A0 → A1080. Robotlänkar är schematiska. Kabelmodeller visar endast XYZ.
- **WebSocket:** I den granskade KMotionX-källan `9a56ccc`, `KMotionX/examples/kmxWeb/WebController.cpp:258–295`, använder ansluten hårdvara `main_status.Dest` → `TransformActuatorstoCAD` → `ConvertAbsoluteToMachine`. Simuleringsgrenen använder `current_x` osv. `GCodeInterpreter/GCodeInterpreter.cpp:1367–1378` konverterar enheter. [Avkodaren](../packages/kmx-protocol/src/decoder.ts) läser XYZABC, sätter U/V till noll och [klienten](../packages/cnc-core/src/controller.ts) räknar bort aktivt fixturoffset. Det är inte en uppmätt eller generellt verifierad verktygsspets. Kontrollera längdkompensation och TCP på aktuell maskin.
- [R/Z-profilen](../packages/igm/src/tool-profile.ts) finns för fem grundverktyg samt T-spår och laxstjärt. [STEP-extraktionen](../packages/viewer-3d/src/brep-cut-extract.ts) överför inte en allmän orienterad verktygsrörelse. Se [delplan 4C](./step-export-plan.md#how-to-continue) för skillnaden mellan generering, simulering och kontroll av underskär.

### Analysis

**Föreslagen ansvarsfördelning**

| Steg | Ansvar och gräns |
|---|---|
| Programutvärdering | Bevara instruktion, källreferens, verktyg, axelrörelse, rörelseordning och intervall. Behåll bågar och helixar analytiskt så länge det går. |
| Kinematik | Beräkna verktygets läge relativt arbetsstycket. Ange explicit vad som redan är transformerat, inklusive arbetsnolla och verktygsspetskompensation (RTCP). Tillämpa inte samma rotation två gånger. |
| Verktyg | Härled skärdel, hals, skaft och hållare i verktygets lokala koordinater. Bara skärdelen avverkar. Kontrollera kollisioner mot materialet vid rätt tidpunkt. |
| Avverkning | Konsumera rörelse, profil, råämne, valt tidsintervall och noggrannhetskrav. Motorn väljer intern representation och rapporterar begränsningar. |
| Resultat | Skilj visualiseringsmesh, numerisk volym och analytisk solid. En mesh får inte presenteras som analytisk STEP. |

**Kinematik som pluginbidrag.** I värden kan en plugin med registeråtkomst använda `await sdk.loadKinematicsModel(ref)` en gång per jobb. `capabilities.toolPose` är obligatorisk och `capabilities.links` anger om `getLinkSegments` finns. Anropa `getToolPose` med utvärderade axlar och modellens parametrar. Punktvis utvärdering innebär inte stöd för en viss maskins kontinuerliga interpolation. Överför inte funktionsobjekt till workern.

`axes` anger programmerade koordinater, typ och vad som rör sig. `simultaneousAxes` gäller modellen, inte styrsystemets kapacitet eller antalet motorer. `input: 'workpiece-tip'` betyder att XYZ redan anges i arbetsstyckets ram. [Livevyn](../apps/web/src/lib/use-live-kinematics.ts) behåller DRO:s arbetsposition och använder bara riktning och eventuella länkar. Modellen får sina egna standardvärden, aldrig maskinens parameterfil. Valet sparas i webbläsaren per anslutning, maskinnamn och sparad klass. Ingen automatisk matchning; samma namn innebär inte samma motoranslutningar. Saknas en modell visas detta i vyn.

KMotionX äger den fysiska kinematiken. En klientplugin är inte ett bevis på att kontrollern stöder modellen eller har aktiverat sparade inställningar. Håll beräkningen utanför exekverings- och säkerhetsvägen. Använd publika SDK-kontrakt och registrerade tjänster, aldrig importer mellan externa plugins.

**Rörelse i en worker.** Överför data, inte funktionsobjekt. Antingen laddar workern en kompatibel modell eller får den en utvärderad rörelsebeskrivning med angiven felgräns. Bevara rotationscentrum, tecken, hela varv och maskinens interpolationsregler. A0 → A1080 får inte bli stillastående bara för att ändlägena sammanfaller. Använd mm och grader efter explicit enhetsomvandling. Avbrott ska frigöra resurser utan att blockera maskinkontrollen.

**Positiv avverkningsvolym.** Vid tid `t` är resultatet råämnet minus unionen av skärdelens alla lägen under skärande rörelser fram till `t`. Avsluta mitt i sista rörelsen vid behov. Unionen definierar resultatet, inte algoritmen. En motor kan bygga svepets exponerade ytor direkt, arbeta i lokala grupper eller använda en volymrepresentation. En enkel höjdkarta räcker inte för underskär. Ett fast lutat verktyg kan behandlas i ett lokalt plan; kontinuerlig lutning kräver att riktningen följer rörelsen.

### Unknowns

Vilka modeller återger kontrollerns interpolation och rotationscentrum tillräckligt väl? Vilken workerstrategi fungerar med externa modeller? Vilka toleranser, tidsgränser och minnesgränser ska gälla för varje resultattyp? Ingen generell prestandavinst för en positiv solid är visad.

### How to continue

**Överlämning efter 4B.3b.1 (`0f7130e`).** Använd `@kmxcnc/machining-geometry/tools` i arbetsytans paket och `sdk.machiningGeometry` i externa plugins, även i [simuleringsworkern](../packages/viewer-3d/src/stock-sim.worker.ts). Viewers publika exports finns kvar för kompatibilitet. De gamla filerna `stock-sim-tool-profile.ts` och `tool-mesh-normalize.ts` är borttagna. [Testerna](../packages/machining-geometry/src/tools/mesh-profile.test.ts) jämför indexerade och oindexerade trianglar och kontrollerar att `faceIds` bevaras. Raymarch-pluginens byggda JavaScript var byteidentiskt före och efter flytten. Det är ingen GPU-prestandamätning.

**4B.3c:** [Rörelsegeometrin](../packages/machining-geometry/src/motion/index.ts) nås via `@kmxcnc/machining-geometry/motion` och `sdk.machiningGeometry` även i workern. `prepareMotion` utgår från ett utvärderat segment. `sliceMotion` behåller originalsegmentet med källreferens och avgränsar intervallet utan att skriva om `ArcSegment`. `evaluateMotion` använder kurvparameter, inte tid eller båglängd. A/B/C interpoleras utan vinkelomslag, U/V linjärt. Det är axelvärden, inte en maskinpose.

- IGM äger bågplan, Bézier och rationella splines. CAM delar redan polära flervarvsrörelser i hela varv och restbåge. Lägg inte till extra varv på de segmenten. [SDK-testet](../packages/plugin-sdk/src/motion.test.ts) följer 810° från program till delrörelser.
- Viewer och Heightmap delar båguppdelning men behåller olika vinkelsteg. Förhandsvisningen begränsas till 4096 steg och är ingen toleransgaranti. För äldre ZX/YZ-bågar utan centrum-Z använder förhandsvisningen start-Z; IGM:s grundvärde är noll. Ange alltid centrum-Z för entydig geometri.
- [STEP-extraktionen](../packages/viewer-3d/src/brep-cut-extract.ts) delar nu upp lutande och icke-XY-bågar i approximativa lägen i stället för att använda en enda korda. Exact avvisar fortsatt ej stödda kurvor. Partiella Bézier- och splineexporter stöds inte.
- **4B.5:** Cylindrical och Voxel använder delad bågsampling. Raymarch behåller sin egen kordindelning med gemensam rörelseutvärdering och stöd för `tool-pose`. GPU-motorn har inte längre en implicit ABC-modell.

**Prestandakrav före migrering av Raymarch:** Kör samma syntetiska banor med samma GPU, webbläsare, upplösning och verktyg före och efter ändringen. Mät efter uppvärmning: CPU-förberedelse, GPU-tid där den kan mätas, totaltid, buffertstorlekar, segmentantal, svarstid vid förflyttning av reglaget och bildfrekvens. Jämför upprepade körningar och geometriskt resultat. Utred reproducerbara försämringar före byte. Behåll WGSL, buffertlayout och rumslig uppdelning i pluginen. Vanliga enhetstester är inte GPU-mätningar.

**4B.3f – första GPU-referens, 2026-12-22.** Kör `npm run bench:raymarch` med Node 24 och Chrome (`CHROME_BIN` utanför macOS). [Mätprogrammet](../scripts/raymarch-browser.mjs) kör 128 syntetiska snitt, plan Ø4 mm, upplösning 128, utan kollisionskontroll. Apple M4 Pro, Metal 3, Headless Chrome 159. Tre separata körningar, vardera tre uppvärmningar och nio fulla omberäkningar. Tabellen anger spannet mellan körningarnas medianer i ms. Förberedelse är väggtid fram till första uppladdning. GPU är summan av tidsstämplade beräkningspass. Totaltiden slutar när GPU-kön är klar.

| Bana | Förberedelse | GPU | Total | Reglage¹ | Packade segment | Uppladdade byte |
|---|---:|---:|---:|---:|---:|---:|
| Linjer | 0,2–0,3 | 1,90–2,03 | 2,4–2,6 | 1,0–1,2 | 1 024 | 49 760 |
| Helixbågar | 0,7–0,8 | 1,64–4,46 | 3,2–6,1 | 0,8–1,5 | 1 936 | 93 792 |

¹ Nio lägesändringar framåt och bakåt utan React-fördröjning eller rendering. Separat uppspelning av helixbanan med den inbyggda WebGPU-renderaren, 800 × 600, gav 59,99–60,08 bilder/s under 20 mätbilder efter 20 uppvärmningsbilder. Detta är inte ett mått på maximal bildfrekvens. Indirektionstabell och brickpool upptog totalt 1 360 476 byte. Positioner och index hade identiska SHA-256-värden mellan körningarna för respektive bana (65 668 respektive 67 440 trianglar). Jämför med samma pluginbygge före ändring, SHA-256 `3e01712ba7de17bf1840769e320f067e430ed68f0134d9bffa41689bf2e81b26`. Mät fler upplösningar och rotationsbanor separat innan dessa migreras.

1. **4B.3e, explicit modell:** Auto väljer en CPU-motor med `tool-pose`. [Workern](../packages/viewer-3d/src/stock-sim.worker.ts) får leverantör, modell-ID och registerupplöst moduladress, inte funktionsobjekt eller maskinparametrar. Den laddar modellen med standardparametrar per jobb. Voxel använder den även mellan segmentändar. Okänd modell, inkompatibel motor och samtidig cylindrisk projektion ska stoppa körningen. [Testerna](../packages/viewer-3d/src/stock-sim-engines.test.ts) använder byggda moduler via klientens Node-reservväg.
2. Voxel har inte längre någon egen tolkning av maskinklasser eller ABC-rotationer. [Jämförelseprovet](../packages/viewer-3d/src/stock-sim-engines.test.ts) kontrollerar sex femaxliga modellpar mot CNC-kärnans referens i testkod. Cylindrisk A-projektion flyttar även spetsen och är fortfarande separat.
3. Anslut befintliga svep till samma underlag. Mät tid, minne, antal subtraktioner och geometri enligt [STEP-planen](./step-export-plan.md). CAM-användaren granskar resultatet före nästa etapp.

**4B.3f – efter bytet.** Raymarch och verktygsmarkören använder nu `preparePreviewArc` och `evaluateMotion`. ZX följer högerhandsregeln och polära bågar kan ändra radie. Raymarch behåller sin segmentindelning, ABC-tolkning och GPU-kod. Detta ger inte stöd för valbara kinematikmodeller i GPU-motorn.

Tre körningar per version gav identiska giltiga voxlar för linjer, XY-helixar och XY-helixar med ABC vid 128, 224, 384 och 512. Testet jämför inte oanvänd utfyllnad i kantblock. ZX och ändrad radie verifieras separat i enhetstester.

Kör `RAYMARCH_BASELINE=./original.mjs node scripts/bench-raymarch.mjs` med den sparade äldre modulen för växelvis mätning på samma GPU-enhet. Alla åtta bågfallen hade byteidentiska uppladdningar. Den stora tidsskillnaden för helix vid 224 i separata processer återkom inte: medianen för 60 omberäkningar per version var 4,85 → 4,95 ms. För ABC vid 512 var motsvarande tid 59,30 → 59,50 ms och separat uppspelning 39,99 → 40,03 bilder/s.

### References

[Systemarkitektur](./architecture.md) · [Maskinkonfiguration](./guides/cnc-and-machine-guide.md) · [Voxelmodell](./core/voxel-cut-sim.md) · [NC-rekonstruktion](./nc-to-cam-reconstruction.md)

</details>

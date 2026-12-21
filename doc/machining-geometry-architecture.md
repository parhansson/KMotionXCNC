# Gemensam bearbetningsgeometri

**In short:** Verktyget ska följa samma bana relativt detaljen i visning, simulering och STEP. Motorerna får beräkna resultatet på olika sätt.

**Status:** Etapp 4B.3b.1 är klar. Parametriska och importerade verktyg delar profilberäkningar. Nästa steg är gemensam rörelsegeometri (4B.3c).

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

- [CNC-kärnan](../packages/cnc-core/src/kinematics.ts) har 13 inbyggda modeller, `KinematicsConfig`, `KinematicsModel` och `ToolPose`. Spetsen anges i arbetsstyckets koordinater och axeln pekar mot spindeln. Konfigurationsparametrar kan vara i KMotionX:s egna enheter.
- [Voxelsimulatorn](../external-plugins/simulators/voxel-sdf-3d/src/stock-sim-voxel.ts) beräknar också verktygsriktning utifrån modellnamn. [Plugin-SDK](../packages/plugin-sdk/src/types.ts) har simulatorer, renderare och tjänster men inget motsvarande bidrag för kinematikmodeller.
- [R/Z-profilen](../packages/igm/src/tool-profile.ts) finns för fem grundverktyg. [STEP-extraktionen](../packages/viewer-3d/src/brep-cut-extract.ts) delar konberäkningen men överför inte en allmän orienterad verktygsrörelse. Att en simulator har stöd för fem axlar innebär inte att STEP har det.

### Analysis

**Föreslagen ansvarsfördelning**

| Steg | Ansvar och gräns |
|---|---|
| Programutvärdering | Bevara instruktion, källreferens, verktyg, axelrörelse, rörelseordning och intervall. Behåll bågar och helixar analytiskt så länge det går. |
| Kinematik | Beräkna verktygets läge relativt arbetsstycket. Ange explicit vad som redan är transformerat, inklusive arbetsnolla och verktygsspetskompensation (RTCP). Tillämpa inte samma rotation två gånger. |
| Verktyg | Härled skärdel, hals, skaft och hållare i verktygets lokala koordinater. Bara skärdelen avverkar. Kontrollera kollisioner mot materialet vid rätt tidpunkt. |
| Avverkning | Konsumera rörelse, profil, råämne, valt tidsintervall och noggrannhetskrav. Motorn väljer intern representation och rapporterar begränsningar. |
| Resultat | Skilj visualiseringsmesh, numerisk volym och analytisk solid. En mesh får inte presenteras som analytisk STEP. |

**Kinematik som pluginbidrag.** Utöka befintliga manifest, register och `createPlugin(sdk)` med beskrivningar av modeller, parametrar, enheter och deklarerat stöd för exempelvis verktygsläge, kontinuerlig rörelse och mekanismlänkar. Börja med adaptrar för de inbyggda modellerna. Behåll kompatibilitet med befintliga maskinprofiler. Värden väljer modell efter konfiguration och kontrollerar kapabiliteter. Simulatorn ska inte behöva känna till modellens namn. En okänd modell får inte tyst bli kartesisk vid verifiering eller export.

KMotionX äger den fysiska kinematiken. En klientplugin är inte ett bevis på att kontrollern stöder modellen eller har aktiverat sparade inställningar. Håll beräkningen utanför exekverings- och säkerhetsvägen. Använd publika SDK-kontrakt och registrerade tjänster, aldrig importer mellan externa plugins.

**Rörelse i en worker.** Överför data, inte funktionsobjekt. Antingen laddar workern en kompatibel modell eller får den en utvärderad rörelsebeskrivning med angiven felgräns. Bevara rotationscentrum, tecken, hela varv och maskinens interpolationsregler. A0 → A1080 får inte bli stillastående bara för att ändlägena sammanfaller. Använd mm och grader efter explicit enhetsomvandling. Avbrott ska frigöra resurser utan att blockera maskinkontrollen.

**Positiv avverkningsvolym.** Vid tid `t` är resultatet råämnet minus unionen av skärdelens alla lägen under skärande rörelser fram till `t`. Avsluta mitt i sista rörelsen vid behov. Unionen definierar resultatet, inte algoritmen. En motor kan bygga svepets exponerade ytor direkt, arbeta i lokala grupper eller använda en volymrepresentation. En enkel höjdkarta räcker inte för underskär. Ett fast lutat verktyg kan behandlas i ett lokalt plan; kontinuerlig lutning kräver att riktningen följer rörelsen.

### Unknowns

Vilka modeller återger kontrollerns interpolation och rotationscentrum tillräckligt väl? Vilken workerstrategi fungerar med externa modeller? Vilka toleranser, tidsgränser och minnesgränser ska gälla för varje resultattyp? Ingen generell prestandavinst för en positiv solid är visad.

### How to continue

**Överlämning efter 4B.3b.1 (`0f7130e`).** Använd `@kmxcnc/machining-geometry/tools` i arbetsytans paket och `sdk.machiningGeometry` i externa plugins, även i [simuleringsworkern](../packages/viewer-3d/src/stock-sim.worker.ts). Viewers publika exports finns kvar för kompatibilitet. De gamla filerna `stock-sim-tool-profile.ts` och `tool-mesh-normalize.ts` är borttagna. [Testerna](../packages/machining-geometry/src/tools/mesh-profile.test.ts) jämför indexerade och oindexerade trianglar och kontrollerar att `faceIds` bevaras. Raymarch-pluginens byggda JavaScript var byteidentiskt före och efter flytten. Det är ingen GPU-prestandamätning.

**4B.3c:** Inventera befintlig interpolering i IGM, CAM och simulatorerna före migrering. Bevara hela varv, axelrörelser och källreferenser vid delrörelser. Ändra inte CAD:s `ArcSegment`.

**Prestandakrav före migrering av Raymarch:** Kör samma syntetiska banor med samma GPU, webbläsare, upplösning och verktyg före och efter ändringen. Mät efter uppvärmning: CPU-förberedelse, GPU-tid där den kan mätas, totaltid, buffertstorlekar, segmentantal, svarstid vid förflyttning av reglaget och bildfrekvens. Jämför upprepade körningar och geometriskt resultat. Utred reproducerbara försämringar före byte. Behåll WGSL, buffertlayout och rumslig uppdelning i pluginen. Vanliga enhetstester är inte GPU-mätningar.

1. Utvecklare låser referensfall för bord, huvud, hybrid och roterande arbetsstycke. Jämför spets och riktning vid start, mellanlägen och slut. Prova även okänd modell och avbrott.
2. Inför pluginbidrag och adaptrar utan att ändra maskinens konfiguration. Ersätt duplicerad matematik först när resultaten är jämförda.
3. Anslut befintliga svep till samma underlag. Mät tid, minne, antal subtraktioner och geometri enligt [STEP-planen](./step-export-plan.md). CAM-användaren granskar resultatet före nästa etapp.

### References

[Systemarkitektur](./architecture.md) · [Maskinkonfiguration](./guides/cnc-and-machine-guide.md) · [Voxelmodell](./core/voxel-cut-sim.md) · [NC-rekonstruktion](./nc-to-cam-reconstruction.md)

</details>

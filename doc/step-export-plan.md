# Plan för STEP-export: CAD-modell och bearbetat material

**In short:** Exportera antingen den konstruerade detaljen eller materialet som verktygsbanorna lämnar kvar. Använd aldrig CAD-modellen för att dölja avvikelser i bearbetningen.

**Status:** 4D.1 och första delen av 4D.2 verifierade på [demoprojektet](./samples/undercut-demo.igm.json). Gängprofil och lutande verktyg återstår. [V1–V3](#cad-visning-och-beräkningsgeometri) införda för STEP-import, manuell visuell kontroll återstår. En genererad bana eller godkänd STEP-export är inget körgodkännande.

| Etapp | Resultat |
|---|---|
| 1. Två exporttyper | CAD-vyn sparar originalet. Cut Sim sparar slutresultatet eller materialet vid reglagets position. |
| 2. Verktygsprofiler | Prototyp för bullnose. Gemensam profilmodell finns från 4A. |
| 3. Sammanhängande banor | Tre kulfräsjobb klarar återimport i Exact. Kontrollera även aktuellt och slutligt material i appen. |
| 4. Införande | CAM ska kunna skapa även olämpliga banor. Simulera dem och granska varningarna innan du ändrar banan. |
| Utökning | Prioritera T-spår, laxstjärt och enkelprofilgängfräs före Lollipop. |
| Senare, valfritt | Visa kvarvarande material och överskärning mot CAD-modellen. |

---

<details>
<summary>Agent context: evidence and working detail, for AI agents and anyone verifying the summary above</summary>

## Agent context

### Context

De två exporterna svarar på olika frågor. De är inte två kvalitetsnivåer av samma fil.

| | Export CAD Model | Export Machined Stock |
|---|---|---|
| Fråga | Hur ska detaljen se ut? | Vad återstår efter de valda skären? |
| Indata | Vald CAD-solid och dess placering | Råämne, verktygsgeometri, körda delar av verktygsbanan och simuleringsposition |
| Format | STEP från den analytiska modellen | STEP från beräknad solid eller STL från simuleringsmeshen |
| Oberoende av | Verktyg, stepover, operationsordning och simuleringsläge | Tillgång till en CAD-referens när verktygsbanorna redan finns |
| Användning | Konstruktion och ritningsunderlag | Bearbetningskontroll, restbearbetning och nästa uppspänning |

I etapp 1 hämtar **Original STEP** den importerade STEP-filen i originalkoordinater, utan uppspänningens transform. Det är inte en ny CAD-solid från en mesh eller 2D-ritning.

I Cut Sim exporterar huvudknappen **Final STEP** alltid alla synliga skär. Menyn erbjuder **Export Final Stock** och **Export Current Stock**. Det senare valet läser reglagets position när exporten startar. Vid 0 % är resultatet råämnet. Vid 100 % ska båda ge samma geometri. Mitt i en linje eller plan XY-båge räknas bara den genomförda delen. Om en kurva inte kan delas ska exporten förklara begränsningen. Att välja kvalitet startar ingen export. STL-knappen avser fortfarande aktuell simulering.

”Bearbetat” betyder här **simulerat med ideal verktygsgeometri**, inte uppmätt på maskinen. Slitage, utböjning och verkliga maskinfel ingår inte. En plan CAD-yta kan därför motsvaras av en yta med ryggar mellan kulfräsens pass. Ryggarna hör hemma i bearbetningsexporten.

### Evidence

Etapp 2: [Profilprototypen](../external-plugins/kernels/occt-brep/src/profile-sweep.ts) bygger bullnose i Exact 3D med extrudering och rotation av en öppen halvprofil vid raka plana skär, plana XY-bågar och vertikala skär. Ramper, plana fräsar, kulfräsar, Fast och Standard använder tidigare metoder. Bågar med överlappande ändar som kräver uppdelning avvisas. Testa Ø6 R1 på ett rakt spår och en kvartscirkel med banradie 10 mm. Kontrollera R1 på båda sidor och i ändarna efter återimport.

Nuläge i arbetskopian den 21 december 2026, inte ett löfte om levererad funktion:

- [Cut Sim](../apps/web/src/hooks/useStockSimulation.ts) förbereder skär i en [worker](../apps/web/src/hooks/prepareStep.worker.ts). Kärnan skapar råämnet, subtraherar verktygsvolymer och skriver STEP.
- [CAM-optimeraren](../packages/cam-engine/src/brep-cut-optimize.ts) grupperar plana skär efter Z och hörnradie. Fast och Standard skickar gränser på 12 respektive 250 bottenkanter för avrundning. Exact behåller de enskilda rörelserna till kärnan.
- [OCCT-kärnan](../external-plugins/kernels/occt-brep/src/occt-kernel.ts) kan redan sammanföra raka kulfräsbanor med varierande Z. Den bygger andra skär med bland annat extrudering och efterföljande avrundning. Det finns alltså en grund att jämföra mot.
- Historiska mätningar på stora jobb före omstruktureringen: Ø3-kulfräs, 791 skär, cirka 0,00031 mm största höjdavvikelse vid ändpunkterna. Ø8 V-bit, 614 skär, cirka 0,00005 mm vid mittpunkterna. Stickproven är inte toleransgarantier. Dessa jobb ingår inte i testsviten.

### Analysis

**Etapp 3 – två skilda problem, 21 december 2026**

- **Överlappande skär.** OCCT kunde lämna material kvar även vid två överlappande ramper. [Rasterindexet](../external-plugins/kernels/occt-brep/src/ball-raster.ts) hittar närliggande parallella pass med samma kulfräsprofil. [Kärnan](../external-plugins/kernels/occt-brep/src/occt-kernel.ts) delar svepet vid skarpa krön och lägger till utvalda verktygslägen som redan ingår i svepet. Urvalsreglerna är empiriska. Efter subtraktionen kontrolleras avståndet till kulans centrumbana på raka pass. Kontrollens marginal är högst 0,01 mm och högst 1 % av radien. Den ändrar inte verktygsradien.
- **Spetsprofil.** [STEP-extraktionen](../packages/viewer-3d/src/brep-cut-extract.ts) skickar spetsvinkel och konhöjd för raka skär till kärnan. Standardvinkeln är 90° för V-bit och 118° för borr. Alla kvalitetslägen använder analytiska koner vid lodräta och horisontella linjer. V-bit har även analytiska rampsvep. Borramper och bågar med båda verktygen stoppas i stället för att ge plan botten.

För en position `t` är målresultatet råämnet minus unionen av alla **skärande** verktygsvolymer fram till `t`. Unionen beskriver matematiken. Kärnan behöver inte bygga en enda stor union om mindre grupper ger samma resultat.

En 2D-union följd av extrudering och avrundning kan ge rätt yttervägg men ta bort ryggar inne i fickan. Separata subtraktioner för varje kort rörelse kan i stället ge sammanfallande ytor vid skarvarna. En giltig solid räcker inte som bevis: ett uteblivet skär kan också lämna en giltig solid.

**Föreslagen gemensam modell:** verktygsprofil → sammanhängande bana → svept verktygsvolym → validering → subtraktion → STEP. För treaxlig fräsning ska verktygsaxeln vara fast även på en ramp. Ett vanligt profilsvep som vrider profilen efter banans tangent är inte automatiskt korrekt.

| Kvalitet i Cut Sim | Föreslaget kontrakt |
|---|---|
| Fast | Prioritera tid. Tillåt definierade förenklingar och redovisa utelämnade radier. |
| Standard, förvalt | Optimera sammanhängande skär. Varna när en radie reduceras eller en rörelse approximeras. |
| Exact 3D | Bevara svepets geometri inom beslutad numerisk tolerans, inklusive ryggar. Stoppa med berört skärintervall om det inte går. |

Inget läge får tyst hoppa över en misslyckad subtraktion. CAD-exporten har inget kvalitetsval. Om en analytisk CAD-solid saknas ska användaren få veta det, inte få en omärkt meshkonvertering.

**Föreslagen verktygsmodell och prioritering**

`buildToolProfile(tool, fluteLengthMm)` kräver explicit skärlängd. Z utgår från spetsen. Endast `cutting` får avverka material. Modellen antar cylindriskt skaft med nominell diameter och placerar hållaren vid angivet utstick eller verktygslängden. Den härleder ingen hals och avvisar importerade meshverktyg.

Verktygsbiblioteket beskriver slutna rotationsprofiler med linjer och cirkelbågar i R/Z-planet, i mm. Tillåt flera höjder vid samma radie. Rendering, simulering och STEP ska härleda sin geometri från samma profil. Skilj skärande delar från hals, skaft och hållare. De senare ska kollisionskontrolleras, inte avverka material.

| Prioritet | Verktyg | Referensfall |
|---|---|---|
| 1 | Flat, Ball, Bullnose, V-bit, Drill | Hörnradie från noll till verktygsradien. Mät även spårbredd och bottenform för olika spetsvinklar. |
| 2 | T-slot/Keyseat, Dovetail | Horisontella G1 och G2/G3 med material kvar ovanför underskäret. Kontrollera halsens frigång. |
| 2 | Gängfräs med en skärprofil (Single Profile Thread Mill) | Sidledes V-profil. Verifiera en helix med samtidig Z-rörelse, inklusive in- och utgång. |
| 3 | Gängfräs med flera profiler, egen rotationsprofil | Kontrollera profilavstånd och flera skärande delar. |
| 4 | Lollipop | Utred om en egen rotationsprofil räcker i stället för en separat verktygstyp. |

För gängfräsning definierar verktyget skärdiameter, hals, skaft, profilvinkel, spetsbredd, radier och antal profiler. CAM-operationen anger nominell diameter, stigning, antal starter, invändig eller utvändig gänga samt höger- eller vänstergänga. Kontrollera axiell förflyttning per varv mot stigning gånger antal starter. Enbart profilvinkeln garanterar inte rätt gängform.

En höjdkarta med ett Z-värde per XY-position kan inte visa underskär. Kräv deklarerat stöd för flera materialintervall eller volymgeometri. Om stödet saknas ska användaren få veta det. Sluttande T-spår och laxstjärt får ta längre tid än plana skär, men inte förlora geometri. Helix är däremot ett grundkrav för gängfräsning.

### Unknowns

- Vilka toleranser för yta, radie och volym är acceptabla per läge? Vilka tids- och minnesgränser gäller i webbläsaren?
- Ska CAD-exporten senare även erbjuda aktuell uppspänning? Hur hanteras flera solider?
- Vilka svep klarar den distribuerade OCCT/WASM-versionen med fast verktygsaxel, särskilt helixar, snäva bågar och partiella rörelser?

### CAD-visning och beräkningsgeometri

**Beslut för planeringen:** Dela B-Rep-källa, ytidentitet och uppspänning. Håll visningstolerans, CAM-underlag, simuleringsupplösning och STEP-exportens noggrannhet oberoende. Inför ingen andra mesh förrän trianguleringen faktiskt behöver skilja sig. Varken kanter eller nya renderingslägen är krav för 4D.

| Verifierat vid `4ecbd04` | Konsekvens |
|---|---|
| [Modelladdaren](../apps/web/src/hooks/use3dModelLoader.ts) importerar vid 0,1 mm. [Viewer3DPanel](../apps/web/src/components/cnc/Viewer3DPanel.tsx) skickar samma transformerade `loadedModel.geometry` till renderaren, aktiv CAM-mesh och direktvalen Rough/Finish. [Surface3D](../packages/cam-engine/src/surface-3d.ts) använder positioner, index och `faceIds`, inte vertexnormaler. | Ändra bara normaler i V1. Ny tessellering kan ändra såväl fräsbanan som [transformerade ytgränser](../packages/viewer-3d/src/model-setup-transform.ts) och Auto-Stock. Skydda samtliga dessa vägar innan visningskvalitet blir valbar. |
| `BRepFaceInfo.normal` styr bland annat uppriktning och [CAM-klassning](../packages/cam-engine/src/step-to-cam.ts). [Ytmarkering](../packages/viewer-3d/src/face-picking.ts) kopierar däremot meshens hörnnormaler i båda renderarna. | Ersätt aldrig ytmetadata med skuggningsnormaler. Behåll kopplingen triangel → yta → konturextraktion även efter Setup. |
| [IgmSolidRef](../packages/igm/src/types.ts) refererar till källfil och transform. Laddaren återimporterar blobben, inte en sparad STEP-tessellering. [Cut Sim och Exact](../apps/web/src/hooks/useStockSimulation.ts) utgår från program, verktyg och råämne. Exact bygger en solid och frigör den efter export. | Ingen projektmigrering för V1. Ingen CAD-kantdata i voxelmeshar, GPU-brickor eller verktygsbanor. Om visningsmesh senare cachas: nyckla på källrevision, tesselleringsparametrar och formatversion. Spara inte sessionsbundna `solidId` som beständiga nycklar. |

**Separat visningsspår, i denna ordning:**

1. **V1 – mjuk skuggning, införd.** [OCCT-workern](../external-plugins/kernels/occt-brep/src/occt-kernel.ts) använder radialnormaler på sfärer även vid polerna, UV-derivator (`D1`) på övriga krökta ytor och facettnormaler på plan eller vid utebliven ytutvärdering. Ingen utjämning över ytgränser. [Återimportstest](../external-plugins/kernels/occt-brep/src/occt-brep.test.ts) för kulfräst hål och [test av transformerad ytmarkering](../packages/viewer-3d/src/face-picking.test.ts). Jämförelse med `42ced76` på [STEP-exemplet](./samples/demo-3d-surface.step): identiska positioner, index, `faceIds`, ytmetadata och gränser (11 ytor, 1 314 trianglar). Visuell kontroll i båda renderarna återstår. Silhuetten är oförändrad.
2. **V2 – topologiska kanter.** Lägg till valfri kantdata bredvid `mesh` i ett publikt B-Rep-visningsresultat, inte i [SDK:ns generella simuleringsmesh](../packages/plugin-sdk/src/types.ts). Förslag: packade XYZ-polylinjer med offsetar, angränsande `faceIds` och klass (rand, skarp, tangentiell, okänd). Verifiera `BRep_Tool.PolygonOnTriangulation_1`, `IsClosed_2`, `Degenerated` och kontinuitet på riktiga provytor. Dela kanter efter topologisk identitet, filtrera sömmar och degenererade kanter. Rita inte triangelsidor som CAD-kanter. Överför buffertarna i [workerprotokollet](../external-plugins/kernels/occt-brep/src/occt-brep.worker.ts), transformera dem med modellen och använd samma data för markeringskontur, klippning och djup i WebGPU/WebGL. Gemensam stil i `viewer-3d/theme`. Förval **Shaded with Edges** när stöd finns, annars **Shaded**.
3. **V3 – visningslägen och silhuett.** Shaded, Shaded with Edges, topologisk Wireframe (inklusive tangentiella kanter) och diagnostisk Mesh (triangelsidor). Valen sparas i `ui-preferences.ts`. Medium återanvänder importens 0,1 mm. Low (0,4 mm) och High (0,02 mm) kör `tessellateDisplay` på en separat kopia i OCCT-workern. Endast referensrendering och picking byter mesh. Setup, Auto-Stock och CAM behåller importgeometrin. Yt-ID:n gäller inom en solidrevision, inte över Boolean eller STEP-återimport. Förhandsvisning av genererade solider före `disposeSolid` återstår.

**Regressionsprov:** Använd samma källsolid och Setup i två visningskvaliteter. Jämför ytval, Auto-Stock, CAM-banor, NC, kollisionsutfall och återimporterad STEP-geometri vid samma bearbetningssteg. Bara bilden får skilja sig. Återanvänd 4C.7:s solider för visuella prov, inte skärmbilder eller visningsmesh som geometriskt facit.

### How to continue

**STEP är en konsument av [bearbetningsgeometrin](./machining-geometry-architecture.md).** Vid [NC-rekonstruktion](./nc-to-cam-reconstruction.md) kan vi jämföra originalets och den nya banans återstående material. Jämför samma råämne, koordinatsystem, verktyg och bearbetningsstadium. CAD-originalet är en separat referens. Likvärdigt material bevisar inte likvärdig maskinrörelse.

| Etapp | Nästa beslut och kontroll |
|---|---|
| 4A–4B.3 | Behåll dagens [profilmodell](../packages/igm/src/tool-profile.ts), analytiska specialfall och verifierade jobb som referens. Lokala reservmetoder är inte en färdig generell svepmotor. |
| 4B.4 | Anslut grundprofilerna till samma rörelseunderlag. Jämför sekventiell subtraktion, direktbyggda positiva svep och lokala grupper. Mät konstruktion, Boolean, kontroller, minne och fel separat innan metodval. |
| 4B.5 | Gemensam rörelseutvärdering, verktygsmått och modellval införda. Behåll GPU-jämförelsen vid ändringar. |
| 4C | T-spår och laxstjärt: verifiera både kvarvarande tak och kollisioner enligt delplanen nedan. Enkelprofilgängfräs kräver också helixdelen av 4D. |
| 4C.7 | [Acceptanstestet](../external-plugins/kernels/occt-brep/src/sweep-acceptance.test.ts) kör [demoprojektet](./samples/undercut-demo.igm.json) med felproven avstängda via fräspost, återläst RS274, Exact och STEP-återimport. 33 gränslägen mitt i det blinda spåret (verktygscentrum X21) och 45 i slutläget. [Mätning på B-Rep](../external-plugins/kernels/occt-brep/src/step-section.test-helper.ts) före tessellering: ±0,009 mm vid provpunkterna för bland annat tak, öppningar, spårände, kulfräs och bullnose. Inte en global felgräns för hela soliden. |
| 4D | Utöka **avverkningen**, inte CAD:s segmenttyper. Verifiera bågar, flera varv, delskär, fast lutning och därefter varierande orientering. |
| 4D.1 | Exact STEP: cirkulära T-spår och laxstjärt i XY vid konstant Z. [Återimportstest](../external-plugins/kernels/occt-brep/src/sweep-acceptance.test.ts) för halv- och helvarv åt båda håll mäter tak, botten, sidoväggar och ändar på B-Rep. Provet isolerar skärhuvudet, inte en körbar insticksbana. Banradien måste överstiga huvudradien. Överlappande ändar på långa delbågar, helixar och lutande verktyg stöds inte här. |
| 4D.2a | Plan ändfräs, fast Z-axel, konstant banradie i XY. Exact använder [linjära ramper](../packages/machining-geometry/src/motion/index.ts) med högst 0,004 mm kordfel på centrumlinjen, inte en analytisk skruvyta. Varning vid export, stopp över 1 024 delsteg per båge. En polar rörelse på ±720° utvärderas till två varv med samma källreferens. B-Rep-prov efter 1 respektive 1¼ varv vid 2 mm stigning, inklusive överlapp och ändläge. ±0,009 mm vid provpunkterna är inte en global ytgaranti. |
| 4D.2b | Återstår: enkelprofilgängfräs, in- och utgång, invändig och utvändig gänga, kontroll av flankprofil och stigning. En helix med plan ändfräs skapar inte en gänga. |
| 4D.2b.6 | **NC, poststöd infört:** `pole` + `polar_arc` med inkrementell totalvinkel och Z. [Blockindelning](../packages/cam-engine/src/helix-blocks.ts) enligt `PostCapabilities.arcs.multiTurnHelix` och `maxHelixSweepDeg`. TNC 640: ett CP upp till postens konservativa 1080° (inte en verifierad maskingräns). TNC 155 och KMotion: högst ett varv per block. Utan helcirkelstöd: högst 180°. Odeklarerat XY-helixstöd stoppar denna konvertering. Inga STEP-kordor i NC. Koppling till ny CAM-operation återstår. |
| 4E | Jämför mot referensjobben. Testa även reglaget mitt i en rörelse, avbrott och tidig avvisning av geometri som motorn inte stöder. |

**Manuellt postprov, endast simulering:** Öppna [helix-roundtrip.h](./samples/helix-roundtrip.h) och konvertera strukturerat till RS274. Förväntat: två hela G3 och ett kvartsvarv, Z0, Z−2, Z−2,5. Slutpunkt (10, 15, −2,5). TNC 640 från samma strukturerade original ska behålla ett `CP IPA+810 IZ-4.5 DR+`. Konvertering från redan uppdelade G3 ska inte försöka gissa ursprungliga blockgränser.

**Delplan 4C – underskär.** CAM beskriver begärd rörelse, simuleringen visar följderna. Skilj på en ogiltig verktygsdefinition (stoppa), en riskabel bana (generera med varning) och geometri som en viss motor inte kan återge (välj kompatibel motor eller avvisa just den beräkningen). Ändra aldrig importerad NC i tysthet.

| Steg | Status och verifierbart mål |
|---|---|
| Grund | Infört: bibliotek, huvud och hals, Voxel och Raymarch. Exact för raka horisontella och vertikala XYZ-rörelser med < 0,01 mm avvikelse vid återimport. Inte ramper, bågar eller roterande axlar. |
| 4C.1 | Infört: välj projektverktyg i Contour och Pocket. [Återläsningstestet](../packages/cam-engine/src/undercut.test.ts) kopplar NC-numret till projektets profil. CAM varnar utan att ta bort instick eller retraktion. Fristående RS274 beskriver inte hela verktyget. |
| 4C.2 | Infört för T-spår och laxstjärt: [gemensam profil](../packages/igm/src/tool-profile.ts) med skärhuvud, hals, valfritt exponerat skaft och hållare. Centrumskärning anges som ja, nej eller okänd. Varningen vid vertikala instick gäller banan, inte en konstaterad kollision. |
| 4C.3 | Infört i [Voxel](../external-plugins/simulators/voxel-sdf-3d/src/collisions.test.ts) och [Raymarch](../scripts/raymarch-browser.mjs). Ett senare spår tar inte bort en tidigare halskollision. Vid snabbspolning visas en förhandsvisning utan kollisionsbesked. När reglaget släpps kontrolleras banan fram till vald position. |
| 4C.4 | **Review collisions** stannar vid det kontrollerade rörelsestegets slut. **Previous/Next** bläddrar mellan träffarna och **Return** återgår till ursprunglig position. Visar rörelsenummer, skärförlopp, verktygsdel och NC-rad när tillgänglig. Källraden markerar banan i 3D. Genererad RS274 visar operationsnamn om markörerna stämmer, annars lagernamn. G0 visar föregående skärläge. Ingen exakt kontakttid eller automatisk uppspelningspaus. Påverkar inte maskinkörning. |
| 4C.5 | Infört i **Contour → Advanced**. För sidoingång välj Lead-In, **Cut Plane** och **Pick Approach**. **Reverse path** följer skärbanan bakåt före lyft, inklusive ingången bara om den kördes på skärdjup. **Return to approach** går rakt till vald eller beräknad ingångspunkt. **Pick Exit** väljer en egen rak utgång. Rosa ruta visar lyftpunkten. Kontrollera raka genvägar i Cut Sim. Använd CAM-offset för återgång i samma spår, inte G41/G42. |
| 4C.6 | Öppna [testprojektet](./samples/undercut-demo.igm.json) med mappikonen i CAD/CAM. Endast simulering. Kör Cut Sim till 100 %. Välj **Section → X** vid X30 för att jämföra T-spår (Y10), laxstjärt (Y30), blint T-spår med retur (Y70), kulfräs Ø10 R5 (Y90) och bullnose Ø10 R2 (Y110). De två sista har samma djup, 6 mm. |
| 4D.1–2 | Välj **Section → Y** vid Y160. Från vänster: T-spår (X12, G3), ficka (X30), laxstjärt (X48, G2). Båda spåren har banradie 12 och förfräst öppning Ø6. Fickan Ø11 har tre separata spiralnedgångar med Ø6-fräs och plana rensvarv vid Z−2, −4 och −6. Granska `helix-1` ¾ varv in i första nedgången: Z−1,375. Ett avslutat rensvarv i två komplementära bågar som når centrum kan ersättas med en solid cylinder vid Exact-export. Stopp mitt i ett sådant snävt plant rensvarv stöds ännu inte. |

**Kontroll av exemplet:** Med fräsposten, återläst RS274 och Raymarch vid 224³ gav grundläget inga träffar. Aktivera en av de tre sista operationerna i taget. Vid Y130 varnar CAM för instick med icke centrumskärande T2 och simuleringen visar halskollision på sidoförflyttningen. Vid Y70 går T2 in i det redan frästa spåret men lyfter med G0 genom taket i stället för att backa ut. Vid Y50 träffar T4:s Ø8-hals Ø6-spårets vägg. Frånvaro av träff är inte en garanti för frigång.

**Teststrategi 4B.1:** Kör den minsta nivå som kan påvisa felet. Tiderna är mål för lokal utveckling, inte gränser i CI.

| Nivå | Kommando | Omfattning | Mål |
|---|---|---|---|
| L1 | `npm run test:sweep:math` | Profiler, kontaktpunkter, överlapp och oberoende referenshöjder utan OCCT | < 1 s |
| L2 | `npm run test:sweep` | L1, extraktion, optimering och små OCCT-fall med STEP-återimport | < 10 s |
| L3 | `npm run test:sweep:integration` | Syntetiska jobb med flera pass, utan projektfiler | < 30 s |
| L4 | `npm run test:sweep:acceptance` | Genererad lutande yta, positiva svep, 4C.7 och 4D. Kör enbart demoprojektet med `-- -t 'undercut demo'`. | < 10 s (uppmätt 66,9 s med helixprov) |

Testerna använder syntetisk geometri och det incheckade demoprojektet. Använd inte privata projektfiler eller utdrag ur deras banor som testdata. `npm run test:sweep:vbit` väljer V-bit-fallen i L3 och L4. L4 har även ett negativt test: en plan radövergång på en sluttning ger ogiltig topologi med Ø3-kulfräs. Exact ska stoppa exporten. Detta är en känd begränsning, inte ett lyckat skär.

**4B.2 – isolerade fel:** `npm run test:sweep:repro` kör endast de små fallen och deras kontrollfall utan lokala projektfiler. Testerna kräver korrekt geometri efter återimport, inte ett förväntat undantag.

- Kulfräs R2,5: skär 8 och 20 i sinusjobbet räcker för att lämna material kvar. Med 8, 19 och 20 rapporterar kärnan samma frigång (0 mm) som vid 27 skär.
- V-bit Ø8, 90°: syntetiska ramper i båda ordningarna, avlägsna mellanliggande pass och en diagonal radövergång följd av brant stigning.

**Diagnos inför 4B.3:** OCCT kunde rapportera giltig geometri utan att avverka material. [Frigångskontrollen](../external-plugins/kernels/occt-brep/src/sweep-validation.ts) behövs därför även efter topologisk validering. [Ordningsstrategin](../external-plugins/kernels/occt-brep/src/sweep-ordering.ts) och [reservmetoderna](../external-plugins/kernels/occt-brep/src/boolean-recovery.ts) är empiriska och lokala för OCCT, inte generella CAM-regler.

**4B.3 – lokal omräkning:** Om frigångskontrollen hittar kvarvarande material efter ett enskilt kulfrässkär söker kärnan i XY-indexet efter tidigare skär med samma radie och längd vars omslutande rektanglar överlappar. Den väljer högst tre med närmast mittpunkt och subtraherar dem tillsammans med det felande svepet från senast verifierade ämne. Extra sfärer vid ändpunkterna ligger inuti svepen. Frigången kontrolleras för alla skär i gruppen.

För V-bit fungerade inte samma gruppering på redan bearbetat ämne. Reservmetoden subtraherar i stället startkonen och sedan hela rampen med frigångskontroll. Vid en skarp vändning följd av en brant stigning subtraheras länken före rampen. Endast subtraktionsordningen ändras, inte CAM-banan.

**Historisk prestanda:** 614 V-bit-skär tog 501,4 s för subtraktion inklusive kontroller, 0,55 s för STEP-skrivning, 3,09 s för återimport och 1,11 s för mätning. De små testerna mäter inte skalningen hos stora jobb.

Referensen för linjära skär minimerar spetsens höjd längs den del av banan som täcker mätpunkten. Den gäller konvexa spetsar, inte underskär.

Efter återimport jämför testet ändpunkter, mittpunkter och sidopunkter med en oberoende beräknad svepyta. Gränsen är 0,01 mm för både kvarlämnat material och överskärning. Stickproven verifierar inte hela ytan. För två plana parallella pass med R3 och 5 mm stepover är referenshöjden `3 − √(3² − 2,5²) ≈ 1,342 mm`. Den gäller inte vid varierande Z. Pausa efter varje etapp för CAM-användarens test och klartecken.

**Kontroller per etapp och vid införande av nya profiler:**

1. **Fastställ referensen.** Utvecklare och CAM-användare väljer toleranser och testfall. Kontrollera att ändrad stepover påverkar bearbetat material men inte CAD-exporten. Testa start, paus mitt i ett skär och slut.
2. **Prova verktygsprofiler isolerat.** Jämför plana fräsar, bullnose och kulfräsar för plunge, G1, G2/G3 och ramper. Undersök `MakePrism`, `MakeRevol`, `MakePipe` och `MakePipeShell` i den faktiska WASM-distributionen. För ett rakt bullnose-spår ska testet mäta bottenradien längs båda sidor och i ändarna, inte bara räkna torusytor.
3. **Prova sammanhängande svep.** Testa riktningsbyten, överlapp, öar och verktygsbyten. För bullnose med diameter `D` och hörnradie `r`, jämför stepover under och över den plana bredden `D − 2r`. Mät ryggarnas höjd mellan passen och kontrollera tvärsnitt även mellan banans ändpunkter.
4. **Inför per rörelsetyp.** Jämför före och efter på samma jobb: återimporterad solid, volym, lokala avvikelser, antal subtraktioner, tid och högsta minnesanvändning. Behåll tung beräkning i workers, även vid avbrott. Använd kärnans deklarerade funktioner, inte plugin-ID. Kör `./build-web.sh test`, `npm run build:plugins` och `./build-web.sh prod` vid kodändringar.

**Separat framtida funktion:** jämför soliderna i samma koordinatsystem och vid rätt bearbetningsstadium. `Bearbetat − CAD` visar extra material och `CAD − bearbetat` visar saknat material. Redovisa volymer i mm³. Skilj avsiktlig bearbetningsmån från fel och använd en separat avståndsmätning för färgning mot tolerans.

### 4B.4 – första jämförelsen av positiva svep

Kör `npm run test:sweep:acceptance -- -t 'positive sweep' --silent=false`. Fyra G1 per bana, tre verktyg och tre gruppstorlekar ger 45 STEP-återläsningar. Maximal uppmätt höjdavvikelse vid 140 punkter per fall var 0,00938 mm (hörnradiefräs på ramp). Stickproven gäller den triangulerade återläsningen, inte en global toleransgaranti.

| Boolean-anrop, enskilt / parvis / längsta möjliga rad | Plan | Kula | Hörnradie |
|---|---|---|---|
| Konstant Z | 4/2/1 | 4/2/1 | 4/2/1 |
| Rak ramp | 4/2/1 | 4/2/1 | 4/2/1 |
| Nedför och uppför | 4/2/2 | 4/2/1 | 6¹/2/1 |
| 90° hörn eller separata överlappande pass | 4/2/2 | 4/2/2 | 4/2/2 |

Mätningen skiljer på konstruktion, `Cut.Build` och kontroller av godkända resultat. `wasmBytes` är delad minneskapacitet efter Boolean, inte allokerade byte per svep. Körordning och uppvärmning påverkar tiderna.

Exact slår nu ihop sammanhängande linjer med samma riktning och lutning för plan- och hörnradiefräs. För planfräsen bildar den lägre ändens bottenskiva och den svepta främre halvcirkeln rampens undersida. Hela svepet sys till en kontrollerad solid före subtraktion. Tidigare krävde fyra raka rampsegment 16 subtraktioner utan gruppering och fyra med gruppering. Diagonala ramper i båda riktningarna provas även utan mätläge. Fast och Standard är oförändrade.

**Hörnradiefräs i Exact:** När hela jobbet är en rak ramp bygger kärnan direkt ett mindre plant svep och lägger på hörnradien en gång. Tre interna sammanslagningar försvann och konstruktionstiden i ett prov sjönk från 92 till 7 ms (inte total exporttid). För en rak dal förenas två plana kärnor före avrundningen. Då behöver OCCT inte skära två sammanfallande rundningar mot varandra. Den gemensamma ovansidan får bara kortas ovanför ämnet. Vid för kort verktyg, ytterligare lutningsbyten eller svängar behålls den tidigare radvisa metoden.

¹ Kör hela serien. Vid tvingad sekventiell bearbetning gav OCCT ibland geometri upp till Z=22 mm trots ämnets topp vid Z=0. Två försök underkändes och samma ramp byggdes om i motsatt riktning från senast giltiga ämne (`reversedRamps`). Den interna orsaken till OCCT:s ordningsberoende är inte fastställd. Den sammanhängande dalen behövde inget omförsök.

**Stresstest:** `npm run test:sweep:stress` kör 16 jobb i två ordningar med en delad WASM-instans per ordning och en tidsgräns på 180 s per process. [Testet](../external-plugins/kernels/occt-brep/src/sweep-stress.test.ts) kontrollerar 36 punkter per jobb mot en numerisk referens. Det provar först den återlästa soliden med vertikala sträckor vid ±0,01 mm och sedan den triangulerade ytan. Alla 32 jobb krävde en enda subtraktion vardera. Största uppmätta höjdavvikelse var 0,00465 mm.

### References

- [STEP och 3D-CAM](./step-and-3d-cam-concept.md)
- [Simuleringsmotorer och verifiering](./stock-simulation-engines.md)
- [Extraktion av verktygsbanor](../packages/viewer-3d/src/brep-cut-extract.ts)

</details>

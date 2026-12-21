# Plan för STEP-export: CAD-modell och bearbetat material

**In short:** Exportera antingen den konstruerade detaljen eller materialet som verktygsbanorna lämnar kvar. Använd aldrig CAD-modellen för att dölja avvikelser i bearbetningen.

**Status:** Etapp 3C infördes 21 december 2026. CAM-användaren testar före nästa etapp.

| Etapp | Resultat |
|---|---|
| 1. Två exporttyper | CAD-vyn sparar originalet. Cut Sim sparar slutresultatet eller materialet vid reglagets position. |
| 2. Verktygsprofiler | Prototyp för bullnose. Gemensam profil återstår. |
| 3. Sammanhängande banor | Båda kulfräsjobben klarar återimport i Exact. Kontrollera även aktuell och slutlig stock i appen. |
| 4. Införande | Verifiera varje verktyg och rörelse efter återimport. |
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
- Lokal återspelning av `toooltest.igm.json` och `toooltest.step`: 3D Finish, T6 kulfräs Ø3 mm, stepover 4 mm, sampling 0,6 mm. Felet vid skär 5 av 791 reproducerades. Efter ändringarna gick alla tre lägen att exportera och återimportera. Största beräknade höjdavvikelse vid de 791 kontrollerade ändpunkterna var cirka 0,00031 mm. Det är ett stickprov, inte en toleransgaranti för hela ytan eller ett test av bullnose. Projektfilerna är lokala; [regressionstestet](../external-plugins/kernels/occt-brep/src/occt-brep.test.ts) innehåller en kort del av banan.

### Analysis

**Etapp 3 – två skilda problem, 21 december 2026**

- **Överlappande skär.** OCCT kunde lämna material kvar även vid två överlappande ramper. [Rasterindexet](../external-plugins/kernels/occt-brep/src/ball-raster.ts) hittar närliggande parallella pass med samma kulfräsprofil. [Kärnan](../external-plugins/kernels/occt-brep/src/occt-kernel.ts) delar svepet vid skarpa krön och lägger till utvalda verktygslägen som redan ingår i svepet. Urvalsreglerna är empiriska. Efter subtraktionen kontrolleras avståndet till kulans centrumbana på raka pass. Kontrollens marginal är högst 0,01 mm och högst 1 % av radien. Den ändrar inte verktygsradien.
- **Förlorad verktygsprofil.** [Simuleringen](../packages/viewer-3d/src/stock-sim-tool-profile.ts) använder `tipAngleDeg` för V-bit och borr. [STEP-extraktionen](../packages/viewer-3d/src/brep-cut-extract.ts) och [kärnans kontrakt](../packages/plugin-sdk/src/types.ts) för inte vidare vinkeln. Exact avvisar verktygen. Fast och Standard kan ge plan botten utan varning. Tills profilen stöds ska exporten stoppa med en förklaring i stället för att byta verktygsform.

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

### How to continue

**Återspelning:** Kör `KMX_RASTER_FIXTURE=toooltest npm test -- ball-raster` med båda lokala projektfilerna. Det testar Fast, Standard och Exact för båda jobben. Utan miljövariabeln körs bara de fristående regressionstesterna.

Efter återimport jämför testet ändpunkter, mittpunkter och sidopunkter med en oberoende beräknad svepyta. Gränsen är 0,01 mm för både kvarlämnat material och överskärning. Stickproven verifierar inte hela ytan. För två plana parallella pass med R3 och 5 mm stepover är referenshöjden `3 − √(3² − 2,5²) ≈ 1,342 mm`. Den gäller inte vid varierande Z. Pausa efter varje etapp för CAM-användarens test och klartecken.

**Kontroller per etapp och vid införande av nya profiler:**

1. **Fastställ referensen.** Utvecklare och CAM-användare väljer toleranser och testfall. Kontrollera att ändrad stepover påverkar bearbetat material men inte CAD-exporten. Testa start, paus mitt i ett skär och slut.
2. **Prova verktygsprofiler isolerat.** Jämför plana fräsar, bullnose och kulfräsar för plunge, G1, G2/G3 och ramper. Undersök `MakePrism`, `MakeRevol`, `MakePipe` och `MakePipeShell` i den faktiska WASM-distributionen. För ett rakt bullnose-spår ska testet mäta bottenradien längs båda sidor och i ändarna, inte bara räkna torusytor.
3. **Prova sammanhängande svep.** Testa riktningsbyten, överlapp, öar och verktygsbyten. För bullnose med diameter `D` och hörnradie `r`, jämför stepover under och över den plana bredden `D − 2r`. Mät ryggarnas höjd mellan passen och kontrollera tvärsnitt även mellan banans ändpunkter.
4. **Inför per rörelsetyp.** Jämför före och efter på samma jobb: återimporterad solid, volym, lokala avvikelser, antal subtraktioner, tid och högsta minnesanvändning. Behåll tung beräkning i workers, även vid avbrott. Använd kärnans deklarerade funktioner, inte plugin-ID. Kör `./build-web.sh test`, `npm run build:plugins` och `./build-web.sh prod` vid kodändringar.

**Separat framtida funktion:** jämför soliderna i samma koordinatsystem och vid rätt bearbetningsstadium. `Bearbetat − CAD` visar extra material och `CAD − bearbetat` visar saknat material. Redovisa volymer i mm³. Skilj avsiktlig bearbetningsmån från fel och använd en separat avståndsmätning för färgning mot tolerans.

### References

- [STEP och 3D-CAM](./step-and-3d-cam-concept.md)
- [Simuleringsmotorer och verifiering](./stock-simulation-engines.md)
- [Extraktion av verktygsbanor](../packages/viewer-3d/src/brep-cut-extract.ts)

</details>

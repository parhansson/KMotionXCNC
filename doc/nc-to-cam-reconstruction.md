# Från NC-program till redigerbar CAD och CAM

**In short:** Ett fungerande verkstadsprogram kan ersätta en saknad ritning som utgångspunkt. Bevara originalet och visa vilka delar av bearbetningen som är tolkningar.

**Status:** Grundimport finns. Förslag som kombinerar flera rörelser till en operation är planerade.

- Importera konturer, hål och kända cykler som redigerbara objekt.
- Föreslå exempelvis en ficka med helixformad ingång när programmet ger stöd för det.
- Låt CAM-användaren jämföra och avvisa förslaget innan det ersätter separata operationer.

---

<details>
<summary>Agent context: evidence and working detail, for AI agents and anyone verifying the summary above</summary>

## Agent context

### Context

Målet är att kunna redigera en detalj från ett befintligt program, byta verktyg eller målmaskin och kontrollera resultatet. Den ursprungliga ritningen, avsedd bearbetningsmån och konstruktörens val kan inte alltid härledas ur verktygsbanan. Bevara därför den importerade instruktionen separat från tolkningen.

### Evidence

Nuläge 2026-12-21:

- `ncTools(doc, program)` skiljer kompletta projektverktyg från `pendingTools` med okända uppgifter. RS274 `T` väljer ett verktyg men aktiverar det först vid `M6`. Heidenhain `TOOL DEF` ger längd och radie i programmets enhet. Importen sparar kända mått i mm och kan använda diametern för radiekompensering även när verktygstypen saknas.

- [Importbryggan](../packages/cam-engine/src/nc-to-cam.ts) tar emot utvärderad geometri och ett valfritt strukturerat `IgmProgram`. [Testerna](../packages/cam-engine/src/nc-to-cam.test.ts) täcker bland annat upprepade konturpass, borrning och parametriska fickor från cykler.
- [Programmodellen](../packages/igm/src/program.ts) har `arc` och `polar_arc`. [Evaluatorn](../packages/cam-engine/src/program-evaluator.ts) delar en inkrementell polär rörelse över flera varv i hela bågar och eventuell restbåge med proportionell Z-förflyttning.
- [Heidenhain-testerna](../external-plugins/dialects/heidenhain/src/heidenhain.test.ts) omfattar `CP IPA+360 IZ-2` i upprepade anrop. [Fickfräsning](../packages/cam-engine/src/pocket-2d.ts) har helix som ingångsstrategi. Ingetdera bevisar att importen kan slå ihop en separat helix och en fickcykel.

### Analysis

**Två vägar genom samma modeller.** Framåt kompileras CAD och CAM till `IgmProgram` och postprocessas för måldialekten. Bakåt tolkar dialektpluginen källan till `IgmProgram`. Gemensam CAM-logik läser både strukturen och den utvärderade banan. Behåll `SourceRef` med anropssammanhang så att en operation kan spåras till flera block och upprepningar av samma block kan särskiljas. Lägg inte Heidenhain-syntax i CAM-kärnan.

**Behåll `ArcSegment` i CAD.** En båge med samtidig axiell förflyttning beskriver ett helixavsnitt. En sammanhängande helix kan vara en parametrisk rörelse i CAM utan att bli en ny CAD-typ. Gängfräsning är däremot en bearbetningsavsikt. En helix räcker inte för att avgöra om programmet gör en gänga, ett hål eller en fickingång.

**Exempel för ett framtida importtest.** Anta XY-plan, mm, start vid X60 Y50 Z0 och aktivt verktyg. Följande utdrag är inte ett körklart program:

```text
CC X+50 Y+50
CP IPA+1080 IZ-6 DR+ F500
```

Centrum är (50, 50), radien 10 mm och rörelsen tre positiva varv med −2 mm per varv. Bevara totalvinkeln från instruktionen. Tre utvärderade bågar kan användas för visning. Enbart gemensam start- och slutpunkt avslöjar inte antalet varv.

| När en fickcykel följer | Föreslagen hantering |
|---|---|
| Samma verktyg och referenssystem, obruten rörelse, skärdelen ryms i fickan utan att träffa öar, slutläge och djup stämmer med cykelns första skär | Föreslå en ficka med helixingång om CAM kan återge centrum, radie, varv, riktning, djup och matning. Behåll koppling till båda källorna. |
| Cykeln positionerar om, gör egen nedmatning eller föregås av retraktion, stopp eller ändrad kompensation | Behåll separata moment. Ta inte bort rörelser bara för att de når samma djup. |
| Okända parametrar, okänd cykelsemantik eller otillräckligt stöd i måldialekten | Redovisa begränsningen. Bevara originalet och undvik att presentera en gissning som verifierad CAM. |

Samma princip gäller flera G2/G3-block: kontrollera centrum, plan, radie, tecken, stigning, kontinuitet, matning och maskintillstånd innan de behandlas som en rörelse. Bevara blockgränser och källreferenser även när geometrin grupperas.

### Unknowns

Vilka cykelvarianter kan respektive dialekt beskriva fullständigt? Vilka ingångsparametrar kan CAM återskapa utan att generera en annan bana? Vilka avvikelser får användaren acceptera vid ett avsiktligt maskinbyte?

### How to continue

1. Utvecklare skapar positiva och negativa importtester för exemplet, inklusive en cykel med egen nedmatning och en helix med restvinkel. Kontrollera att separata rörelser bevaras vid osäkerhet.
2. Återkompilera till samma dialekt och därefter en annan. Jämför **semantik** (parametrar, cykler, verktyg), **CAD** (konturer, radier, djup), **rörelse** (ordning, lägen, riktning, matning och frigång) samt **material** (kvarlämnat och överskuret) var för sig.
3. CAM-användaren granskar skillnader mot originalet och väljer om förslaget ska användas. Samma slutmaterial bevisar inte säker körning. Kontrollera även kollisionsrisk och målmaskinens kapabiliteter innan körning.

### References

[Systemarkitektur](./architecture.md) · [Gemensam bearbetningsgeometri](./machining-geometry-architecture.md) · [STEP-verifiering](./step-export-plan.md)

</details>

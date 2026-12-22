# Machining Data

**Job Setup väljer bara projektverktyg.** Standardverktyget är frivilligt. Kugghjulet vid T7 öppnar T7 i Project Tools. Ändringar av T7 gäller direkt i projektet. Raderar du T7 rensas jobbets val och operationer med jobbverktyg behöver ett nytt val.

- **Nytt projekt:** skapa ett verktyg i Project Tools eller använd **Add from library**. Välj definition och ett ledigt T-nummer. Job Setup kan även lägga till det första verktyget direkt som standardverktyg.
- **Importerad NC:** välj **Match T7…** för att fylla i en ofullständig plats eller ersätta geometrin. Jämför kända mått och typ. En maskinpost med samma nummer är bara ett förslag. Matchningen ändrar inte programmets T-nummer.
- **Återanvändning:** kopiera ett projektverktyg till Tool Library för att skapa en fristående mall. Ändringar av mallen påverkar inte projekt som redan använt den.

Job Setup använder bibliotek för att **välja** data. För att **köra om beräkningen** behövs bara projektet. Ett biblioteksbyte, en ny revision eller en frånkopplad server får aldrig ändra verktygsbanan.

Öppna **CAM → Machining Library** för att redigera Tools, Materials, Cutting Data, Recipes och Machines. Cutting Data innehåller rekommendationer för skärhastighet och tandmatning. Recipes innehåller sparade inställningar, inklusive laser. Se [sex räkneexempel för HSS och hårdmetall](machining-data-examples.md).

**Edit Job Setup** ändrar jobbet direkt. Kugghjulet öppnar biblioteket, där giltiga ändringar sparas separat. Välj **Calculated**, arbetsmaterial och ett fräsverktyg med skärmaterial och antal skär. Kontrollera förslaget och välj **Use calculated speeds** för att ersätta varvtal och matning. Kontrollera även kylning och separat nedmatning. Ett verktygsbyte ersätter inte tidigare värden.

| Val | Innehåll | Ansvar |
|---|---|---|
| Material | Grupp och eventuell kvalitet | Arbetsstycket, inte verktyget |
| Tool Library | `ToolDefinition` i en post med eget ID | Geometri och skäregenskaper utan T-nummer |
| Project Tools | `IgmTool` eller ofullständig `PendingTool` | Programmets numrerade verktyg |
| Machine Tool Table | Styrenhetens `Default.tbl` | Monterade verktyg, offset och slitage |
| Machine | Varvtalsområde, maxmatning, kylning och eventuell effekt | Fristående planeringsprofil, inte en ansluten styrenhet |
| Recipe | Materialnamn, verktygsvillkor och färdiga skärdata | Värden för ett visst användningsfall, inte ett säkerhetsbesked |

En Ø6 HSS-fräs och en Ø6 hårdmetallfräs i samma aluminium kan behöva olika recept. Välj material, verktyg och recept separat. Kontrollera varningar i Job Setup och på operationerna. Profilen begränsar inte värden automatiskt.

Se [kontrakt](core/machining-data.md) och [utvecklingsplan](machining-data-plan.md).

---

## Agent context

`JobLibraryPicker` sparar material, maskin och recept som kopior i `cam.jobDefaults.setup`. `setup.toolNumber` pekar däremot på `document.tools`. `withProjectTool` läser geometrin för både explicit och ärvt verktyg. Ingen provider får anropas i kompilatorn. Matchning kopierar geometrin utan styrenhetens ID, offset eller slitagevärden.

Den lokala pluginen använder IndexedDB för material och maskiner. Verktyg och recept läses från befintliga globala bibliotek och redigeras där. Inga maskinbegränsningar antas vid första start. Lokala ändringar av biblioteket kräver ny listning och ett uttryckligt val för att nå projektet.

`recipeConflicts` jämför material- och maskinnamn, operationstyp när den är känd och verktygsvillkor. Okända egenskaper bevisar inte kompatibilitet. Jobbet kan visa alla fräsrecept; inget väljs automatiskt. Recept med maskinnamn har ännu ingen bindning till profilrevision eller dokumenterad provning. Effekt, moment, ingrepp och utstick verifieras inte.

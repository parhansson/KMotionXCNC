# Machining Data

Kugghjulet öppnar vald post via plugin, bibliotek och post-ID. Projektets T2 och det globala bibliotekets T2 är olika verktyg. Om du själv raderar det valda verktyget i Machining Library rensas jobbets verktygsval. Operationer med jobbverktyg behöver då ett nytt val. En otillgänglig källa eller en ändrad bibliotekspost ersätter däremot aldrig projektets sparade kopia automatiskt.

Job Setup använder bibliotek för att **välja** data. För att **köra om beräkningen** behövs bara projektet. Ett biblioteksbyte, en ny revision eller en frånkopplad server får aldrig ändra verktygsbanan.

Öppna **CAM → Machining Library** för att redigera Tools, Materials, Cutting Data, Recipes och Machines. Cutting Data innehåller rekommendationer för skärhastighet och tandmatning. Recipes innehåller sparade inställningar, inklusive laser. Se [sex räkneexempel för HSS och hårdmetall](machining-data-examples.md).

**Edit Job Setup** ändrar jobbet direkt. Kugghjulet öppnar biblioteket, där giltiga ändringar sparas separat. Välj **Calculated**, arbetsmaterial och ett fräsverktyg med skärmaterial och antal skär. Kontrollera förslaget och välj **Use calculated speeds** för att ersätta varvtal och matning. Kontrollera även kylning och separat nedmatning. Ett verktygsbyte ersätter inte tidigare värden.

| Val | Innehåll | Ansvar |
|---|---|---|
| Material | Grupp och eventuell kvalitet | Arbetsstycket, inte verktyget |
| Tool | `IgmTool`, inklusive skärmaterial, beläggning och antal skär | Fysisk geometri och identitet |
| Machine | Varvtalsområde, maxmatning, kylning och eventuell effekt | Fristående planeringsprofil, inte en ansluten styrenhet |
| Recipe | Materialnamn, verktygsvillkor och färdiga skärdata | Värden för ett visst användningsfall, inte ett säkerhetsbesked |

En Ø6 HSS-fräs och en Ø6 hårdmetallfräs i samma aluminium kan behöva olika recept. Välj material, verktyg och recept separat. Kontrollera varningar i Job Setup och på operationerna. Profilen begränsar inte värden automatiskt.

Se [kontrakt](core/machining-data.md) och [utvecklingsplan](machining-data-plan.md).

---

## Agent context

`JobLibraryPicker` validerar poster och kopierar vald revision till `cam.jobDefaults.setup`. Verktyget tillhör jobbets CAM-inställningar; ingen ändring av CAD-lager eller maskinens verktygstabell sker. `compileCamOperations` tar fram effektiva verktyg för geometri, förhandsvisning och NC. Ingen provider får anropas i kompilatorn.

Den lokala pluginen använder IndexedDB för material och maskiner. Verktyg och recept läses från befintliga globala bibliotek och redigeras där. Inga maskinbegränsningar antas vid första start. Lokala ändringar av biblioteket kräver ny listning och ett uttryckligt val för att nå projektet.

`recipeConflicts` jämför material- och maskinnamn, operationstyp när den är känd och verktygsvillkor. Okända egenskaper bevisar inte kompatibilitet. Jobbet kan visa alla fräsrecept; inget väljs automatiskt. Recept med maskinnamn har ännu ingen bindning till profilrevision eller dokumenterad provning. Effekt, moment, ingrepp och utstick verifieras inte.

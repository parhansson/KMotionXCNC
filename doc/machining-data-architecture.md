# Machining Data

Job Setup använder bibliotek för att **välja** data. För att **köra om beräkningen** behövs bara projektet. Ett biblioteksbyte, en ny revision eller en frånkopplad server får aldrig ändra verktygsbanan.

Öppna **CAM → Machining Library** för att redigera Tools, Materials, Cutting Data och Machines. Cutting Data ersätter den gamla presetfliken. Se [sex räkneexempel för HSS och hårdmetall](machining-data-examples.md).

Öppna **Edit Job Setup** för att välja värden för jobbet. Kugghjulet vid ett fält öppnar motsvarande flik. Ändringar i biblioteket sparas separat. **Cancel** förkastar jobbets utkast, inte redan sparade biblioteksposter. **Apply** uppdaterar jobbet. Välj vid behov den nya revisionen i listan. **Source details** visar ursprung.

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

`PluginRegistry` listar deklarerade funktioner utan att ladda kod. `JobLibraryPicker` hämtar listan för respektive vald källa automatiskt, validerar poster och kopierar vald revision till utkastet i `JobSetupDialog`. `cam.jobDefaults.setup` ändras först vid Apply. Verktyget tillhör jobbets CAM-inställningar; ingen ändring av CAD-lager eller maskinens verktygstabell sker. `compileCamOperations` tar fram effektiva verktyg för geometri, förhandsvisning och NC. Ingen provider får anropas i kompilatorn.

Den lokala pluginen använder IndexedDB för material och maskiner. Verktyg och recept läses från befintliga globala bibliotek och redigeras där. Inga maskinbegränsningar antas vid första start. Lokala ändringar av biblioteket kräver ny listning och ett uttryckligt val för att nå projektet.

`recipeConflicts` jämför material- och maskinnamn, operationstyp när den är känd och verktygsvillkor. Okända egenskaper bevisar inte kompatibilitet. Jobbet kan visa alla fräsrecept; inget väljs automatiskt. Recept med maskinnamn har ännu ingen bindning till profilrevision eller dokumenterad provning. Effekt, moment, ingrepp och utstick verifieras inte.

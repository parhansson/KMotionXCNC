# Kontrakt för bearbetningsdata

Registrera en eller flera `machiningDataProviders` på `KmxPlugin`. Deklarera samma metadata i ett eventuellt lazy-manifest. En plugin kan tillhandahålla enbart material eller flera bibliotek. Värdena i ett projekt ska kunna användas även sedan pluginen tagits bort.

| Anrop | Kontrakt |
|---|---|
| `getMachiningDataManifests()` | Upptäck `kinds`, `offline`, `writable` och identitet |
| `loadMachiningDataProvider({pluginId,id})` | Ladda en specifik källa, inte första matchande namn |
| `list(kind, signal?)` | Returnera poster med `id`, `name`, `revision`, `data` |
| `save(kind, record)` | Endast deklarerade skrivbara typer. Läs tillbaka tilldelad revision. |
| `remove(kind, id)` | Valfri borttagning, endast när typen också är skrivbar. |

Extern plugin använder värdens SDK vid körning. Leverantörens **data** är aldrig exekverbar kod.

---

## Agent context

Typer: `packages/igm/src/machining-data.ts`, `packages/plugin-sdk/src/types.ts`. Validering: `parseMachiningRecord` i `packages/cam-engine/src/machining-data.ts`. Projektkopian har även `pluginId` och `providerId` från registret. Projektets `setup` håller högst en kopia per typ. Maskinens `maxFeed` anges i mm/min och effekt i kW. Verktygslängder anges i mm. Utelämnad verktygsmetadata är okänd.

`resolveJobDefaults` läser jobbets manuella värden före receptets. Ett nytt recept ersätter jobbets manuella skärdata, inte höjder, material eller verktyg. `resolveOperationCutting` läser först operationens egna värden och presetkopia, sedan jobbet. Explicit 0 rpm på jobbet får inte ersättas med ett positivt receptvärde. `CuttingFields` visar källan och kan återställa enskilda fält.

`useJobTool` är uttryckligt. Nya kompatibla operationer får det förvalt om ett jobbverktyg redan finns. Äldre och rekonstruerade operationer byter inte verktyg när jobbet öppnas. `resolveJobTool` slår upp `setup.toolNumber` i projektet, `canUseJobTool` styr valbarhet och `withProjectTool` beräknar parametrarna. Saknat eller inkompatibelt ärvt verktyg stoppar kompilering. Fräsrecept behåller verktygsbindningen.

Lokala verktygsmallar får stabila UUID vid första läsningen av äldre IndexedDB-data. `.tool-templates.json` bevarar identiteter; `.tools.json` och `.tbl` kan importeras som nya mallar. Äldre projekt med `setup.tool` migreras vid filgränsen: återanvänd identisk projektpost eller lägg till verktyget. Vid konflikt med en befintlig definition reserveras ett annat ledigt nummer för jobbverktyget. Kontrollera numreringen innan NC används.

`LibraryLayout` och `LibraryRow` delas av Materials, Cutting Data, Recipes och Machines. Tools behåller verktygstabellen och 3D-förhandsvisningen. `JobSetupDialog` uppdaterar jobbet direkt. Maskinens kylutrustning är `mist` och/eller `flood`; `off` är ett kommando, inte en egenskap.

`recommendation` matchar materialnamn eller grupp, verktygstyp, skärmaterial, diameterintervall och eventuell beläggning. `calculateMilling` beräknar varvtal som avrundat 1000 × Vc / (π × D) och matning som avrundat varvtal × antal skär × fz. `calculation` sparar rekommendation, diameter, antal skär och resultat i jobbet eller operationens `cutting`. Manuella värden har företräde. Förslaget begränsas inte automatiskt till maskinens kapacitet.

`CuttingPreset` är det gemensamma receptformatet för IndexedDB, `.presets.json` och SDK:n. Äldre recept läses utan verktygsnummer. Postprocessorns egna exempel kan läggas till i Recipes; ett postbyte skriver inte biblioteket. Laserrecept behåller PPI, effekt, antal pass och tjocklek. Jobbvalet av recept gäller fräsning; laser väljs på operationsnivå.

Vid ändring: testa lazy-laddning, felaktiga poster, avbrutna svar, offline-återläsning, verktygsbyte, kompilering och NC. Använd samma kontrakt i [CAM](cam-core.md#kontrakt-för-cam-operationer).

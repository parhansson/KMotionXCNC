# Machining Data – utvecklingsplan

MD.1–MD.6 är grunden för Job Setup. Thread Milling kan byggas på den utan att invänta nätverkstjänster eller en skärdatakalkylator.

| Etapp | Leverans | Status |
|---|---|---|
| MD.1 | Domänmodell och arkitektur | Implementerad |
| MD.2 | Providerkontrakt, scheman och lazy-laddning | Implementerad |
| MD.3 | Skärmaterial, beläggning och antal skär | Implementerad |
| MD.4 | Arbetsmaterial och maskinprofil | Implementerad |
| MD.5 | Lokal plugin och IndexedDB | Implementerad |
| MD.6 | Job Setup, projektkopior och arv | Implementerad |
| MD.7 | Pluggbar kalkylator för Vc, fz/fn, ap och ae | Planerad |
| MD.8 | Maskin- och strategimatchning, ursprung och provningsstatus | Planerad |
| MD.9 | Versionshanterat utbyte av recept och profiler via JSON | Planerad |
| MD.10 | Verkstadsserver, leverantörs- och communitybibliotek | Planerad |

---

## Agent context

Utgå från [arkitekturen](machining-data-architecture.md) och [providerkontraktet](core/machining-data.md). MD.7 ska skilja beräkningsunderlag från fasta recept. Visa beräknade värden, antaganden och avvikelser innan användaren applicerar dem. MD.8 ska skilja okänd kompatibilitet från konstaterad konflikt och provning på en viss maskin. Testa samma arbetsmaterial med HSS respektive karbid samt låg- och högvarviga profiler.

MD.9–10 ska bevara ursprung och revision över export och import, validera innan lagring och hantera versionskonflikter, offline-läge och borttagna källor. Ingen automatisk uppdatering av sparade jobb.

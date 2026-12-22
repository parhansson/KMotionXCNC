# Skärdata för Ø6 mm pinnfräsar

**Räkneexempel, inte verifierade kördata.** Tabellen visar hur verktygsmaterialet påverkar varvtal och matning vid lätt sidofräsning med plan pinnfräs. HSS är snabbstål, HM är solid hårdmetall. Varje par har samma antal skär (z).

| Arbetsmaterial | Verktyg | z | Skärhastighet vc (m/min) | Tandmatning fz (mm/skär) | Varv/min | Matning (mm/min) |
|---|---|---:|---:|---:|---:|---:|
| Aluminum 6061 | HSS | 2 | 60 | 0,030 | 3183 | 191 |
| Aluminum 6061 | HM | 2 | 150 | 0,040 | 7958 | 637 |
| Mild Steel | HSS | 4 | 24 | 0,020 | 1273 | 102 |
| Mild Steel | HM | 4 | 60 | 0,025 | 3183 | 318 |
| Gray Cast Iron | HSS | 4 | 20 | 0,020 | 1061 | 85 |
| Gray Cast Iron | HM | 4 | 50 | 0,025 | 2653 | 265 |

Kontrollera verktygstillverkarens data, materialets hårdhet, utstick, kast, uppspänning och spindelns varvtalsområde och moment. Välj kylning och spånhantering separat, särskilt för slipande gråjärnsdamm. För låg tandmatning kan ge gnidning.

## Beräkning och avgränsning

Med diameter D i mm blir varvtalet `n = 1000 × vc / (π × D)` och matningen `vf = n × z × fz`. Avrunda först n och sedan vf till heltal. För HSS i aluminium blir det `3183 × 2 × 0,030 ≈ 191 mm/min`. Räkna om matningen om varvtalet ändras.

I `packages/cam-engine/src/example-recipes.ts` antar vi 0,5 mm axiellt skärdjup och 25 % sidosteg (1,5 mm). Vi väljer ramp och sätter `plungeFeed` till en fjärdedel av avrundad matning, avrundat till heltal. Det är egna exempelvärden. Kontrollera rampvinkel och ingrepp i den faktiska banan. Sidosteget begränsar inte ingreppet i hörn eller första draget. Exemplen gäller inte fullspår, rak nedmatning eller hårda gjuthudar.

## Källor och val av värden

- [University of Florida, Design and Manufacturing Laboratory – Speeds and Feeds](https://web.mae.ufl.edu/designlab/Advanced%20Manufacturing/Speeds%20and%20Feeds/Speeds%20and%20Feeds.htm), ekvation 1 och 3 samt tabellen över skärhastigheter. HSS: 250, 100 och 80 fot/min för aluminiumlegeringar, mjukt stål respektive medelhårt gjutjärn. Med 0,3048 m/fot blir det 76,2, 30,48 och 24,38 m/min. Vi väljer cirka 80 % och avrundar till enkla tal. För HM används skolans faktor 2,5. Materialgrupperna är approximationer för 6061, lågkolhaltigt stål och gråjärn.
- [University of Pennsylvania, MEAM.Design – FeedsAndSpeeds](https://medesign.seas.upenn.edu/index.php/Guides.FeedsAndSpeeds), kolumnen 1/4 tum (6,35 mm). För aluminium anges 0,0015/0,0020 tum per skär (HSS/HM), för mjukt stål 0,0010/0,0020. Multiplicerat med 25,4 blir det 0,0381/0,0508 respektive 0,0254/0,0508 mm. Vi väljer lägre illustrativa värden för Ø6.
- [Harvey Tool – General Machining Guidelines](https://www.harveytool.com/resources/general-machining-guidelines), HM, kolumnen 1/4 tum: 6061-T6/T651 och Gray Cast Iron 0,002 tum/skär, 10XX 0,0015 tum/skär. För gråjärn väljer vi samma låga tandmatningar som för stål. HSS-värdet för gråjärn är ett eget antagande och saknar direkt stöd i tabellen.

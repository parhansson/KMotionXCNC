# CNC-kärna, protokoll, KFLOP/Kogna & 3D-motor

Detta dokument beskriver den tekniska kärnan för maskinstyrning, maskinkommunikation, KFLOP/Kogna-hårdvara och 3D-visualisering i KMotionXCNC:

- **`@kmxcnc/cnc-core`** — ramverksoberoende CNC-tillståndsmaskin, kontrollerskikt, enhetshantering, verktygstabell, koordinatsystem, 13 kinematikmodeller och 3:e ordningens trajectory planner-konfiguration.
- **`@kmxcnc/igm` (`preflight.ts`)** — preflight-analys mot mjukvarugränser, maskinram och fixturlager.
- **`@kmxcnc/kmx-protocol`** & **`plugins/kflop`** — transport- och lagringsabstraktioner, binär WebSocket-avkodning i Web Worker, semantiska REST-API:er samt KFLOP/Kogna I/O, trådar och M-kod-åtgärder.
- **`@kmxcnc/viewer-3d`** — pluggbar 3D-renderare (`ThreeToolpathRenderer`), verktygsförhandsvisare (`ToolPreviewRenderer`), lazy 3D-meshladdare och worker-baserad stock-simulering.

Se även [architecture.md](../architecture.md), [tech-stack.md](../tech-stack.md), [voxel-cut-sim.md](./voxel-cut-sim.md) och [pwa-lan-deployment.md](./pwa-lan-deployment.md).

---

## 1. CNC Core (`@kmxcnc/cnc-core`)

`@kmxcnc/cnc-core` är helt fri från React och DOM-beroenden (förutom valfria fönsterlyssnare för säkerhetsstopp). Allt tillstånd hålls i en vanilla Zustand-store (`createCncStore` i `store.ts`) och orkestreras av `CncController` (`controller.ts`).

### 1.1 Kanoniska enheter (`units.ts`)

- All internt lagrad linjär geometri och DRO-data i storen (`machinePos`, `workPos`, `destPos`, `followingError`, `workOffsets`) är i **millimeter (`mm`)**; rotationsaxlar (`A`, `B`, `C` som standard, eller axlar med `degrees: true`) lagras i **grader (`deg`)**.
- Konvertering mellan millimeter och KMotionX-kontrollerns interna tum sker med `decimal.js-light` (`mmToInches`, `inchesToMm`, `controllerAxesToMm`, `mmAxesToController`) för att undvika IEEE-754-avrundningsfel vid gränsvärden.
- När `kmxWeb` skickar utökade modal-flaggor (`status.lengthUnits === 'mm'`), används DRO-värdena direkt utan omskalning med `25.4`, vilket förhindrar dubbelskalning i `G21`-läge.

### 1.2 8-tillstånds FSM (`fsm.ts`)

Maskintillståndet representeras av typen `MachineState` med 8 tillstånd och härleds deterministiskt i `deriveMachineState(ctx)` från anslutningstillstånd, senaste `KmxStatus` samt lokala latchar (`estopLatched`, `haltedLatched`):

```mermaid
stateDiagram-v2
    [*] --> disconnected
    disconnected --> offline : ansluten + status.offline
    disconnected --> idle : ansluten
    idle --> running : interpreting = true, simulate = false
    idle --> simulating : interpreting = true, simulate = true
    running --> feedhold : stopImmediateState != 0
    simulating --> feedhold : stopImmediateState != 0
    running --> halted : Halt / status 1005
    feedhold --> running : Resume
    feedhold --> halted : Halt
    halted --> idle : Reset / ny körning
    idle --> estop : E-Stop
    running --> estop : E-Stop
    feedhold --> estop : E-Stop
    estop --> idle : Reset / enables != 0
```

Prioritetsordningen i `deriveMachineState`:
1. `disconnected` — `connectionState !== 'connected'` eller saknad `status`.
2. `offline` — `status.offline === true` (t.ex. `KMX_WEB_OFFLINE=1`).
3. `estop` — `estopLatched === true` (rensas automatiskt när `mainStatus.enables !== 0` eller vid `reset()`).
4. `feedhold` — `mainStatus.stopImmediateState !== 0`.
5. `simulating` / `running` — `status.interpreting === true` (beroende på `status.simulate`).
6. `halted` — `haltedLatched === true` (sätts vid `halt()` eller `COMPLETE`-callback med `status === 1005`).
7. `idle` — standardläge när maskinen är ansluten och redo.

Säkerhetsspärren `canExecute(state, cmd)` och `getCommandBlockReason(state, cmd)` upprätthåller följande invarianter:
- `estop` och `feedHold` är **alltid** tillåtna när maskinen är ansluten (dvs. inte i `disconnected` eller `offline`).
- Rörelse- och konfigurationskommandon (`jog`, `stepJog`, `zeroAxis`, `zeroAll`, `mdi`, `saveMachineJson`, `cycleStart`) blockeras under `running`, `simulating`, `feedhold`, `offline` och `disconnected`.
- I `disconnected` är endast `loadGcode` tillåtet; i `offline` tillåts fil- och konfigurationskommandon (`loadGcode`, `saveGcode`, `saveMachineJson`, `updateMotionParams`) men inga rörelsekommandon.

### 1.3 Klientstyrning: `activeClientControl` (`store.ts`, `controller.ts`)

Storen håller `activeClientControl: { hasControl: boolean; clientId: string; mode: 'control' | 'monitor' }`:
- **`control`** (`hasControl: true`): Klienten får skicka kommandon till maskinen enligt FSM-reglerna.
- **`monitor`** (`hasControl: false`): Read-only-övervakningsläge för extra klienter. `CncController.canExecute()` och `assertCanExecute()` blockerar samtliga kommandon utom `loadGcode` när `hasControl === false`.

*(Notera: Server-sidigt lås för flera samtidiga LAN-klienter spåras i [pwa-lan-deployment.md](./pwa-lan-deployment.md).)*

### 1.4 Deadman-jog & tangentbordsadapter (`controller.ts`)

#### Deadman-joggning
- `startJog(axis, speed)` skickar omedelbart `transport.jog(axisIndex, speed)` och startar ett heartbeat-intervall (`jogHeartbeatMs`, standard **150 ms**) som håller backendens deadman-timeout (`KMX_JOG_TIMEOUT_MS`, standard 500 ms) vid liv.
- `stopJog(axis)` och `stopAllJogs()` rensar intervallen och skickar `jog(axisIndex, 0)`.
- **Säkerhetsspärrar:** Alla aktiva joggar stoppas automatiskt vid:
  - `window` `blur` eller `document.visibilitychange` (`document.hidden === true`),
  - WebSocket-frånkoppling eller transportbyte (`setTransport`),
  - `cycleStart`, `halt`, `feedHold`, `step`, `reset`, `emergencyStop` samt `dispose()`.
- **Stegjogg (`stepJog`)**: Skickar `G91 G21 G1 <axis><dist> F<feed>` via MDI och återställer därefter föregående `distanceMode` (`G90`/`G91`) och `units` (`G20`/`G21`).

#### Tangentbordsadapter (`createKeyboardAdapter`)
Kopplar globala tangentbordshändelser till `CncController`:
- **Piltangenter (`ArrowLeft`/`Right`/`Up`/`Down`)**: Kontinuerlig X/Y-jogg (håll `Shift` för `fastSpeed = 6000` cnt/s, annars `slowSpeed = 2000` cnt/s).
- **`PageUp` / `PageDown`**: Kontinuerlig Z-jogg.
- **`Space`**: `feedHold()`.
- **`Escape`**: `stopAllJogs()` + `halt()`.
- Ignorerar händelser när fokus ligger i editerbara element (`INPUT`, `TEXTAREA`, `SELECT`, `contentEditable`) och ignorerar `event.repeat`.
- **Koordinatsystemsanpassning**: Läser aktiv `CoordinateSystemConfig` via `resolveCoordinateSystem()`. Multiplikatorerna `xDir`, `yDir`, `zDir` inverterar riktningen vid behov, och för svarv (`primaryPlane: 'XZ'`) mappas piltangenterna om (`ArrowLeft/Right` → `Z`, `ArrowUp/Down` → `X`, `PageUp/Down` → `Y`).

### 1.5 Verktygstabell (`tool-table.ts`, `data/Default.tbl`)

`parseToolTable(content, units = 'in')` och `serializeToolTable(tools, units = 'in')` hanterar KMotionX blankstegsseparerade format med citattecken för textfält:

```text
SLOT ID LENGTH DIAMETER [XOFFSET YOFFSET [FEEDTIME FEEDDIST]] [COMMENT] [IMAGE]
```

- Linjära mått (`length`, `diameter`, `xOffset`, `yOffset`) konverteras mellan `units` (standard `'in'` i KMotionX) och kanonisk millimeter i `IgmTool`.
- `inferToolType(comment)` härleder `IgmToolType` (`ball`, `bullnose`, `vbit`, `drill`, `laser`, annars `flat`) från kommentarsfältet.
- `id`, `feedTime`, `feedDist` och 3D-mesh-/bildfilnamn (`shapeFile`: `.wrl`, `.stl`, `.3mf`, `.obj`, `.step`/`.stp`, `.glb`/`.gltf` m.fl.) bevaras förlustfritt vid round-trip-sparning.

### 1.6 Koordinatsystem & maskinram (`schemas.ts`)

`CoordinateSystemSchema` beskriver maskinens axelriktningar och maskinnolla (G53):

| Preset | `xDir` | `yDir` | `zDir` | `primaryPlane` | `originCorner` | `zOrigin` |
| :--- | :---: | :---: | :---: | :---: | :--- | :--- |
| `mill-xy` | `+1` | `+1` | `+1` | `XY` | `front-left` | `top` |
| `laser-top-left` | `+1` | `-1` | `+1` | `XY` | `rear-left` | `bottom` |
| `lathe-xz` | `+1` | `+1` | `+1` | `XZ` | `front-left` | `bottom` |
| `custom` | valfri | valfri | valfri | `XY` / `XZ` | `front-left` / `rear-left` / `rear-right` / `front-right` / `center` | `top` / `bottom` |

`computeMachineBoundsMm(machineConfig)` beräknar den fysiska G53-arbetsvolymen i mm:
- Om ändliga mjukvarugränser (`softLimitNeg` / `softLimitPos`, `|limit| < 1e6`) är konfigurerade på `X`/`Y`/`Z` används dessa direkt (`* 25.4`).
- Annars beräknas `[min, max]` utifrån `dimX`/`dimY`/`dimZ` i kombination med `originCorner`, `zOrigin` och `xDir`/`yDir`/`zDir`.

### 1.7 13 KMotionX-kinematikmodeller (`kinematics.ts`, `data/Kinematics.txt`)

`KINEMATICS_MODELS` speglar samtliga 12 kinematikklasser i KMotionX `CoordMotion.cpp` plus standardläget `Cartesian` (som gäller när `data/Kinematics.txt` saknas):

| ID (`KinematicsType`) | Kategori | Kort beskrivning | Centrala parametrar (`CKinematics::GetParameter`) |
| :--- | :--- | :--- | :--- |
| `Cartesian` | `cartesian` | Standard 3–8-axlig linjär kinematik | *(inga — filen tas bort)* |
| `5AxisTableAC` | `5axis-table` | 5-axligt vagnbord (trunnion): A runt X, C runt Z | `MaxCorrPerIteration` |
| `Kinematics5AxisTableAB` | `5axis-table` | 5-axligt bord: A runt X, B runt Y | `BTableAZeroZZero`, `BTableAZeroXCenterpoint`, `BTableAZeroYCenterpoint`, `ASaddleYCenterpoint`, `ASaddleZCenterpoint`, `MaxCorrPerIteration` |
| `5AxisTableBC` | `5axis-table` | 5-axligt bord: B runt Y, C runt Z | `MaxCorrPerIteration` |
| `Kinematics5AxisTableAGimbalB` | `5axis-hybrid` | Hybrid: A-bord (X) + lutande B-huvud (Y) | `PivotToChuckLength`, `MaxCorrPerIteration` |
| `5AxisGimbalAB` | `5axis-gimbal` | 5-axligt lutande huvud: A runt X, B runt Y | `PivotToChuckLength`, `MaxCorrPerIteration` |
| `5AxisGimbalCB` | `5axis-gimbal` | 5-axligt lutande huvud: C runt Z, B runt Y | `PivotToChuckLength`, `MaxCorrPerIteration` |
| `Scara` | `robot` | 2-länks SCARA-arm med vertikal Z-pinol | `MaxCorrPerIteration` *(har 3D-länkar)* |
| `Kinematics2AxisRobot` | `robot` | 2-axlig plan robotarm | `MaxCorrPerIteration` *(har 3D-länkar)* |
| `3Link` | `robot` | 3-länks plan robotarm | `MaxCorrPerIteration` *(har 3D-länkar)* |
| `Kinematics3Rod` | `parallel` | 3-stångs parallell delta-/tripodmekanism | `MaxCorrPerIteration` *(har 3D-länkar)* |
| `Geppetto` | `parallel` | 6-axlig kabeldriven parallellrobot | `MaxCorrPerIteration` |
| `GeppettoExtrude` | `parallel` | Geppetto med 3D-skrivarextruder | `MaxCorrPerIteration` |

- `parseKinematicsTxt` och `serializeKinematicsTxt` läser/skriver `data/Kinematics.txt` (rad 1 = exakt klass-ID, därefter `Key = Value`-par). Vid sparande av `Cartesian` anropas `storage.deleteKinematics()`.
- `getKinematicsToolPose(config, pos)` beräknar `ToolPose` (`tip`, enhetsvektor `axis` från verktygsspets mot spindel samt valfri `tableRotationDeg`).
- `getKinematicsLinkSegments(config, pos)` levererar `[start, end]`-segment i mm för 3D-rendering av robot- och parallellmekanismer.

### 1.8 3:e ordningens Trajectory Planner, Jerk, Actuator-Limits & RTCP (`schemas.ts`)

`MachineConfigSchema` validerar `machine.json` med Zod (inklusive `NumericValueSchema` som tillåter både JSON-tal och numeriska strängar från äldre filer):

- **Per axel (`AxisConfigSchema`, 1–8 axlar `X..V`)**:
  - Grundparametrar: `countsPerUnit`, `maxVel`, `maxAccel`, `jogVel`, `softLimitNeg`, `softLimitPos`.
  - Utökade `MOTION_PARAMS`: `maxJerk` (3:e ordningens ryckbegränsning `MaxJerkX..V`), `degrees` (`DegreesA/B/C`), `radius` (`RadiusA/B/C`), `enabled`, `diameterMode`.
- **Trajectory Planner (`TrajectoryPlannerSchema`)**:
  - Standardparametrar: `breakangle` (5°), `cornertolerance` (0.003 in), `lookahead` (3 s), `collineartolerance` (0.0005 in), `facetangle` (0.5°).
  - 3:e ordningens planering & segmentering: `thirdOrderTP`, `cubicKnots`, `logSegments`, `arcsToSegs`, `useOnlyLinearSegments`, `doRapidsAsFeeds`, `maxRapidFRO`, `maxLinearLength`, `maxAngularChange`.
  - **Actuator-space limits**: `actuatorLimits: boolean` + `actuators: ActuatorLimitConfig[]` (upp till 8 slots `0..7`, var och en med `scale`, `maxVel`, `maxAccel`, `maxJerk`, `degrees`) för icke-kartesiska maskiner där fysiska aktuatorer begränsas separat från arbetsrymden.
  - **RTCP (Rotated Tool Center Point)**: `tcpActive: boolean` + `tcpX`, `tcpY`, `tcpZ` för verktygsspetskompensering vid 5-axlig bearbetning.

### 1.9 Callback-hantering & skuggkompilering (`controller.ts`)

- **Callbacks**: `kmxWeb`s `MessageQueue` håller varje callback i `CBS_WAITING` och skickar om var 30:e sekund tills `CB_ACK` tas emot. `CncController.handleControlMessage` skickar därför omedelbart ACK på icke-blockerande meddelanden (`!payload.block`), medan blockerande meddelanden (`USER`, `USER_M_CODE`, `MESSAGEBOX`) läggs i `pendingCallbacks` och kvitteras när operatören svarar via `acknowledgePendingCallback(returnValue, id)`.
- **Dialekt-skuggfiler**: När ett program i en annan dialekt än RS274 (t.ex. Heidenhain `.h`) sparas eller körs, laddar `CncController` upp den transpilerade G-koden till `<fil>.ngc` och meddelar backend via `setGcodeFile(shadowPath)`. `isShadowPathOf()` ser till att efterföljande statusramar från backend inte skriver över källbufferten i editorn.

### 1.10 Preflight-analys & fixturkollision (`packages/igm/src/preflight.ts`)

`analyzePreflight(doc, limits)` analyserar alla synliga lager (exklusive `role: 'reference'`) innan körning och returnerar `PreflightResult` med `ok`, `errors`, `warnings`, `bounds`, distanser (`rapidDistanceMm`, `cutDistanceMm`, `geometryDistanceMm`, `totalDistanceMm`), `estimatedTimeSec` och `segmentCount`.

| `PreflightIssueCode` | Allvarlighetsgrad | Kontroll |
| :--- | :--- | :--- |
| `EMPTY_DOCUMENT` | `warning` | Inga synliga segment i dokumentet. |
| `SOFT_LIMIT_MIN_EXCEEDED` | `error` | Minsta koordinat för någon av de 8 axlarna underskrider `softLimitNeg`. |
| `SOFT_LIMIT_MAX_EXCEEDED` | `error` | Största koordinat för någon av de 8 axlarna överskrider `softLimitPos`. |
| `ENVELOPE_EXCEEDED` | `error` | Spännvidden (`max - min`) längs `X`, `Y` eller `Z` överskrider `dimX`/`dimY`/`dimZ`. |
| `ENVELOPE_ORIGIN_WARNING` | `warning` | Intervall hamnar utanför `[0, dim]` när explicita mjukvarugränser saknas (verifiera arbetsnolla). |
| `MISSING_FEED_RATE` | `warning` | `cut`-segment saknar explicit matning (`feedRate`); tid estimeras med `defaultCutFeedRateMmPerMin` (600 mm/min). |
| `FIXTURE_COLLISION` | `warning` | `rapid`- eller `cut`-rörelse passerar under ett synligt `role: 'reference'`-lagers `elevationZ` inom dess 2D-omslutningsbox. |

**Fixturkollisionsalgoritm**:
1. För varje synligt lager med `role === 'reference'` och minst ett segment beräknas en 2D AABB (`minX..maxX`, `minY..maxY`) samt toppnivån `topZ = layer.elevationZ ?? 0`.
2. För varje synligt `rapid`- och `cut`-segment i övriga lager kontrolleras om `Math.min(start.z, end.z) < topZ - 1e-3`.
3. Om segmentet ligger under fixturhöjden körs ett exakt 2D segment-mot-AABB-skärningstest med **Liang-Barskys slab-metod** (`segmentIntersectsBox2D`).
4. Träffar summeras per fixturlager (`rapidHits`, `cutHits`) och emitteras som en `FIXTURE_COLLISION`-varning med rekommendation att lägga till *Safe Transfer* eller höja `Clearance Z`.

---

## 2. Protokoll & hårdvara (`@kmxcnc/kmx-protocol`, `plugins/kflop`)

### 2.1 `KmxTransport` vs. `FileStorage` (`transport.ts`)

Protokollpaketet delar strikt upp realtidsstyrning och fillagring i två gränssnitt:

- **`KmxTransport`**: Anslutningslivscykel (`connect`, `disconnect`, `getConnectionState`), kapabilitetsförhandling (`getCapabilities`), RPC-kommandon (`invoke`, `jog`, `sendMdi`, `setFixture`, `setOrigin`, `setGcodeFile`), callback-ACK (`acknowledgeCallback`) samt prenumerationer (`onStatus`, `onMessage`, `onConnectionState`, `onRawLog`).
- **`FileStorage`**: Generiska filoperationer (`listDir`, `readFile`, `readBinary`, `writeFile`, `uploadFile`, `getResourceUrl`) samt **semantiska maskinresurs-API:er** (`get/putMachineConfig`, `get/putToolTable`, `get/put/deleteKinematics`, `list/get/putToolImage`).

Två kompletta implementationer ingår:
1. **`HttpWsTransport` + `HttpFileStorage`** — produktionsklient mot `kmxWeb` över HTTP/HTTPS + WebSocket (WS/WSS).
2. **`MockKmxTransport` + `MockFileStorage`** — inbyggd 8-axlig simulator för offline-utveckling, tester och demo utan fysisk hårdvara.

### 2.2 Binär WebSocket-statusdekoder i Web Worker (`decoder.ts`, `status.worker.ts`)

`HttpWsTransport` öppnar en WebSocket mot `/ws` med `binaryType = 'arraybuffer'` och avlastar avkodningen till `status.worker.ts` (med zero-copy `Transferable`-överföring av `ArrayBuffer` och automatisk fallback till huvudtråden om `Worker` saknas):

```text
kmxWeb (/ws) ──[ArrayBuffer]──► HttpWsTransport ──[transfer]──► status.worker.ts
                                                                      │ decodeStatusBinary()
                                                                      ▼
CncController.handleStatus() ◄── onStatus(KmxStatus) ◄── postMessage({ kind: 'status' })
```

#### Binär ramstruktur (`MIN_STATUS_BINARY_BYTES = 527`, little-endian `DataView`)

| Byte-offset | Storlek | Typ | Innehåll |
| :--- | :---: | :--- | :--- |
| `0..3` | 4 | `int32` | `MAIN_STATUS.versionAndSize` |
| `4..99` | 96 | `int32[24]` | `adc[0..23]` |
| `100..131` | 32 | `int32[8]` | `dac[0..7]` |
| `132..195` | 64 | `int32[16]` | `pwm[0..15]` |
| `196..259` | 64 | `float64[8]` | `position[0..7]` (faktiska steg/counts) |
| `260..323` | 64 | `float64[8]` | `dest[0..7]` (beordrade counts) |
| `324..331` | 8 | `uint8[8]` | `outputChan0[0..7]` |
| `332..407` | 76 | `int32[19]` | `inputModes/2`, `outputModes/2`, `enables`, `axisDone`, `bitsDirection[2]`, `bitsState[2]`, SnapAmp dir/state, Kanalog in/out, `runOnStartUp`, `threadActive`, `stopImmediateState` |
| `408..415` | 8 | `float64` | `timeStamp` (drifttid i sekunder) |
| `416..455` | 40 | `int32[10]` | `pcComm[0..7]`, `virtualBits`, `virtualBitsEx0` |
| `456..503` | 48 | `float64[6]` | DRO `X`, `Y`, `Z`, `A`, `B`, `C` (`U`, `V` sätts till `0`) |
| `504..506` | 3 | `uint8[3]` | Flaggor: `connected`, `simulate`, `interpreting` |
| `507..510` | 4 | `int32` | `currentLine` *(ojusterad 4-byte-läsning via `DataView`)* |
| `511+` | variabel | `int32 + utf8 + int32` | `gcodeFileLen`, `gcodeFile`, `gcodeFileTimestamp`, följt av `settingsFileLen`, `settingsFile`, `settingsFileTimestamp` |
| *(valfri)* | 2–3 | `uint8[2..3]` | `lengthUnits` (`1=in`, `2=mm`), `distanceMode` (`0=G90`, `1=G91`), `blockDelete` (`0/1`) |

- **Textramar (`decodeTextMessage`)**: Hanterar den initiala `"KMotionX"`-handskakningen samt JSON-kodade `ControlMessage`-callbacks (`STATUS`, `COMPLETE`, `ERR_MSG`, `CONSOLE`, `USER`, `USER_M_CODE`, `MESSAGEBOX`).
- **Callback-ACK (`encodeCallbackAck`)**: Serialiserar `{"type":"CB_ACK","id":<n>,"returnValue":<v>}` i exakt den nyckelordning som `kmxWeb`s `sscanf` kräver.
- **Återanslutning**: Vid oväntat tappad WebSocket schemalägger `HttpWsTransport` exponentiell backoff (`1000 ms` → max `15000 ms`) och återspelar **aldrig** föregående kommandon.

### 2.3 Semantiska REST-API:er (`http-file-storage.ts`, `http-ws-transport.ts`)

Backend äger alla disksökvägar i vald maskinrot (`~/.kmxrc`). Alla resursanrop skickas med `cache: 'no-store'` och valfri `Authorization: Bearer <token>`:

| Endpoint | Metod | Syfte |
| :--- | :--- | :--- |
| `/api/kmx/capabilities` | `GET` *(fallback `POST /api/kmx/onGetCapabilities`)* | API-version, `offline`, `maxAxes`, `jogHeartbeatMs`, feature-flaggor. |
| `/api/kmx/machine` | `GET` / `PUT` | Läs/spara `machine.json`. |
| `/api/kmx/tools` | `GET` / `PUT` | Läs/spara `data/Default.tbl`. |
| `/api/kmx/kinematics` | `GET` / `PUT` / `DELETE` | Läs/spara/radera `data/Kinematics.txt` (`204`/`404` → `Cartesian`). |
| `/api/kmx/tool-images` | `GET` | Lista 3D-verktygsmodeller/bilder. |
| `/api/kmx/tool-images/:name` | `GET` / `PUT` | Hämta/ladda upp enskild verktygsmesh (`.wrl`, `.stl`, `.3mf`, `.obj`). |
| `/api/kmx/listDir`, `/api/kmx/openFile`, `/upload` | `POST` | Kataloglistning, filläsning och multipart-uppladdning av G-kod/C-program. |
| `/api/kmx/:action` | `POST` | RPC-anrop (`onCycleStart`, `onHalt`, `onFeedhold`, `onReset`, `onEmergencyStop`, `jog`, `onMdi`, `onSetFixture`, `onSetOrigin`, `onSetFro`, `onSetSso`, `onInvokeAction`, m.fl.). |

### 2.4 KFLOP / Kogna hårdvaruplugin (`plugins/kflop`)

`kflopPlugin` registrerar rutter (`/kflop/settings`, `/kflop/ccode`, `/kflop/diagnostics`), Dockview-paneler (`kflop-digital-io`, `kflop-threads`, `kflop-analog-io`) och inställningssektioner för Dynomotion KFLOP och Kogna.

#### Digital I/O & pinouts (`pinouts.ts`)

| Kontakt / Grupp | Kort | Layout | Pinnar / Bitintervall | Anteckningar |
| :--- | :--- | :--- | :--- | :--- |
| `KFLOP_JP7` | `kflop` | `dual-row` (26 pin) | `IO0–IO15` (5V-tolerant), `IO44–IO45` (3.3V) | Encoder 0–3, Home/Limit eller Step/Dir 0–3, matning +3.3V/+5V/+12V, `RESET#`, GND. |
| `KFLOP_JP4` | `kflop` | `dual-row` (16 pin) | `IO16–IO25` (3.3V) | Aux #0 LVTTL I/O. |
| `KFLOP_JP6` | `kflop` | `dual-row` (16 pin) | `IO26–IO35` (3.3V) | Aux #1 LVTTL I/O; `IO26–IO33` fungerar även som `PWM0–PWM7`. |
| `KFLOP_JP5` | `kflop` | `single-row` (8 pin) | `IO36–IO43` (5V-tolerant) | Step/Dir 4–7 eller Encoder 4–7. |
| `KFLOP_VIRTUAL_BITS` | `virtual` | `grid` (18 pin) | `IO46–IO47` (LED0/LED1), `VB48–VB63` | Status-LED:ar samt 16 mjukvarubitar (`virtualBits`). |
| `KOGNA_EXTENDED_BITS` | `kogna` | `grid` (16 pin) | `KIO200–KIO215` (3.3V) | Kogna utökad digital I/O (`bitsDirection200` / `bitsState200`). |

`decodeDigitalIo(mainStatus, connectors)` avkodar riktning (`input` / `output` / `fixed`) och realtidsstatus via `decodeBit()` (stödjer både 32-bitars bitmasker och `boolean[]`).

#### Analog I/O: ADC / DAC / PWM (`pinouts.ts`)
`decodeAnalogIo(mainStatus)` extraherar realtidsvärden för KFLOP/Kanalog/SnapAmp:
- **ADC**: 24 kanaler (`adc[0..23]`, samt valfri `kognaAdc` i `KmxMainStatus`).
- **DAC**: 8 kanaler (`dac[0..7]`, samt valfri `kognaDac`).
- **PWM**: 16 kanaler (`pwm[0..15]`, samt valfri `kognaPwm`).

#### Användartrådar: Threads 1–7 (`actions.ts`)
`decodeThreads(mainStatus)` avkodar bitarna 1–7 ur `threadActive` och `runOnStartUp` till `ThreadStatus[]` (`{ thread: 1..7, active, runOnStartUp }`) för övervakning och styrning av KFLOP:s 7 användartrådar för C-program.

#### M-kod-åtgärder & timing (`actions.ts`, `schemas.ts`)
KMotionX `Interpreter->McodeActions[]` stöder 10 åtgärdstyper (`KFLOP_ACTION_TYPES`, kod `0–9`):
- `0`: None
- `1`: Set 1 digital I/O-bit
- `2`: Set 2 digital I/O-bitar
- `3`: Output till DAC (`scale`, `offset`, `min`, `max`)
- `4`: Kör C-program på tråd (utan väntan)
- `5`: Kör C-program, vänta tills klart
- `6`: Kör C-program, vänta tills klart + omsynkronisera positioner
- `7`: Kör externt värdprogram, vänta tills klart
- `8`: Callback till värdapplikationen
- `9`: Vänta/håll tills I/O-bit når målstatus

Åtgärderna grupperas i fyra tabeller i `machine.json`:
- **Standard (`actions`)**: `M0–M9`, `S` (index 2–10 i `McodeActions`).
- **Användarknappar (`userActions`, 10 st)**: mappas från `USER_BUTTON_ACTION_OFFSET = 11` (index 11–20).
- **Utökade M-koder (`extendedActions`)**: `M100–M119` (index 21–40).
- **Specialåtgärder (`specialActions`)**: `M30`, `Cycle Start`, `Halt`, `Stop`, `Feedhold`, `Resume`, `Prog Start`, `Prog Exit` (index 41–48).

Varje `MachineActionSchema`-post kan dessutom ange **`timing: 'before' | 'during' | 'after'`** för att styra om M-koden exekveras före, samtidigt som eller efter rörelsen i samma G-kodsblock.

---

## 3. 3D-motor (`@kmxcnc/viewer-3d`)

`@kmxcnc/viewer-3d` omvandlar `IgmDocument` till interaktiv 3D-visualisering med Z-up CNC-koordinatsystem, dubbelriktad `SourceRef`-plockning och worker-baserad materialborttagningssimulering.

### 3.1 Tessellering & Web Worker (`tessellate.ts`, `tessellate.worker.ts`)

- `tessellateIgm(doc, options)` omvandlar varje synligt lager till packade `RenderLayerBuffer`-buffertar (`Float32Array` med 6 floats per linjesegment + parallell `sourceRefs`-array) och sammanlagda `bounds`.
- Bågar och rotationsrörelser linjäriseras adaptivt med `arcToleranceMm` (standard **0.015 mm**).
- När `rotaryAxisA.enabled` är aktivt projiceras 4-axliga `A`-rörelser cylindriskt runt X-axeln med `radiusMm`.
- `createTessellateWorkerClient()` kör tesselleringen i `tessellate.worker.ts` med zero-copy `Transferable`-överföring av alla `positions.buffer` (och faller tillbaka till huvudtråden i Node/testmiljöer).

### 3.2 `ToolpathRendererRegistry` (`renderer-registry.ts`)

3D-renderaren abstraheras bakom gränssnittet `ToolpathRenderer` (`types.ts`) och instansieras via `ToolpathRendererRegistry` (`createToolpathRenderer(preferredId, options)`):

- **`three-webgl`** (`THREE_WEBGL_RENDERER_PROVIDER`, `status: 'ready'`): Aktiv produktionsrenderare baserad på `ThreeToolpathRenderer` (Three.js WebGL2/WebGL).
- **`three-webgpu`** (`THREE_WEBGPU_RENDERER_PROVIDER`, `status: 'planned'`): Förberedd plats för framtida Three.js WebGPU-backend med `isWebGpuSupported()` (`'gpu' in navigator`). Returnerar automatiskt `three-webgl` med en beskrivande `fallbackReason` tills WebGPU-providern aktiveras.
- Externa plugins kan registrera egna backends via `registerToolpathRenderer(provider)`.

### 3.3 `ThreeToolpathRenderer` (`three-renderer.ts`)

- **On-demand-rendering**: Renderar endast vid kamerarörelse (`OrbitControls` `change`), fönsterstorleksändring eller datauppdatering via `requestAnimationFrame` — noll GPU-belastning i vila. Stödjer teman (`dark`/`light`) och kamerapresets (`top`, `front`, `iso`, `fit`).
- **Koordinatsystem & G53/WCS-datums**:
  - `setCoordinateSystem(cs)` skalar scenens `workRoot` med `(xDir, yDir, zDir)` och väljer lämplig standardvy (`front` för `XZ`-svarv, `iso` för `XY`-fräs/laser).
  - `setDatumInfo(datum)` ritar maskinnolla (**G53**) och aktiv arbetsnolla (**WCS**, t.ex. `G54–G59.3`) med högkontrast-sprites (`createDatumTargetSprite`, `createTextBadgeSprite`) utan djupklippning (`depthTest: false`).
- **5-axlig verktygsaxel & kinematiklänkar**:
  - `setToolAxis(axis)` orienterar 3D-verktygsmarkören längs riktningen från den manuellt valda [simuleringsmodellen](../machining-geometry-architecture.md). Livevyn behåller arbetspositionen från DRO.
  - `setKinematicsLinks(segments)` ritar schematiska länkar om modellen erbjuder `getLinkSegments`. Modellvalet skriver inte `Kinematics.txt`.
- **Exekveringsprogress & dubbelriktad plockning**:
  - `setExecutedProgress(completedSegmentCount)` ritar avverkad verktygsbana i grönt ovanpå programbanan under körning eller skrubbning.
  - Klick och hover raycastas mot segmentbuffertarna och mappas tillbaka till `SourceRef` (`onSelect`, `onHover`, `setHighlight`), vilket synkroniserar 3D-vyn med kod- och CAD-editorn.
- **`Comp+Orig` / `Comp` / `Orig`-visualisering**:
  - När verktygsradiekompensering (`G41`/`G42` eller Heidenhain `RL`/`RR`) är aktiv skapar `@kmxcnc/cam-engine` ett extra geometrilager med ID `PROGRAMMED_CONTOUR_LAYER_ID` (`programmed-contour`, se [cam-core.md](./cam-core.md)).
  - `Viewer3DPanel.tsx` filtrerar lagren innan tessellering enligt valt visningsläge:
    - **`Comp+Orig`** (`both`): Visar både den kompenserade verktygsbanan (cyan `cut`) och den ursprungliga programmerade konturen (violett `geometry`).
    - **`Comp`** (`compensated`): Döljer `PROGRAMMED_CONTOUR_LAYER_ID`.
    - **`Orig`** (`original`): Visar enbart `PROGRAMMED_CONTOUR_LAYER_ID` samt `role: 'reference'`-lager (med fallback till `rawIgm`).

### 3.4 Lazy 3D-mesh-laddare (`mesh-loaders.ts`)

`load3dMeshFile(buffer, filename)` dynamikimporterar Three.js-laddare först när en 3D-fil faktiskt laddas (för verktygsmodeller eller 3D-referensmodeller), vilket håller startbundlen liten:

| Filändelse | Three.js-laddare | Särskild hantering |
| :--- | :--- | :--- |
| `.stl` | `STLLoader` | Normaliseras till icke-indicerad geometri med beräknade vertex-normaler. |
| `.3mf` | `ThreeMFLoader` | Traverserar grupp, bakar `matrixWorld` och slår ihop alla delmeshar. |
| `.wrl`, `.vrml` | `VRMLLoader` | Filtrerar bort VRML-bakgrundssfärer (`SphereGeometry` med `BackSide` och `depthWrite === false`). |
| `.obj` | `OBJLoader` | Traverserar grupp och slår ihop delmeshar till en `MeshGeometryData`. |

### 3.5 `ToolPreviewRenderer` (`tool-preview-renderer.ts`)

En fristående, lättviktig Z-up Three.js-förhandsvisare för verktygstabellen (*Settings → Tools*):
- Renderar antingen en importerad 3D-mesh (`MeshGeometryData`) eller parametrisk 3D-geometri för samtliga `IgmToolType` (`flat`, `ball`, `bullnose`, `drill`, `vbit`, `laser`).
- Inkluderar skaft, spännhylsa/collet-krage (utom för laserstråle), Z=0-hårkors vid verktygsspetsen samt automatisk kamerainpassning (`Box3`).

### 3.6 Worker-baserad Stock Cut Simulation

Materialborttagningssimulering körs isolerat i `stock-sim.worker.ts` via `createStockSimWorkerClient()` och väljer motor genom `StockSimEngineRegistry`:
- `heightmap-25d` — snabb 2.5D-höjdkarta för 3-axlig fräsning (`stock-sim.ts`).
- `cylindrical-4axis` — cylindrisk höjdkarta runt X/A-axeln (`stock-sim-cylindrical.ts`).
- `voxel-sdf-3d` — gles 3D-SDF (`8×8×8`-chunks) + skarp Dual Contouring för underskärningar och 4/5-axlig bearbetning (`stock-sim-voxel.ts`).
- `auto` (`resolveAutoStockSimEngineId`) — väljer automatiskt motor utifrån aktiv kinematik och `A`/`B`/`C`-rörelser.

Resultatet skickas tillbaka som indicerad `MeshGeometryData` (`Float32Array` + `Uint32Array`) med zero-copy `Transferable` direkt till `ThreeToolpathRenderer.setStock()`. För fullständig algoritmdokumentation, kvalitetssteg och framtida WebGPU/WASM-steg, se [voxel-cut-sim.md](./voxel-cut-sim.md).

# KMotionXCNC – Feature Specification

This document specifies the functional capabilities of **KMotionXCNC** — **what** the system can do across its core and plugins, independent of GUI layout or code structure. Each domain clearly distinguishes between **Implemented** capabilities and **Planned / Undone** work.

- For the language- and platform-agnostic system architecture, see [architecture.md](./architecture.md).
- For how the reference implementation realizes these features, see [tech-stack.md](./tech-stack.md).
- Detailed specifications for major subsystems live under [`doc/specs/`](./specs/).

---

## 1. CNC Control & Execution (Core)

### Implemented
- **3–8 Axis DRO & Coordinate Systems**:
  - Configurable active axes (`X, Y, Z, A, B, C, U, V`) filtered by machine profile.
  - Canonical internal unit (`mm`, degrees for rotary axes) with exact `mm`/`in` display conversion and automatic sync with interpreter length units (`G20`/`G21`) and distance mode (`G90`/`G91`).
  - **Machine vs. Work Coordinates** (`G54–G59.3` fixture selection), **Diameter Mode** (lathe), per-axis **Zero**, and **Zero All**.
  - Per-axis **Enable** / **Done** status and **Following Error** (`Dest - Position`).
- **Safety State Machine (FSM) & Execution**:
  - Explicit operational states (`disconnected`, `offline`, `idle`, `running`, `halted`, `feedhold`, `estop`, `simulating`) that block unsafe commands during execution while keeping **E-Stop** and **Feed Hold** accessible whenever connected.
  - **Cycle Start / Halt**, **Feed Hold / Resume**, **Step**, **Reset**, **E-Stop**, **Simulate** mode, and **Block Delete (`/`)** (synced between parser and controller).
  - **MDI** single-line command execution.
  - Live **Feed Rate Override (FRO)** and **Spindle Speed Override (SSO)** (`10%–200%`), adjustable during execution.
  - **Dynamic User Actions**: up to 10 machine-configured operator actions.
- **Jogging & Input**:
  - Continuous jog (slow/fast) with periodic client heartbeat paired with a backend deadman timeout, plus automatic stop on release, focus loss, or disconnect.
  - Step jog with selectable increments (`0.01`, `0.1`, `1`, `10` mm).
  - Keyboard jog input adapter and on-screen jog pad that automatically follow the configured machine coordinate system (`xDir`/`yDir`/`zDir` and `XY`/`XZ` primary plane).
- **Pre-Flight Analysis**:
  - Checks 8-axis program bounds against machine work envelope and soft limits, and computes rapid distance, cutting distance, and estimated runtime prior to execution.
- **Non-Blocking Operator Callbacks & Diagnostics Logs**:
  - Separate Console, Error, Status, and Raw Communication log streams.
  - Asynchronous handling of controller callbacks (`USER`, `USER_M_CODE`, `MESSAGEBOX`).
- **Built-In Offline Simulator**:
  - Full 8-axis motion and program-stepping simulator requiring no physical hardware, with automatic fallback when no live backend is present.

### Planned / Undone
- **Safe Resume & Run-From-Line**: Resuming cleanly after a Halt (`DoReverseSearch` and safe retract/plunge sequence).
- **External Hardware Input Adapters**: USB pendant / MPG and gamepad adapters.
- **Multi-Client Control Lock**: Server-enforced single active controller with read-only observer clients.

---

## 2. Program Management, Dialects & Conversion

### Implemented
- **Multi-Dialect Program Handling**:
  - Open, edit, save, save-as, and syntax-highlight **RS274 G-code** (`.ngc`, `.nc`, `.gcode`), **Heidenhain Klartext** (`.h`, `.H`), and **ProtoTRAK MX3** (`.mx3`, `.cam`).
  - Reactive re-parsing on edits to update pre-flight analysis and 3D visualization.
- **RS274 G-Code Dialect (Built-In Native Target)**:
  - 8-axis modal evaluator (`G0–G3`, `G17–G19`, `G20/G21`, `G40–G42` + `D<n>`, `G90/G91`, `I/J/K/R` helical arcs).
  - Stock comment parsing (`(STOCK/BLOCK, ...)`, `(STOCK/CYLINDER, ...)`).
  - Subroutines & loops (`M98 P.. L..`, `O..`, `M99`), `#`-parameters & math expressions (including indirect `#[expr]`), and canned drilling cycles (`G81–G83`, `G73`, `G80`, `G98`/`G99`).
- **Heidenhain Klartext Dialect (`.h`)**:
  - Parses `BEGIN/END PGM`, `BLK FORM`, `TOOL CALL`, `L`/`CC`/`C`/`CR`/`LP`/`CP`, `LBL`/`CALL LBL REP`, `Q`-parameters/`FN 0–12`, `CYCL DEF`/`CYCL CALL` (drilling, datum shift, mirroring, rotation, bolt-hole circle, rectangular/circular pockets), and `RL`/`RR`/`R0`.
  - Live **Side-by-Side RS274** transpilation in **Structured** (preserving `O`/`M98`/`#`/`G81–G83`) or **Flattened** mode, with automatic shadow `.h.ngc` upload for execution while keeping the primary `.h` program active.
  - Bidirectional `lineMap` (`compiledLine ↔ sourceLine`) for live execution tracking and 3D picking.
- **ProtoTRAK MX3 Dialect (`.mx3`, `.cam`) *(preliminary)***:
  - Parses Southwestern Industries ASCII conversational event format (`PN` header, `G20`/`G21`, `G100` position/drill/peck-drill, `G101` mill, `G102`/`G103` arcs, `G104` bolt-hole circle, `G105`/`G106` pockets, `G107` frames, `G108` repeat, `G109` mirror, `TC0–TC2`, `T<n>`, `M02`/`%`).
  - Evaluates to IGM with bidirectional `lineMap`, transpiles to RS274 (`Structured` / `Flattened`), and converts to/from any registered dialect via `IgmProgram`. *(Note: native binary `.MX3` pendant files are proprietary; ASCII `.CAM`/event field details should be verified against an official SWI CAD/CAM Interface Manual or sample machine file.)*
- **N-to-N Dialect Conversion via `IgmProgram`** (see [specs/igm-program.md](./specs/igm-program.md)):
  - Capability-based partial lowering converts programs between any registered dialects (e.g. RS274 ↔ Heidenhain Klartext ↔ ProtoTRAK MX3), preserving subroutines, parameters, and drilling cycles where supported by the target dialect.
  - Core modal state tracking and canonical M-code execution timing (`before` / `during` / `after`) eliminate redundant modal outputs (`G40–G42`, `G20/G21`, `G17–G19`, `G90/G91`, `F`, `M3–M5`, `M7–M9`) and preserve block M-code ordering across RS274 and Heidenhain transpilation.

### Planned / Undone
- **Expanded `IgmProgram` IR**: Native IR representation for pocket milling, bolt-hole patterns, polar moves, conditionals (`IF`/`GOTO`/`WHILE`), and coordinate transforms (rotation, mirroring, scaling, datum shift) so legacy special-case transpilation can be fully retired.
- **Additional Dialect Plugins**: E.g. Fanuc Macro B, Sinumerik.

---

## 3. 2D CAD Editor, Import, CAM Pipeline & Post-Processing

*(Full workbench specification: [specs/cad-cam.md](./specs/cad-cam.md))*

### Implemented
- **Interactive 2D CAD Editing on IGM**:
  - Editable document-centric IGM model with Undo/Redo history, pure CAD layer management (create, toggle visibility, set active draw layer, move selection between layers, delete) with expandable named editable shape objects (`IgmShapeObject` linked via `shapeId`), and replace-or-append file imports.
  - Drawing & parametric tools in the 2D toolbar: **Select** (click, cohesive single-click selection for parametric shapes, double-click connected contour loop, marquee box, drag-to-move), **Line**, **Polyline**, **3-Point Arc**, **Circle**, **Rectangle**, **Pocket ▾** (Rect Pocket, Circle Pocket, Slot), **Plugins ▾** (dynamically populated from `pluginRegistry`), **Measure (Ruler)**, and **Pan/Zoom**, with click-to-place snapping and live ghost preview.
  - **Object & Grid Snapping** (endpoint, center, midpoint, configurable mm grid, ortho lock) plus **direct numeric length/radius entry** while drawing.
  - **Geometry Inspection & Live Dimensions**: on-canvas length/radius labels, live parametric editing of placed Pocket/Slot shapes (center, length, width, corner radius, diameter, angle, plus Detach to free geometry), exact editing of line length (start/center/end anchor), angle, endpoints, arc radius/diameter/center/direction, multi-selection move/rotate/duplicate/scale-to-exact size, and one-click `+ Pocket Op` / `+ Contour Op` creation.
  - **Integrated Plugin Generators**: Mitre Box, Text Path, Jigsaw Puzzle, Pattern, and Cipher Wheel are accessed directly from the 2D toolbar `Plugins ▾` menu with click-to-place and live ghost preview, inserting as editable 2D layers.
  - **Separated CAD Geometry Tree & Ordered CAM Operations (`CamOperation[]`)** (see [specs/cad-cam-operations.md](./specs/cad-cam-operations.md)):
    - Dialect-independent **CAM Job Defaults** (`Safe Z`, `Cut Z`, `Passes`, `Feed`, `Plunge Feed`, `Spindle Speed`, and toolpath optimization) shared across the project so switching postprocessors never loses machining setup.
    - **Ordered CAM Operations list** with explicit execution order (`▲` / `▼`), enable/disable toggle, duplicate, delete, tool/depth badges, and target highlighting on the 2D canvas. Each operation targets a CAD layer, one or more editable shapes, or arbitrary selected segments, and carries its own tool, cutting preset, and **Contour** (`Cut Z`, `Passes`, feed, climb/conventional, **Cut Side** `On Center` / `Inside` / `Outside`, **Compensation Mode** `CAM Offset` or `Controller` `G41`/`G42`, `RL`/`RR`, `TC1`/`TC2`) or **2.5D Pocket** parameters.
    - Built-in and user-savable **Mill Cutting Presets** (material, tool diameter, spindle speed, feed rate, plunge feed, step-down, step-over, milling direction, and finish allowance) for fast, repeatable setup across operations.
    - Mixed jobs combining 3D pocket operations and 2D contour operations in the same document compile in exact operation order (`compileCamOperations`), automatically preserving pocket Z steps while lowering 2D contours with safe retracts, rapid approaches, plunges, and per-operation tool changes.
  - **2.5D Pocketing** (see [specs/pocketing.md](./specs/pocketing.md)):
    - **Editable Parametric Pocket Shapes**: Rectangular Pocket (with corner radius), Circular Pocket, and angled Slot created from the 2D toolbar as live editable 2D shape objects paired with a Pocket operation, with tool-table preset integration and tool-fit validation.
    - **Free-form contour pockets & native cycle recognition**: 2.5D pocket clearing on arbitrary closed CAD/imported contours with automatic island detection, contour-parallel offset or zig-zag clearing, finishing allowance, and plunge or linear ramp entry. Island-free rectangles (sharp or rounded), circles, and angled slots are automatically recognized (`detectSemanticPocketCycle`) for native cycle emission on Heidenhain (`TNC 640`, `TNC 155` incl. hybrid rounded-corner roughing+finishing, `TNC 145`) and ProtoTRAK (`G105`/`G106`).
  - **Local Project Save/Load (`.igm.json`) & Persistent Workspace Autosave**: Save and reopen the complete IGM geometry (layers + editable shapes) together with CAM job defaults, ordered CAM operations (`operations[]`), and postprocessor settings. Switching between top-level views preserves live workspace state (IGM edits, undo/redo history, 2D canvas camera, active sub-tabs, and import sources), and active CAD/CAM projects are automatically persisted to local client storage and restored across restarts.
- **Platform-Independent CAD Importers → IGM**:
  - **SVG**: Paths, lines, rectangles (including rounded corners), circles, ellipses, polylines, polygons, `<g>` layers, transforms, and `mm`/`in`/DPI scaling, emitting native circular arcs where possible.
  - **DXF**: `LINE`, `LWPOLYLINE`/`POLYLINE` (with bulge), `CIRCLE`, `ARC`, `SPLINE`, `ELLIPSE`, and DXF layers.
  - **PDF**: Direct vector extraction from PDF graphics opcodes (no intermediate rasterization or SVG conversion), color-based stroke/fill layers, adaptive Bézier flattening, clipping-path discard, page selection, rotation (`0°/90°/180°/270°`), and an optional separate **PDF Text** layer vectorized via embedded/user `.ttf`/`.otf` fonts or a built-in single-line stroke fallback.
- **IGM Optimization & 2D Cutter Radius Compensation**:
  - Per-layer visibility, scaling, rotation, translate-to-origin, singularity removal, adjacent-segment joining, and nearest-neighbor shortest-path sorting.
  - 2D cutter radius compensation (`G41`/`G42`/`G40` and `RL`/`RR`/`R0`) using active tool diameter from the tool table, with outside rolling arcs, inside line/arc corner intersections, lead-in/lead-out, inner-arc gouge and mismatched-arc-radius warnings, and preserved original contour for visual comparison.
- **Unified Post-Processing & Export**:
  - Postprocessors stay focused strictly on dialect/machine output format (`mm`/`in`, native arcs vs. linearization, controller flavour, default tool call), receiving machining setup from the CAM job:
  - **Mill / Router (RS274)**: `G0`–`G3`, `G41`/`G42`/`G40`, `T<n> M6`, and structured `IgmProgram` output.
  - **Laser PPI**: `M100 P... Q...`, `M3`/`M5`, multipass, material presets, and **per-layer overrides** (material, power/PPI, feed, passes).
  - **Heidenhain Klartext**: Native `.h` output (`BEGIN/END PGM`, `BLK FORM`, `TOOL CALL`, `L`/`CC`/`C` with `RL`/`RR`/`R0`, `LBL`/`CALL LBL REP`) with selectable **Controller Flavour** (`TNC 640 / iTNC 530` `CYCL DEF 200+`, `TNC 155` `CYCL DEF 1–5` + hybrid rounded-pocket finishing, `TNC 145` `CYCL DEF 1, 4` with automatic lowering of unsupported cycles).
  - **ProtoTRAK MX3**: ASCII `.mx3`/`.cam` output (`PN... G20/G21;`, `G100`–`G103`, native `G105`/`G106` pockets with corner radius `CR`, `TC0–TC2`, `T<n>`, `M02;`, `%`).
  - Explicit **Export to File** (local save with postprocessor extension) alongside **Send to CNC Control**.
- **Separated Machine Control vs. CAD & CAM Roles**:
  - Machine execution view stays focused on safe operation and live toolpath tracking, while CAD editing, stock definition, cut simulation, and post-processing live in the CAD & CAM workspace.

### Planned / Undone
- **Advanced 2D CAD Operations**: Trim/Extend, Fillet/Chamfer, Mirror, intersection snapping, and vertex dragging.
- **Additional 2.5D CAM Operations**: Helical ramp entry, drill point cycles, and holding tabs.
- **Backend Project Storage**: Optional controller-side `.igm.json` project storage over LAN so CAD projects can be shared across machines.

---

## 4. 3D Visualization & Cut Simulation

### Implemented
- **Toolpath Visualization**:
  - Background-threaded IGM tessellation (fine circular arc tessellation at `0.015 mm` chord tolerance / `5°` max step) with `SourceRef` picking (bidirectional link between 3D segments and source program lines).
  - Machine-coordinate-aware work envelope anchored to Machine Zero (`G53`), reference grid, screen-space-scaled labeled axes (`+X/-X`, `+Y/-Y`, `+Z/-Z`) and CNC datum markers (`G53` Machine Zero & active `G54–G59.3` Work Zero) with an **Axes** toggle, color-coded rapids/cuts/geometry, camera presets (`Top`, `Front`, `Iso`, `Fit`), 4th-axis (`A`) cylindrical projection, live 5-axis tool axis orientation, and articulated/parallel kinematics link visualization.
  - Cutter compensation overlay modes: **Compensated + Original**, **Compensated only**, or **Original only**.
- **Stock, Reference Models & 3D Tool Geometry**:
  - First-class Box and Cylinder stock definition with auto-fit from toolpath bounds and insertion into RS274 comments or Heidenhain `BLK FORM`.
  - Lazy-loaded 3D reference/stock models (`.stl`, `.3mf`, `.wrl`, `.obj`).
  - Parametric 3D tool shapes and automatic loading of custom 3D tool models (`.wrl`, `.obj`, `.stl`, `.3mf`) linked from the tool table, plus standalone 3D preview when editing tools.
- **Multi-Engine Material-Removal Simulation** (see [specs/voxel-cut-sim.md](./specs/voxel-cut-sim.md)):
  - Executed-vs-remaining toolpath overlay and interactive cut-progress scrubber (tracking live execution line while running).
  - **`heightmap-25d`**: Analytical 3-axis heightmap with exact line and circular/helical arc carving, cylinder clipping, radial tool profiles extracted from 3D tool meshes, and progressive LOD.
  - **`cylindrical-4axis`**: 4-axis cylindrical heightmap around the `A` axis.
  - **`voxel-sdf-3d`**: Sparse 3D Signed Distance Field with Dual Contouring for crisp edges, undercuts, and 3/4/5-axis kinematics.

### Planned / Undone
- **STEP (`.stp`/`.step`) CAD Import**: On-demand STEP/IGES 3D CAD importer.
- **Hardware-Accelerated & Collision-Aware Cut Sim**: GPU-accelerated compute/rendering, native/compiled CPU acceleration, custom 3D tool profiles in the voxel engine, and tool-holder/spindle collision detection.

---

## 5. Plugins, Generators & Hardware Diagnostics

### Implemented
- **Parametric CAD/CAM Generators** (machine-agnostic, usable with any postprocessor):
  - **Mitre Box**, **Text Path** (TrueType/OpenType + built-in single-line stroke font), **Jigsaw Puzzle** (seeded PRNG, shared interior cuts), **Pattern** (grid, hex, concentric, spirograph), and **Cipher Wheel**.
  - **Cycloidal Drive**: Roller-compensated rotor, ring pins, output carrier, and eccentric cam, with assembly/cut-sheet layouts and optional balanced disks. Checks mechanical clearances and warns about offset-induced undercut.
- **Laser Plugin**:
  - **Laser PPI Calculator** (pulses/mm, pulses/sec, pulse period, duty cycle, energy/pulse, energy density, delivered power, `M100 P... Q...` output), reusable **Material Presets**, and embedded per-layer post-processing assistant.
- **KFLOP / Kogna Hardware & Machine Configuration Plugin**:
  - **Machine Configuration**: Work envelope, **Coordinate System & Axis Directions** presets (`mill-xy`, `laser-top-left`, `lathe-xz`, `custom` with `xDir`/`yDir`/`zDir`, `primaryPlane`, `originCorner`, `zOrigin`), 8-axis `MOTION_PARAMS` (scales, velocity, acceleration, jerk, jog velocity, soft limits, rotary degrees/radius), 3rd-order trajectory planner flags, 8-slot actuator-space limits, 10 user buttons, standard M-codes (`M0–M9`, `S`), special actions, and extended M-codes (`M100–M119`) with optional execution `timing` (`before`/`during`/`after`).
  - **Tool Table (`Default.tbl`)**: Lossless round-trip editing (all fields preserved), unit-aware editing (`mm`/`in`), live 3D tool preview, and 3D tool shape upload/selection.
  - **Kinematics (`Kinematics.txt`)**: Support for all 13 KMotionX kinematics classes (Cartesian, 5-axis table/gimbal/hybrid, SCARA/articulated robots, 3-rod/Geppetto parallel mechanisms).
  - **Hardware Diagnostics**: Live KFLOP pinouts (`JP4–JP7`), extensible VirtualBits and Kogna bit definitions, live `ADC`/`DAC`/`PWM` readouts, C-program editor, and live thread status (`ThreadActive` 1–7).

### Planned / Undone
- **C-Program Compilation & Thread Execution**: Compiling, downloading, and running C programs directly from the C-program editor via backend RPC.
- **Configurable Interpreter Data Files**: Per-machine overrides for `ToolFile`, `VarsFile`, `SetupFile`, and `GeoFile`, plus a work-offset editor for `emc.var`.
- **Tool Center Point & Lathe CSS**: `TCP_Active` configuration and Constant Surface Speed (`CSS`) mode.
- **Additional Machine Plugins**: Probing/zeroing wizard, spindle/feed calculator, and dedicated lathe threading/turning tools.

---

## 6. Deployment, Profiles & Remote Access

### Implemented
- **UI Profiles & Themes**: 6 built-in profiles (`mill-3axis`, `mill-4axis-rotary`, `8axis`, `lathe-2axis`, `laser-compact`, `touch-big-jog`), persistent dockable layouts, and high-contrast Dark/Light themes.
- **Semantic Machine Resource API (`apiVersion: 2`)**: Decouples client from backend disk layout for machine settings, tools, kinematics, tool images, CNC programs, and C programs (with legacy fallback).
- **Local & Remote Deployment Foundation** (see [specs/pwa-lan-deployment.md](./specs/pwa-lan-deployment.md)):
  - Automatic same-origin backend detection with simulator fallback and configurable connection target (`Simulator`, `Local Same-Origin`, `Custom LAN URL` + optional Bearer token).
  - Safety-gated client updates (never reloads or restarts while running; strict cache exclusion for all machine APIs and files; zero background sync).
  - Configurable backend origin allowlist and atomic local installer that never modifies machine data.

### Planned / Undone
- **Declarative Per-Machine UI Layouts & Custom Controls**: Backend-stored `ui-layout.json` with user-defined buttons, inputs, and status indicators bound to persist variables or digital I/O bits.
- **Production LAN Security & Pairing**: TLS-proxy/CA setup guide, pairing & session authentication (with CSRF/DNS-rebinding protection), LAN client access verification, and strict client execution sandboxing.
- **Headless / CLI Transport**: Headless transport adapter for scripting and automated workflows.

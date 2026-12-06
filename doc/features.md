# KMotionXCNC – Feature Specification

This document specifies the functional capabilities of **KMotionXCNC** — **what** the system can do across its core and plugins, independent of GUI layout or code structure. Each domain clearly distinguishes between **Implemented** capabilities and **Planned / Undone** work.

- For the language- and platform-agnostic system architecture, see [architecture.md](./architecture.md).
- For how this specific web implementation realizes these features, see [tech-stack.md](./tech-stack.md).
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
  - Core modal state tracking (`IgmModalTracker`) and canonical M-code execution timing (`before` / `during` / `after` via `STANDARD_MCODE_SPECS`) eliminate redundant modal outputs (`G40–G42`, `G20/G21`, `G17–G19`, `G90/G91`, `F`, `M3–M5`, `M7–M9`) and preserve block M-code ordering across RS274 and Heidenhain transpilation.

### Planned / Undone
- **Expanded `IgmProgram` IR**: Native IR representation for pocket milling, bolt-hole patterns, polar moves, conditionals (`IF`/`GOTO`/`WHILE`), and coordinate transforms (rotation, mirroring, scaling, datum shift) so legacy special-case transpilation can be fully retired.
- **Additional Dialect Plugins**: E.g. Fanuc Macro B, Sinumerik.

---

## 3. CAD Import, CAM Pipeline & Post-Processing

### Implemented
- **DOM-Free CAD Importers → IGM**:
  - **SVG**: Paths, lines, rectangles (including rounded corners), circles, ellipses, polylines, polygons, `<g>` layers, transforms, and `mm`/`in`/DPI scaling, emitting native circular arcs where possible.
  - **DXF**: `LINE`, `LWPOLYLINE`/`POLYLINE` (with bulge), `CIRCLE`, `ARC`, `SPLINE`, `ELLIPSE`, and DXF layers.
  - **PDF**: Direct vector extraction from PDF graphics opcodes (no DOM/SVG), color-based stroke/fill layers, adaptive Bézier flattening, clipping-path discard, page selection, rotation (`0°/90°/180°/270°`), and an optional separate **PDF Text** layer vectorized via embedded/user `.ttf`/`.otf` fonts or a built-in single-line stroke fallback.
- **IGM Optimization & 2D Cutter Radius Compensation**:
  - Per-layer visibility, scaling, rotation, translate-to-origin, singularity removal, adjacent-segment joining, and nearest-neighbor shortest-path sorting.
  - 2D cutter radius compensation (`G41`/`G42`/`G40` and `RL`/`RR`/`R0`) using active tool diameter from the tool table, with outside rolling arcs, inside corner intersections, lead-in/lead-out, inner-arc gouge and mismatched-arc-radius warnings, and preserved original contour for visual comparison.
- **Unified Post-Processing**:
  - **Mill / Router (RS274)**: Safe Z, cut depth, multipass, and structured `IgmProgram` output.
  - **Laser PPI**: `M100 P... Q...`, `M3`/`M5`, multipass, material presets, and **per-layer overrides** (material, power/PPI, feed, passes).
  - **Heidenhain Klartext**: Native `.h` output (`BEGIN/END PGM`, `BLK FORM`, `TOOL CALL`, `L`/`CC`/`C`, `LBL`/`CALL LBL REP`).
  - **ProtoTRAK MX3**: ASCII `.mx3`/`.cam` output (`PN... G20/G21;`, `G100`–`G103`, `TC0–TC2`, `T<n>`, `M02;`, `%`).
- **Job Project Schema**: Validated schema for lightweight `*.kmxjob.json` project files.

### Planned / Undone
- **Interactive 2D Vector Editing**: Dragging, rotating, and deleting individual imported objects before CAM generation.
- **Job File Save/Load Workflow**: Saving and reopening `*.kmxjob.json` project files directly from the CAM workflow.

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
- **STEP (`.stp`/`.step`) CAD Import**: Lazy-loaded WASM STEP/IGES importer.
- **Hardware-Accelerated & Collision-Aware Cut Sim**: WebGPU compute/rendering, WASM CPU acceleration, custom 3D tool profiles in the voxel engine, and tool-holder/spindle collision detection.

---

## 5. Plugins, Generators & Hardware Diagnostics

### Implemented
- **Parametric CAD/CAM Generators** (machine-agnostic, usable with any postprocessor):
  - **Mitre Box**, **Text Path** (TrueType/OpenType + built-in single-line stroke font), **Jigsaw Puzzle** (seeded PRNG, shared interior cuts), **Pattern** (grid, hex, concentric, spirograph), and **Cipher Wheel**.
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
  - Safety-gated PWA updates (never reloads while running; strict cache exclusion for all machine APIs and files; zero background sync).
  - Configurable backend CORS allowlist and atomic local installer that never modifies machine data.

### Planned / Undone
- **Declarative Per-Machine UI Layouts & Custom Controls**: Backend-stored `ui-layout.json` with user-defined buttons, inputs, and status indicators bound to persist variables or digital I/O bits.
- **Production LAN Security & Pairing**: TLS-proxy/CA setup guide, pairing & session authentication (with CSRF/DNS-rebinding protection), Private Network Access browser verification, and Content Security Policy (CSP).
- **Node.js / CLI Transport**: Headless transport adapter for scripting and automated workflows.

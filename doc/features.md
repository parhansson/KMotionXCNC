# KMotionXCNC – Feature Specification

This document specifies the functional capabilities of **KMotionXCNC** — **what** the system can do across its core and plugins, independent of GUI layout or code structure. Each domain clearly distinguishes between **Implemented** capabilities and **Planned / Undone** work.

- For task-oriented user documentation, see the guides under [`doc/guides/`](./guides/) ([CAD Guide](./guides/cad-guide.md), [CAM Guide](./guides/cam-guide.md), [CNC & Machine Guide](./guides/cnc-and-machine-guide.md)).
- For the language- and platform-agnostic system architecture (Swedish), see [architecture.md](./architecture.md) and [`doc/core/`](./core/).
- For the web reference implementation stack and package map (Swedish), see [tech-stack.md](./tech-stack.md).

---

## 1. CNC Control & Execution (Core)

### Implemented
- **3–8 Axis DRO & Coordinate Systems**:
  - Configurable active axes (`X, Y, Z, A, B, C, U, V`) filtered by machine profile.
  - Canonical internal unit (`mm`, degrees for rotary axes) with exact `mm`/`in` display conversion and automatic sync with interpreter length units (`G20`/`G21`) and distance mode (`G90`/`G91`).
  - **Machine vs. Work Coordinates** (`G54–G59.3` fixture selection), **Diameter Mode** (lathe), per-axis **Zero**, and **Zero All**.
  - Per-axis **Enable** / **Done** status and **Following Error** (commanded minus actual position).
- **Safety State Machine & Execution**:
  - Explicit operational states (`disconnected`, `offline`, `idle`, `running`, `halted`, `feedhold`, `estop`, `simulating`) that block unsafe commands during execution while keeping **E-Stop** and **Feed Hold** accessible whenever connected.
  - **Control vs. Monitor Role**: Client-side enforcement distinguishing an active controlling client from a read-only observer client.
  - **Cycle Start / Halt**, **Feed Hold / Resume**, **Step**, **Reset**, **E-Stop**, **Simulate** mode, and **Block Delete (`/`)** (synced between parser and controller).
  - **MDI** single-line command execution.
  - Live **Feed Rate Override (FRO)** and **Spindle Speed Override (SSO)** (`10%–200%`), adjustable during execution.
  - **Dynamic User Actions**: up to 10 machine-configured operator actions.
- **Jogging & Input**:
  - Continuous jog (slow/fast) with periodic client heartbeat paired with a backend deadman timeout, plus automatic stop on release, focus loss, or disconnect.
  - Step jog with selectable increments (`0.01`, `0.1`, `1`, `10` mm).
  - Keyboard jog input adapter and on-screen jog pad that automatically follow the configured machine coordinate system (axis directions and primary `XY`/`XZ` plane).
- **Pre-Flight Analysis & Fixture Collision Check**:
  - Checks 8-axis program bounds against machine work envelope and soft limits.
  - Checks toolpaths (including active tool radius and layer elevation) against **Reference** fixture layers for potential vise/clamp collisions.
  - Computes rapid distance, cutting distance, and estimated runtime prior to execution.
- **Non-Blocking Operator Callbacks & Diagnostics Logs**:
  - Separate Console, Error, Status, and Raw Communication log streams.
  - Asynchronous handling of controller callbacks (user prompts, custom M-codes, message boxes).
- **Built-In Offline Simulator**:
  - Full 8-axis motion and program-stepping simulator requiring no physical hardware, with automatic fallback when no live backend is present.

### Planned / Undone
- **Safe Resume & Run-From-Line**: Resuming cleanly after a Halt with reverse search and a safe retract/plunge sequence.
- **External Hardware Input Adapters**: USB pendant / MPG and gamepad adapters.
- **Server-Enforced Multi-Client Control Lock**: Backend-arbitrated single active controller with read-only observer clients over LAN.

---

## 2. Program Management, Dialects & Conversion

### Implemented
- **Hub-and-Spoke Multi-Dialect Architecture**:
  - Every CNC dialect integrates through a shared structured intermediate representation so programs can be parsed, validated, evaluated, and converted N-to-N between any registered dialects without dialect-to-dialect special cases.
  - Open, edit, save, save-as, and syntax-highlight **RS274 G-code** (`.ngc`, `.nc`, `.gcode`, including KMotionX and GRBL profiles), **Heidenhain Klartext** (`.h`, `.H`), and **ProtoTRAK MX3** (`.mx3`, `.cam`).
  - Reactive re-parsing on edits to update pre-flight analysis and 3D visualization.
- **RS274 G-Code Dialect (KMotionX & GRBL Profiles)**:
  - 8-axis modal evaluator (`G0–G3`, `G17–G19`, `G20/G21`, `G40–G42` + `D<n>`, `G90/G91`, `I/J/K/R` helical arcs).
  - Stock comment parsing (`(STOCK/BLOCK, ...)`, `(STOCK/CYLINDER, ...)`).
  - Subroutines & loops (`M98 P.. L..`, `O..`, `M99`), `#`-parameters & math expressions (including indirect `#[expr]`), and canned drilling cycles (`G81–G83`, `G73`, `G80`, `G98`/`G99`).
  - Dedicated **GRBL** capability profile with automatic lowering of unsupported features (subroutines, parameters, canned cycles, controller radius compensation).
- **Heidenhain Klartext Dialect (`.h`)**:
  - Parses `BEGIN/END PGM`, `BLK FORM` (`0.1/0.2` box & TNC 640 `CYLINDER`), `TOOL CALL`, `L`/`CC`/`C`/`CR`/`LP`/`CP` (including polar arcs), `RND`/`CHF` corner features, `LBL`/`CALL LBL REP`, `Q`-parameters/`FN 0–12`, `CYCL DEF`/`CYCL CALL` (drilling, datum shift, mirroring, rotation, bolt-hole circle, rectangular/circular pockets, slots), and `RL`/`RR`/`R0`.
  - Live **Side-by-Side RS274** transpilation in **Structured** (preserving subroutines, parameters, and cycles) or **Flattened** mode, with automatic shadow `.h.ngc` upload for execution while keeping the primary `.h` program active.
  - Bidirectional line mapping between source and compiled lines for live execution tracking and 3D picking.
- **ProtoTRAK MX3 Dialect (`.mx3`, `.cam`) *(preliminary)***:
  - Parses Southwestern Industries ASCII conversational event format (`PN` header, `G20`/`G21`, `G100` position/drill/peck-drill, `G101` mill, `G102`/`G103` arcs, `G104` bolt-hole circle, `G105`/`G106` pockets, `G107` frames, `G108` repeat, `G109` mirror, `TC0–TC2`, `T<n>`, `M02`/`%`).
  - Evaluates to 3D toolpath with bidirectional line mapping, transpiles to RS274 (`Structured` / `Flattened`), and converts to/from any registered dialect. *(Note: native binary `.MX3` pendant files are proprietary; ASCII `.CAM`/event field details should be verified against an official SWI CAD/CAM Interface Manual or sample machine file.)*
- **Capability-Based Partial Lowering & Modal Hygiene**:
  - Converts programs between any registered dialects while preserving subroutines, parameters, polar moves, coordinate transforms, and semantic cycles whenever supported by the target dialect — automatically lowering only what the target lacks.
  - Canonical modal state tracking and M-code execution timing (`before` / `during` / `after`) eliminate redundant modal outputs (`G40–G42`, `G20/G21`, `G17–G19`, `G90/G91`, `F`, `M3–M5`, `M7–M9`) and preserve block M-code ordering across dialects.

### Planned / Undone
- **Additional Dialect Plugins**: E.g. Fanuc Macro B, Sinumerik.

---

## 3. 2D CAD Editor, Import & Generators

*(User guide: [guides/cad-guide.md](./guides/cad-guide.md); technical specification: [core/cad-core.md](./core/cad-core.md).)*

### Implemented
- **Pure CAD Document Model, Layers & Nested Groups**:
  - Editable 2D CAD document with full Undo/Redo history and pure geometry layers (create, rename, color, toggle visibility, set active draw layer, assign 2.5D layer **Elevation Z**, mark layers as **Geometry** or **Reference** for vises/fixtures, move selection between layers, delete).
  - **Nested Groups** (group, ungroup, drag/move hierarchy) alongside expandable named parametric shapes (`Rectangle`, `Circle`, `Slot`, `Polygon`).
- **Drawing & Parametric Tools**:
  - **Select** (click, cohesive shape/group selection, `Alt+click` individual segment, double-click connected contour loop, directional marquee — left-to-right Window vs. right-to-left Crossing — and drag-to-move).
  - **Point** (drill centers and reference points), **Line**, **Polyline**, **3-Point Arc** (with editable sweep angle), **Circle**, **Rectangle**, **Polygon**, **Slot**, **Bézier**, **Spline**, **Measure (Ruler)**, and **Pan/Zoom**.
  - **Object & Grid Snapping**: priority-ordered snapping to **Endpoint**, **Intersection**, **Tangent**, **Center**, **Midpoint**, configurable **Grid**, and ortho lock, plus direct numeric length/radius entry while drawing.
- **Editing, Transform & Inspection Tools**:
  - **Fillet / Chamfer** on line and arc corners with preserved parametric corner metadata for re-editing radius or chamfer size.
  - **Trim / Extend** and **Join** for cleaning up and closing contours.
  - **2-Point Move**, **Rotate**, **Mirror X / Y**, **Mirror Line** (reflect across an arbitrary picked line), **Scale to exact size**, arrow-key nudge, and duplicate.
  - **Geometry Inspector & Live Dimensions**: on-canvas length/radius labels, live parametric editing of rectangles, circles, slots, and polygons (plus **Detach** to free geometry), exact editing of line length (start/center/end anchor), angle, endpoints, and arc radius/diameter/center/sweep/direction.
- **Platform-Independent CAD & NC Importers**:
  - **SVG**: Paths, lines, rectangles (including rounded corners), circles, ellipses, polylines, polygons, `<g>` layers, transforms, and `mm`/`in`/DPI scaling, emitting native circular arcs where possible.
  - **DXF**: `LINE`, `LWPOLYLINE`/`POLYLINE` (with bulge), `CIRCLE`, `ARC`, per-span `SPLINE`, `ELLIPSE`, `INSERT` block expansion, `$INSUNITS` automatic unit scaling, and DXF layers.
  - **PDF / `.ai`**: Direct vector extraction from PDF graphics opcodes in a background worker (no intermediate rasterization or SVG conversion), true OCG/Illustrator layers with color-layer fallback, adaptive Bézier flattening, clipping-path discard, page selection, rotation (`0°/90°/180°/270°`), and an optional **PDF Text** layer vectorized from embedded/bundled standard PDF font outlines, user `.ttf`/`.otf` fonts, or a built-in single-line stroke fallback.
  - **NC-to-CAD/CAM Import**: Reconstructs editable 2D CAD geometry and matching CAM operations from existing RS274, Heidenhain Klartext, or ProtoTRAK programs.
    - **Implemented:** Supported structured cycles can yield parametric pockets, slots and drilling features. Evaluated paths can also yield contours, repeated passes and drilling operations. Recovery depends on the information supplied by the dialect. This does not recover the original design or CAM strategy in general.
    - **Planned:** [Bidirectional reconstruction](./nc-to-cam-reconstruction.md) with source-linked proposals, review and comparison before replacing operations. Example: recognize a separate helix as a pocket entry only when the cycle and approach are compatible. Preserve separate moves when uncertain.
    - **Planned verification:** Compare operation parameters, geometry, motion and remaining stock independently using [shared machining geometry](./machining-geometry-architecture.md). Matching stock alone does not establish safe execution.
- **Built-In Parametric Generators**:
  - Accessed directly from the 2D toolbar `Plugins` menu with live ghost preview and click-to-place into editable CAD layers:
  - **Mitre Box**, **Text Path** (TrueType/OpenType + built-in single-line stroke font), **Jigsaw Puzzle** (seeded PRNG, shared interior cuts), **Pattern** (grid, hex, concentric, spirograph), **Cipher Wheel**, and **Cycloidal Drive** (roller-compensated rotor, ring pins, output carrier, eccentric cam, assembly/cut-sheet layouts, optional balanced disks, and undercut/clearance warnings).
- **Local Project Save/Load (`.igm.json`) & Persistent Autosave**:
  - Save and reopen complete projects (CAD geometry, layers, groups, parametric shapes, CAM job defaults, ordered operations, and postprocessor settings) with automatic background persistence across browser restarts.

### Planned / Undone
- **Vertex Dragging & Constraints**: Direct interactive dragging of shared contour vertices and geometric constraints.
- **Backend Project Storage**: Optional controller-side `.igm.json` project storage over LAN so projects can be shared across machines.

---

## 4. CAM Pipeline & Post-Processing

*(User guide: [guides/cam-guide.md](./guides/cam-guide.md); technical specification: [core/cam-core.md](./core/cam-core.md).)*

### Implemented
- **Ordered CAM Operations & Job Setup**:
  - **Edit Job Setup** stages changes to machine, material, default tool, recipe, cutting conditions, heights, origin and path options until Apply. Project snapshots work offline.
  - **Ordered Operations List** with explicit execution order (`▲` / `▼`), enable/disable toggle, duplicate, delete, tool/depth badges, **2D execution order overlay**, **per-operation and total runtime estimates**, and interactive **2D Target Picker** targeting layers, nested groups, parametric shapes, or individual segments.
  - **Machining Library** groups Tools, Materials, Cutting Data and Machines. Cutting Data supports process-specific recipes, including laser settings and [unverified milling examples](machining-data-examples.md). Known tool and material conflicts filter recipe choices.
  - Per-operation overrides for **Spindle RPM**, **Coolant** (`Off` / `Mist M7` / `Flood M8`), and **Arc Output Format**.
- **Unified 4-Level Z-Height Stack**:
  - Consistent height model across Contour, Pocket, and Drill operations: **Clearance Z** (safe transfer between operations/waypoints), **Retract Z** (local retract between passes/holes), **Top Z** (material top surface, automatically inheriting 2.5D layer elevation), and **Cut Z** (final machining depth).
- **Machining Operations**:
  - **Contour**: Cut Side (`On Center` / `Inside` / `Outside`), baked **CAM Offset** (exact-arc offset with polygon fallback) or **Controller Compensation** (`G41`/`G42`, `RL`/`RR`, `TC1`/`TC2`), Climb/Conventional direction, configurable **Lead-in / Lead-out** (above-part or cut-plane) with interactive **Start / Approach** picking on the 2D canvas, **Holding Tabs**, and **Rough + Finish** passes.
  - **Pocket (2.5D)**: Arbitrary closed contours with automatic island detection, contour-parallel **Offset** or **Zig-Zag** clearing, finishing allowance, **Plunge**, **Linear Ramp**, or **Helical Ramp** entry, plus automatic semantic recognition of island-free rectangles (sharp or rounded), circles, and angled slots for native dialect cycles (including hybrid roughing + rounded finishing on older controllers).
  - **Drill**: Targets point geometry and full/multi-arc circles with optional min/max diameter filtering, supporting **Simple** and **Peck** cycles as well as native canned drilling cycles.
  - **Safe Transfer (Move)**: Explicit clearance waypoints between operations with continuous tool position tracking.
- **Optimization, 9-Point Work Origin & Pluggable Radius Compensation**:
  - Scaling, rotation, mirroring (with automatic climb/conventional cut-direction preservation), **9-point Work Origin (WCS)** alignment, singularity removal, adjacent-segment joining, and shortest-path sorting.
  - Pluggable 2D cutter radius compensation simulation supporting controller-specific entry strategies (diagonal vs. tangent), outside rolling arcs, inside corner intersections, inner-arc gouge and mismatched-radius warnings, and preserved original contour for visual comparison.
- **Unified Post-Processing, Live Code Preview & Export**:
  - **Live Code Preview** directly inside the CAM workspace alongside 3D toolpath preview and Cut Simulation.
  - **Mill / Router (RS274 & GRBL)**: `G0`–`G3`, `G41`/`G42`/`G40`, `T<n> M6`, canned cycles, and structured output.
  - **Laser PPI**: `M100 P... Q...`, `M3`/`M5`, multipass, material presets, and **per-layer overrides** (material, power/PPI, feed, passes).
  - **Heidenhain Klartext**: Native `.h` output (`BEGIN/END PGM`, `BLK FORM 0.1/0.2` & TNC 640 `BLK FORM CYLINDER`, `TOOL CALL`, `L`/`CC`/`C`/`CP` with `RL`/`RR`/`R0`, `LBL`/`CALL LBL REP`) with selectable **Controller Flavour** (`TNC 640 / iTNC 530`, `TNC 155` incl. hybrid rounded-pocket finishing, `TNC 145` with automatic lowering of unsupported cycles).
  - **ProtoTRAK MX3**: ASCII `.mx3`/`.cam` output (`PN... G20/G21;`, `G100`–`G103`, native `G105`/`G106` pockets with corner radius `CR`, `TC0–TC2`, `T<n>`, `M02;`, `%`).
  - Explicit **Export to File** (local save with dialect extension) alongside **Send to CNC Control**.
- **Separated Machine Control vs. CAD/CAM Roles**:
  - Machine execution view stays focused on safe operation and live toolpath tracking, while CAD editing, CAM operations, stock definition, cut simulation, and post-processing live in the CAD & CAM workspaces.

### Planned / Undone
- **3D Surface & Adaptive Clearing**: 3D waterline/parallel finishing on imported meshes and high-speed trochoidal/adaptive pocket clearing.

---

## 5. 3D Visualization & Cut Simulation

*(Technical specifications: [core/cnc-and-3d-core.md](./core/cnc-and-3d-core.md), [core/voxel-cut-sim.md](./core/voxel-cut-sim.md).)*

### Implemented
- **Toolpath Visualization**:
  - Background-threaded geometry tessellation (fine circular arc tessellation at `0.015 mm` chord tolerance / `5°` max step) with bidirectional picking between 3D segments and source program lines.
  - Pluggable 3D renderer registry (WebGL with future WebGPU fallback path).
  - Machine-coordinate-aware work envelope anchored to Machine Zero (`G53`), reference grid, screen-space-scaled labeled axes (`+X/-X`, `+Y/-Y`, `+Z/-Z`) and CNC datum markers (`G53` Machine Zero & active `G54–G59.3` Work Zero) with an **Axes** toggle, color-coded rapids/cuts/geometry, camera presets (`Top`, `Front`, `Iso`, `Fit`), 4th-axis (`A`) cylindrical projection, live 5-axis tool axis orientation, and articulated/parallel kinematics link visualization.
  - Cutter compensation overlay modes: **Compensated + Original**, **Compensated only**, or **Original only**.
- **Stock, Reference Models & 3D Tool Geometry**:
  - First-class Box and Cylinder stock definition with auto-fit from toolpath bounds and insertion into RS274 comments or Heidenhain `BLK FORM`.
  - Lazy-loaded 3D reference/stock models (`.stl`, `.3mf`, `.wrl`, `.obj`).
  - Parametric 3D tool shapes and automatic loading of custom 3D tool models (`.wrl`, `.obj`, `.stl`, `.3mf`) linked from the tool table, plus standalone 3D preview when editing tools.
- **Multi-Engine Material-Removal Simulation**:
  - Executed-vs-remaining toolpath overlay and interactive cut-progress scrubber (tracking live execution line while running).
  - **2.5D Heightmap**: Analytical 3-axis heightmap with exact line and circular/helical arc carving, cylinder clipping, radial tool profiles extracted from 3D tool meshes, and progressive LOD.
  - **4-Axis Cylindrical Heightmap**: Wrapped cylindrical heightmap around the `A` axis.
  - **3D Sparse Voxel SDF**: Sparse 3D Signed Distance Field with Dual Contouring for crisp edges, undercuts, and 3/4/5-axis kinematics.

### Planned / Undone
- **STEP (`.stp`/`.step`) CAD Import**: On-demand STEP/IGES 3D CAD importer.
- **Hardware-Accelerated & Collision-Aware Cut Sim**: GPU-accelerated compute/rendering, native/compiled CPU acceleration, custom 3D tool profiles in the voxel engine, and tool-holder/spindle collision detection.

---

## 6. Plugins & Hardware Diagnostics

### Implemented
- **Laser Plugin**:
  - **Laser PPI Calculator** (pulses/mm, pulses/sec, pulse period, duty cycle, energy/pulse, energy density, delivered power, `M100 P... Q...` output), reusable **Material Presets**, and embedded per-layer post-processing assistant.
- **KFLOP / Kogna Hardware & Machine Configuration Plugin**:
  - **Machine Configuration (`machine.json`)**: Work envelope, **Coordinate System & Axis Directions** presets (Mill XY, Laser Top-Left, Lathe XZ, Custom), 8-axis motion parameters (scales, velocity, acceleration, jerk, jog velocity, soft limits, rotary degrees/radius), 3rd-order trajectory planner flags, 8-slot actuator-space limits, RTCP configuration, 10 user buttons, standard M-codes (`M0–M9`, `S`), special actions, and extended M-codes (`M100–M119`) with configurable execution timing (`before`/`during`/`after`).
  - **Tool Table (`Default.tbl`)**: Lossless round-trip editing (all fields preserved), unit-aware editing (`mm`/`in`), live 3D tool preview, and 3D tool shape upload/selection.
  - **Kinematics (`Kinematics.txt`)**: Support for all 13 KMotionX kinematics classes (Cartesian, 5-axis table/gimbal/hybrid, SCARA/articulated robots, 3-rod/Geppetto parallel mechanisms).
  - **Hardware Diagnostics**: Live KFLOP pinouts (`JP4–JP7`), extensible VirtualBits and Kogna bit definitions, live `ADC`/`DAC`/`PWM` readouts, C-program editor, and live thread status (Threads 1–7).

### Planned / Undone
- **C-Program Compilation & Thread Execution**: Compiling, downloading, and running C programs directly from the C-program editor via backend RPC.
- **Configurable Interpreter Data Files**: Per-machine overrides for tool, variable, setup, and geometry files, plus a work-offset editor for `emc.var`.
- **Lathe Constant Surface Speed (CSS)**: Dedicated CSS mode configuration and visualization.
- **Additional Machine Plugins**: Probing/zeroing wizard, spindle/feed calculator, and dedicated lathe threading/turning tools.

---

## 7. Deployment, Profiles & Remote Access

*(Deployment architecture: [core/pwa-lan-deployment.md](./core/pwa-lan-deployment.md).)*

### Implemented
- **UI Profiles & Themes**: 6 built-in profiles (3-Axis Mill, 4-Axis Rotary, 8-Axis, 2-Axis Lathe, Compact Laser, Touch Big Jog), persistent dockable layouts with one-click reset, and high-contrast Dark/Light themes.
- **Semantic Machine Resource API**: Decouples client from backend disk layout for machine settings, tools, kinematics, tool images, CNC programs, and C programs (with legacy fallback).
- **Local & Remote Deployment Foundation**:
  - Automatic same-origin backend detection with simulator fallback and configurable connection target (`Simulator`, `Local Same-Origin`, `Custom LAN URL` + optional Bearer token).
  - Safety-gated client updates (never reloads or restarts while running; strict cache exclusion for all machine APIs and files; zero background sync; offline-cached PDF standard fonts).
  - Configurable backend origin allowlist and atomic local installer that never modifies machine data.

### Planned / Undone
- **Declarative Per-Machine UI Layouts & Custom Controls**: Backend-stored per-machine layout with user-defined buttons, inputs, and status indicators bound to persist variables or digital I/O bits.
- **Production LAN Security & Pairing**: TLS-proxy/CA setup guide, pairing & session authentication (with CSRF/DNS-rebinding protection), LAN client access verification, and strict client execution sandboxing.
- **Headless / CLI Transport**: Headless transport adapter for scripting and automated workflows.

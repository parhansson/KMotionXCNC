# CNC Control & Machine Setup Guide

This guide covers connecting KMotionXCNC to a controller, choosing a workspace profile, operating the machine in **CNC Control**, and configuring KFLOP/Kogna hardware in **KFLOP & Config**.

For creating 2D geometry or generating toolpaths before running a job, see the [CAD Guide](./cad-guide.md) and [CAM Guide](./cam-guide.md). For TLS, reverse-proxy, and multi-device workshop setup, see [PWA & LAN Deployment](../core/pwa-lan-deployment.md).

---

## 1. Connecting & Safety Principles

### Connection Modes

Open the connection dialog from the top bar to choose how the app communicates with a machine:

| Mode | When to use | Notes |
| :--- | :--- | :--- |
| **Simulator** | Training, testing programs, or offline preview | Built-in mock controller with simulated motion and status — no hardware required. |
| **Local Origin** | Running the UI directly from a local `kmxWeb` host | Connects to the same origin that serves the app. Auto-detected on startup when available. |
| **Custom LAN** | Operating from a tablet, laptop, or installed PWA on the shop network | Connects over **HTTPS / WSS** to a remote `kmxWeb` URL (e.g., `https://cnc-machine.local:8443`) with an optional **Auth / Pairing Token** stored locally in the browser. |

Once connected, the dialog reports the backend's capabilities (API version, maximum axes, offline status, jog heartbeat interval, and enabled features).

### Dry-Run Simulation (`SIM`)

Toggle **SIM** in the top bar while idle to run a program through the controller's interpreter without physical axis motion. While running in dry-run mode, the machine state switches to `simulating` so you can verify execution order, line tracking, and toolpath motion safely before cutting.

### Machine States

KMotionXCNC enforces an explicit state model to block unsafe commands during motion while keeping safety stops accessible:

| State | Meaning | What is allowed |
| :--- | :--- | :--- |
| **Disconnected** | No active link to a backend | Loading/editing programs locally; all motion is locked. |
| **Offline** | Connected to a backend running in offline preview mode | File editing and configuration saving; motion commands are disabled. |
| **Idle** | Connected and ready | Full operation: Cycle Start, Step, Jog, MDI, Zeroing, Fixture selection, User Actions, and saving machine settings. |
| **Running** | Executing a program on hardware | **E-STOP**, **Feed Hold**, **Halt**, and live FRO/SSO overrides only. Jogging, zeroing, MDI, and editing are locked. |
| **Simulating** | Executing a program in `SIM` dry-run mode | Same safety lockouts as **Running** (**E-STOP**, **Feed Hold**, **Halt**). |
| **Feedhold** | Motion paused cleanly along the path | **Resume**, **Halt**, **Reset**, and **E-STOP**. |
| **Halted** | Program stopped cleanly | Same capabilities as **Idle** (re-jog, inspect, reset, or restart). |
| **E-Stop** | Emergency stop latched | **Reset**, **User Actions** (e.g., re-initialization C-program), and file/config access. Motion remains blocked until reset and axes are re-enabled. |

### Control Mode vs. Monitor Mode

Only one connected client holds **active control** of the machine at a time. Additional browsers or tablets connected to the same `kmxWeb` instance operate in **monitor mode** — they receive live DRO, 3D toolpath, and log telemetry, and can inspect or load programs locally, but motion and machine-mutating commands are blocked until the client holds control.

### E-STOP & Non-Blocking Controller Callbacks

- **E-STOP**: Always visible in the top bar whenever connected. Triggers an immediate hardware/controller stop and latches the machine into the `estop` state until cleared with **Reset**.
- **Interactive Callbacks**: When the interpreter or a C-program requests operator confirmation (user prompt, custom M-code callback, or controller message box), KMotionXCNC displays a **non-blocking dialog**. Live telemetry stays active and **E-STOP** remains reachable while the prompt is open.

---

## 2. UI Profiles & Workspace Layouts

### Built-In Profiles

Select a profile from the top bar to match your machine type and screen ergonomics:

| Profile | Visible Axes | Defaults & Purpose |
| :--- | :--- | :--- |
| **Mill 3-Axis** | `X, Y, Z` | Standard 3-axis milling workspace with full overrides. |
| **Mill 4-Axis Rotary** | `X, Y, Z, A` | Enables 4th-axis cylindrical 3D projection by default. |
| **8-Axis Full** | `X, Y, Z, A, B, C, U, V` | Full 8-axis KFLOP/Kogna DRO and jog controls. |
| **Lathe 2-Axis** | `X, Z` | Turning workspace with **Diameter Mode (`Ø`)** enabled by default. |
| **Laser Compact** | `X, Y, Z` | Streamlined layout with a larger 3D preview and spindle overrides hidden. |
| **Touch Big Jog** | `X, Y, Z` | Fixed responsive grid with oversized DRO, jog pad, and run controls for workshop touchscreens. |

### Rearranging & Resetting Panels

- **Dockable Desktop Workspace**: All desktop profiles use a dockable multi-panel layout (DRO, Jog Pad, 3D Toolpath, Controls & MDI, G-Code Editor, Logs). Drag panel tabs to split, reorder, or stack panels into tabbed groups.
- **Per-Profile Persistence**: Layout changes are saved automatically per profile in browser storage.
- **Compact Screens**: On narrow or short viewports, panels automatically stack into full-width tabs so controls remain usable without overwriting your desktop layout.
- **Reset Layout**: Click the reset-layout button next to the profile selector in the top bar to restore the active profile's default panel arrangement.

---

## 3. Operating the Machine (CNC Control)

### Digital Readout (DRO)

- **Work vs. Machine Coordinates**: Toggle between **Work** (active fixture coordinates) and **Machine** (`G53`) as the primary readout. The secondary line under each axis always displays the opposite coordinate system (`M:` or `W:`).
- **Work Fixtures (`G54–G59.3`)**: Select the active work coordinate system from the fixture dropdown while idle.
- **Units (`mm` / `in`)**: Toggle display units on the fly. Linear axes format to 3 decimal places in `mm` and 4 in `in`; rotary axes (`A`, `B`, `C`) always display in degrees (`deg`).
- **Lathe Diameter Mode (`Ø`)**: Multiplies the `X` readout by 2 and labels the axis `XØ` for turning setups. Enabled automatically when selecting the **Lathe 2-Axis** profile.
- **Axis Health & Following Error**: Each axis shows an enable indicator, a motion-done indicator, and live **Following Error (`Δ`)**, highlighted in amber if error exceeds `0.05`.
- **Zeroing**: Click `0` beside an axis to zero that axis in the active fixture, or **Zero All** to set the entire active work origin at the current position.

### Jogging

- **Continuous (`Hold`)**: Press and hold a direction button to jog continuously at **Slow** or **Fast** speed. While held, KMotionXCNC maintains a **deadman heartbeat** — releasing the button, losing pointer capture, or losing window focus immediately stops motion.
- **Incremental (`Step`)**: Switch to **Step** and pick a step increment (`0.01 mm`, `0.1 mm`, `1 mm`, or `10 mm`). Each click commands a single exact incremental move.
- **Keyboard Jogging (`KB`)**: Enable the **KB** toggle in the Jog Pad to control the machine from the keyboard (ignored automatically while typing in text inputs or the code editor):
  - `Arrow Left` / `Arrow Right`: `X-` / `X+` continuous jog
  - `Arrow Down` / `Arrow Up`: `Y-` / `Y+` continuous jog
  - `PageUp` / `PageDown`: `Z+` / `Z-` continuous jog
  - Hold `Shift`: Fast jog speed
  - `Space`: Feed Hold
  - `Escape`: Stop all jogs / Halt
- **Mill XY vs. Lathe XZ Axis Mapping**: The Jog Pad adapts automatically to the machine's configured **Coordinate System & Axis Directions** (set in `settings/machine.json`). On a standard mill (`XY` primary plane), the cross pad drives `X` (horizontal) and `Y` (vertical) with `Z` in the side column. On a lathe (`XZ` primary plane), the cross pad maps `Z` horizontally and `X` vertically, with button signs matching your configured `+X/+Y/+Z` directions. Extra axes (`A–V`) appear below when included in the active profile.

### Program Execution, Overrides & Pre-Flight

- **Execution Controls**:
  - **Cycle Start**: Runs the loaded program from the start (or resumes from halted/idle).
  - **Feed Hold / Resume**: Pauses motion smoothly along the toolpath without losing position; click again to **Resume**.
  - **Halt**: Stops program execution cleanly.
  - **Step**: Executes a single block at a time for proving out new programs.
  - **Reset**: Resets the interpreter and clears a **Halt** or **E-Stop** latch.
  - **Block Delete (`Blk` / `/`)**: When active, skips program lines prefixed with `/`.
- **MDI (Manual Data Input)**: Enter a single G-code command (e.g., `G0 X10 Y10`) while idle and submit to execute immediately.
- **Feed & Spindle Overrides (FRO / SSO)**: Adjust **Feed Override** and **Spindle Override** live from `10%` to `200%` (in `5%` increments) before or during a cut.
- **Pre-Flight Analysis**: Before pressing Cycle Start, review the Pre-Flight card in the Controls panel. It checks the loaded program and displays:
  - Status (`OK`, warnings, or soft-limit errors)
  - Estimated cycle time, rapid distance, and cut distance
  - Program bounding box (`X`, `Y`, `Z` extents)
  - Soft-limit violations, work-envelope exceedances, and **fixture collision warnings** (when reference fixture geometry is present from CAD/CAM)
- **User Actions**: Any configured User Buttons from `machine.json` appear at the bottom of the Controls panel for one-click execution of custom C-programs, I/O toggles, or homing routines.

### Program Editor & Live Dialect Transpilation

- **Loading & Saving**: Use **Open**, **Save**, and **Save As** to work directly with files on the machine, or **drag and drop** a local file (`.ngc`, `.h`, etc.) onto the editor. Programs sent from the [CAM Guide](./cam-guide.md) workflow also load directly here. The editor locks to read-only while the machine is running.
- **Native RS274 vs. Non-Native Dialects**: When you open a native RS274 G-code file, it runs directly. When you open a **Heidenhain Klartext** (`.h`) or **ProtoTRAK** program, KMotionXCNC automatically detects the dialect and transpiles it to RS274 in real time:
  - **Structured vs. Flattened Mode**: Switch between **Structured** (preserves loops/subroutines/cycles where possible) and **Flattened** (expands cycles and transforms into explicit linear/arc RS274 moves).
  - **Side-by-Side RS274 Preview**: Toggle the **RS274** button to inspect the compiled G-code alongside your source program.
  - **Synchronized Line Highlighting**: During execution, the controller's active RS274 line is mapped back to the originating dialect source line (`EXEC L...`), highlighting both panes in sync. Selecting a line in the source editor also highlights the corresponding compiled block and 3D toolpath segment.
  - **Transpiler Warnings**: Any unsupported constructs or dialect translation notices appear in a warning banner above the editor.
- **Convert Between Dialects**: When available, use **Convert** in the editor toolbar to translate the open program into another registered CNC dialect.

### 3D Operator Viewer & Logs

- **Live Operator View**: Displays the loaded toolpath, active tool position and orientation (including 5-axis tool tilt and articulated mechanism links when non-Cartesian kinematics are configured), and datum markers for **Machine Zero (`G53`)** and the active **Work Origin (`G54–G59.3`)**.
- **Camera & Overlays**: Use `Top`, `Front`, `Iso`, and `Fit` presets to frame the job, toggle **Axes** for datum/axis visibility, and toggle **4th Axis** for cylindrical rotary-A projection.
- **Radius Compensation Overlay**: When a program uses cutter radius compensation (`G41`/`G42` or Heidenhain `RL`/`RR`), switch between:
  - **`Comp+Orig`**: Both the compensated tool-center path and the original programmed contour.
  - **`Comp`**: Compensated path only.
  - **`Orig`**: Original programmed contour only.
  Any radius-compensation warnings appear as a dismissible notice (and are recorded in **Logs**).
- **Click-to-Locate**: Click any toolpath segment in the 3D viewer to jump to and highlight its source line in the Program Editor; moving the cursor in the editor highlights the matching 3D segment.
- **Logs Panel**: Inspect four timestamped channels — **Console** (controller/C-program `printf` output), **Errors**, **Status**, and **Raw Comm** (inbound/outbound transport messages) — with per-channel clear controls.

---

## 4. Machine & KFLOP Configuration

Open **KFLOP & Config** in the top navigation bar to configure the machine and inspect live controller hardware. Saving configuration files requires active control and a non-running machine state.

### Machine Settings (`settings/machine.json`)

Click **Save & Apply** after editing to persist `settings/machine.json` and notify the controller.

- **General & Work Envelope**: Set the machine name, default **Machine Units** (`mm` or `in`), and `X / Y / Z` travel envelope dimensions (stored internally in inches and displayed in your chosen machine units).
- **Coordinate System & Axis Directions**: Choose a preset — **Standard Mill / Router (XY, Z-Up)**, **Laser Cutter (Rear-Left Origin, Y+ Front)**, **Lathe (XZ Plane)**, or **Custom** — and configure `+X`, `+Y`, `+Z` directions, primary plane (`XY` or `XZ`), `G53` XY origin corner, and `G53 Z=0` location (Top of Travel vs. Bottom/Table). This aligns the 3D viewer and Jog Pad with the operator's viewpoint without altering G-code coordinates.
- **8-Axis Motion Parameters vs. Actuator-Space Limits**:
  - **CAD Axis Mode (default)**: Configure `X, Y, Z, A, B, C, U, V` with Counts/Unit, Max Velocity, Max Acceleration, Max Jerk (when 3rd-order TP is enabled), Jog Velocity, negative/positive **Soft Limits**, and rotary **Degrees / Radius** flags for `A–C`.
  - **Actuator-Space Limits**: Enable **Actuator Space Limits** for non-Cartesian or 5-axis RTCP machines where physical joint/actuator limits differ from Cartesian CAD axes. Configure slots `Act 0`–`Act 7` (scale, max velocity, max acceleration, max jerk, and degrees flag), or click **Copy from CAD** to seed actuator slots from the current axis table.
- **Trajectory Planner (TP) & 3rd-Order / RTCP Concepts**:
  - Tune **Break Angle**, **Corner Tolerance**, **Lookahead** (seconds), **Collinear Tolerance**, **Facet Angle**, and **Max Rapid FRO**.
  - Enable **3rd Order Planner** for jerk-limited S-curve motion profiles (automatically enables **Arcs to Segments** and **Rapids as Feeds**, and unlocks **Max Jerk** columns and **Cubic Knots** download).
  - For 5-axis machines with a non-Cartesian kinematics model, combining **Actuator Space Limits** with the trajectory planner keeps tool-tip motion smooth (RTCP) while respecting each physical rotary/linear joint's velocity, acceleration, and jerk limits.
  - Enable **Log Segments** only when diagnosing trajectory planner output.
- **User Buttons & M-Code Actions**:
  - Configure four action groups: **User Buttons (10)**, **Standard M-Codes (`M0–M9`, `S`)**, **Special Actions** (`M30`, Cycle Start, Halt, Stop, Feedhold, Resume, Prog Start, Prog Exit), and **Extended M-Codes (`M100–M119`)**.
  - Supported action types include setting 1 or 2 digital I/O bits, writing a scaled/clamped DAC value, running a KFLOP C-program (fire-and-forget, wait-until-finished, or wait-and-resync positions), running an external host program, triggering a UI callback, or waiting on an I/O bit.
  - **M-Code Timing (`before` / `during` / `after`)**: Standard and custom M-codes follow canonical block execution timing — e.g., spindle/coolant start and tool change (`M3/M4/M6/M7/M8`) execute **before** block motion, synchronized I/O/RTCP codes (`M62–M67`, `M126/M128/M129`) execute **during** motion, and stops/spindle-off/coolant-off (`M0/M1/M2/M5/M9/M30`) execute **after** motion. Custom per-machine timing overrides in `machine.json` are respected during execution and dialect transpilation.

### Tool Table (`data/Default.tbl`)

Manage the controller's tool library with live 3D tool preview:

- **Tool Slots & Types**: Add, duplicate, or delete tools. Each entry stores slot number (`T#`), tool ID, type (**Flat Endmill**, **Ball Nose**, **Bullnose**, **V-Bit**, **Drill**, **Laser**, or **Custom**), **Diameter**, **Length**, **X/Y Offsets**, and **Comment**.
- **Type-Specific Geometry & Wear**: Configure **Tip Angle** for V-Bits/Drills and **Corner Radius** for Bullnose tools. Read-only **Feed Time** and **Feed Dist** counters track cumulative tool usage.
- **Persisting Tool Types**: Include keywords such as `ball`, `bull`, `v-bit`, `drill`, or `laser` in the tool comment so KMotionX preserves the tool type across reloads.
- **Custom 3D Tool Meshes**: Assign an existing mesh from `data/ToolImages/` or click **Upload 3D** to upload a `.wrl`, `.vrml`, `.stl`, `.3mf`, or `.obj` model. The mesh renders in both the Tool Table preview and the live 3D Operator Viewer whenever that tool is active. Clear the shape file to revert to the parametric 3D model.

### Kinematics (`data/Kinematics.txt`)

Configure the physical controller and the live 3D model separately. To change only the display, use **Live 3D model**. Do not save the machine file for a display change.

- **Supported Categories**:
  - **Cartesian (Standard)** — default linear kinematics (no `data/Kinematics.txt` required).
  - **5-Axis Rotary Table** (`5AxisTableAC`, `Kinematics5AxisTableAB`, `5AxisTableBC`).
  - **5-Axis Hybrid** (`Kinematics5AxisTableAGimbalB`).
  - **5-Axis Tilting Head / Gimbal** (`5AxisGimbalAB`, `5AxisGimbalCB`).
  - **Planar Robot Arms** (`Scara`, `Kinematics2AxisRobot`, `3Link`).
  - **Parallel / Cable Mechanisms** (`Kinematics3Rod`, `Geppetto`, `GeppettoExtrude`).
- **Parameters & Preview**: Edit each model's geometry parameters (and optional custom parameters) while inspecting the generated `data/Kinematics.txt` preview on the right.
- **Applying machine changes**: The KMotionX C++ backend reads `data/Kinematics.txt` once at startup. **Restart `kmxWeb`** after saving to activate a new class. Saving **Cartesian** clears the file to restore default linear kinematics.
- **Live 3D model**: Manually match the displayed axes and table/head arrangement to your machine. The browser remembers the selection for the connection, machine name and saved class. The model supplies orientation and optional schematic links only. It does not change XYZ, Cut Sim or controller settings. A matching name is not proof of correct wiring, offsets or tool compensation.

### Hardware Diagnostics & C-Programs

- **Live Thread Strip**: The sub-navigation bar displays real-time status for KFLOP user **Threads 1–7** (active vs. idle, plus startup indicator).
- **Hardware Diagnostics (I/O & Analog)**:
  - Inspect live **KFLOP**, **Kogna**, and **Virtual** digital I/O connector pinouts showing pin number, signal name, direction (`IN` / `OUT`), and live logic state, alongside power/ground/reset pins.
  - Monitor live **ADC**, **DAC**, and **PWM** channel readouts (`CH0–CH7`).
- **C-Programs & Threads (1–7)**:
  - Edit KFLOP C initialization, homing, tool-change, and spindle programs with C/C++ syntax highlighting.
  - Choose a filename (e.g., `c-programs/init_3axis.c`) and target thread (`Thread 1`–`Thread 7`), then **Save** or **Compile & Run** on the selected thread. Output from `printf()` appears in the **Console** channel of the Logs panel.

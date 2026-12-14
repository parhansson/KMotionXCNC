# CAM Reference Guide

This guide explains the principles and workflows for turning 2D / 2.5D CAD geometry into verified toolpaths and controller-ready NC programs in the **CAM** workspace of KMotionXCNC.

> **Prerequisite:** Create or import your part geometry in the [2D CAD Reference Guide](cad-guide.md). The CAM workspace reads your CAD layers, groups, and shapes non-destructively—editing CAD geometry immediately updates your toolpaths.

---

## 1. The CAM Workflow Principle

In KMotionXCNC, machining is defined as an **ordered list of Operations** executed from top to bottom:

1. **Set Job Defaults** (shared Z heights, feeds, spindle speed, Work Origin, and optimization).
2. **Add Operations** (**Contour**, **Pocket**, **Drill**, or **Safe Transfer / Move**) and assign their geometry targets.
3. **Order & Tune** the operations list (reorder, duplicate, enable/disable, apply presets, override per-operation speeds/coolant/Z heights).
4. **Select a Postprocessor** for your target machine or process (Mill or Laser).
5. **Verify & Output** using the 3D Toolpath Preview, Cut Simulation, Live Code Preview, Export to File, or Send to CNC Control.

### Managing the Operations List

- **Execution order:** Operations run strictly in list order. Move operations up or down to control cutting sequence (for example: Drill → Pocket → Outer Contour).
- **Enable / Disable & Duplicate:** Toggle individual operations on or off to isolate toolpaths or test setups, and duplicate operations to quickly build roughing/finishing pairs.
- **2D Execution Order Overlay:** In the **2D Target Picker**, numbered badges and sequence indicators show the exact machining order across your part.
- **Runtime Estimates:** Each operation and the overall job header display estimated machining time along with cut distance, rapid distance, and output line count.

---

## 2. Targeting Geometry (2D Target Picker)

Switch the viewport to **2D Target Picker** to inspect and assign geometry to the selected operation:

- **Target granularity:** An operation can target an entire **Layer**, a **Nested Group**, one or more **Parametric Shapes**, or **individual segments**.
- **Assigning targets:** Select the desired geometry on the 2D canvas (or from the target selector) and assign it to the active operation. Highlighting shows which segments belong to the currently selected operation, along with live lead-in/lead-out previews for contours.
- **Reference layers are protected:** Layers marked with the **Reference (Fixture)** role in CAD are never cut by CAM operations; instead, they act as fixture obstacles checked by preflight collision detection.

---

## 3. Job Defaults & the 4-Level Z-Height Model

**CAM Job Defaults** provide dialect-independent baseline settings shared across all postprocessors: `Clearance Z`, `Cut Z`, `Passes`, `Feed`, `Plunge`, and `Spindle` RPM. Every operation can inherit these defaults or override them individually.

KMotionXCNC uses a consistent **4-level Z-height stack** across Contour, Pocket, and Drill operations:

```text
Clearance Z   ─── Safe rapid plane above clamps, fixtures, and all part features
Retract Z     ─── Local rapid/approach plane just above the feature being cut
Top Z         ─── Material top surface of the feature (inherits layer Elevation Z)
Cut Z         ─── Final bottom depth of the cut (or Top Z − Depth for Pocket/Drill)
```

### How Inheritance & Overrides Work

- **Clearance Z:** Defaults to the Job Default `Clearance Z`. Override per operation when you need extra clearance over a tall clamp or a lower safe plane for faster transfers.
- **Top Z (Surface Z):** Automatically inherits the targeted CAD layer's **Elevation Z** (or `0` if unset), making stepped 2.5D machining straightforward without manual Z math. Override it per operation when cutting below an already-faced surface.
- **Retract Z:** Defaults automatically to `Top Z + 2 mm` so rapids between passes stay close to the active surface without wasted air travel. Override when needed for deep pockets or tall bosses.
- **Cut Z / Depth:** Contours inherit Job Default `Cut Z` unless overridden; Pockets and Drills specify a positive **Depth** below Surface Z.

---

## 4. Operation Types

### Contour Operations

Machine along, outside, or inside open and closed profiles.

- **Cut Side:** Choose **On** (centerline/engraving), **Outside** (external profile), or **Inside** (internal cutout/bore) for closed contours.
- **Radius Compensation Mode:**
  - **CAM Offset (default):** KMotionXCNC computes the exact offset toolpath (preserving true arcs where possible) and emits compensated coordinates directly.
  - **Controller Compensation (`G41`/`G42` or `RL`/`RR`):** Emits the nominal part contour with controller radius-compensation codes so you can dial in final tolerances at the machine using the tool table.
- **Milling Direction:** Select **Climb** or **Conventional** milling.
- **Lead-In / Lead-Out & Entry Plane:**
  - Choose **None**, **Tangent Line**, **Normal Line**, or **Tangent Arc** lead-ins (with configurable length and arc radius), and set Lead-Out to match Lead-In or use a separate mode.
  - **Above Part (Retract Z):** Engages controller compensation (`G41`/`G42` or `RL`/`RR`) in the air at Retract Z before plunging vertically—safe and compatible with strict controllers.
  - **Cut Plane (At Depth):** Plunges clear of the part and leads smoothly into the wall at cutting depth.
- **Interactive Start & Approach Picking:** In the **2D Target Picker**, use **Pick Start** to click the exact point on a contour where cutting should begin, and **Pick Approach** to place a custom pre-entry point (`P_pre`) away from clamps or tight walls. Clear either point to return to automatic placement.
- **Holding Tabs (Bridges):** Add evenly distributed tabs (count, width, and height) to keep cut-out parts attached to the stock on the final pass.
- **Rough + Finish Allowance:** On CAM-offset Outside/Inside contours, set a **Finish Pass** allowance (mm) to leave stock on roughing passes and take a full-depth spring/finishing pass at the final dimension.
- **Arc Output Format:** Override the active postprocessor's default arc format per operation (**Post Default (Auto)** plus the formats declared by the selected postprocessor, e.g. Cartesian `CC + C X/Y` / Polar `CC + CP IPA` on Heidenhain or `I/J/K` / `R` on RS274; hidden automatically for postprocessors with a single arc format).

### Pocket Operations

Clear the interior of closed regions, automatically respecting nested islands.

- **Strategies:**
  - **Offset:** Concentric inward/outward loops following the pocket boundary for consistent chip load and smooth walls.
  - **Zig-Zag:** Parallel back-and-forth passes for fast bulk material removal.
- **Entry Modes:** **Plunge** (vertical), **Ramp** (linear sloped entry), or **Helical Ramp** (spiral descent for non-center-cutting endmills and harder metals).
- **Cutting Parameters:** Tool selection/diameter, total **Depth**, **Step Down**, **Step Over %**, **Finish Allowance** (leaves stock for a clean wall finish pass), **Direction** (Climb CCW / Conventional CW), **Feed**, and **Plunge Feed**.
- **Islands:** Closed loops nested inside an outer pocket boundary are automatically detected as islands and machined around.
- **Automatic Native Cycles:** When targeting simple rectangular pockets, circular pockets, or slots on controllers that support canned cycles (such as Heidenhain), KMotionXCNC automatically emits native pocket cycles where appropriate and falls back to explicit toolpaths for complex shapes or islands.

### Drill Operations

Generate point-to-point drilling toolpaths from CAD geometry.

- **Hole Detection:** Automatically extracts hole centers from standalone **Point** objects as well as full or multi-arc **Circles** in the target geometry, showing the live matched hole count.
- **Diameter Filters:** Optionally set **Min Hole Ø** and **Max Hole Ø** so one Drill operation can target a whole layer while only drilling holes matching a specific drill bit size.
- **Cycles:**
  - **Peck Drill (chip break):** Retracts periodically at the configured **Peck Depth** to clear chips and keep deep holes cool.
  - **Simple Drill:** Single continuous plunge to depth.
- **Native Cycles:** Postprocessors for controllers with canned drill cycles emit native cycles (e.g., `G81`/`G83` or Heidenhain drilling cycles) automatically.

### Safe Transfer (Move) Operations

Insert explicit tool-routing waypoints between cutting operations.

- **Purpose:** Safely steer the spindle across different Z planes or around tall clamps, vises, and fixtures without relying solely on straight-line rapids at `Clearance Z`.
- **Waypoints:** Add one or more waypoints specifying any combination of `X`, `Y`, and `Z` (leave an axis blank to hold its current position).
- **Motion Mode:** Toggle each waypoint between **Rapid (`G0` / `FMAX`)** and **Linear Feed (`G1`)** with an optional custom feed rate.

---

## 5. Presets, Spindle/Coolant, Optimizer & 9-Point Work Origin

### Cutting Presets

- Apply built-in or custom **Mill Cutting Presets** to any operation to populate feeds, step-downs, and speeds in one click.
- Save the current operation's tuned parameters as a reusable custom preset (stored locally) or delete custom presets you no longer need.

### Per-Operation Spindle & Coolant

- Override **Spindle RPM** per operation (or leave blank to inherit Job Default spindle speed).
- Set per-operation **Coolant** mode: Off, **Mist (`M7`)**, or **Flood (`M8`)**.

### Optimizer & 9-Point Work Origin (WCS)

Configure job-level toolpath optimization in **CAM Job Defaults**:

- **9-Point Work Origin (`Origin`):** Keep the original **CAD Origin** or relocate WCS `X0 Y0` to any of the 9 bounding-box anchors (**Bottom-Left**, **Bottom-Center**, **Bottom-Right**, **Middle-Left**, **Center**, **Middle-Right**, **Top-Left**, **Top-Center**, **Top-Right**).
- **Join:** Connects adjacent touching segments into continuous cuts to minimize unnecessary retracts.
- **Shortest Path:** Reorders contours and holes using nearest-neighbor routing to reduce rapid travel time.
- **CAM Mirror X / CAM Mirror Y:** Mirrors the output program across X or Y without modifying the CAD drawing—preserving climb/conventional cut direction automatically (and using native controller mirroring where supported).

---

## 6. Postprocessors

Choose the target postprocessor in **Postprocessor & Export**. Switching postprocessors keeps all your CAM operations and Job Defaults intact and immediately regenerates the output code.

- **RS274 / KMotionX Mill (`.ngc`):** Standard G-code for KMotionX/KFLOP, LinuxCNC, and GRBL-style mills with configurable units (`mm`/`in`), arc support, and `I/J/K` vs. `R` arc output.
- **Heidenhain Klartext (`.h`):** Supports **TNC 155** and **TNC 640** controller flavors with configurable tool number, units, native corner rounding/chamfering, native mirroring, and Cartesian (`CC`/`C`) or Polar (`CC`/`CP IPA`) arc output.
- **ProtoTRAK MX3 (`.mx3`):** Emits ProtoTRAK conversational events with configurable tool number and units.
- **Laser (`.ngc`):** Switches the CAM sidebar to the **Laser Post Assistant** with:
  - **Material Presets** (manage, apply, save, and restore presets storing PPI/power, feed rate, and pass count).
  - **Per-layer overrides** so cut, score, and engrave layers can run at different powers, speeds, and pass counts in a single job.
  - Configurable Z step-down per pass and laser on/off M-codes.

---

## 7. Verification, Simulation & Output

Switch the viewport to **3D Toolpath & Sim** to inspect your job before running it on hardware.

- **3D Toolpath Preview:** Orbit, pan, and zoom the 3D toolpath showing rapid moves, cutting moves, active tool geometry, WCS datum axes, and machine envelope.
- **Radius Comp Visibility (`Comp+Orig` / `Comp` / `Orig`):** When controller radius compensation is active, toggle between viewing both the compensated path and the programmed contour (`Comp+Orig`), only the compensated toolpath (`Comp`), or only the nominal programmed contour (`Orig`). Any controller-specific compensation warnings are surfaced directly in the viewer.
- **Stock / Blank:** Define a **Box** (`Width/Depth/Height` + `Min X/Y/Z` in workpiece coordinates) or **Cylinder** stock blank (or auto-fit it to the part bounds). Use **Apply Live** for a temporary 3D preview or save it directly into the model and emitted NC header (`(STOCK/...)` in RS274, `BLK FORM 0.1/0.2` or TNC 640 `BLK FORM CYLINDER` in Heidenhain).
- **Cut Simulation:** Enable interactive voxel **Cut Simulation** to see material removed in 3D by the active tool shape and verify pocket depths, tabs, and clearances before cutting metal.
- **3D Reference Model Overlay:** Load an external 3D mesh (`.stl`, `.3mf`, `.obj`, `.wrl`/`.vrml`) to visually compare your 2.5D toolpaths against a solid CAD reference model.
- **Live Code Preview:** Toggle **Code Preview** to view the exact postprocessed NC program side-by-side with the 2D or 3D viewport as you tweak parameters, with one-click **Copy**.
- **Export & Send to CNC Control:**
  - **Export to File:** Downloads the generated NC program with the postprocessor's native file extension.
  - **Send to CNC Control:** Loads the generated program directly into the CNC Control workspace for dry-run preflight, simulation, or machining (see the [CNC Control & Machine Setup Guide](cnc-and-machine-guide.md)).

---

## Related Guides

- [2D CAD Reference Guide](cad-guide.md) — draw, import, and organize 2D/2.5D geometry.
- [CNC Control & Machine Setup Guide](cnc-and-machine-guide.md) — run programs on your machine, edit G-code/Klartext, and configure KFLOP and tools.
- [Feature Overview](../features.md) — high-level summary of CAD, CAM, and CNC capabilities.

# 2D CAD Reference Guide

This guide explains the principles and workflows for creating, importing, organizing, and editing 2D / 2.5D part geometry in the **CAD** workspace of KMotionXCNC.

> **CAD vs. CAM separation:** The CAD workspace owns pure geometry (shapes, curves, layers, and groups) and never embeds toolpaths, feeds, or controller dialects. Once your geometry is ready, switch to the [CAM Reference Guide](cam-guide.md) to assign machining operations and generate NC code.

---

## 1. Projects & Autosave

- **Project files (`.igm.json`):** A project file stores your complete 2D CAD document (layers, groups, parametric shapes, and segments) alongside your CAM setup so you can save and resume work at any time.
- **Local autosave:** Changes are automatically saved in the browser's local storage (IndexedDB) shortly after each edit and flushed when the tab is backgrounded or closed, so work survives reloads.
- **New / Open / Save:** Start a blank project, open an existing `.igm.json` file, or save a snapshot to disk whenever you want a versioned backup or to move a project between machines.

---

## 2. 2D Canvas Navigation & View Aids

- **Zoom:** Scroll the mouse wheel to zoom toward the cursor, or use fit-to-content / reset view to frame the entire drawing or machine envelope.
- **Pan:** Middle-mouse drag, or switch to the **Pan** tool (`H`) and drag.
- **Grid:** A metric reference grid scales with the viewport and serves as the fallback snap target when no object snap is nearby.
- **Dimensions (`Dims`):** Toggle live dimension annotations on selected geometry (segment lengths, radii, angles, and bounding dimensions) to verify part sizes without leaving the canvas.
- **Machine bounds:** The configured machine work envelope is displayed as a subtle reference frame so you can judge part placement against physical travel limits.

---

## 3. Drawing Tools & Parametric Shapes

Select a tool from the toolbar or press its single-key shortcut. Press `Esc` to cancel an in-progress draw action or return to selection. While drawing lines or polylines, you can type a numeric length directly and press `Enter` to commit an exact distance along the current cursor direction.

| Tool | Shortcut | Purpose & Behavior |
| :--- | :---: | :--- |
| **Select** | `V` | Select, drag-move, or adjust control handles on existing geometry. |
| **Point** | `D` | Place standalone reference or drill-center points. |
| **Line** | `L` | Draw a two-point line segment; supports direct length entry. |
| **Polyline** | `P` | Chain connected line segments continuously; press `Enter` or `Esc` to finish. |
| **3-Pt Arc** | `A` | Define an arc by start, through-point, and end. In the inspector you can edit center, radius, **sweep angle**, direction (CW/CCW), and toggle a **polar arc hint** so compatible postprocessors emit polar arcs (such as Heidenhain `CC` + `CP IPA`). |
| **Bézier** | `B` | Draw cubic Bézier curves with draggable start, end, and two tangent control handles. |
| **Spline** | `S` | Place smooth B-spline control points; press `Enter` to finish and optionally toggle open/closed in the inspector. |
| **Circle** | `C` | Parametric circle defined by center and diameter/radius. |
| **Rect** | `R` | Parametric rectangle with width, height, and optional corner radius. |
| **Polygon** | `G` | Parametric regular polygon with side count, radius, rotation angle, and optional corner radius. |
| **Slot** | `O` | Parametric obround/slot defined by center, length, width, and angle. |

### Parametric Shapes vs. Detached Geometry

- **Parametric editing:** Circles, Rectangles, Polygons, and Slots remain live parametric objects after creation. Adjusting their dimensions, corner radius, or rotation in the inspector regenerates their segments cleanly without distortion.
- **Detach:** If you need to trim, fillet, or edit individual edges of a parametric shape independently, use **Detach** to convert it into ordinary loose segments. Detaching is undoable via Undo (`Ctrl/Cmd+Z`).

---

## 4. Object Snap (Osnap) & 45° Ortho

When snapping is enabled, the cursor locks to nearby geometric features within the snap radius. Object snaps always take precedence over the grid, in the following priority order:

1. **Endpoint** — start/end of lines, arcs, and curves.
2. **Intersection** — exact crossing points between nearby lines and arcs.
3. **Tangent** — exact tangent points on circles and arcs when drawing from an active anchor point.
4. **Center** — centers of arcs, circles, and standalone Points.
5. **Midpoint** — midpoints of lines, arcs, and curves.
6. **Grid** — nearest grid intersection when no object snap is in range.

**45° Ortho constraint:** Hold `Shift` while drawing or moving to constrain the direction to 45° increments (0°, 45°, 90°, 135°, …).

---

## 5. Selection & Measurement

### Selection Principles

- **Single click:** Selects the clicked parametric shape or group as a unit, or a standalone segment if it does not belong to a shape/group.
- **`Alt+Click`:** Isolates a single underlying segment inside a parametric shape or group without ungrouping or detaching.
- **Double-click:** Chains and selects the entire connected contour passing through the clicked segment.
- **Shift+Click:** Adds or removes items from the current selection.
- **Directional Marquee (drag on empty canvas):**
  - **Left → Right (Window):** Selects only geometry *completely enclosed* by the box.
  - **Right → Left (Crossing):** Selects any geometry *touched or intersected* by the box.
- **Arrow-key nudge:** Nudge the current selection in precise increments using the arrow keys.

### Measure Tool (`M`)

Click any two snapped points on the canvas to read exact delta `ΔX`, `ΔY`, Euclidean distance, and angle without creating geometry.

---

## 6. Editing & Transform Tools

All edits are recorded in the Undo/Redo history (`Ctrl/Cmd+Z` / `Ctrl/Cmd+Shift+Z`).

### Corner & Boundary Tools

| Tool | Shortcut | How It Works |
| :--- | :---: | :--- |
| **Fillet** | `F` | Rounds the corner between two meeting segments with a specified radius. |
| **Chamfer** | `K` | Bevels the corner between two meeting lines by a specified chamfer size. |
| **Trim** | `T` | Click the portion of a segment you want to remove; it trims back to the nearest intersecting boundary. |
| **Extend** | `E` | Click near the end of a segment to extend it until it meets the next boundary segment ahead. |
| **Join** | — | Merges adjacent collinear lines or chains touching segments into cleaner contours. |

### Transforms & Inspector Actions

- **2-Pt Move:** Pick a base point and a destination point (with full Osnap) to translate the selection accurately, or drag directly on the canvas.
- **Rotate:** Rotate the selection around a chosen pivot or selection center by an exact angle.
- **Mirror X / Mirror Y & Mirror Line:** Flip the selection horizontally, vertically, or across any arbitrary two-point axis picked on the canvas. Optionally keep the original to create a symmetric copy.
- **Scale:** Resize the selection to an exact target width, height, or uniform scale factor.
- **Duplicate & Delete:** Duplicate selected geometry in place or remove it with `Delete` / `Backspace`.
- **Direct segment editing:** Select a line, arc, point, Bézier, or spline to edit exact coordinates, length, angle, radius, sweep angle, or control handles in the inspector.

---

## 7. Organizing Geometry: Layers & Nested Groups

Use the Geometry Tree to structure complex parts cleanly before moving to CAM.

### Layers

Every segment, shape, and group belongs to a layer. Each layer supports:

- **Visibility & Color:** Show/hide layers to reduce clutter and color-code features (e.g., outer profile, pockets, holes, fixtures).
- **2.5D Elevation Z:** Assign a vertical surface elevation (`Z`) to a layer. CAM operations targeting that layer automatically inherit its Elevation Z as their default top/surface height—ideal for stepped 2.5D parts.
- **Layer Role — Geometry vs. Reference (Fixture):**
  - **Geometry (default):** Cuttable part geometry available to CAM operations.
  - **Reference:** Non-cuttable geometry representing clamps, vises, fixtures, or stock outlines. Reference layers are excluded from CAM cutting targets and are checked during CAM preflight for potential tool/rapid collisions.

### Nested Groups

- **Group / Ungroup:** Bundle related shapes, segments, or sub-groups into named **Nested Groups** (groups inside groups) within a layer.
- **Workflow benefits:** Clicking any member selects the group cleanly in CAD, and CAM operations can target an entire nested group at once instead of picking dozens of individual segments.
- **Reorganize:** Rename layers or groups inline, move geometry between layers, or collapse/expand subtrees to keep large drawings manageable.

---

## 8. Importing External Files

Open the Import dialog to either **Replace** the current drawing or **Append** imported geometry into the active project.

- **SVG (`.svg`):** Imports vector paths, shapes, and `<g>` groups into structured CAD layers.
- **DXF (`.dxf`):** Imports 2D CAD drawings including `INSERT` block instances, polylines, arcs, and splines. Respects embedded drawing units (`$INSUNITS`) by default, with options to apply standard drawing scales (e.g., `1:1`, `1:2`, `1:10`) or override units (`mm`, `in`, `cm`, `m`, `ft`, `pt`, `px`).
- **PDF & Adobe Illustrator (`.pdf`, `.ai`):** Extracts vector paths and preserves PDF layer groups (OCGs) on multi-page documents with page selection and rotation (`0°`/`90°`/`180°`/`270°`). Optional text-to-outline conversion uses bundled standard fonts with automatic fallback to a machine or user-supplied font file when embedded glyph outlines are missing.
- **NC Programs (G-code, Heidenhain `.h`, ProtoTRAK, etc.):** Imports existing CNC programs back into editable 2D CAD geometry. With CAM extraction enabled, KMotionXCNC also reconstructs editable CAM operations (contours, pockets, and drill cycles) from the program so you can modify geometry or re-post for a different controller.

---

## 9. Built-in Parametric Generators (Plugins)

KMotionXCNC includes built-in parametric generators that create ready-to-machine multi-layer geometry directly on your canvas:

- **Mitre Box** — slotted mitre/finger-joint box layouts.
- **Text Path** — single-line or outline engraving text along paths.
- **Jigsaw Puzzle** — interlocking puzzle grids with configurable piece counts.
- **Geometric Patterns** — repeating decorative and structural patterns.
- **Cipher Wheel** — concentric engraved dial rings, spokes, and key cutouts.
- **Cycloidal Drive** — cycloidal disk, pin ring, and eccentric reducer geometry.

### Placement Workflow

1. Open a generator from the **Plugins / Generators** tool.
2. Adjust its parameters while viewing the live preview.
3. Click anywhere on the 2D canvas (with full Osnap) to position the ghost preview at an exact insert point, or enter X/Y offsets numerically.
4. Insert the generated geometry into your document; it is merged as editable CAD layers ready for further editing or CAM.

---

## Related Guides

- [CAM Reference Guide](cam-guide.md) — turn your 2D CAD geometry into verified toolpaths and NC code.
- [CNC Control & Machine Setup Guide](cnc-and-machine-guide.md) — run programs on your machine or simulator and configure tools and kinematics.
- [Feature Overview](../features.md) — high-level summary of CAD, CAM, and CNC capabilities.

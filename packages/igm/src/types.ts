
export type AxisName = 'x' | 'y' | 'z' | 'a' | 'b' | 'c' | 'u' | 'v';

export const AXES: readonly AxisName[] = ['x', 'y', 'z', 'a', 'b', 'c', 'u', 'v'] as const;
export const LINEAR_AXES = ['x', 'y', 'z', 'u', 'v'] as const;
export const ROTARY_AXES = ['a', 'b', 'c'] as const;

/**
 * 8-axis canonical position vector.
 * Linear axes (x, y, z, u, v) are in millimeters (mm).
 * Rotary axes (a, b, c) are in degrees (deg).
 */
export interface Vec8 {
  x: number;
  y: number;
  z: number;
  a?: number;
  b?: number;
  c?: number;
  u?: number;
  v?: number;
}

/**
 * Format-agnostic reference back to the originating source entity (NC line, SVG element,
 * DXF entity handle, CAD segment, or any future plugin/importer).
 *
 * Plugins and importers own their `source`, `key`, and human-readable `label` at creation time
 * so core packages, 3D viewers, and UI never need to branch on specific formats or dialects.
 */
export interface SourceRef {
  /** Origin format or dialect ID (e.g. `'gcode'`, `'heidenhain'`, `'prototrak'`, `'svg'`, `'dxf'`, `'cad'`). */
  source: string;
  /** Stable identity key within `source` used for equality/highlighting (e.g. `'12'`, `'path-1'`, `'A1'`). */
  key: string;
  /** Optional human-readable label for hover/status UI (e.g. `'Line 12'`, `'SVG #path-1'`, `'DXF A1'`). */
  label?: string;
  /** Optional 1-based source line number for line-oriented NC programs (editor sync, lineMap, callStack). */
  line?: number;
  /** Optional subroutine call stack (1-based caller line numbers) for line-oriented NC programs. */
  callStack?: number[];
}

/** Convenience builder for line-oriented NC program SourceRefs. */
export function createLineSourceRef(
  source: string,
  line: number,
  options?: { label?: string; callStack?: number[] },
): SourceRef {
  return {
    source,
    key: String(line),
    line,
    ...(options?.label ? { label: options.label } : {}),
    ...(options?.callStack && options.callStack.length > 0 ? { callStack: options.callStack } : {}),
  };
}

/** Format-agnostic SourceRef equality check (compares `source` and `key`). */
export function sourceRefEquals(
  a: SourceRef | null | undefined,
  b: SourceRef | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.source === b.source && a.key === b.key;
}

/** Human-readable display label for a SourceRef. */
export function formatSourceRefLabel(ref: SourceRef): string {
  if (ref.label) return ref.label;
  if (ref.line !== undefined) return `${ref.source} Line ${ref.line}`;
  return `${ref.source} #${ref.key}`;
}

/** Client geometry in the workpiece frame, not actuator coordinates. */
export interface ToolPose {
  /** Tool tip in mm, supplied by the caller in the model's input frame. */
  tip: Vec3;
  /** Unit direction from tip to spindle. */
  axis: Vec3;
  tableRotationDeg?: Vec3;
}

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export type IgmStock =
  | { type: 'box'; min: Vec3; max: Vec3 }
  | { type: 'cylinder'; center: Vec3; radius: number; height: number; axis: 'X' | 'Y' | 'Z' }
  | { type: 'mesh'; sourceFile: string; format: 'stl' | '3mf' | 'vrml' | 'step' | 'obj'; offset?: Vec3 };

export type IgmToolType = 'flat' | 'ball' | 'bullnose' | 'vbit' | 'drill' | 'laser' | 'custom' | 'tslot' | 'dovetail';

export type IgmToolShapeAxis = 'auto' | 'Z' | 'Y' | 'X';
export type IgmToolShapeCenterMode = 'shank' | 'origin' | 'bbox';
export type IgmToolShapeScaleMode = 'match-diameter' | 'raw-mm' | 'raw-inch';

/**
 * Optional normalization & alignment settings for an imported 3D tool mesh (`shapeFile`).
 * Applied consistently across 3D previews, live 3D views, revolved profiles, and stock simulators.
 */
export interface IgmToolShapeTransform {
  /** Which model axis corresponds to the spindle axis (+Z after normalization). Default: `'auto'`. */
  axis?: IgmToolShapeAxis;
  /** Flip tool 180° (swaps tip and shank along spindle axis). Default: `false`. */
  flip?: boolean;
  /** How to determine the XY spindle centerline. Default: `'shank'` (top 20% shank cylinder). */
  centerMode?: IgmToolShapeCenterMode;
  /** How to scale the imported mesh into canonical mm. Default: `'match-diameter'`. */
  scaleMode?: IgmToolShapeScaleMode;
  /**
   * Optional cutting-flute Z cutoff in mm above the tool tip.
   * When set, diameter calibration & cutting envelope ignore wider holders/collets above this height.
   */
  fluteLengthMm?: number;
}

export interface IgmToolHolderSegment {
  /** Axial height of this cylindrical/conical section (mm). */
  height: number;
  /** Bottom diameter of this section (closest to tool tip, mm). */
  bottomDiameter: number;
  /** Top diameter of this section (closest to spindle, mm). */
  topDiameter: number;
}

export interface IgmToolHolder {
  /** Optional preset identifier (e.g. `'er16'`, `'er20'`, `'er25'`, `'er32'`, `'shrink-fit'`, `'custom'`). */
  preset?: string;
  /** Axial distance from tool tip to the bottom of the holder (mm). Defaults to `tool.length` when omitted. */
  stickoutMm?: number;
  /** Stacked cylindrical/conical holder sections ordered from bottom (nut) to top (flange). */
  segments: IgmToolHolderSegment[];
}

/** Reusable geometry. A tool slot belongs to a project or a machine, never a template. */
export type ToolDefinition = Omit<IgmTool, 'number'>;

/** Referenced NC slot awaiting a project tool definition. Dimensions are mm. */
export interface PendingTool {
  number: number;
  diameter?: number;
  length?: number;
  type?: IgmToolType;
  name?: string;
}

export interface IgmTool {
  number: number;
  /** Optional library metadata. Omitted values are unknown; never encoded in NC tool tables. */
  cutterMaterial?: 'hss' | 'carbide' | 'ceramic' | 'pcd' | 'other';
  coating?: string;
  /** Positive integer cutting edge count, when known. */
  flutes?: number;
  /** Optional controller tool ID (KMotionX `Default.tbl` `ID` column). */
  id?: number;
  type: IgmToolType;
  /** Tool diameter in mm (canonical). */
  diameter: number;
  /** Tool length in mm (canonical). */
  length: number;
  /** Optional X tool offset in mm (canonical). */
  xOffset?: number;
  /** Optional Y tool offset in mm (canonical). */
  yOffset?: number;
  /** Preserved KMotionX tool wear counter (`FEEDTIME`). */
  feedTime?: number;
  /** Preserved KMotionX tool wear counter (`FEEDDIST`). */
  feedDist?: number;
  cornerRadius?: number;
  /** Cutting head height and non-cutting neck diameter (mm), required for undercuts. */
  headHeight?: number;
  neckDiameter?: number;
  /** Optional exposed neck length and following shank diameter (mm). Supply both or neither. */
  neckLength?: number;
  shankDiameter?: number;
  /** Manufacturer's centre-cutting capability. Omitted means unknown, not yes. */
  centerCutting?: boolean;
  tipAngleDeg?: number;
  /** Optional laser Pulses-Per-Inch (`M100 P<ppi>`) for `type: 'laser'` tools. */
  laserPpi?: number;
  /** Optional laser power percentage 0-100 (`M100 Q<power%>`) for `type: 'laser'` tools. */
  laserPowerPct?: number;
  name?: string;
  shapeFile?: string;
  /** Optional orientation, centering, and scale settings for `shapeFile`. */
  shapeTransform?: IgmToolShapeTransform;
  /** Optional parametric tool holder (e.g. ER16/ER20/ER25/ER32 collet chuck or shrink-fit). */
  holder?: IgmToolHolder;
  /** True when diameter/length came from an explicit program declaration (e.g. Heidenhain `TOOL DEF`). */
  definedInProgram?: boolean;
}

export interface StockBounds {
  min: Vec3;
  max: Vec3;
}

export type MoveKind = 'geometry' | 'rapid' | 'cut';

export type ArcPlane = 'XY' | 'ZX' | 'YZ';

/** Cutter radius compensation mode (`G40`/`R0`, `G41`/`RL`, `G42`/`RR`). */
export type RadiusCompMode = 'none' | 'left' | 'right';

/**
 * Semantic corner metadata preserved on fillet (`RND`) and chamfer (`CHF`) segments
 * so the CAD inspector can re-edit the radius/size parametrically and dialect
 * postprocessors (e.g. Heidenhain) can optionally emit native `RND` / `CHF` blocks.
 */
export type IgmCornerFeature =
  | {
      kind: 'fillet';
      radius: number;
      /** Original sharp corner vertex X (mm) prior to rounding. */
      cornerX: number;
      /** Original sharp corner vertex Y (mm) prior to rounding. */
      cornerY: number;
    }
  | {
      kind: 'chamfer';
      size: number;
      /** Original sharp corner vertex X (mm) prior to chamfering. */
      cornerX: number;
      /** Original sharp corner vertex Y (mm) prior to chamfering. */
      cornerY: number;
    };

export interface LineSegment {
  /** Optional stable identifier for interactive CAD editing & selection. */
  id?: string;
  type: 'line';
  kind: MoveKind;
  start: Vec8;
  end: Vec8;
  /** Feed rate in mm/min (canonical). */
  feedRate?: number;
  /** Active tool number (matches T<n>, TOOL CALL, and Default.tbl). */
  toolNumber?: number;
  /** Active cutter radius compensation mode for this segment. */
  comp?: RadiusCompMode;
  /** Optional cutter compensation tool/offset number (`G41 D<n>` / `G42 D<n>`). */
  compToolNumber?: number;
  layer: string;
  /** Optional ID of the `IgmShapeObject` on this layer that owns this segment. */
  shapeId?: string;
  /** Optional ID of the `IgmGroupObject` on this layer that directly contains this loose segment. */
  groupId?: string;
  /** Optional first-class corner metadata when this line was created by a chamfer. */
  cornerFeature?: IgmCornerFeature;
  sourceRef?: SourceRef;
}

export interface ArcPolarHint {
  /** `'incremental'` = Heidenhain `CP IPA±...`, `'absolute'` = Heidenhain `CP PA...`. */
  mode: 'incremental' | 'absolute';
  /** Sweep angle (for `'incremental'`) or target polar angle (for `'absolute'`) in degrees. */
  angleDeg: number;
}

export interface ArcSegment {
  /** Optional stable identifier for interactive CAD editing & selection. */
  id?: string;
  type: 'arc';
  kind: MoveKind;
  start: Vec8;
  end: Vec8;
  /** Absolute arc center in mm. */
  center: { x: number; y: number; z?: number };
  clockwise: boolean;
  plane: ArcPlane;
  /** Feed rate in mm/min (canonical). */
  feedRate?: number;
  /** Active tool number (matches T<n>, TOOL CALL, and Default.tbl). */
  toolNumber?: number;
  /** Active cutter radius compensation mode for this segment. */
  comp?: RadiusCompMode;
  /** Optional cutter compensation tool/offset number (`G41 D<n>` / `G42 D<n>`). */
  compToolNumber?: number;
  layer: string;
  /** Optional ID of the `IgmShapeObject` on this layer that owns this segment. */
  shapeId?: string;
  /** Optional ID of the `IgmGroupObject` on this layer that directly contains this loose segment. */
  groupId?: string;
  /** Optional first-class corner metadata when this arc was created by a fillet. */
  cornerFeature?: IgmCornerFeature;
  /** Optional polar arc hint preserved across NC import -> CAD -> CAM (e.g. Heidenhain `CP IPA+180`). */
  polarHint?: ArcPolarHint;
  sourceRef?: SourceRef;
}

export interface BezierSegment {
  /** Optional stable identifier for interactive CAD editing & selection. */
  id?: string;
  type: 'bezier';
  kind: MoveKind;
  start: Vec8;
  /** First cubic Bezier control point in mm. */
  cp1: Vec3;
  /** Second cubic Bezier control point in mm. */
  cp2: Vec3;
  end: Vec8;
  /** Feed rate in mm/min (canonical). */
  feedRate?: number;
  /** Active tool number (matches T<n>, TOOL CALL, and Default.tbl). */
  toolNumber?: number;
  /** Active cutter radius compensation mode for this segment. */
  comp?: RadiusCompMode;
  /** Optional cutter compensation tool/offset number (`G41 D<n>` / `G42 D<n>`). */
  compToolNumber?: number;
  layer: string;
  /** Optional ID of the `IgmShapeObject` on this layer that owns this segment. */
  shapeId?: string;
  /** Optional ID of the `IgmGroupObject` on this layer that directly contains this loose segment. */
  groupId?: string;
  sourceRef?: SourceRef;
}

export interface SplineSegment {
  /** Optional stable identifier for interactive CAD editing & selection. */
  id?: string;
  type: 'spline';
  kind: MoveKind;
  start: Vec8;
  end: Vec8;
  /** B-spline / NURBS degree (typically 2 or 3). */
  degree: number;
  /** Control points in mm (length >= degree + 1). */
  controlPoints: Vec3[];
  /** Optional knot vector; if omitted or invalid length, a clamped uniform knot vector is inferred. */
  knots?: number[];
  /** Optional rational NURBS weights (same length as controlPoints). */
  weights?: number[];
  /** Whether the spline is closed. */
  closed?: boolean;
  /** Feed rate in mm/min (canonical). */
  feedRate?: number;
  /** Active tool number (matches T<n>, TOOL CALL, and Default.tbl). */
  toolNumber?: number;
  /** Active cutter radius compensation mode for this segment. */
  comp?: RadiusCompMode;
  /** Optional cutter compensation tool/offset number (`G41 D<n>` / `G42 D<n>`). */
  compToolNumber?: number;
  layer: string;
  /** Optional ID of the `IgmShapeObject` on this layer that owns this segment. */
  shapeId?: string;
  /** Optional ID of the `IgmGroupObject` on this layer that directly contains this loose segment. */
  groupId?: string;
  sourceRef?: SourceRef;
}

export interface PointSegment {
  /** Optional stable identifier for interactive CAD editing & selection. */
  id?: string;
  type: 'point';
  kind: MoveKind;
  /** Canonical point position in mm (`end` mirrors `start` for uniform endpoint access). */
  start: Vec8;
  end: Vec8;
  /** Optional nominal feature/hole diameter hint in mm. */
  diameter?: number;
  /** Optional annotation label (e.g. 'M6 tap', 'Dowel Ø6'). */
  label?: string;
  /** Feed rate in mm/min (unused for pure geometry points; kept for uniform IgmSegment base). */
  feedRate?: number;
  /** Active tool number (kept for uniform IgmSegment base). */
  toolNumber?: number;
  /** Active cutter radius compensation mode (kept for uniform IgmSegment base). */
  comp?: RadiusCompMode;
  /** Optional cutter compensation tool/offset number (kept for uniform IgmSegment base). */
  compToolNumber?: number;
  layer: string;
  /** Optional ID of the `IgmShapeObject` on this layer that owns this segment. */
  shapeId?: string;
  /** Optional ID of the `IgmGroupObject` on this layer that directly contains this loose segment. */
  groupId?: string;
  sourceRef?: SourceRef;
}

export type IgmSegment =
  | LineSegment
  | ArcSegment
  | BezierSegment
  | SplineSegment
  | PointSegment;

export type IgmParametricShape =
  | {
      kind: 'rect';
      centerX: number;
      centerY: number;
      lengthX: number;
      widthY: number;
      cornerRadius: number;
    }
  | {
      kind: 'circle';
      centerX: number;
      centerY: number;
      diameter: number;
    }
  | {
      kind: 'slot';
      centerX: number;
      centerY: number;
      length: number;
      width: number;
      angleDeg: number;
    }
  | {
      kind: 'polygon';
      centerX: number;
      centerY: number;
      /** Number of sides (>= 3, e.g. 5 = pentagon, 6 = hexagon, 8 = octagon). */
      sides: number;
      /** Circumradius (center to vertex, mm). Flat-to-flat = 2 * radius * cos(pi / sides). */
      radius: number;
      /** Rotation angle of the first vertex in degrees. */
      angleDeg: number;
      /** Corner fillet radius applied to all vertices (0 = sharp corners). */
      cornerRadius: number;
    };

export interface IgmGroupObject {
  id: string;
  name: string;
  /** Optional parent group ID for arbitrarily nested groups on this layer. */
  parentGroupId?: string;
}

export interface IgmShapeObject {
  id: string;
  name: string;
  shape: IgmParametricShape;
  /** Optional ID of the `IgmGroupObject` on this layer that contains this parametric shape. */
  groupId?: string;
}

export type IgmLayerRole = 'geometry' | 'reference';

export interface IgmLayer {
  id: string;
  name: string;
  visible: boolean;
  color?: string;
  /** Optional 2.5D reference plane elevation in mm (used for 3D preview & default CAM topZ/surfaceZ). */
  elevationZ?: number;
  /** Layer role: `'geometry'` (default, machinable) or `'reference'` (construction/fixture lines, never cut). */
  role?: IgmLayerRole;
  segments: IgmSegment[];
  /**
   * Named editable parametric 2D objects (e.g. rounded rect, circle, angled slot)
   * grouped on this CAD layer. Their segments reference `shape.id` via `segment.shapeId`.
   */
  shapes?: IgmShapeObject[];
  /**
   * Named hierarchical groups on this CAD layer (supports arbitrary nesting via `parentGroupId`).
   * Parametric shapes (`shape.groupId`) and loose segments (`segment.groupId`) reference `group.id`.
   */
  groups?: IgmGroupObject[];
}

export interface Bounds8 {
  min: Vec8;
  max: Vec8;
  empty: boolean;
}

export interface IgmSolidTransform {
  /** Row-major 3×3 orthonormal rotation matrix (`det = +1`). */
  rot: readonly [number, number, number, number, number, number, number, number, number];
  /** Translation vector in work coordinates (mm). */
  trans: Vec3;
}

/**
 * Lightweight hybrid reference to an external 3D solid (STEP / STL / 3MF / OBJ / WRL / B-Rep)
 * stored as a binary blob in IndexedDB or project storage, keeping `IgmDocument` JSON compact.
 */
export interface IgmSolidRef {
  id: string;
  name: string;
  format: 'step' | 'stl' | '3mf' | 'obj' | 'wrl' | 'brep';
  /** Storage key referencing the raw binary file in the project/IndexedDB blob store. */
  blobId: string;
  /** Optional placement offset in work coordinates (mm). */
  offset?: Vec3;
  /** Optional rigid Setup orientation & work-origin transform (`p' = rot · p + trans`). */
  transform?: IgmSolidTransform;
}

/**
 * Parametric machine vise (fixed jaw + auto-clamping movable jaw + base/parallels)
 * that automatically clamps onto the active `IgmStock` bounds for 3D rendering and crash detection.
 */
export interface IgmViseFixture {
  id: string;
  name: string;
  kind: 'vise';
  enabled?: boolean;
  /** Axis along which the movable jaw slides toward the stock (`'Y'` = standard front-to-back). */
  clampAxis: 'Y' | 'X';
  /** Jaw width perpendicular to the clamp axis (mm). */
  jawWidthMm: number;
  /** Jaw vertical height (mm). */
  jawHeightMm: number;
  /** Jaw thickness along the clamp axis (mm). */
  jawThicknessMm: number;
  /** How much of the stock protrudes above the top of the jaws (mm). */
  stickOutMm: number;
  /** Optional step-jaw shelf depth in Z (mm, e.g. 3 mm). */
  stepDepthMm?: number;
  /** Optional step-jaw shelf width along clamp axis (mm, e.g. 3 mm). */
  stepWidthMm?: number;
  /** Vise body/base height below the jaws (mm). */
  baseHeightMm?: number;
  /** Extra safety clearance margin for collision checks (mm, default 0.5). */
  clearanceMm?: number;
}

/**
 * Explicitly extruded 3D workholding fixture derived live from closed 2D CAD contours
 * on a layer (e.g. hold-down clamps, side stops, or custom soft-jaw profiles).
 */
export interface IgmExtrudedFixture {
  id: string;
  name: string;
  kind: 'extrude';
  enabled?: boolean;
  /** 2D CAD layer ID whose closed contours are extruded. */
  layerId: string;
  /** Optional subset of `shapeId`s on `layerId` (omit to extrude all closed contours on the layer). */
  shapeIds?: string[];
  /**
   * Extrusion height/thickness in mm relative to the layer's `elevationZ ?? 0`
   * (positive = upward `+Z`, negative = downward `-Z`).
   */
  heightMm: number;
  /** Optional legacy absolute Z bounds fallback. */
  minZ?: number;
  maxZ?: number;
  /** Extra safety clearance margin for collision checks (mm, default 0.5). */
  clearanceMm?: number;
}

export type IgmFixture = IgmViseFixture | IgmExtrudedFixture;

export interface IgmDocument {
  version: 1;
  units: 'mm';
  executable: boolean;
  layers: IgmLayer[];
  bounds: Bounds8;
  stock?: IgmStock;
  /** Optional 3D solid references (STEP / STL / B-Rep) attached to this workspace. */
  solids?: IgmSolidRef[];
  /** Optional workholding fixtures (e.g. parametric machine vise) for 3D display & crash detection. */
  fixtures?: IgmFixture[];
  tools?: IgmTool[];
  pendingTools?: PendingTool[];
  metadata?: Record<string, unknown>;
}

export function createEmptyBounds8(): Bounds8 {
  return {
    min: { x: 0, y: 0, z: 0 },
    max: { x: 0, y: 0, z: 0 },
    empty: true,
  };
}

export function createEmptyDocument(executable = false, metadata?: Record<string, unknown>): IgmDocument {
  return {
    version: 1,
    units: 'mm',
    executable,
    layers: [],
    bounds: createEmptyBounds8(),
    ...(metadata ? { metadata } : {}),
  };
}

export function cloneVec8(v: Vec8): Vec8 {
  const out: Vec8 = { x: v.x, y: v.y, z: v.z };
  if (v.a !== undefined) out.a = v.a;
  if (v.b !== undefined) out.b = v.b;
  if (v.c !== undefined) out.c = v.c;
  if (v.u !== undefined) out.u = v.u;
  if (v.v !== undefined) out.v = v.v;
  return out;
}

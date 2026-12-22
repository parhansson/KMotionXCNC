import { flattenSegment } from './curves';
import type { MCodeTiming } from './modals';
import type {
  ArcPlane,
  AxisName,
  IgmCornerFeature,
  IgmDocument,
  IgmStock,
  IgmTool,
  PendingTool,
  RadiusCompMode,
  SourceRef,
} from './types';

export type IgmUnaryOp = '+' | '-';

export type IgmBinaryOp = '+' | '-' | '*' | '/' | 'mod' | 'pow';

export type IgmMathFn =
  | 'sin'
  | 'cos'
  | 'tan'
  | 'asin'
  | 'acos'
  | 'atan'
  | 'sqrt'
  | 'abs'
  | 'round'
  | 'floor'
  | 'ceil'
  | 'hypot';

export type IgmExpr =
  | { type: 'number'; value: number }
  | { type: 'param'; id: number | string }
  | { type: 'unary'; op: IgmUnaryOp; operand: IgmExpr }
  | { type: 'binary'; op: IgmBinaryOp; left: IgmExpr; right: IgmExpr }
  | { type: 'call'; fn: IgmMathFn; args: IgmExpr[] };

export interface IgmAxisExpr {
  value: IgmExpr;
  /** True when this axis word is incremental relative to current position (e.g. G91 or Heidenhain IX/IY/IZ). */
  incremental?: boolean;
}

export type IgmCompareOp = '==' | '!=' | '<' | '<=' | '>' | '>=';

export type IgmDrillCycleSpec =
  | {
      kind: 'drill';
      /** Workpiece surface Z (mm in canonical units or program units when units='in'). */
      surfaceZ: IgmExpr;
      /** Signed final depth relative to surfaceZ (negative = downward). */
      depth: IgmExpr;
      /** Retract / R-plane Z height (absolute Z). */
      retractZ: IgmExpr;
      feed: IgmExpr;
      dwellSec?: IgmExpr;
      /** Retract level after cycle: initial Z (G98) or R-plane (G99). */
      retractMode?: 'initial' | 'r_plane';
    }
  | {
      kind: 'peck_drill';
      surfaceZ: IgmExpr;
      depth: IgmExpr;
      retractZ: IgmExpr;
      peckDepth: IgmExpr;
      feed: IgmExpr;
      /** True for chip-breaking peck (G73), false/omitted for full-retract peck (G83 / CYCL 200). */
      chipBreakOnly?: boolean;
      /** Retract level after cycle: initial Z (G98) or R-plane (G99). */
      retractMode?: 'initial' | 'r_plane';
    };

export type IgmCycleSpec =
  | IgmDrillCycleSpec
  | {
      kind: 'tap';
      surfaceZ: IgmExpr;
      depth: IgmExpr;
      retractZ: IgmExpr;
      feed: IgmExpr;
      pitch?: IgmExpr;
      leftHand?: boolean;
      retractMode?: 'initial' | 'r_plane';
    }
  | {
      kind: 'bore';
      surfaceZ: IgmExpr;
      depth: IgmExpr;
      retractZ: IgmExpr;
      feed: IgmExpr;
      dwellSec?: IgmExpr;
      retractFeed?: IgmExpr;
      stopSpindleAtBottom?: boolean;
      retractMode?: 'initial' | 'r_plane';
    }
  | {
      kind: 'slot';
      centerX: IgmExpr;
      centerY: IgmExpr;
      length: IgmExpr;
      width: IgmExpr;
      angleDeg?: IgmExpr;
      surfaceZ: IgmExpr;
      depth: IgmExpr;
      retractZ: IgmExpr;
      stepDown?: IgmExpr;
      feed: IgmExpr;
      plungeFeed?: IgmExpr;
      clockwise?: boolean;
    }
  | {
      kind: 'hole_grid';
      startX: IgmExpr;
      startY: IgmExpr;
      spacingX: IgmExpr;
      spacingY: IgmExpr;
      countX: IgmExpr;
      countY: IgmExpr;
      angleDeg?: IgmExpr;
      drill: IgmDrillCycleSpec;
    }
  | {
      kind: 'frame';
      shape: 'rect' | 'circle';
      centerX: IgmExpr;
      centerY: IgmExpr;
      lengthX?: IgmExpr;
      widthY?: IgmExpr;
      radius?: IgmExpr;
      cornerRadius?: IgmExpr;
      surfaceZ: IgmExpr;
      depth: IgmExpr;
      retractZ: IgmExpr;
      stepDown?: IgmExpr;
      clockwise?: boolean;
      comp?: RadiusCompMode;
      feed: IgmExpr;
      plungeFeed?: IgmExpr;
    }
  | {
      kind: 'bolt_circle';
      centerX: IgmExpr;
      centerY: IgmExpr;
      radius: IgmExpr;
      startAngleDeg: IgmExpr;
      holeCount: IgmExpr;
      angleStepDeg?: IgmExpr;
      drill: IgmDrillCycleSpec;
    }
  | {
      kind: 'rect_pocket';
      centerX: IgmExpr;
      centerY: IgmExpr;
      lengthX: IgmExpr;
      widthY: IgmExpr;
      surfaceZ: IgmExpr;
      depth: IgmExpr;
      retractZ: IgmExpr;
      stepDown?: IgmExpr;
      stepOver?: IgmExpr;
      cornerRadius?: IgmExpr;
      clockwise?: boolean;
      feed: IgmExpr;
      plungeFeed?: IgmExpr;
      toolDiameter?: IgmExpr;
      finishAllowance?: IgmExpr;
    }
  | {
      kind: 'circ_pocket';
      centerX: IgmExpr;
      centerY: IgmExpr;
      radius: IgmExpr;
      surfaceZ: IgmExpr;
      depth: IgmExpr;
      retractZ: IgmExpr;
      stepDown?: IgmExpr;
      stepOver?: IgmExpr;
      clockwise?: boolean;
      feed: IgmExpr;
      plungeFeed?: IgmExpr;
      toolDiameter?: IgmExpr;
      finishAllowance?: IgmExpr;
    };

export type IgmCycleKind = IgmCycleSpec['kind'];

export type IgmOp =
  | {
      type: 'rapid' | 'linear';
      axes: Partial<Record<AxisName, IgmAxisExpr>>;
      feed?: IgmExpr;
      comp?: RadiusCompMode;
      mCodes?: number[];
      cornerFeature?: IgmCornerFeature;
      sourceRef?: SourceRef;
    }
  | {
      type: 'arc';
      axes: Partial<Record<'x' | 'y' | 'z', IgmAxisExpr>>;
      /** Center specification: relative offset (I/J/K), absolute center (CC), or radius (R/CR). */
      centerMode: 'offset' | 'absolute' | 'radius';
      center?: Partial<Record<'x' | 'y' | 'z', IgmExpr>>;
      radius?: IgmExpr;
      clockwise: boolean;
      plane?: ArcPlane;
      feed?: IgmExpr;
      comp?: RadiusCompMode;
      mCodes?: number[];
      cornerFeature?: IgmCornerFeature;
      sourceRef?: SourceRef;
    }
  | { type: 'units'; unit: 'mm' | 'in'; sourceRef?: SourceRef }
  | { type: 'plane'; plane: ArcPlane; sourceRef?: SourceRef }
  | { type: 'distance_mode'; mode: 'absolute' | 'incremental'; sourceRef?: SourceRef }
  | { type: 'tool_select'; tool: number; sourceRef?: SourceRef }
  | {
      type: 'tool_change';
      tool: number | string;
      spindleSpeed?: IgmExpr;
      feed?: IgmExpr;
      sourceRef?: SourceRef;
    }
  | { type: 'spindle'; state: 'cw' | 'ccw' | 'off'; speed?: IgmExpr; sourceRef?: SourceRef }
  | { type: 'radius_comp'; mode: RadiusCompMode; toolOffset?: number; sourceRef?: SourceRef }
  | { type: 'm_code'; code: number; timing?: MCodeTiming; params?: Record<string, IgmExpr>; sourceRef?: SourceRef }
  | { type: 'comment'; text: string; sourceRef?: SourceRef }
  | { type: 'param_assign'; target: number | string; expr: IgmExpr; sourceRef?: SourceRef }
  | {
      type: 'sub_call';
      target: number | string;
      /** Total number of executions (1 = once, 5 = five times; maps M98 L5 and CALL LBL REP 4). */
      repeat?: IgmExpr;
      /** True for backward section repeat to an in-line `label` without a subroutine boundary (e.g. Heidenhain `LBL n ... CALL LBL n REP m`). */
      sectionRepeat?: boolean;
      sourceRef?: SourceRef;
    }
  | { type: 'label'; id: number | string; sourceRef?: SourceRef }
  | {
      type: 'if_goto';
      left: IgmExpr;
      op: IgmCompareOp;
      right: IgmExpr;
      targetLabel: number | string;
      sourceRef?: SourceRef;
    }
  | {
      type: 'pole';
      x?: IgmAxisExpr;
      y?: IgmAxisExpr;
      sourceRef?: SourceRef;
    }
  | {
      type: 'polar_linear';
      rapid?: boolean;
      radius?: IgmAxisExpr;
      angle?: IgmAxisExpr;
      z?: IgmAxisExpr;
      feed?: IgmExpr;
      comp?: RadiusCompMode;
      mCodes?: number[];
      sourceRef?: SourceRef;
    }
  | {
      type: 'polar_arc';
      angle?: IgmAxisExpr;
      clockwise: boolean;
      z?: IgmAxisExpr;
      feed?: IgmExpr;
      comp?: RadiusCompMode;
      mCodes?: number[];
      sourceRef?: SourceRef;
    }
  | {
      type: 'transform';
      kind: 'datum_shift';
      x?: IgmExpr;
      y?: IgmExpr;
      z?: IgmExpr;
      reset?: boolean;
      sourceRef?: SourceRef;
    }
  | {
      type: 'transform';
      kind: 'mirror';
      axes: Array<'x' | 'y'>;
      sourceRef?: SourceRef;
    }
  | {
      type: 'transform';
      kind: 'rotation';
      angleDeg: IgmExpr;
      incremental?: boolean;
      sourceRef?: SourceRef;
    }
  | {
      type: 'transform';
      kind: 'scale';
      factor: IgmExpr;
      x?: IgmExpr;
      y?: IgmExpr;
      z?: IgmExpr;
      sourceRef?: SourceRef;
    }
  | { type: 'dwell'; seconds: IgmExpr; sourceRef?: SourceRef }
  | { type: 'work_offset'; system: string; sourceRef?: SourceRef }
  | { type: 'tool_length_comp'; active: boolean; offsetIndex?: number; sourceRef?: SourceRef }
  | {
      type: 'home';
      reference: 28 | 30;
      axes?: Partial<Record<AxisName, IgmAxisExpr>>;
      sourceRef?: SourceRef;
    }
  | { type: 'coolant'; mode: 'flood' | 'mist' | 'off'; sourceRef?: SourceRef }
  | {
      type: 'operation_marker';
      operationId: string;
      name: string;
      kind?: string;
      /** Optional per-operation RS274 arc output override (`'ijk'` or `'r'`). */
      arcFormat?: 'ijk' | 'r';
      sourceRef?: SourceRef;
    }
  | {
      type: 'cycle';
      cycle: IgmCycleSpec;
      /** Optional positioning before executing the cycle (e.g. G81 X10 Y20 Z-15 R2). */
      at?: Partial<Record<'x' | 'y' | 'z', IgmAxisExpr>>;
      /** Optional repeat count for the cycle block (e.g. RS274 G91 L2). */
      repeat?: IgmExpr;
      /** When true, retractZ is relative to initial Z and depth is relative to retractZ (RS274 G91 canned cycle). */
      incrementalZ?: boolean;
      sourceRef?: SourceRef;
    };

export interface IgmSubroutine {
  id: number | string;
  body: IgmOp[];
  sourceRef?: SourceRef;
  endSourceRef?: SourceRef;
}

/**
 * Structured Intermediate G-code Program (High-level IR).
 * Preserves subroutines, parameters/expressions, and semantic cycles across CNC dialects,
 * while evaluating deterministically into a flat `IgmDocument` for 3D rendering, cut sim, and preflight.
 */
export interface IgmProgram {
  version: 1;
  name?: string;
  units: 'mm' | 'in';
  sourceDialect?: string;
  stock?: IgmStock;
  tools?: IgmTool[];
  pendingTools?: PendingTool[];
  main: IgmOp[];
  subroutines: IgmSubroutine[];
  warnings?: string[];
  metadata?: Record<string, unknown>;
}

export interface ArcCapabilities {
  /** Supported arc planes (default: `['XY']`). */
  planes: readonly ArcPlane[];
  /** Whether 360° full circles (start === end) are supported in a single block. */
  fullCircle: boolean;
  /** Whether radius-format arcs (`G2/G3 R`, Heidenhain `CR`) are supported. */
  radiusFormat: boolean;
  /** Whether helical interpolation (Z change during XY arc) is supported. */
  helical: boolean;
  /** One incremental polar helix block may travel more than one revolution. */
  multiTurnHelix?: boolean;
  /** Absolute angular travel per native helix block, in degrees. */
  maxHelixSweepDeg?: number;
  /** Max allowed |rStart - rEnd| in mm before controller alarms (e.g. 0.01 for TNC 155). */
  endpointToleranceMm: number;
}

export interface CornerCapabilities {
  /** Native corner rounding block (e.g. Heidenhain `RND`). */
  fillet: boolean;
  /** Native chamfer block (e.g. Heidenhain `CHF`). */
  chamfer: boolean;
}

export interface RadiusCompCapabilities {
  /** Supported cutter compensation sides (empty = no controller comp). */
  modes: readonly ('left' | 'right')[];
  /** True when controller alarms if tool radius >= inner arc radius (e.g. TNC 155). */
  requireToolSmallerThanInnerArc?: boolean;
}

/**
 * Declares which structured `IgmProgram` features a target dialect/postprocessor supports natively.
 * Features not supported are automatically lowered before emission.
 */
export interface PostCapabilities {
  subroutines: boolean;
  namedSubroutines: boolean;
  params: boolean;
  /** Optional mapping when parameter index 0 is disallowed (e.g. RS274 maps Q0 -> #4900). */
  zeroParamMapsTo?: number;
  conditionals: boolean;
  mixedAbsIncPerBlock: boolean;
  polar?: boolean;
  transforms?: boolean;
  incrementalArcs?: boolean;
  cycles: readonly IgmCycleKind[];
  /** Physical/geometric arc capabilities (planes, full circles, R-format, helical, tolerance). */
  arcs?: ArcCapabilities;
  /** Native corner rounding / chamfer block support. */
  nativeCorners?: CornerCapabilities;
  /** Controller cutter radius compensation capabilities. */
  radiusComp?: RadiusCompCapabilities;
  /** Maximum simultaneously controlled axes (e.g. 3, 4, 5, 8). */
  maxAxes?: number;
  /** Supported coolant modes (`'flood'` M8, `'mist'` M7). */
  coolant?: readonly ('flood' | 'mist')[];
}

export type IgmDiagnosticCode =
  | 'INVALID_NUMBER'
  | 'CIRCLE_END_POS_INCORRECT'
  | 'ARC_MISSING_CENTER_OR_RADIUS'
  | 'UNKNOWN_SUBROUTINE'
  | 'COMP_ON_RAPID'
  | 'TOOL_RADIUS_TOO_LARGE'
  | 'UNSUPPORTED_PLANE'
  | 'UNSUPPORTED_HELICAL_ARC'
  | 'UNSUPPORTED_FEATURE_LOWERED';

export interface IgmDiagnostic {
  code: IgmDiagnosticCode;
  severity: 'error' | 'warning' | 'info';
  line?: number;
  message: string;
}

export interface ValidateIgmProgramResult {
  ok: boolean;
  diagnostics: IgmDiagnostic[];
  errors: IgmDiagnostic[];
  warnings: IgmDiagnostic[];
}

function exprHasInvalidNumber(expr: IgmExpr | undefined): boolean {
  if (!expr) return false;
  switch (expr.type) {
    case 'number':
      return !Number.isFinite(expr.value);
    case 'param':
      return false;
    case 'unary':
      return exprHasInvalidNumber(expr.operand);
    case 'binary':
      return exprHasInvalidNumber(expr.left) || exprHasInvalidNumber(expr.right);
    case 'call':
      return expr.args.some(exprHasInvalidNumber);
  }
}

function refLine(ref: SourceRef | undefined): number | undefined {
  return ref && 'line' in ref ? ref.line : undefined;
}

/**
 * Validates an `IgmProgram` against universal IR invariants and optional target `PostCapabilities`.
 * Produces structured `IgmDiagnostic` entries with source line numbers for editors and pipelines.
 */
export function validateIgmProgram(
  program: IgmProgram,
  targetCapabilities?: PostCapabilities,
): ValidateIgmProgramResult {
  const diagnostics: IgmDiagnostic[] = [];
  const push = (d: IgmDiagnostic) => diagnostics.push(d);

  const subIds = new Set<string>(program.subroutines.map((s) => String(s.id)));
  const arcTol = targetCapabilities?.arcs?.endpointToleranceMm ?? 0.01;
  const supportedPlanes = targetCapabilities?.arcs?.planes;
  const allowHelical = targetCapabilities?.arcs?.helical ?? true;
  const supportedCycles = targetCapabilities ? new Set(targetCapabilities.cycles) : null;

  // Validate tools
  for (const t of program.tools ?? []) {
    if (!Number.isFinite(t.number) || !Number.isFinite(t.diameter) || t.diameter < 0) {
      push({
        code: 'INVALID_NUMBER',
        severity: 'error',
        message: `Tool T${t.number} has invalid numeric parameters (diameter=${t.diameter}).`,
      });
    }
  }

  const validateOpList = (ops: readonly IgmOp[], trackStaticPos: boolean) => {
    let curX = 0;
    let curY = 0;
    let curZ = 0;
    let knownPos = trackStaticPos;
    let distMode: 'absolute' | 'incremental' = 'absolute';
    let plane: ArcPlane = 'XY';

    for (const op of ops) {
      const line = refLine(op.sourceRef);

      switch (op.type) {
        case 'distance_mode':
          distMode = op.mode;
          break;
        case 'plane':
          plane = op.plane;
          break;
        case 'rapid':
        case 'linear': {
          if (op.type === 'rapid' && (op.comp === 'left' || op.comp === 'right')) {
            push({
              code: 'COMP_ON_RAPID',
              severity: 'warning',
              line,
              message: `Cutter radius compensation (${op.comp}) should not be active on a rapid move.`,
            });
          }
          if (exprHasInvalidNumber(op.feed)) {
            push({ code: 'INVALID_NUMBER', severity: 'error', line, message: 'Invalid feed rate number.' });
          }
          for (const [ax, spec] of Object.entries(op.axes)) {
            if (!spec) continue;
            if (exprHasInvalidNumber(spec.value)) {
              push({
                code: 'INVALID_NUMBER',
                severity: 'error',
                line,
                message: `Invalid numeric value on axis ${ax.toUpperCase()}.`,
              });
              knownPos = false;
            } else if (knownPos && spec.value.type === 'number') {
              const inc = spec.incremental ?? distMode === 'incremental';
              if (ax === 'x') curX = inc ? curX + spec.value.value : spec.value.value;
              else if (ax === 'y') curY = inc ? curY + spec.value.value : spec.value.value;
              else if (ax === 'z') curZ = inc ? curZ + spec.value.value : spec.value.value;
            } else if (ax === 'x' || ax === 'y' || ax === 'z') {
              knownPos = false;
            }
          }
          break;
        }
        case 'arc': {
          const arcPlane = op.plane ?? plane;
          if (supportedPlanes && !supportedPlanes.includes(arcPlane)) {
            push({
              code: 'UNSUPPORTED_PLANE',
              severity: 'warning',
              line,
              message: `Arc plane ${arcPlane} is not supported natively by target dialect (will be linearized).`,
            });
          }
          if (op.centerMode === 'radius') {
            if (!op.radius || exprHasInvalidNumber(op.radius)) {
              push({
                code: 'ARC_MISSING_CENTER_OR_RADIUS',
                severity: 'error',
                line,
                message: 'Radius-mode arc is missing a valid radius value.',
              });
            }
          } else if (!op.center || (!op.center.x && !op.center.y && !op.center.z)) {
            push({
              code: 'ARC_MISSING_CENTER_OR_RADIUS',
              severity: 'error',
              line,
              message: 'Center-mode arc is missing center coordinates (CC / I,J,K).',
            });
          }

          let nextX = curX;
          let nextY = curY;
          let nextZ = curZ;
          let nextKnown = knownPos;
          for (const ax of ['x', 'y', 'z'] as const) {
            const spec = op.axes[ax];
            if (!spec) continue;
            if (exprHasInvalidNumber(spec.value)) {
              push({
                code: 'INVALID_NUMBER',
                severity: 'error',
                line,
                message: `Invalid numeric value on arc axis ${ax.toUpperCase()}.`,
              });
              nextKnown = false;
            } else if (nextKnown && spec.value.type === 'number') {
              const inc = spec.incremental ?? distMode === 'incremental';
              if (ax === 'x') nextX = inc ? curX + spec.value.value : spec.value.value;
              else if (ax === 'y') nextY = inc ? curY + spec.value.value : spec.value.value;
              else if (ax === 'z') nextZ = inc ? curZ + spec.value.value : spec.value.value;
            } else {
              nextKnown = false;
            }
          }

          if (!allowHelical && arcPlane === 'XY' && op.axes.z && (!nextKnown || Math.abs(nextZ - curZ) > 1e-4)) {
            push({
              code: 'UNSUPPORTED_HELICAL_ARC',
              severity: 'warning',
              line,
              message: 'Helical XY+Z arc is not supported natively by target dialect.',
            });
          }

          if (
            nextKnown &&
            op.centerMode !== 'radius' &&
            op.center &&
            (!op.center.x || op.center.x.type === 'number') &&
            (!op.center.y || op.center.y.type === 'number') &&
            arcPlane === 'XY'
          ) {
            const cx =
              op.centerMode === 'absolute'
                ? (op.center.x?.value ?? curX)
                : curX + (op.center.x?.value ?? 0);
            const cy =
              op.centerMode === 'absolute'
                ? (op.center.y?.value ?? curY)
                : curY + (op.center.y?.value ?? 0);
            const rStart = Math.hypot(curX - cx, curY - cy);
            const rEnd = Math.hypot(nextX - cx, nextY - cy);
            const diff = Math.abs(rStart - rEnd);
            if (diff > arcTol) {
              push({
                code: 'CIRCLE_END_POS_INCORRECT',
                severity: 'error',
                line,
                message: `CIRCLE END POS. INCORRECT — arc start radius (${rStart.toFixed(3)} mm) differs from end radius (${rEnd.toFixed(3)} mm) by ${diff.toFixed(3)} mm (max ${arcTol.toFixed(3)} mm).`,
              });
            }
          }

          curX = nextX;
          curY = nextY;
          curZ = nextZ;
          knownPos = nextKnown;
          break;
        }
        case 'sub_call': {
          if (!op.sectionRepeat && !subIds.has(String(op.target))) {
            push({
              code: 'UNKNOWN_SUBROUTINE',
              severity: 'error',
              line,
              message: `Subroutine "${op.target}" is called but not defined in program.`,
            });
          }
          if (targetCapabilities && !targetCapabilities.subroutines) {
            push({
              code: 'UNSUPPORTED_FEATURE_LOWERED',
              severity: 'info',
              line,
              message: `Subroutine call "${op.target}" will be unrolled (target dialect lacks subroutines).`,
            });
          }
          knownPos = false;
          break;
        }
        case 'cycle': {
          if (supportedCycles && !supportedCycles.has(op.cycle.kind)) {
            push({
              code: 'UNSUPPORTED_FEATURE_LOWERED',
              severity: 'info',
              line,
              message: `Cycle "${op.cycle.kind}" is not supported natively by target dialect (will be lowered).`,
            });
          }
          knownPos = false;
          break;
        }
        case 'polar_arc':
        case 'polar_linear': {
          if (targetCapabilities && !targetCapabilities.polar) {
            push({
              code: 'UNSUPPORTED_FEATURE_LOWERED',
              severity: 'info',
              line,
              message: `Polar move "${op.type}" will be lowered (target dialect lacks native polar moves).`,
            });
          }
          knownPos = false;
          break;
        }
        case 'transform': {
          if (targetCapabilities && !targetCapabilities.transforms) {
            push({
              code: 'UNSUPPORTED_FEATURE_LOWERED',
              severity: 'info',
              line,
              message: `Coordinate transform "${op.kind}" will be lowered (target dialect lacks native transforms).`,
            });
          }
          knownPos = false;
          break;
        }
        case 'if_goto':
          knownPos = false;
          break;
        default:
          break;
      }
    }
  };

  validateOpList(program.main, true);
  for (const sub of program.subroutines) {
    validateOpList(sub.body, false);
  }

  const errors = diagnostics.filter((d) => d.severity === 'error');
  const warnings = diagnostics.filter((d) => d.severity === 'warning');
  return {
    ok: errors.length === 0,
    diagnostics,
    errors,
    warnings,
  };
}

export const FLAT_ONLY_CAPABILITIES: PostCapabilities = {
  subroutines: false,
  namedSubroutines: false,
  params: false,
  conditionals: false,
  mixedAbsIncPerBlock: false,
  cycles: [],
};

export function numExpr(value: number): IgmExpr {
  return { type: 'number', value };
}

export function createEmptyProgram(
  units: 'mm' | 'in' = 'mm',
  metadata?: Record<string, unknown>,
): IgmProgram {
  return {
    version: 1,
    units,
    main: [],
    subroutines: [],
    ...(metadata ? { metadata } : {}),
  };
}

/**
 * Converts an evaluated flat `IgmDocument` into a flat `IgmProgram` (no subroutines/params/cycles).
 */
export function documentToFlatProgram(doc: IgmDocument, name?: string): IgmProgram {
  const main: IgmOp[] = [];
  let activeTool: number | undefined;
  let activePlane: ArcPlane = 'XY';

  for (const layer of doc.layers) {
    if (!layer.visible) continue;
    for (const rawSeg of layer.segments) {
      if (rawSeg.type === 'point') continue;
      const expanded =
        rawSeg.type === 'bezier' || rawSeg.type === 'spline'
          ? flattenSegment(rawSeg)
          : [rawSeg];
      for (const seg of expanded) {
        if (seg.toolNumber !== undefined && seg.toolNumber !== activeTool) {
          activeTool = seg.toolNumber;
          main.push({
            type: 'tool_change',
            tool: seg.toolNumber,
            ...(seg.sourceRef ? { sourceRef: seg.sourceRef } : {}),
          });
        }

        if (seg.type === 'line') {
          const axes: Partial<Record<AxisName, IgmAxisExpr>> = {
            x: { value: numExpr(seg.end.x) },
            y: { value: numExpr(seg.end.y) },
            z: { value: numExpr(seg.end.z) },
          };
          if (seg.end.a !== undefined) axes.a = { value: numExpr(seg.end.a) };
          if (seg.end.b !== undefined) axes.b = { value: numExpr(seg.end.b) };
          if (seg.end.c !== undefined) axes.c = { value: numExpr(seg.end.c) };
          if (seg.end.u !== undefined) axes.u = { value: numExpr(seg.end.u) };
          if (seg.end.v !== undefined) axes.v = { value: numExpr(seg.end.v) };

          main.push({
            type: seg.kind === 'rapid' ? 'rapid' : 'linear',
            axes,
            ...(seg.feedRate !== undefined ? { feed: numExpr(seg.feedRate) } : {}),
            ...(seg.comp ? { comp: seg.comp } : {}),
            ...(seg.sourceRef ? { sourceRef: seg.sourceRef } : {}),
          });
        } else {
          if (seg.plane !== activePlane) {
            activePlane = seg.plane;
            main.push({
              type: 'plane',
              plane: seg.plane,
              ...(seg.sourceRef ? { sourceRef: seg.sourceRef } : {}),
            });
          }
          main.push({
            type: 'arc',
            axes: {
              x: { value: numExpr(seg.end.x) },
              y: { value: numExpr(seg.end.y) },
              z: { value: numExpr(seg.end.z) },
            },
            centerMode: 'absolute',
            center: {
              x: numExpr(seg.center.x),
              y: numExpr(seg.center.y),
              ...(seg.center.z !== undefined ? { z: numExpr(seg.center.z) } : {}),
            },
            clockwise: seg.clockwise,
            plane: seg.plane,
            ...(seg.feedRate !== undefined ? { feed: numExpr(seg.feedRate) } : {}),
            ...(seg.comp ? { comp: seg.comp } : {}),
            ...(seg.sourceRef ? { sourceRef: seg.sourceRef } : {}),
          });
        }
      }
    }
  }

  return {
    version: 1,
    ...(name ? { name } : {}),
    units: 'mm',
    ...(doc.stock ? { stock: doc.stock } : {}),
    ...(doc.pendingTools ? { pendingTools: doc.pendingTools } : {}),
    ...(doc.tools ? { tools: doc.tools } : {}),
    main,
    subroutines: [],
    ...(doc.metadata ? { metadata: { ...doc.metadata } } : {}),
  };
}

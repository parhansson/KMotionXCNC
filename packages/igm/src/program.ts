import { flattenSegment } from './curves';
import type { MCodeTiming } from './modals';
import type {
  ArcPlane,
  AxisName,
  IgmCornerFeature,
  IgmDocument,
  IgmStock,
  IgmTool,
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
      type: 'cycle';
      cycle: IgmCycleSpec;
      /** Optional positioning before executing the cycle (e.g. G81 X10 Y20 Z-15 R2). */
      at?: Partial<Record<'x' | 'y' | 'z', IgmAxisExpr>>;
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
  main: IgmOp[];
  subroutines: IgmSubroutine[];
  warnings?: string[];
  metadata?: Record<string, unknown>;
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
    ...(doc.tools ? { tools: doc.tools } : {}),
    main,
    subroutines: [],
    ...(doc.metadata ? { metadata: { ...doc.metadata } } : {}),
  };
}

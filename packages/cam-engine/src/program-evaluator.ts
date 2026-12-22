import { ncTools } from './nc-tools';
import {
  type ArcPlane,
  type ArcSegment,
  type AxisName,
  type IgmCycleSpec,
  type IgmDocument,
  type IgmExpr,
  type IgmOp,
  type IgmProgram,
  type IgmSegment,
  type IgmSubroutine,
  type LineSegment,
  type PostCapabilities,
  type RadiusCompMode,
  type SourceRef,
  type Vec8,
  cloneVec8,
  computeBounds,
  documentToFlatProgram,
  getArcPlaneAxes,
  numExpr,
} from '@kmxcnc/igm';

import { lowerHelixBlocks, nextLiteralZ } from './helix-blocks';

const MM_PER_INCH = 25.4;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const DEFAULT_MAX_ITERATIONS = 20_000;
const DEFAULT_MAX_CALL_DEPTH = 32;
const DEFAULT_TOOL_DIAMETER_MM = 6;
const CYCLE_EPS = 1e-6;

export interface EvaluateProgramOptions {
  /** Layer ID for generated segments (default: 'program'). */
  layerId?: string;
  /** Guard against infinite loops (default: 20_000). */
  maxIterations?: number;
  /** Guard against infinite subroutine recursion (default: 32). */
  maxCallDepth?: number;
  /** Optional initial parameter values. */
  initialParams?: Record<string | number, number>;
  /** Assumed tool diameter in mm when pocket cycles omit `toolDiameter` / `stepOver` (default: 6). */
  toolDiameter?: number;
}

export interface EvaluateProgramResult {
  document: IgmDocument;
  warnings: string[];
}

export interface LowerProgramResult {
  program: IgmProgram;
  warnings: string[];
  /** True if any construct had to be lowered (partially or fully). */
  lowered: boolean;
  /** True if the entire program had to be flattened via evaluation. */
  fullyFlattened: boolean;
}

/**
 * Evaluates an `IgmExpr` against a parameter map (trig functions use degrees, matching RS274 & Heidenhain).
 */
export function evalIgmExpr(
  expr: IgmExpr,
  params: Record<string, number>,
): number {
  switch (expr.type) {
    case 'number':
      return expr.value;
    case 'param':
      return params[String(expr.id)] ?? 0;
    case 'unary': {
      const v = evalIgmExpr(expr.operand, params);
      return expr.op === '-' ? -v : v;
    }
    case 'binary': {
      const l = evalIgmExpr(expr.left, params);
      const r = evalIgmExpr(expr.right, params);
      switch (expr.op) {
        case '+':
          return l + r;
        case '-':
          return l - r;
        case '*':
          return l * r;
        case '/':
          return Math.abs(r) > 1e-12 ? l / r : 0;
        case 'mod':
          return Math.abs(r) > 1e-12 ? l % r : 0;
        case 'pow':
          return Math.pow(l, r);
      }
    }
    case 'call': {
      const args = expr.args.map((a) => evalIgmExpr(a, params));
      const a0 = args[0] ?? 0;
      const a1 = args[1] ?? 0;
      switch (expr.fn) {
        case 'sin':
          return Math.sin(a0 * DEG_TO_RAD);
        case 'cos':
          return Math.cos(a0 * DEG_TO_RAD);
        case 'tan':
          return Math.tan(a0 * DEG_TO_RAD);
        case 'asin':
          return Math.asin(Math.max(-1, Math.min(1, a0))) * RAD_TO_DEG;
        case 'acos':
          return Math.acos(Math.max(-1, Math.min(1, a0))) * RAD_TO_DEG;
        case 'atan':
          return args.length >= 2
            ? Math.atan2(a0, a1) * RAD_TO_DEG
            : Math.atan(a0) * RAD_TO_DEG;
        case 'sqrt':
          return a0 >= 0 ? Math.sqrt(a0) : 0;
        case 'abs':
          return Math.abs(a0);
        case 'round':
          return Math.round(a0);
        case 'floor':
          return Math.floor(a0);
        case 'ceil':
          return Math.ceil(a0);
        case 'hypot':
          return Math.hypot(a0, a1);
      }
    }
  }
}

function attachCallStack(ref: SourceRef | undefined, callStack: number[]): SourceRef | undefined {
  if (!ref || callStack.length === 0 || ref.line === undefined) return ref;
  return { ...ref, callStack: [...callStack] };
}

function getRefLine(ref: SourceRef | undefined): number | undefined {
  return ref?.line;
}

function solveArcCenterFromRadius(
  start: Vec8,
  end: Vec8,
  radius: number,
  clockwise: boolean,
  plane: ArcPlane,
): { x: number; y: number; z?: number } {
  const axes = getArcPlaneAxes(plane);
  const su = start[axes.u];
  const sv = start[axes.v];
  const eu = end[axes.u];
  const ev = end[axes.v];
  const du = eu - su;
  const dv = ev - sv;
  const d = Math.hypot(du, dv);
  const absR = Math.abs(radius);

  const midU = (su + eu) / 2;
  const midV = (sv + ev) / 2;

  if (d < 1e-9 || absR < 1e-9) {
    return { x: start.x, y: start.y, z: start.z };
  }

  const hSq = Math.max(0, absR * absR - (d / 2) * (d / 2));
  const h = Math.sqrt(hSq);
  // Unit perpendicular to chord (left of start->end)
  const pu = -dv / d;
  const pv = du / d;

  // Positive R selects shorter arc (<180°); negative R selects longer arc (>180°)
  const wantLeft = clockwise ? radius < 0 : radius > 0;
  const sign = wantLeft ? 1 : -1;
  const cu = midU + sign * h * pu;
  const cv = midV + sign * h * pv;

  const center = { x: start.x, y: start.y, z: start.z };
  center[axes.u] = cu;
  center[axes.v] = cv;
  return center;
}

type PocketRingMove =
  | { type: 'line'; x: number; y: number }
  | { type: 'arc'; x: number; y: number; cx: number; cy: number; clockwise: boolean };

function buildRectRingPath(
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
  cornerRadius: number,
  clockwise: boolean,
): { startX: number; startY: number; moves: PocketRingMove[] } {
  const cr = Math.min(
    Math.max(0, cornerRadius),
    (maxX - minX) / 2 - CYCLE_EPS,
    (maxY - minY) / 2 - CYCLE_EPS,
  );
  if (cr <= CYCLE_EPS) {
    const pts: Array<[number, number]> = clockwise
      ? [
          [minX, maxY],
          [maxX, maxY],
          [maxX, minY],
          [minX, minY],
        ]
      : [
          [maxX, minY],
          [maxX, maxY],
          [minX, maxY],
          [minX, minY],
        ];
    return {
      startX: minX,
      startY: minY,
      moves: pts.map(([x, y]) => ({ type: 'line', x, y })),
    };
  }

  if (clockwise) {
    return {
      startX: minX + cr,
      startY: minY,
      moves: [
        { type: 'arc', x: minX, y: minY + cr, cx: minX + cr, cy: minY + cr, clockwise: true },
        { type: 'line', x: minX, y: maxY - cr },
        { type: 'arc', x: minX + cr, y: maxY, cx: minX + cr, cy: maxY - cr, clockwise: true },
        { type: 'line', x: maxX - cr, y: maxY },
        { type: 'arc', x: maxX, y: maxY - cr, cx: maxX - cr, cy: maxY - cr, clockwise: true },
        { type: 'line', x: maxX, y: minY + cr },
        { type: 'arc', x: maxX - cr, y: minY, cx: maxX - cr, cy: minY + cr, clockwise: true },
        { type: 'line', x: minX + cr, y: minY },
      ],
    };
  }

  return {
    startX: minX + cr,
    startY: minY,
    moves: [
      { type: 'line', x: maxX - cr, y: minY },
      { type: 'arc', x: maxX, y: minY + cr, cx: maxX - cr, cy: minY + cr, clockwise: false },
      { type: 'line', x: maxX, y: maxY - cr },
      { type: 'arc', x: maxX - cr, y: maxY, cx: maxX - cr, cy: maxY - cr, clockwise: false },
      { type: 'line', x: minX + cr, y: maxY },
      { type: 'arc', x: minX, y: maxY - cr, cx: minX + cr, cy: maxY - cr, clockwise: false },
      { type: 'line', x: minX, y: minY + cr },
      { type: 'arc', x: minX + cr, y: minY, cx: minX + cr, cy: minY + cr, clockwise: false },
    ],
  };
}

/**
 * Evaluates a structured `IgmProgram` into a deterministic, flat `IgmDocument` in canonical `mm`.
 */
export function evaluateIgmProgram(
  program: IgmProgram,
  options: EvaluateProgramOptions = {},
): EvaluateProgramResult {
  const layerId = options.layerId ?? program.sourceDialect ?? 'program';
  const maxIterations = options.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  const maxCallDepth = options.maxCallDepth ?? DEFAULT_MAX_CALL_DEPTH;
  const defaultToolDiameterMm = options.toolDiameter ?? DEFAULT_TOOL_DIAMETER_MM;

  const warnings: string[] = [...(program.warnings ?? [])];
  const segments: IgmSegment[] = [];
  let currentLayerId = layerId;
  const operationOrder: Array<{ id: string; name: string }> = [];
  const seenOpIds = new Set<string>();
  const params: Record<string, number> = {};
  if (options.initialParams) {
    for (const [k, v] of Object.entries(options.initialParams)) {
      params[k] = v;
    }
  }

  const subMap = new Map<string, IgmSubroutine>();
  for (const sub of program.subroutines) {
    subMap.set(String(sub.id), sub);
  }

  let unitScale = program.units === 'in' ? MM_PER_INCH : 1;
  let plane: ArcPlane = 'XY';
  let distanceMode: 'absolute' | 'incremental' = 'absolute';
  let activeFeedMm: number | undefined;
  let activeTool: number | undefined;
  let activeComp: RadiusCompMode = 'none';
  let pos: Vec8 = { x: 0, y: 0, z: 0 };
  let poleX = 0;
  let poleY = 0;
  let polarR = 0;
  let polarAngleDeg = 0;
  const tf = {
    datumX: 0,
    datumY: 0,
    datumZ: 0,
    mirrorX: false,
    mirrorY: false,
    rotationDeg: 0,
    scaleX: 1,
    scaleY: 1,
    scaleZ: 1,
  };
  let iterations = 0;
  let warnedZeroLinearFeed = false;
  let warnedZeroArcFeed = false;
  const isRs274 = program.sourceDialect === 'rs274';

  const isRotaryAxis = (ax: AxisName): boolean => ax === 'a' || ax === 'b' || ax === 'c';

  const syncPolarFromCartesian = () => {
    polarR = Math.hypot(pos.x - poleX, pos.y - poleY);
    polarAngleDeg = Math.atan2(pos.y - poleY, pos.x - poleX) * RAD_TO_DEG;
  };

  const isMirroredOdd = (): boolean =>
    (tf.mirrorX !== tf.mirrorY) !== ((tf.scaleX < 0) !== (tf.scaleY < 0));

  const effectiveComp = (): RadiusCompMode => {
    if (activeComp === 'none' || !isMirroredOdd()) return activeComp;
    return activeComp === 'left' ? 'right' : 'left';
  };

  const isIdentityTransform = (): boolean =>
    !tf.mirrorX &&
    !tf.mirrorY &&
    tf.rotationDeg === 0 &&
    tf.datumX === 0 &&
    tf.datumY === 0 &&
    tf.datumZ === 0 &&
    tf.scaleX === 1 &&
    tf.scaleY === 1 &&
    tf.scaleZ === 1;

  const transformVec8 = (p: Vec8): Vec8 => {
    if (isIdentityTransform()) return cloneVec8(p);
    const sx = p.x * tf.scaleX;
    const sy = p.y * tf.scaleY;
    const sz = p.z * tf.scaleZ;
    const mx = tf.mirrorX ? -sx : sx;
    const my = tf.mirrorY ? -sy : sy;
    const rad = tf.rotationDeg * DEG_TO_RAD;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const rx = mx * cos - my * sin;
    const ry = mx * sin + my * cos;
    const out = cloneVec8(p);
    out.x = rx + tf.datumX;
    out.y = ry + tf.datumY;
    out.z = sz + tf.datumZ;
    return out;
  };

  const transformCenter = (c: { x: number; y: number; z?: number }): { x: number; y: number; z?: number } => {
    if (isIdentityTransform()) return { ...c };
    const sx = c.x * tf.scaleX;
    const sy = c.y * tf.scaleY;
    const mx = tf.mirrorX ? -sx : sx;
    const my = tf.mirrorY ? -sy : sy;
    const rad = tf.rotationDeg * DEG_TO_RAD;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const rx = mx * cos - my * sin;
    const ry = mx * sin + my * cos;
    return {
      x: rx + tf.datumX,
      y: ry + tf.datumY,
      ...(c.z !== undefined ? { z: c.z * tf.scaleZ + tf.datumZ } : {}),
    };
  };

  const emitLine = (
    kind: 'rapid' | 'cut',
    from: Vec8,
    to: Vec8,
    feed: number | undefined,
    ref: SourceRef | undefined,
  ) => {
    const comp = effectiveComp();
    const seg: LineSegment = {
      type: 'line',
      kind,
      start: transformVec8(from),
      end: transformVec8(to),
      ...(kind === 'cut' && feed !== undefined ? { feedRate: feed } : {}),
      ...(activeTool !== undefined ? { toolNumber: activeTool } : {}),
      ...(comp !== 'none' ? { comp } : {}),
      layer: currentLayerId,
      ...(ref ? { sourceRef: ref } : {}),
    };
    segments.push(seg);
  };

  const emitArcXY = (
    from: Vec8,
    to: Vec8,
    cx: number,
    cy: number,
    clockwise: boolean,
    feed: number | undefined,
    ref: SourceRef | undefined,
    polarHint?: ArcSegment['polarHint'],
  ) => {
    const comp = effectiveComp();
    const seg: ArcSegment = {
      type: 'arc',
      kind: 'cut',
      start: transformVec8(from),
      end: transformVec8(to),
      center: transformCenter({ x: cx, y: cy, z: from.z }),
      clockwise: isMirroredOdd() ? !clockwise : clockwise,
      plane: 'XY',
      ...(feed !== undefined ? { feedRate: feed } : {}),
      ...(activeTool !== undefined ? { toolNumber: activeTool } : {}),
      ...(comp !== 'none' ? { comp } : {}),
      ...(polarHint ? { polarHint } : {}),
      layer: currentLayerId,
      ...(ref ? { sourceRef: ref } : {}),
    };
    segments.push(seg);
  };

  const expandCycleToSegments = (
    cycle: IgmCycleSpec,
    ref: SourceRef | undefined,
    incrementalZ = false,
    initialCycleZ?: number,
  ) => {
    if (cycle.kind === 'hole_grid') {
      const startX = evalIgmExpr(cycle.startX, params) * unitScale;
      const startY = evalIgmExpr(cycle.startY, params) * unitScale;
      const spacingX = evalIgmExpr(cycle.spacingX, params) * unitScale;
      const spacingY = evalIgmExpr(cycle.spacingY, params) * unitScale;
      const countX = Math.max(1, Math.min(200, Math.round(evalIgmExpr(cycle.countX, params))));
      const countY = Math.max(1, Math.min(200, Math.round(evalIgmExpr(cycle.countY, params))));
      const angleDeg = cycle.angleDeg ? evalIgmExpr(cycle.angleDeg, params) : 0;
      const rad = angleDeg * DEG_TO_RAD;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const clearanceZ = Math.max(pos.z, evalIgmExpr(cycle.drill.retractZ, params) * unitScale);

      for (let iy = 0; iy < countY; iy++) {
        for (let ix = 0; ix < countX; ix++) {
          const dx = ix * spacingX;
          const dy = iy * spacingY;
          const hx = startX + dx * cos - dy * sin;
          const hy = startY + dx * sin + dy * cos;

          if (pos.z < clearanceZ - CYCLE_EPS) {
            const up = cloneVec8(pos);
            up.z = clearanceZ;
            emitLine('rapid', pos, up, undefined, ref);
            pos = up;
          }
          if (Math.hypot(hx - pos.x, hy - pos.y) > CYCLE_EPS) {
            const rapidXY = cloneVec8(pos);
            rapidXY.x = hx;
            rapidXY.y = hy;
            emitLine('rapid', pos, rapidXY, undefined, ref);
            pos = rapidXY;
          }
          expandCycleToSegments(cycle.drill, ref);
        }
      }
      return;
    }

    if (cycle.kind === 'slot') {
      const cx = evalIgmExpr(cycle.centerX, params) * unitScale;
      const cy = evalIgmExpr(cycle.centerY, params) * unitScale;
      const length = Math.abs(evalIgmExpr(cycle.length, params) * unitScale);
      const width = Math.abs(evalIgmExpr(cycle.width, params) * unitScale);
      const angleDeg = cycle.angleDeg ? evalIgmExpr(cycle.angleDeg, params) : 0;
      const surfaceZ = evalIgmExpr(cycle.surfaceZ, params) * unitScale;
      const totalDepth = Math.abs(evalIgmExpr(cycle.depth, params) * unitScale);
      const retractZ = evalIgmExpr(cycle.retractZ, params) * unitScale;
      const stepDown = cycle.stepDown
        ? Math.abs(evalIgmExpr(cycle.stepDown, params) * unitScale)
        : totalDepth;
      const feed = Math.abs(evalIgmExpr(cycle.feed, params) * unitScale) || activeFeedMm || 200;
      const plungeFeed = cycle.plungeFeed
        ? Math.abs(evalIgmExpr(cycle.plungeFeed, params) * unitScale) || feed
        : feed;
      const clockwise = Boolean(cycle.clockwise);

      const rad = angleDeg * DEG_TO_RAD;
      const ux = Math.cos(rad);
      const uy = Math.sin(rad);
      const vx = -uy;
      const vy = ux;
      const halfSpan = Math.max(0, (length - width) / 2);
      const c1x = cx - halfSpan * ux;
      const c1y = cy - halfSpan * uy;
      const c2x = cx + halfSpan * ux;
      const c2y = cy + halfSpan * uy;
      const pathR = width / 2 - defaultToolDiameterMm / 2;

      const startZ = pos.z;
      const zPasses =
        stepDown > CYCLE_EPS ? Math.max(1, Math.min(200, Math.ceil(totalDepth / stepDown))) : 1;

      if (Math.abs(pos.z - retractZ) > CYCLE_EPS) {
        const up = cloneVec8(pos);
        up.z = retractZ;
        emitLine('rapid', pos, up, undefined, ref);
        pos = up;
      }

      for (let pz = 1; pz <= zPasses; pz++) {
        const zLevel = surfaceZ - Math.min(totalDepth, (totalDepth * pz) / zPasses);

        if (pathR <= CYCLE_EPS) {
          // Centerline slot (width <= toolDiameter)
          if (Math.hypot(c1x - pos.x, c1y - pos.y) > CYCLE_EPS) {
            const toStart = cloneVec8(pos);
            toStart.x = c1x;
            toStart.y = c1y;
            emitLine('rapid', pos, toStart, undefined, ref);
            pos = toStart;
          }
          const plunge = cloneVec8(pos);
          plunge.z = zLevel;
          emitLine('cut', pos, plunge, plungeFeed, ref);
          pos = plunge;

          if (halfSpan > CYCLE_EPS) {
            const endPt = cloneVec8(pos);
            endPt.x = c2x;
            endPt.y = c2y;
            emitLine('cut', pos, endPt, feed, ref);
            pos = endPt;
          }
        } else {
          // Stadium / oblong slot contour
          const p1Rx = c1x - pathR * vx;
          const p1Ry = c1y - pathR * vy;
          const p2Rx = c2x - pathR * vx;
          const p2Ry = c2y - pathR * vy;
          const p2Lx = c2x + pathR * vx;
          const p2Ly = c2y + pathR * vy;
          const p1Lx = c1x + pathR * vx;
          const p1Ly = c1y + pathR * vy;

          if (Math.hypot(cx - pos.x, cy - pos.y) > CYCLE_EPS) {
            const toCenter = cloneVec8(pos);
            toCenter.x = cx;
            toCenter.y = cy;
            emitLine('rapid', pos, toCenter, undefined, ref);
            pos = toCenter;
          }
          const plunge = cloneVec8(pos);
          plunge.z = zLevel;
          emitLine('cut', pos, plunge, plungeFeed, ref);
          pos = plunge;

          const startX = clockwise ? p1Lx : p1Rx;
          const startY = clockwise ? p1Ly : p1Ry;
          const leadIn = cloneVec8(pos);
          leadIn.x = startX;
          leadIn.y = startY;
          emitLine('cut', pos, leadIn, feed, ref);
          pos = leadIn;

          if (clockwise) {
            if (halfSpan > CYCLE_EPS) {
              const pt = cloneVec8(pos);
              pt.x = p2Lx;
              pt.y = p2Ly;
              emitLine('cut', pos, pt, feed, ref);
              pos = pt;
            }
            const arc1 = cloneVec8(pos);
            arc1.x = p2Rx;
            arc1.y = p2Ry;
            emitArcXY(pos, arc1, c2x, c2y, true, feed, ref);
            pos = arc1;

            if (halfSpan > CYCLE_EPS) {
              const pt = cloneVec8(pos);
              pt.x = p1Rx;
              pt.y = p1Ry;
              emitLine('cut', pos, pt, feed, ref);
              pos = pt;
            }
            const arc2 = cloneVec8(pos);
            arc2.x = p1Lx;
            arc2.y = p1Ly;
            emitArcXY(pos, arc2, c1x, c1y, true, feed, ref);
            pos = arc2;
          } else {
            if (halfSpan > CYCLE_EPS) {
              const pt = cloneVec8(pos);
              pt.x = p2Rx;
              pt.y = p2Ry;
              emitLine('cut', pos, pt, feed, ref);
              pos = pt;
            }
            const arc1 = cloneVec8(pos);
            arc1.x = p2Lx;
            arc1.y = p2Ly;
            emitArcXY(pos, arc1, c2x, c2y, false, feed, ref);
            pos = arc1;

            if (halfSpan > CYCLE_EPS) {
              const pt = cloneVec8(pos);
              pt.x = p1Lx;
              pt.y = p1Ly;
              emitLine('cut', pos, pt, feed, ref);
              pos = pt;
            }
            const arc2 = cloneVec8(pos);
            arc2.x = p1Rx;
            arc2.y = p1Ry;
            emitArcXY(pos, arc2, c1x, c1y, false, feed, ref);
            pos = arc2;
          }
        }

        const retract = cloneVec8(pos);
        retract.z = retractZ;
        emitLine('rapid', pos, retract, undefined, ref);
        pos = retract;
      }

      const finalZRetract = Math.max(retractZ, startZ);
      if (Math.abs(pos.z - finalZRetract) > CYCLE_EPS) {
        const back = cloneVec8(pos);
        back.z = finalZRetract;
        emitLine('rapid', pos, back, undefined, ref);
        pos = back;
      }
      return;
    }

    if (cycle.kind === 'frame') {
      const cx = evalIgmExpr(cycle.centerX, params) * unitScale;
      const cy = evalIgmExpr(cycle.centerY, params) * unitScale;
      const surfaceZ = evalIgmExpr(cycle.surfaceZ, params) * unitScale;
      const totalDepth = Math.abs(evalIgmExpr(cycle.depth, params) * unitScale);
      const retractZ = evalIgmExpr(cycle.retractZ, params) * unitScale;
      const stepDown = cycle.stepDown
        ? Math.abs(evalIgmExpr(cycle.stepDown, params) * unitScale)
        : totalDepth;
      const feed = Math.abs(evalIgmExpr(cycle.feed, params) * unitScale) || activeFeedMm || 200;
      const plungeFeed = cycle.plungeFeed
        ? Math.abs(evalIgmExpr(cycle.plungeFeed, params) * unitScale) || feed
        : feed;
      const clockwise = Boolean(cycle.clockwise);

      const startZ = pos.z;
      const zPasses =
        stepDown > CYCLE_EPS ? Math.max(1, Math.min(200, Math.ceil(totalDepth / stepDown))) : 1;
      const prevComp = activeComp;
      if (cycle.comp !== undefined) activeComp = cycle.comp;

      if (Math.abs(pos.z - retractZ) > CYCLE_EPS) {
        const up = cloneVec8(pos);
        up.z = retractZ;
        emitLine('rapid', pos, up, undefined, ref);
        pos = up;
      }

      if (cycle.shape === 'circle') {
        const rad = Math.max(
          CYCLE_EPS,
          cycle.radius ? Math.abs(evalIgmExpr(cycle.radius, params) * unitScale) : 0,
        );
        for (let pz = 1; pz <= zPasses; pz++) {
          const zLevel = surfaceZ - Math.min(totalDepth, (totalDepth * pz) / zPasses);
          const startX = cx + rad;
          const startY = cy;
          if (Math.hypot(startX - pos.x, startY - pos.y) > CYCLE_EPS) {
            const toStart = cloneVec8(pos);
            toStart.x = startX;
            toStart.y = startY;
            emitLine('rapid', pos, toStart, undefined, ref);
            pos = toStart;
          }
          const plunge = cloneVec8(pos);
          plunge.z = zLevel;
          emitLine('cut', pos, plunge, plungeFeed, ref);
          pos = plunge;

          const halfPt = cloneVec8(pos);
          halfPt.x = cx - rad;
          halfPt.y = cy;
          emitArcXY(pos, halfPt, cx, cy, clockwise, feed, ref);
          pos = halfPt;

          const fullPt = cloneVec8(pos);
          fullPt.x = cx + rad;
          fullPt.y = cy;
          emitArcXY(pos, fullPt, cx, cy, clockwise, feed, ref);
          pos = fullPt;

          const retract = cloneVec8(pos);
          retract.z = retractZ;
          emitLine('rapid', pos, retract, undefined, ref);
          pos = retract;
        }
      } else {
        const lengthX = cycle.lengthX ? Math.abs(evalIgmExpr(cycle.lengthX, params) * unitScale) : 0;
        const widthY = cycle.widthY ? Math.abs(evalIgmExpr(cycle.widthY, params) * unitScale) : 0;
        const hx = Math.max(CYCLE_EPS, lengthX / 2);
        const hy = Math.max(CYCLE_EPS, widthY / 2);
        const cr = cycle.cornerRadius
          ? Math.max(0, evalIgmExpr(cycle.cornerRadius, params) * unitScale)
          : 0;
        const ring = buildRectRingPath(cx - hx, cy - hy, cx + hx, cy + hy, cr, clockwise);

        for (let pz = 1; pz <= zPasses; pz++) {
          const zLevel = surfaceZ - Math.min(totalDepth, (totalDepth * pz) / zPasses);
          if (Math.hypot(ring.startX - pos.x, ring.startY - pos.y) > CYCLE_EPS) {
            const toStart = cloneVec8(pos);
            toStart.x = ring.startX;
            toStart.y = ring.startY;
            emitLine('rapid', pos, toStart, undefined, ref);
            pos = toStart;
          }
          const plunge = cloneVec8(pos);
          plunge.z = zLevel;
          emitLine('cut', pos, plunge, plungeFeed, ref);
          pos = plunge;

          for (const mv of ring.moves) {
            const nextPt = cloneVec8(pos);
            nextPt.x = mv.x;
            nextPt.y = mv.y;
            if (mv.type === 'line') {
              emitLine('cut', pos, nextPt, feed, ref);
            } else {
              emitArcXY(pos, nextPt, mv.cx, mv.cy, mv.clockwise, feed, ref);
            }
            pos = nextPt;
          }

          const retract = cloneVec8(pos);
          retract.z = retractZ;
          emitLine('rapid', pos, retract, undefined, ref);
          pos = retract;
        }
      }

      activeComp = prevComp;

      const finalZRetract = Math.max(retractZ, startZ);
      if (Math.abs(pos.z - finalZRetract) > CYCLE_EPS) {
        const back = cloneVec8(pos);
        back.z = finalZRetract;
        emitLine('rapid', pos, back, undefined, ref);
        pos = back;
      }
      return;
    }

    if (cycle.kind === 'bolt_circle') {
      const cx = evalIgmExpr(cycle.centerX, params) * unitScale;
      const cy = evalIgmExpr(cycle.centerY, params) * unitScale;
      const radius = Math.abs(evalIgmExpr(cycle.radius, params) * unitScale);
      const startAngle = evalIgmExpr(cycle.startAngleDeg, params);
      const holeCount = Math.max(1, Math.min(500, Math.round(evalIgmExpr(cycle.holeCount, params))));
      const stepRaw = cycle.angleStepDeg ? evalIgmExpr(cycle.angleStepDeg, params) : 0;
      const angleStep = Math.abs(stepRaw) > 1e-9 ? stepRaw : 360 / holeCount;
      const clearanceZ = Math.max(pos.z, evalIgmExpr(cycle.drill.retractZ, params) * unitScale);

      for (let i = 0; i < holeCount; i++) {
        const rad = (startAngle + i * angleStep) * DEG_TO_RAD;
        const hx = cx + radius * Math.cos(rad);
        const hy = cy + radius * Math.sin(rad);

        if (pos.z < clearanceZ - CYCLE_EPS) {
          const up = cloneVec8(pos);
          up.z = clearanceZ;
          emitLine('rapid', pos, up, undefined, ref);
          pos = up;
        }
        if (Math.hypot(hx - pos.x, hy - pos.y) > CYCLE_EPS) {
          const rapidXY = cloneVec8(pos);
          rapidXY.x = hx;
          rapidXY.y = hy;
          emitLine('rapid', pos, rapidXY, undefined, ref);
          pos = rapidXY;
        }
        expandCycleToSegments(cycle.drill, ref);
      }
      return;
    }

    if (cycle.kind === 'rect_pocket') {
      const cx = evalIgmExpr(cycle.centerX, params) * unitScale;
      const cy = evalIgmExpr(cycle.centerY, params) * unitScale;
      const lengthX = Math.abs(evalIgmExpr(cycle.lengthX, params) * unitScale);
      const widthY = Math.abs(evalIgmExpr(cycle.widthY, params) * unitScale);
      const surfaceZ = evalIgmExpr(cycle.surfaceZ, params) * unitScale;
      const depthRaw = evalIgmExpr(cycle.depth, params) * unitScale;
      const totalDepth = Math.abs(depthRaw);
      const retractZ = evalIgmExpr(cycle.retractZ, params) * unitScale;
      const stepDown = cycle.stepDown
        ? Math.abs(evalIgmExpr(cycle.stepDown, params) * unitScale)
        : totalDepth;
      const feed = Math.abs(evalIgmExpr(cycle.feed, params) * unitScale) || activeFeedMm || 200;
      const plungeFeed = cycle.plungeFeed
        ? Math.abs(evalIgmExpr(cycle.plungeFeed, params) * unitScale) || feed
        : feed;
      const toolDia = cycle.toolDiameter
        ? Math.max(0, evalIgmExpr(cycle.toolDiameter, params) * unitScale)
        : defaultToolDiameterMm;
      const toolR = Math.min(toolDia / 2, Math.min(lengthX, widthY) / 4);
      const maxHx = Math.max(CYCLE_EPS, lengthX / 2 - toolR);
      const maxHy = Math.max(CYCLE_EPS, widthY / 2 - toolR);
      const explicitStepOver = cycle.stepOver
        ? Math.abs(evalIgmExpr(cycle.stepOver, params) * unitScale)
        : 0;
      const stepOver =
        explicitStepOver > CYCLE_EPS
          ? explicitStepOver
          : Math.max((toolDia > CYCLE_EPS ? toolDia : defaultToolDiameterMm) * 0.5, Math.min(maxHx, maxHy) / 20, CYCLE_EPS);
      const rawCornerRadius = cycle.cornerRadius
        ? Math.max(0, evalIgmExpr(cycle.cornerRadius, params) * unitScale)
        : 0;
      const outerCornerRadius = rawCornerRadius > CYCLE_EPS ? Math.max(0, rawCornerRadius - toolR) : 0;
      const clockwise = Boolean(cycle.clockwise);

      const startZ = pos.z;
      const zPasses =
        stepDown > CYCLE_EPS ? Math.max(1, Math.min(200, Math.ceil(totalDepth / stepDown))) : 1;
      const ringCount = Math.max(1, Math.min(200, Math.ceil(Math.max(maxHx, maxHy) / stepOver)));

      if (Math.abs(pos.z - retractZ) > CYCLE_EPS) {
        const up = cloneVec8(pos);
        up.z = retractZ;
        emitLine('rapid', pos, up, undefined, ref);
        pos = up;
      }

      for (let pz = 1; pz <= zPasses; pz++) {
        const zLevel = surfaceZ - Math.min(totalDepth, (totalDepth * pz) / zPasses);
        if (Math.hypot(cx - pos.x, cy - pos.y) > CYCLE_EPS) {
          const toCenter = cloneVec8(pos);
          toCenter.x = cx;
          toCenter.y = cy;
          emitLine('rapid', pos, toCenter, undefined, ref);
          pos = toCenter;
        }
        const plunge = cloneVec8(pos);
        plunge.z = zLevel;
        emitLine('cut', pos, plunge, plungeFeed, ref);
        pos = plunge;

        for (let r = 1; r <= ringCount; r++) {
          const frac = r / ringCount;
          const hx = maxHx * frac;
          const hy = maxHy * frac;
          const cr = r === ringCount ? outerCornerRadius : 0;
          const ring = buildRectRingPath(cx - hx, cy - hy, cx + hx, cy + hy, cr, clockwise);

          const startPt = cloneVec8(pos);
          startPt.x = ring.startX;
          startPt.y = ring.startY;
          emitLine('cut', pos, startPt, feed, ref);
          pos = startPt;

          for (const mv of ring.moves) {
            const nextPt = cloneVec8(pos);
            nextPt.x = mv.x;
            nextPt.y = mv.y;
            if (mv.type === 'line') {
              emitLine('cut', pos, nextPt, feed, ref);
            } else {
              emitArcXY(pos, nextPt, mv.cx, mv.cy, mv.clockwise, feed, ref);
            }
            pos = nextPt;
          }
        }

        const retract = cloneVec8(pos);
        retract.z = retractZ;
        emitLine('rapid', pos, retract, undefined, ref);
        pos = retract;
      }

      const finalZRetract = Math.max(retractZ, startZ);
      if (Math.abs(pos.z - finalZRetract) > CYCLE_EPS) {
        const back = cloneVec8(pos);
        back.z = finalZRetract;
        emitLine('rapid', pos, back, undefined, ref);
        pos = back;
      }
      return;
    }

    if (cycle.kind === 'circ_pocket') {
      const cx = evalIgmExpr(cycle.centerX, params) * unitScale;
      const cy = evalIgmExpr(cycle.centerY, params) * unitScale;
      const radius = Math.abs(evalIgmExpr(cycle.radius, params) * unitScale);
      const surfaceZ = evalIgmExpr(cycle.surfaceZ, params) * unitScale;
      const depthRaw = evalIgmExpr(cycle.depth, params) * unitScale;
      const totalDepth = Math.abs(depthRaw);
      const retractZ = evalIgmExpr(cycle.retractZ, params) * unitScale;
      const stepDown = cycle.stepDown
        ? Math.abs(evalIgmExpr(cycle.stepDown, params) * unitScale)
        : totalDepth;
      const feed = Math.abs(evalIgmExpr(cycle.feed, params) * unitScale) || activeFeedMm || 200;
      const plungeFeed = cycle.plungeFeed
        ? Math.abs(evalIgmExpr(cycle.plungeFeed, params) * unitScale) || feed
        : feed;
      const toolDia = cycle.toolDiameter
        ? Math.max(0, evalIgmExpr(cycle.toolDiameter, params) * unitScale)
        : defaultToolDiameterMm;
      const toolR = Math.min(toolDia / 2, radius / 2);
      const maxR = Math.max(CYCLE_EPS, radius - toolR);
      const explicitStepOver = cycle.stepOver
        ? Math.abs(evalIgmExpr(cycle.stepOver, params) * unitScale)
        : 0;
      const stepOver =
        explicitStepOver > CYCLE_EPS
          ? explicitStepOver
          : Math.max((toolDia > CYCLE_EPS ? toolDia : defaultToolDiameterMm) * 0.5, maxR / 20, CYCLE_EPS);
      const clockwise = Boolean(cycle.clockwise);

      const startZ = pos.z;
      const zPasses =
        stepDown > CYCLE_EPS ? Math.max(1, Math.min(200, Math.ceil(totalDepth / stepDown))) : 1;
      const ringCount = Math.max(1, Math.min(200, Math.ceil(maxR / stepOver)));

      if (Math.abs(pos.z - retractZ) > CYCLE_EPS) {
        const up = cloneVec8(pos);
        up.z = retractZ;
        emitLine('rapid', pos, up, undefined, ref);
        pos = up;
      }

      for (let pz = 1; pz <= zPasses; pz++) {
        const zLevel = surfaceZ - Math.min(totalDepth, (totalDepth * pz) / zPasses);
        if (Math.hypot(cx - pos.x, cy - pos.y) > CYCLE_EPS) {
          const toCenter = cloneVec8(pos);
          toCenter.x = cx;
          toCenter.y = cy;
          emitLine('rapid', pos, toCenter, undefined, ref);
          pos = toCenter;
        }
        const plunge = cloneVec8(pos);
        plunge.z = zLevel;
        emitLine('cut', pos, plunge, plungeFeed, ref);
        pos = plunge;

        for (let r = 1; r <= ringCount; r++) {
          const rad = (maxR * r) / ringCount;
          const leadOut = cloneVec8(pos);
          leadOut.x = cx + rad;
          leadOut.y = cy;
          emitLine('cut', pos, leadOut, feed, ref);
          pos = leadOut;

          const halfPt = cloneVec8(pos);
          halfPt.x = cx - rad;
          halfPt.y = cy;
          emitArcXY(pos, halfPt, cx, cy, clockwise, feed, ref);
          pos = halfPt;

          const fullPt = cloneVec8(pos);
          fullPt.x = cx + rad;
          fullPt.y = cy;
          emitArcXY(pos, fullPt, cx, cy, clockwise, feed, ref);
          pos = fullPt;
        }

        const retract = cloneVec8(pos);
        retract.z = retractZ;
        emitLine('rapid', pos, retract, undefined, ref);
        pos = retract;
      }

      const finalZRetract = Math.max(retractZ, startZ);
      if (Math.abs(pos.z - finalZRetract) > CYCLE_EPS) {
        const back = cloneVec8(pos);
        back.z = finalZRetract;
        emitLine('rapid', pos, back, undefined, ref);
        pos = back;
      }
      return;
    }

    const startZ = initialCycleZ ?? pos.z;
    const surfaceZ = evalIgmExpr(cycle.surfaceZ, params) * unitScale;
    const depthRaw = evalIgmExpr(cycle.depth, params) * unitScale;
    const retractRaw = evalIgmExpr(cycle.retractZ, params) * unitScale;
    const retractZ = incrementalZ ? startZ + retractRaw : retractRaw;
    const finalZ = incrementalZ
      ? retractZ + depthRaw
      : isRs274
        ? surfaceZ + depthRaw
        : surfaceZ + (depthRaw <= 0 ? depthRaw : -depthRaw);
    const feed = Math.abs(evalIgmExpr(cycle.feed, params) * unitScale) || activeFeedMm || 200;

    if (isRs274 && plane === 'XY' && retractZ < finalZ - 1e-6) {
      const lineTag = ref && 'line' in ref ? `Line ${ref.line}: ` : '';
      warnings.push(`${lineTag}R less than z in cycle in xy plane.`);
    }

    // Rapid to retract plane
    if (Math.abs(pos.z - retractZ) > 1e-6) {
      const next = cloneVec8(pos);
      next.z = retractZ;
      emitLine('rapid', pos, next, undefined, ref);
      pos = next;
    }

    if (cycle.kind === 'tap') {
      const bottom = cloneVec8(pos);
      bottom.z = finalZ;
      emitLine('cut', pos, bottom, feed, ref);
      pos = bottom;

      const upToR = cloneVec8(pos);
      upToR.z = retractZ;
      emitLine('cut', pos, upToR, feed, ref);
      pos = upToR;

      if (cycle.retractMode === 'initial' && startZ > retractZ + CYCLE_EPS) {
        const back = cloneVec8(pos);
        back.z = startZ;
        emitLine('rapid', pos, back, undefined, ref);
        pos = back;
      }
      return;
    }

    if (cycle.kind === 'bore') {
      const bottom = cloneVec8(pos);
      bottom.z = finalZ;
      emitLine('cut', pos, bottom, feed, ref);
      pos = bottom;

      const upToR = cloneVec8(pos);
      upToR.z = retractZ;
      if (cycle.retractFeed) {
        const retFeed = Math.abs(evalIgmExpr(cycle.retractFeed, params) * unitScale) || feed;
        emitLine('cut', pos, upToR, retFeed, ref);
      } else {
        emitLine('rapid', pos, upToR, undefined, ref);
      }
      pos = upToR;

      if (cycle.retractMode === 'initial' && startZ > retractZ + CYCLE_EPS) {
        const back = cloneVec8(pos);
        back.z = startZ;
        emitLine('rapid', pos, back, undefined, ref);
        pos = back;
      }
      return;
    }

    if (cycle.kind === 'drill') {
      const bottom = cloneVec8(pos);
      bottom.z = finalZ;
      emitLine('cut', pos, bottom, feed, ref);
      pos = bottom;

      const back = cloneVec8(pos);
      back.z = cycle.retractMode === 'r_plane' ? retractZ : Math.max(retractZ, startZ);
      emitLine('rapid', pos, back, undefined, ref);
      pos = back;
      return;
    }

    // Peck drilling (G83 / G73 / CYCL DEF 200 with Q202)
    const peck = Math.abs(evalIgmExpr(cycle.peckDepth, params) * unitScale);
    const peckStartZ = isRs274 || incrementalZ ? retractZ : surfaceZ;
    const totalPeckTravel = peckStartZ - finalZ;
    if (peck <= 1e-6 || peck >= totalPeckTravel - 1e-6) {
      const bottom = cloneVec8(pos);
      bottom.z = finalZ;
      emitLine('cut', pos, bottom, feed, ref);
      pos = bottom;
    } else {
      let currentDepthZ = peckStartZ;
      let guard = 0;
      while (currentDepthZ > finalZ + 1e-6 && guard < 1000) {
        guard += 1;
        const nextZ = Math.max(finalZ, currentDepthZ - peck);
        const target = cloneVec8(pos);
        target.z = nextZ;
        emitLine('cut', pos, target, feed, ref);
        pos = target;

        if (nextZ > finalZ + 1e-6) {
          const pull = cloneVec8(pos);
          pull.z = cycle.chipBreakOnly ? Math.min(retractZ, nextZ + 1) : retractZ;
          emitLine('rapid', pos, pull, undefined, ref);
          pos = pull;

          if (!cycle.chipBreakOnly) {
            const approach = cloneVec8(pos);
            approach.z = Math.min(retractZ, nextZ + 0.5);
            emitLine('rapid', pos, approach, undefined, ref);
            pos = approach;
          }
        }
        currentDepthZ = nextZ;
      }
    }

    const finalRetract = cloneVec8(pos);
    finalRetract.z = cycle.retractMode === 'r_plane' ? retractZ : Math.max(retractZ, startZ);
    emitLine('rapid', pos, finalRetract, undefined, ref);
    pos = finalRetract;
  };

  const execOps = (ops: IgmOp[], callStack: number[], depth: number): void => {
    if (depth > maxCallDepth) {
      warnings.push(`Max subroutine call depth (${maxCallDepth}) exceeded — stopped evaluation.`);
      return;
    }

    const labelMap = new Map<string, number>();
    for (let i = 0; i < ops.length; i++) {
      const o = ops[i]!;
      if (o.type === 'label') {
        labelMap.set(String(o.id), i);
      }
    }

    const sectionLoopRemaining = new Map<number, number>();
    let ip = 0;

    while (ip < ops.length) {
      iterations += 1;
      if (iterations > maxIterations) {
        warnings.push(
          `Max iteration limit (maxIterations=${maxIterations}) exceeded — stopped evaluation.`,
        );
        return;
      }

      const op = ops[ip]!;
      const ref = attachCallStack(op.sourceRef, callStack);
      let nextIp = ip + 1;

      switch (op.type) {
        case 'units':
          unitScale = op.unit === 'in' ? MM_PER_INCH : 1;
          break;
        case 'plane':
          plane = op.plane;
          break;
        case 'distance_mode':
          distanceMode = op.mode;
          break;
        case 'radius_comp':
          activeComp = op.mode;
          break;
        case 'tool_change':
          if (typeof op.tool === 'number') {
            activeTool = op.tool;
          }
          if (op.feed) {
            const f = evalIgmExpr(op.feed, params) * unitScale;
            if (f > 0) activeFeedMm = f;
          }
          break;
        case 'param_assign':
          params[String(op.target)] = evalIgmExpr(op.expr, params);
          break;
        case 'rapid':
        case 'linear': {
          if (op.comp !== undefined) activeComp = op.comp;
          if (op.feed) {
            const f = evalIgmExpr(op.feed, params) * unitScale;
            if (f > 0) activeFeedMm = f;
          }
          const next = cloneVec8(pos);
          for (const [axisKey, axExpr] of Object.entries(op.axes)) {
            if (!axExpr) continue;
            const ax = axisKey as AxisName;
            const rawVal = evalIgmExpr(axExpr.value, params);
            const val = isRotaryAxis(ax) ? rawVal : rawVal * unitScale;
            const isInc = axExpr.incremental ?? distanceMode === 'incremental';
            next[ax] = isInc ? (pos[ax] ?? 0) + val : val;
          }
          if (op.type === 'linear' && isRs274 && activeFeedMm === undefined && !warnedZeroLinearFeed) {
            warnedZeroLinearFeed = true;
            const lineTag = ref && 'line' in ref ? `Line ${ref.line}: ` : '';
            warnings.push(`${lineTag}Cannot do g1 with zero feed rate.`);
          }
          emitLine(op.type === 'rapid' ? 'rapid' : 'cut', pos, next, activeFeedMm, ref);
          if (op.cornerFeature && segments.length > 0) {
            const c = transformCenter({
              x: op.cornerFeature.cornerX * unitScale,
              y: op.cornerFeature.cornerY * unitScale,
            });
            const last = segments[segments.length - 1]!;
            if (last.type === 'line') {
              last.cornerFeature =
                op.cornerFeature.kind === 'fillet'
                  ? {
                      kind: 'fillet',
                      radius: op.cornerFeature.radius * unitScale,
                      cornerX: c.x,
                      cornerY: c.y,
                    }
                  : {
                      kind: 'chamfer',
                      size: op.cornerFeature.size * unitScale,
                      cornerX: c.x,
                      cornerY: c.y,
                    };
            }
          }
          pos = next;
          syncPolarFromCartesian();
          break;
        }
        case 'arc': {
          if (op.comp !== undefined) activeComp = op.comp;
          if (op.plane) plane = op.plane;
          if (op.feed) {
            const f = evalIgmExpr(op.feed, params) * unitScale;
            if (f > 0) activeFeedMm = f;
          }
          const next = cloneVec8(pos);
          for (const ax of ['x', 'y', 'z'] as const) {
            const axExpr = op.axes[ax];
            if (!axExpr) continue;
            const val = evalIgmExpr(axExpr.value, params) * unitScale;
            const isInc = axExpr.incremental ?? distanceMode === 'incremental';
            next[ax] = isInc ? pos[ax] + val : val;
          }

          if (isRs274 && activeFeedMm === undefined && !warnedZeroArcFeed) {
            warnedZeroArcFeed = true;
            const lineTag = ref && 'line' in ref ? `Line ${ref.line}: ` : '';
            warnings.push(`${lineTag}Cannot make arc with zero feed rate.`);
          }
          let center: { x: number; y: number; z?: number };
          if (op.centerMode === 'radius' && op.radius) {
            const r = evalIgmExpr(op.radius, params) * unitScale;
            if (isRs274) {
              const chord =
                plane === 'XY'
                  ? Math.hypot(next.x - pos.x, next.y - pos.y)
                  : plane === 'ZX'
                    ? Math.hypot(next.x - pos.x, next.z - pos.z)
                    : Math.hypot(next.y - pos.y, next.z - pos.z);
              const lineTag = ref && 'line' in ref ? `Line ${ref.line}: ` : '';
              if (chord < 1e-6) {
                warnings.push(`${lineTag}Current point same as end point of arc.`);
              } else if (Math.abs(r) * 2 < chord - 1e-4) {
                warnings.push(`${lineTag}Arc radius too small to reach end point.`);
              }
            }
            center = solveArcCenterFromRadius(pos, next, r, op.clockwise, plane);
          } else if (op.centerMode === 'absolute') {
            center = {
              x: op.center?.x ? evalIgmExpr(op.center.x, params) * unitScale : pos.x,
              y: op.center?.y ? evalIgmExpr(op.center.y, params) * unitScale : pos.y,
              ...(op.center?.z
                ? { z: evalIgmExpr(op.center.z, params) * unitScale }
                : { z: pos.z }),
            };
          } else {
            center = {
              x: pos.x + (op.center?.x ? evalIgmExpr(op.center.x, params) * unitScale : 0),
              y: pos.y + (op.center?.y ? evalIgmExpr(op.center.y, params) * unitScale : 0),
              z: pos.z + (op.center?.z ? evalIgmExpr(op.center.z, params) * unitScale : 0),
            };
          }

          // Validate circle endpoint tolerance (matches Heidenhain TNC 155 0.01 mm check)
          const rStart =
            plane === 'XY'
              ? Math.hypot(pos.x - center.x, pos.y - center.y)
              : plane === 'ZX'
                ? Math.hypot(pos.x - center.x, pos.z - (center.z ?? pos.z))
                : Math.hypot(pos.y - center.y, pos.z - (center.z ?? pos.z));
          const rEnd =
            plane === 'XY'
              ? Math.hypot(next.x - center.x, next.y - center.y)
              : plane === 'ZX'
                ? Math.hypot(next.x - center.x, next.z - (center.z ?? next.z))
                : Math.hypot(next.y - center.y, next.z - (center.z ?? next.z));
          const rDiff = Math.abs(rStart - rEnd);
          if (isRs274 && op.centerMode !== 'radius' && rStart < 1e-6) {
            const lineTag = ref && 'line' in ref ? `Line ${ref.line}: ` : '';
            warnings.push(`${lineTag}Zero radius arc.`);
          }
          if (rDiff > 0.01) {
            const lineTag =
              ref && 'line' in ref ? `Line ${ref.line}: ` : '';
            warnings.push(
              `${lineTag}CIRCLE END POS. INCORRECT — arc start radius (${rStart.toFixed(3)} mm) differs from end radius (${rEnd.toFixed(3)} mm) by ${rDiff.toFixed(3)} mm (max 0.010 mm).`,
            );
          }

          const transformedCorner = op.cornerFeature
            ? (() => {
                const c = transformCenter({
                  x: op.cornerFeature.cornerX * unitScale,
                  y: op.cornerFeature.cornerY * unitScale,
                });
                return op.cornerFeature.kind === 'fillet'
                  ? ({
                      kind: 'fillet',
                      radius: op.cornerFeature.radius * unitScale,
                      cornerX: c.x,
                      cornerY: c.y,
                    } as const)
                  : ({
                      kind: 'chamfer',
                      size: op.cornerFeature.size * unitScale,
                      cornerX: c.x,
                      cornerY: c.y,
                    } as const);
              })()
            : undefined;

          const comp = effectiveComp();
          const seg: ArcSegment = {
            type: 'arc',
            kind: 'cut',
            start: transformVec8(pos),
            end: transformVec8(next),
            center: transformCenter(center),
            clockwise: isMirroredOdd() ? !op.clockwise : op.clockwise,
            plane,
            ...(activeFeedMm !== undefined ? { feedRate: activeFeedMm } : {}),
            ...(activeTool !== undefined ? { toolNumber: activeTool } : {}),
            ...(comp !== 'none' ? { comp } : {}),
            ...(transformedCorner ? { cornerFeature: transformedCorner } : {}),
            layer: currentLayerId,
            ...(ref ? { sourceRef: ref } : {}),
          };
          segments.push(seg);
          pos = next;
          syncPolarFromCartesian();
          break;
        }
        case 'pole': {
          if (op.x) {
            const val = evalIgmExpr(op.x.value, params) * unitScale;
            const isInc = op.x.incremental ?? distanceMode === 'incremental';
            poleX = isInc ? pos.x + val : val;
          } else {
            poleX = pos.x;
          }
          if (op.y) {
            const val = evalIgmExpr(op.y.value, params) * unitScale;
            const isInc = op.y.incremental ?? distanceMode === 'incremental';
            poleY = isInc ? pos.y + val : val;
          } else {
            poleY = pos.y;
          }
          syncPolarFromCartesian();
          break;
        }
        case 'polar_linear': {
          if (op.comp !== undefined) activeComp = op.comp;
          if (op.feed) {
            const f = evalIgmExpr(op.feed, params) * unitScale;
            if (f > 0) activeFeedMm = f;
          }
          if (op.radius) {
            const rVal = evalIgmExpr(op.radius.value, params) * unitScale;
            const isInc = op.radius.incremental ?? false;
            polarR = isInc ? polarR + rVal : rVal;
          }
          if (op.angle) {
            const aVal = evalIgmExpr(op.angle.value, params);
            const isInc = op.angle.incremental ?? false;
            polarAngleDeg = isInc ? polarAngleDeg + aVal : aVal;
          }
          const next = cloneVec8(pos);
          next.x = poleX + polarR * Math.cos(polarAngleDeg * DEG_TO_RAD);
          next.y = poleY + polarR * Math.sin(polarAngleDeg * DEG_TO_RAD);
          if (op.z) {
            const zVal = evalIgmExpr(op.z.value, params) * unitScale;
            const isInc = op.z.incremental ?? distanceMode === 'incremental';
            next.z = isInc ? pos.z + zVal : zVal;
          }
          emitLine(op.rapid ? 'rapid' : 'cut', pos, next, activeFeedMm, ref);
          pos = next;
          break;
        }
        case 'polar_arc': {
          if (op.comp !== undefined) activeComp = op.comp;
          if (op.feed) {
            const f = evalIgmExpr(op.feed, params) * unitScale;
            if (f > 0) activeFeedMm = f;
          }
          const prev = cloneVec8(pos);
          const r = Math.hypot(prev.x - poleX, prev.y - poleY);
          const startA =
            r > 1e-9 ? Math.atan2(prev.y - poleY, prev.x - poleX) * RAD_TO_DEG : polarAngleDeg;
          const isIncA = op.angle?.incremental ?? false;
          const aVal = op.angle ? evalIgmExpr(op.angle.value, params) : isIncA ? 0 : startA;
          const endZ = op.z
            ? (op.z.incremental ?? distanceMode === 'incremental')
              ? prev.z + evalIgmExpr(op.z.value, params) * unitScale
              : evalIgmExpr(op.z.value, params) * unitScale
            : prev.z;

          if (isIncA && Math.abs(aVal) >= 360 - 1e-6) {
            const fullTurns = Math.floor(Math.abs(aVal) / 360 + 1e-6);
            const remDeg = aVal - Math.sign(aVal) * fullTurns * 360;
            const totalSweep = Math.abs(aVal);
            let curZ = prev.z;
            for (let t = 0; t < fullTurns; t++) {
              const nextZ = curZ + ((endZ - prev.z) * 360) / totalSweep;
              const fromPt = { ...prev, z: curZ };
              const toPt = { ...prev, z: nextZ };
              emitArcXY(fromPt, toPt, poleX, poleY, op.clockwise, activeFeedMm, ref, {
                mode: 'incremental',
                angleDeg: 360,
              });
              curZ = nextZ;
            }
            if (Math.abs(remDeg) > 1e-6) {
              const endA = startA + remDeg;
              const fromPt = { ...prev, z: curZ };
              const next = cloneVec8(prev);
              next.x = poleX + r * Math.cos(endA * DEG_TO_RAD);
              next.y = poleY + r * Math.sin(endA * DEG_TO_RAD);
              next.z = endZ;
              emitArcXY(fromPt, next, poleX, poleY, op.clockwise, activeFeedMm, ref);
              pos = next;
              polarR = r;
              polarAngleDeg = endA;
            } else {
              const next = cloneVec8(prev);
              next.z = endZ;
              pos = next;
              polarR = r;
              polarAngleDeg = startA + aVal;
            }
          } else {
            const endA = isIncA ? startA + aVal : aVal;
            const next = cloneVec8(prev);
            next.x = poleX + r * Math.cos(endA * DEG_TO_RAD);
            next.y = poleY + r * Math.sin(endA * DEG_TO_RAD);
            next.z = endZ;
            emitArcXY(prev, next, poleX, poleY, op.clockwise, activeFeedMm, ref, {
              mode: isIncA ? 'incremental' : 'absolute',
              angleDeg: isIncA ? Math.abs(aVal) : endA,
            });
            pos = next;
            polarR = r;
            polarAngleDeg = endA;
          }
          break;
        }
        case 'transform': {
          if (op.kind === 'datum_shift') {
            if (op.reset || (!op.x && !op.y && !op.z)) {
              tf.datumX = 0;
              tf.datumY = 0;
              tf.datumZ = 0;
            } else {
              if (op.x) tf.datumX = evalIgmExpr(op.x, params) * unitScale;
              if (op.y) tf.datumY = evalIgmExpr(op.y, params) * unitScale;
              if (op.z) tf.datumZ = evalIgmExpr(op.z, params) * unitScale;
            }
          } else if (op.kind === 'mirror') {
            tf.mirrorX = op.axes.includes('x');
            tf.mirrorY = op.axes.includes('y');
          } else if (op.kind === 'rotation') {
            const angle = evalIgmExpr(op.angleDeg, params);
            tf.rotationDeg = op.incremental ? tf.rotationDeg + angle : angle;
          } else if (op.kind === 'scale') {
            const factor = evalIgmExpr(op.factor, params);
            tf.scaleX = op.x ? evalIgmExpr(op.x, params) : factor;
            tf.scaleY = op.y ? evalIgmExpr(op.y, params) : factor;
            tf.scaleZ = op.z ? evalIgmExpr(op.z, params) : factor;
          }
          break;
        }
        case 'home': {
          if (op.axes) {
            const next = cloneVec8(pos);
            for (const [axisKey, axExpr] of Object.entries(op.axes)) {
              if (!axExpr) continue;
              const ax = axisKey as AxisName;
              const rawVal = evalIgmExpr(axExpr.value, params);
              const val = isRotaryAxis(ax) ? rawVal : rawVal * unitScale;
              const isInc = axExpr.incremental ?? distanceMode === 'incremental';
              next[ax] = isInc ? (pos[ax] ?? 0) + val : val;
            }
            emitLine('rapid', pos, next, undefined, ref);
            pos = next;
            syncPolarFromCartesian();
          }
          break;
        }
        case 'cycle': {
          const repeatCount = op.repeat
            ? Math.max(0, Math.floor(evalIgmExpr(op.repeat, params)))
            : 1;
          const initialCycleZ = pos.z;
          for (let rep = 0; rep < repeatCount; rep++) {
            if (op.at) {
              const rapidTarget = cloneVec8(pos);
              for (const ax of ['x', 'y'] as const) {
                const axExpr = op.at[ax];
                if (!axExpr) continue;
                const val = evalIgmExpr(axExpr.value, params) * unitScale;
                const isInc = axExpr.incremental ?? distanceMode === 'incremental';
                rapidTarget[ax] = isInc ? pos[ax] + val : val;
              }
              if (Math.hypot(rapidTarget.x - pos.x, rapidTarget.y - pos.y) > 1e-6) {
                emitLine('rapid', pos, rapidTarget, undefined, ref);
                pos = rapidTarget;
              }
            }
            expandCycleToSegments(op.cycle, ref, op.incrementalZ, initialCycleZ);
          }
          syncPolarFromCartesian();
          break;
        }
        case 'sub_call': {
          const targetKey = String(op.target);
          const labelIp = labelMap.get(targetKey);
          const isSectionRepeat =
            op.sectionRepeat === true ||
            (!subMap.has(targetKey) && labelIp !== undefined && labelIp < ip);

          if (isSectionRepeat) {
            if (labelIp === undefined) {
              warnings.push(`Section repeat label "${op.target}" not found.`);
              break;
            }
            let rem = sectionLoopRemaining.get(ip);
            if (rem === undefined) {
              const totalExecs = op.repeat
                ? Math.max(1, Math.floor(evalIgmExpr(op.repeat, params)))
                : 1;
              rem = Math.max(0, totalExecs - 1);
            }
            if (rem > 0) {
              sectionLoopRemaining.set(ip, rem - 1);
              nextIp = labelIp + 1;
            } else {
              sectionLoopRemaining.delete(ip);
            }
            break;
          }

          const sub = subMap.get(targetKey);
          if (!sub) {
            warnings.push(`Subroutine "${op.target}" not found.`);
            break;
          }
          const repeatCount = op.repeat
            ? Math.max(0, Math.floor(evalIgmExpr(op.repeat, params)))
            : 1;
          const callLine = getRefLine(op.sourceRef);
          const nextStack = callLine !== undefined ? [...callStack, callLine] : callStack;
          for (let r = 0; r < repeatCount; r++) {
            execOps(sub.body, nextStack, depth + 1);
            if (iterations > maxIterations) return;
          }
          break;
        }
        case 'if_goto': {
          const l = evalIgmExpr(op.left, params);
          const r = evalIgmExpr(op.right, params);
          let cond = false;
          switch (op.op) {
            case '==':
              cond = Math.abs(l - r) < 1e-9;
              break;
            case '!=':
              cond = Math.abs(l - r) >= 1e-9;
              break;
            case '<':
              cond = l < r - 1e-9;
              break;
            case '<=':
              cond = l <= r + 1e-9;
              break;
            case '>':
              cond = l > r + 1e-9;
              break;
            case '>=':
              cond = l >= r - 1e-9;
              break;
          }
          if (cond) {
            const targetIp = labelMap.get(String(op.targetLabel));
            if (targetIp === undefined) {
              warnings.push(`Label "${op.targetLabel}" not found for IF/GOTO.`);
            } else {
              nextIp = targetIp + 1;
            }
          }
          break;
        }
        case 'operation_marker':
          currentLayerId = op.operationId || layerId;
          if (!seenOpIds.has(currentLayerId)) {
            seenOpIds.add(currentLayerId);
            operationOrder.push({ id: currentLayerId, name: op.name || currentLayerId });
          }
          break;
        case 'label':
        case 'spindle':
        case 'm_code':
        case 'comment':
        case 'dwell':
        case 'work_offset':
        case 'tool_length_comp':
        case 'coolant':
          break;
      }

      ip = nextIp;
    }
  };

  execOps(program.main, [], 0);

  const layers =
    operationOrder.length > 0
      ? (() => {
          const buckets = new Map<string, IgmSegment[]>();
          for (const seg of segments) {
            const key = seg.layer || layerId;
            const list = buckets.get(key) ?? [];
            list.push(seg);
            buckets.set(key, list);
          }
          const out: Array<{ id: string; name: string; visible: boolean; segments: IgmSegment[] }> = [];
          const preSegs = buckets.get(layerId);
          if (preSegs && preSegs.length > 0 && !seenOpIds.has(layerId)) {
            out.push({ id: layerId, name: program.name || layerId, visible: true, segments: preSegs });
          }
          for (const entry of operationOrder) {
            out.push({
              id: entry.id,
              name: entry.name,
              visible: true,
              segments: buckets.get(entry.id) ?? [],
            });
          }
          return out;
        })()
      : [
          {
            id: layerId,
            name: program.name || layerId,
            visible: true,
            segments,
          },
        ];

  const doc: IgmDocument = {
    version: 1,
    units: 'mm',
    executable: true,
    layers,
    bounds: computeBounds(layers),
    ...(program.stock ? { stock: program.stock } : {}),
    ...(program.tools ? { tools: program.tools } : {}),
    metadata: {
      ...(program.metadata ?? {}),
      ...(program.name ? { programName: program.name } : {}),
      ...(program.sourceDialect ? { sourceDialect: program.sourceDialect } : {}),
    },
  };
  const { pendingTools } = ncTools(doc, program);
  if (pendingTools.length) doc.pendingTools = pendingTools;

  return { document: doc, warnings };
}

function opHasMixedAbsInc(op: IgmOp): boolean {
  if (op.type !== 'rapid' && op.type !== 'linear') return false;
  const entries = Object.values(op.axes).filter(Boolean);
  if (entries.length < 2) return false;
  const hasInc = entries.some((a) => a?.incremental === true);
  const hasAbs = entries.some((a) => a?.incremental === false);
  return hasInc && hasAbs;
}

function exprUsesParam(expr: IgmExpr | undefined): boolean {
  if (!expr) return false;
  switch (expr.type) {
    case 'number':
      return false;
    case 'param':
      return true;
    case 'unary':
      return exprUsesParam(expr.operand);
    case 'binary':
      return exprUsesParam(expr.left) || exprUsesParam(expr.right);
    case 'call':
      return expr.args.some(exprUsesParam);
  }
}

function cycleUsesParam(cycle: IgmCycleSpec): boolean {
  switch (cycle.kind) {
    case 'drill':
      return (
        exprUsesParam(cycle.surfaceZ) ||
        exprUsesParam(cycle.depth) ||
        exprUsesParam(cycle.retractZ) ||
        exprUsesParam(cycle.feed) ||
        exprUsesParam(cycle.dwellSec)
      );
    case 'peck_drill':
      return (
        exprUsesParam(cycle.surfaceZ) ||
        exprUsesParam(cycle.depth) ||
        exprUsesParam(cycle.retractZ) ||
        exprUsesParam(cycle.peckDepth) ||
        exprUsesParam(cycle.feed)
      );
    case 'tap':
      return (
        exprUsesParam(cycle.surfaceZ) ||
        exprUsesParam(cycle.depth) ||
        exprUsesParam(cycle.retractZ) ||
        exprUsesParam(cycle.feed) ||
        exprUsesParam(cycle.pitch)
      );
    case 'bore':
      return (
        exprUsesParam(cycle.surfaceZ) ||
        exprUsesParam(cycle.depth) ||
        exprUsesParam(cycle.retractZ) ||
        exprUsesParam(cycle.feed) ||
        exprUsesParam(cycle.dwellSec) ||
        exprUsesParam(cycle.retractFeed)
      );
    case 'slot':
      return (
        exprUsesParam(cycle.centerX) ||
        exprUsesParam(cycle.centerY) ||
        exprUsesParam(cycle.length) ||
        exprUsesParam(cycle.width) ||
        exprUsesParam(cycle.angleDeg) ||
        exprUsesParam(cycle.surfaceZ) ||
        exprUsesParam(cycle.depth) ||
        exprUsesParam(cycle.retractZ) ||
        exprUsesParam(cycle.stepDown) ||
        exprUsesParam(cycle.feed) ||
        exprUsesParam(cycle.plungeFeed)
      );
    case 'hole_grid':
      return (
        exprUsesParam(cycle.startX) ||
        exprUsesParam(cycle.startY) ||
        exprUsesParam(cycle.spacingX) ||
        exprUsesParam(cycle.spacingY) ||
        exprUsesParam(cycle.countX) ||
        exprUsesParam(cycle.countY) ||
        exprUsesParam(cycle.angleDeg) ||
        cycleUsesParam(cycle.drill)
      );
    case 'frame':
      return (
        exprUsesParam(cycle.centerX) ||
        exprUsesParam(cycle.centerY) ||
        exprUsesParam(cycle.lengthX) ||
        exprUsesParam(cycle.widthY) ||
        exprUsesParam(cycle.radius) ||
        exprUsesParam(cycle.cornerRadius) ||
        exprUsesParam(cycle.surfaceZ) ||
        exprUsesParam(cycle.depth) ||
        exprUsesParam(cycle.retractZ) ||
        exprUsesParam(cycle.stepDown) ||
        exprUsesParam(cycle.feed) ||
        exprUsesParam(cycle.plungeFeed)
      );
    case 'bolt_circle':
      return (
        exprUsesParam(cycle.centerX) ||
        exprUsesParam(cycle.centerY) ||
        exprUsesParam(cycle.radius) ||
        exprUsesParam(cycle.startAngleDeg) ||
        exprUsesParam(cycle.holeCount) ||
        exprUsesParam(cycle.angleStepDeg) ||
        cycleUsesParam(cycle.drill)
      );
    case 'rect_pocket':
      return (
        exprUsesParam(cycle.centerX) ||
        exprUsesParam(cycle.centerY) ||
        exprUsesParam(cycle.lengthX) ||
        exprUsesParam(cycle.widthY) ||
        exprUsesParam(cycle.surfaceZ) ||
        exprUsesParam(cycle.depth) ||
        exprUsesParam(cycle.retractZ) ||
        exprUsesParam(cycle.stepDown) ||
        exprUsesParam(cycle.stepOver) ||
        exprUsesParam(cycle.cornerRadius) ||
        exprUsesParam(cycle.feed) ||
        exprUsesParam(cycle.plungeFeed) ||
        exprUsesParam(cycle.toolDiameter) ||
        exprUsesParam(cycle.finishAllowance)
      );
    case 'circ_pocket':
      return (
        exprUsesParam(cycle.centerX) ||
        exprUsesParam(cycle.centerY) ||
        exprUsesParam(cycle.radius) ||
        exprUsesParam(cycle.surfaceZ) ||
        exprUsesParam(cycle.depth) ||
        exprUsesParam(cycle.retractZ) ||
        exprUsesParam(cycle.stepDown) ||
        exprUsesParam(cycle.stepOver) ||
        exprUsesParam(cycle.feed) ||
        exprUsesParam(cycle.plungeFeed) ||
        exprUsesParam(cycle.toolDiameter) ||
        exprUsesParam(cycle.finishAllowance)
      );
  }
}

function opUsesParam(op: IgmOp): boolean {
  switch (op.type) {
    case 'param_assign':
      return true;
    case 'rapid':
    case 'linear':
      return (
        exprUsesParam(op.feed) ||
        Object.values(op.axes).some((a) => exprUsesParam(a?.value))
      );
    case 'arc':
      return (
        exprUsesParam(op.feed) ||
        exprUsesParam(op.radius) ||
        Object.values(op.axes).some((a) => exprUsesParam(a?.value)) ||
        (op.center ? Object.values(op.center).some(exprUsesParam) : false)
      );
    case 'pole':
      return exprUsesParam(op.x?.value) || exprUsesParam(op.y?.value);
    case 'polar_linear':
      return (
        exprUsesParam(op.radius?.value) ||
        exprUsesParam(op.angle?.value) ||
        exprUsesParam(op.z?.value) ||
        exprUsesParam(op.feed)
      );
    case 'polar_arc':
      return (
        exprUsesParam(op.angle?.value) ||
        exprUsesParam(op.z?.value) ||
        exprUsesParam(op.feed)
      );
    case 'transform':
      if (op.kind === 'datum_shift') {
        return exprUsesParam(op.x) || exprUsesParam(op.y) || exprUsesParam(op.z);
      }
      if (op.kind === 'rotation') {
        return exprUsesParam(op.angleDeg);
      }
      if (op.kind === 'scale') {
        return (
          exprUsesParam(op.factor) ||
          exprUsesParam(op.x) ||
          exprUsesParam(op.y) ||
          exprUsesParam(op.z)
        );
      }
      return false;
    case 'dwell':
      return exprUsesParam(op.seconds);
    case 'home':
      return op.axes ? Object.values(op.axes).some((a) => exprUsesParam(a?.value)) : false;
    case 'if_goto':
      return exprUsesParam(op.left) || exprUsesParam(op.right);
    case 'sub_call':
      return exprUsesParam(op.repeat);
    case 'cycle':
      return (
        cycleUsesParam(op.cycle) ||
        (op.at ? Object.values(op.at).some((a) => exprUsesParam(a?.value)) : false)
      );
    default:
      return false;
  }
}

function lowerCycleOpToMoves(
  op: Extract<IgmOp, { type: 'cycle' }>,
  caps: PostCapabilities,
  units: 'mm' | 'in',
  options?: EvaluateProgramOptions,
): IgmOp[] {
  const out: IgmOp[] = [];
  const c = op.cycle;
  const refPart = op.sourceRef ? { sourceRef: op.sourceRef } : {};
  const unitScale = units === 'in' ? MM_PER_INCH : 1;
  const defaultToolDiaProg = (options?.toolDiameter ?? DEFAULT_TOOL_DIAMETER_MM) / unitScale;

  if (c.kind === 'hole_grid') {
    const startX = evalIgmExpr(c.startX, {});
    const startY = evalIgmExpr(c.startY, {});
    const spacingX = evalIgmExpr(c.spacingX, {});
    const spacingY = evalIgmExpr(c.spacingY, {});
    const countX = Math.max(1, Math.min(200, Math.round(evalIgmExpr(c.countX, {}))));
    const countY = Math.max(1, Math.min(200, Math.round(evalIgmExpr(c.countY, {}))));
    const angleDeg = c.angleDeg ? evalIgmExpr(c.angleDeg, {}) : 0;
    const rad = angleDeg * DEG_TO_RAD;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const drillSupported = caps.cycles.includes(c.drill.kind);

    for (let iy = 0; iy < countY; iy++) {
      for (let ix = 0; ix < countX; ix++) {
        const dx = ix * spacingX;
        const dy = iy * spacingY;
        const hx = startX + dx * cos - dy * sin;
        const hy = startY + dx * sin + dy * cos;
        const holeOp: Extract<IgmOp, { type: 'cycle' }> = {
          type: 'cycle',
          cycle: c.drill,
          at: {
            x: { value: numExpr(hx), incremental: false },
            y: { value: numExpr(hy), incremental: false },
          },
          ...refPart,
        };
        if (drillSupported) {
          out.push(holeOp);
        } else {
          out.push(...lowerCycleOpToMoves(holeOp, caps, units, options));
        }
      }
    }
    return out;
  }

  if (c.kind === 'slot') {
    const cx = evalIgmExpr(c.centerX, {});
    const cy = evalIgmExpr(c.centerY, {});
    const length = Math.abs(evalIgmExpr(c.length, {}));
    const width = Math.abs(evalIgmExpr(c.width, {}));
    const angleDeg = c.angleDeg ? evalIgmExpr(c.angleDeg, {}) : 0;
    const surfaceZ = evalIgmExpr(c.surfaceZ, {});
    const totalDepth = Math.abs(evalIgmExpr(c.depth, {}));
    const retractZ = evalIgmExpr(c.retractZ, {});
    const stepDown = c.stepDown ? Math.abs(evalIgmExpr(c.stepDown, {})) : totalDepth;
    const feed = Math.abs(evalIgmExpr(c.feed, {})) || 200;
    const plungeFeed = c.plungeFeed ? Math.abs(evalIgmExpr(c.plungeFeed, {})) || feed : feed;
    const clockwise = Boolean(c.clockwise);

    const rad = angleDeg * DEG_TO_RAD;
    const ux = Math.cos(rad);
    const uy = Math.sin(rad);
    const vx = -uy;
    const vy = ux;
    const halfSpan = Math.max(0, (length - width) / 2);
    const c1x = cx - halfSpan * ux;
    const c1y = cy - halfSpan * uy;
    const c2x = cx + halfSpan * ux;
    const c2y = cy + halfSpan * uy;
    const pathR = width / 2 - defaultToolDiaProg / 2;

    const zPasses =
      stepDown > CYCLE_EPS ? Math.max(1, Math.min(200, Math.ceil(totalDepth / stepDown))) : 1;

    out.push({
      type: 'rapid',
      axes: { z: { value: numExpr(retractZ), incremental: false } },
      ...refPart,
    });

    for (let pz = 1; pz <= zPasses; pz++) {
      const zLevel = surfaceZ - Math.min(totalDepth, (totalDepth * pz) / zPasses);

      if (pathR <= CYCLE_EPS) {
        out.push({
          type: 'rapid',
          axes: {
            x: { value: numExpr(c1x), incremental: false },
            y: { value: numExpr(c1y), incremental: false },
          },
          ...refPart,
        });
        out.push({
          type: 'linear',
          axes: { z: { value: numExpr(zLevel), incremental: false } },
          feed: numExpr(plungeFeed),
          ...refPart,
        });
        if (halfSpan > CYCLE_EPS) {
          out.push({
            type: 'linear',
            axes: {
              x: { value: numExpr(c2x), incremental: false },
              y: { value: numExpr(c2y), incremental: false },
            },
            feed: numExpr(feed),
            ...refPart,
          });
        }
      } else {
        const p1Rx = c1x - pathR * vx;
        const p1Ry = c1y - pathR * vy;
        const p2Rx = c2x - pathR * vx;
        const p2Ry = c2y - pathR * vy;
        const p2Lx = c2x + pathR * vx;
        const p2Ly = c2y + pathR * vy;
        const p1Lx = c1x + pathR * vx;
        const p1Ly = c1y + pathR * vy;

        out.push({
          type: 'rapid',
          axes: {
            x: { value: numExpr(cx), incremental: false },
            y: { value: numExpr(cy), incremental: false },
          },
          ...refPart,
        });
        out.push({
          type: 'linear',
          axes: { z: { value: numExpr(zLevel), incremental: false } },
          feed: numExpr(plungeFeed),
          ...refPart,
        });

        const startX = clockwise ? p1Lx : p1Rx;
        const startY = clockwise ? p1Ly : p1Ry;
        out.push({
          type: 'linear',
          axes: {
            x: { value: numExpr(startX), incremental: false },
            y: { value: numExpr(startY), incremental: false },
          },
          feed: numExpr(feed),
          ...refPart,
        });

        if (clockwise) {
          if (halfSpan > CYCLE_EPS) {
            out.push({
              type: 'linear',
              axes: {
                x: { value: numExpr(p2Lx), incremental: false },
                y: { value: numExpr(p2Ly), incremental: false },
              },
              feed: numExpr(feed),
              ...refPart,
            });
          }
          out.push({
            type: 'arc',
            axes: {
              x: { value: numExpr(p2Rx), incremental: false },
              y: { value: numExpr(p2Ry), incremental: false },
            },
            centerMode: 'absolute',
            center: { x: numExpr(c2x), y: numExpr(c2y) },
            clockwise: true,
            plane: 'XY',
            feed: numExpr(feed),
            ...refPart,
          });
          if (halfSpan > CYCLE_EPS) {
            out.push({
              type: 'linear',
              axes: {
                x: { value: numExpr(p1Rx), incremental: false },
                y: { value: numExpr(p1Ry), incremental: false },
              },
              feed: numExpr(feed),
              ...refPart,
            });
          }
          out.push({
            type: 'arc',
            axes: {
              x: { value: numExpr(p1Lx), incremental: false },
              y: { value: numExpr(p1Ly), incremental: false },
            },
            centerMode: 'absolute',
            center: { x: numExpr(c1x), y: numExpr(c1y) },
            clockwise: true,
            plane: 'XY',
            feed: numExpr(feed),
            ...refPart,
          });
        } else {
          if (halfSpan > CYCLE_EPS) {
            out.push({
              type: 'linear',
              axes: {
                x: { value: numExpr(p2Rx), incremental: false },
                y: { value: numExpr(p2Ry), incremental: false },
              },
              feed: numExpr(feed),
              ...refPart,
            });
          }
          out.push({
            type: 'arc',
            axes: {
              x: { value: numExpr(p2Lx), incremental: false },
              y: { value: numExpr(p2Ly), incremental: false },
            },
            centerMode: 'absolute',
            center: { x: numExpr(c2x), y: numExpr(c2y) },
            clockwise: false,
            plane: 'XY',
            feed: numExpr(feed),
            ...refPart,
          });
          if (halfSpan > CYCLE_EPS) {
            out.push({
              type: 'linear',
              axes: {
                x: { value: numExpr(p1Lx), incremental: false },
                y: { value: numExpr(p1Ly), incremental: false },
              },
              feed: numExpr(feed),
              ...refPart,
            });
          }
          out.push({
            type: 'arc',
            axes: {
              x: { value: numExpr(p1Rx), incremental: false },
              y: { value: numExpr(p1Ry), incremental: false },
            },
            centerMode: 'absolute',
            center: { x: numExpr(c1x), y: numExpr(c1y) },
            clockwise: false,
            plane: 'XY',
            feed: numExpr(feed),
            ...refPart,
          });
        }
      }

      out.push({
        type: 'rapid',
        axes: { z: { value: numExpr(retractZ), incremental: false } },
        ...refPart,
      });
    }
    return out;
  }

  if (c.kind === 'frame') {
    const cx = evalIgmExpr(c.centerX, {});
    const cy = evalIgmExpr(c.centerY, {});
    const surfaceZ = evalIgmExpr(c.surfaceZ, {});
    const totalDepth = Math.abs(evalIgmExpr(c.depth, {}));
    const retractZ = evalIgmExpr(c.retractZ, {});
    const stepDown = c.stepDown ? Math.abs(evalIgmExpr(c.stepDown, {})) : totalDepth;
    const feed = Math.abs(evalIgmExpr(c.feed, {})) || 200;
    const plungeFeed = c.plungeFeed ? Math.abs(evalIgmExpr(c.plungeFeed, {})) || feed : feed;
    const clockwise = Boolean(c.clockwise);
    const compPart = c.comp ? { comp: c.comp } : {};

    const zPasses =
      stepDown > CYCLE_EPS ? Math.max(1, Math.min(200, Math.ceil(totalDepth / stepDown))) : 1;

    out.push({
      type: 'rapid',
      axes: { z: { value: numExpr(retractZ), incremental: false } },
      ...refPart,
    });

    if (c.shape === 'circle') {
      const rad = Math.max(CYCLE_EPS, c.radius ? Math.abs(evalIgmExpr(c.radius, {})) : 0);
      for (let pz = 1; pz <= zPasses; pz++) {
        const zLevel = surfaceZ - Math.min(totalDepth, (totalDepth * pz) / zPasses);
        out.push({
          type: 'rapid',
          axes: {
            x: { value: numExpr(cx + rad), incremental: false },
            y: { value: numExpr(cy), incremental: false },
          },
          ...refPart,
        });
        out.push({
          type: 'linear',
          axes: { z: { value: numExpr(zLevel), incremental: false } },
          feed: numExpr(plungeFeed),
          ...refPart,
        });
        out.push({
          type: 'arc',
          axes: {
            x: { value: numExpr(cx - rad), incremental: false },
            y: { value: numExpr(cy), incremental: false },
          },
          centerMode: 'absolute',
          center: { x: numExpr(cx), y: numExpr(cy) },
          clockwise,
          plane: 'XY',
          feed: numExpr(feed),
          ...compPart,
          ...refPart,
        });
        out.push({
          type: 'arc',
          axes: {
            x: { value: numExpr(cx + rad), incremental: false },
            y: { value: numExpr(cy), incremental: false },
          },
          centerMode: 'absolute',
          center: { x: numExpr(cx), y: numExpr(cy) },
          clockwise,
          plane: 'XY',
          feed: numExpr(feed),
          ...compPart,
          ...refPart,
        });
        out.push({
          type: 'rapid',
          axes: { z: { value: numExpr(retractZ), incremental: false } },
          ...refPart,
        });
      }
    } else {
      const lengthX = c.lengthX ? Math.abs(evalIgmExpr(c.lengthX, {})) : 0;
      const widthY = c.widthY ? Math.abs(evalIgmExpr(c.widthY, {})) : 0;
      const hx = Math.max(CYCLE_EPS, lengthX / 2);
      const hy = Math.max(CYCLE_EPS, widthY / 2);
      const cr = c.cornerRadius ? Math.max(0, evalIgmExpr(c.cornerRadius, {})) : 0;
      const ring = buildRectRingPath(cx - hx, cy - hy, cx + hx, cy + hy, cr, clockwise);

      for (let pz = 1; pz <= zPasses; pz++) {
        const zLevel = surfaceZ - Math.min(totalDepth, (totalDepth * pz) / zPasses);
        out.push({
          type: 'rapid',
          axes: {
            x: { value: numExpr(ring.startX), incremental: false },
            y: { value: numExpr(ring.startY), incremental: false },
          },
          ...refPart,
        });
        out.push({
          type: 'linear',
          axes: { z: { value: numExpr(zLevel), incremental: false } },
          feed: numExpr(plungeFeed),
          ...refPart,
        });
        for (const mv of ring.moves) {
          if (mv.type === 'line') {
            out.push({
              type: 'linear',
              axes: {
                x: { value: numExpr(mv.x), incremental: false },
                y: { value: numExpr(mv.y), incremental: false },
              },
              feed: numExpr(feed),
              ...compPart,
              ...refPart,
            });
          } else {
            out.push({
              type: 'arc',
              axes: {
                x: { value: numExpr(mv.x), incremental: false },
                y: { value: numExpr(mv.y), incremental: false },
              },
              centerMode: 'absolute',
              center: { x: numExpr(mv.cx), y: numExpr(mv.cy) },
              clockwise: mv.clockwise,
              plane: 'XY',
              feed: numExpr(feed),
              ...compPart,
              ...refPart,
            });
          }
        }
        out.push({
          type: 'rapid',
          axes: { z: { value: numExpr(retractZ), incremental: false } },
          ...refPart,
        });
      }
    }
    return out;
  }

  if (c.kind === 'bolt_circle') {
    const cx = evalIgmExpr(c.centerX, {});
    const cy = evalIgmExpr(c.centerY, {});
    const radius = Math.abs(evalIgmExpr(c.radius, {}));
    const startAngle = evalIgmExpr(c.startAngleDeg, {});
    const holeCount = Math.max(1, Math.min(500, Math.round(evalIgmExpr(c.holeCount, {}))));
    const stepRaw = c.angleStepDeg ? evalIgmExpr(c.angleStepDeg, {}) : 0;
    const angleStep = Math.abs(stepRaw) > 1e-9 ? stepRaw : 360 / holeCount;
    const drillSupported = caps.cycles.includes(c.drill.kind);

    for (let i = 0; i < holeCount; i++) {
      const rad = (startAngle + i * angleStep) * DEG_TO_RAD;
      const hx = cx + radius * Math.cos(rad);
      const hy = cy + radius * Math.sin(rad);
      const holeOp: Extract<IgmOp, { type: 'cycle' }> = {
        type: 'cycle',
        cycle: c.drill,
        at: {
          x: { value: numExpr(hx), incremental: false },
          y: { value: numExpr(hy), incremental: false },
        },
        ...refPart,
      };
      if (drillSupported) {
        out.push(holeOp);
      } else {
        out.push(...lowerCycleOpToMoves(holeOp, caps, units, options));
      }
    }
    return out;
  }

  if (c.kind === 'rect_pocket') {
    const cx = evalIgmExpr(c.centerX, {});
    const cy = evalIgmExpr(c.centerY, {});
    const lengthX = Math.abs(evalIgmExpr(c.lengthX, {}));
    const widthY = Math.abs(evalIgmExpr(c.widthY, {}));
    const surfaceZ = evalIgmExpr(c.surfaceZ, {});
    const totalDepth = Math.abs(evalIgmExpr(c.depth, {}));
    const retractZ = evalIgmExpr(c.retractZ, {});
    const stepDown = c.stepDown ? Math.abs(evalIgmExpr(c.stepDown, {})) : totalDepth;
    const feed = Math.abs(evalIgmExpr(c.feed, {})) || 200;
    const plungeFeed = c.plungeFeed ? Math.abs(evalIgmExpr(c.plungeFeed, {})) || feed : feed;
    const toolDia = c.toolDiameter ? Math.max(0, evalIgmExpr(c.toolDiameter, {})) : defaultToolDiaProg;
    const toolR = Math.min(toolDia / 2, Math.min(lengthX, widthY) / 4);
    const maxHx = Math.max(CYCLE_EPS, lengthX / 2 - toolR);
    const maxHy = Math.max(CYCLE_EPS, widthY / 2 - toolR);
    const explicitStepOver = c.stepOver ? Math.abs(evalIgmExpr(c.stepOver, {})) : 0;
    const stepOver =
      explicitStepOver > CYCLE_EPS
        ? explicitStepOver
        : Math.max((toolDia > CYCLE_EPS ? toolDia : defaultToolDiaProg) * 0.5, Math.min(maxHx, maxHy) / 20, CYCLE_EPS);
    const rawCornerRadius = c.cornerRadius ? Math.max(0, evalIgmExpr(c.cornerRadius, {})) : 0;
    const outerCornerRadius = rawCornerRadius > CYCLE_EPS ? Math.max(0, rawCornerRadius - toolR) : 0;
    const clockwise = Boolean(c.clockwise);

    const zPasses =
      stepDown > CYCLE_EPS ? Math.max(1, Math.min(200, Math.ceil(totalDepth / stepDown))) : 1;
    const ringCount = Math.max(1, Math.min(200, Math.ceil(Math.max(maxHx, maxHy) / stepOver)));

    out.push({
      type: 'rapid',
      axes: { z: { value: numExpr(retractZ), incremental: false } },
      ...refPart,
    });

    for (let pz = 1; pz <= zPasses; pz++) {
      const zLevel = surfaceZ - Math.min(totalDepth, (totalDepth * pz) / zPasses);
      out.push({
        type: 'rapid',
        axes: {
          x: { value: numExpr(cx), incremental: false },
          y: { value: numExpr(cy), incremental: false },
        },
        ...refPart,
      });
      out.push({
        type: 'linear',
        axes: { z: { value: numExpr(zLevel), incremental: false } },
        feed: numExpr(plungeFeed),
        ...refPart,
      });

      for (let r = 1; r <= ringCount; r++) {
        const frac = r / ringCount;
        const hx = maxHx * frac;
        const hy = maxHy * frac;
        const cr = r === ringCount ? outerCornerRadius : 0;
        const ring = buildRectRingPath(cx - hx, cy - hy, cx + hx, cy + hy, cr, clockwise);

        out.push({
          type: 'linear',
          axes: {
            x: { value: numExpr(ring.startX), incremental: false },
            y: { value: numExpr(ring.startY), incremental: false },
          },
          feed: numExpr(feed),
          ...refPart,
        });

        for (const mv of ring.moves) {
          if (mv.type === 'line') {
            out.push({
              type: 'linear',
              axes: {
                x: { value: numExpr(mv.x), incremental: false },
                y: { value: numExpr(mv.y), incremental: false },
              },
              feed: numExpr(feed),
              ...refPart,
            });
          } else {
            out.push({
              type: 'arc',
              axes: {
                x: { value: numExpr(mv.x), incremental: false },
                y: { value: numExpr(mv.y), incremental: false },
              },
              centerMode: 'absolute',
              center: { x: numExpr(mv.cx), y: numExpr(mv.cy) },
              clockwise: mv.clockwise,
              plane: 'XY',
              feed: numExpr(feed),
              ...refPart,
            });
          }
        }
      }

      out.push({
        type: 'rapid',
        axes: { z: { value: numExpr(retractZ), incremental: false } },
        ...refPart,
      });
    }
    return out;
  }

  if (c.kind === 'circ_pocket') {
    const cx = evalIgmExpr(c.centerX, {});
    const cy = evalIgmExpr(c.centerY, {});
    const radius = Math.abs(evalIgmExpr(c.radius, {}));
    const surfaceZ = evalIgmExpr(c.surfaceZ, {});
    const totalDepth = Math.abs(evalIgmExpr(c.depth, {}));
    const retractZ = evalIgmExpr(c.retractZ, {});
    const stepDown = c.stepDown ? Math.abs(evalIgmExpr(c.stepDown, {})) : totalDepth;
    const feed = Math.abs(evalIgmExpr(c.feed, {})) || 200;
    const plungeFeed = c.plungeFeed ? Math.abs(evalIgmExpr(c.plungeFeed, {})) || feed : feed;
    const toolDia = c.toolDiameter ? Math.max(0, evalIgmExpr(c.toolDiameter, {})) : defaultToolDiaProg;
    const toolR = Math.min(toolDia / 2, radius / 2);
    const maxR = Math.max(CYCLE_EPS, radius - toolR);
    const explicitStepOver = c.stepOver ? Math.abs(evalIgmExpr(c.stepOver, {})) : 0;
    const stepOver =
      explicitStepOver > CYCLE_EPS
        ? explicitStepOver
        : Math.max((toolDia > CYCLE_EPS ? toolDia : defaultToolDiaProg) * 0.5, maxR / 20, CYCLE_EPS);
    const clockwise = Boolean(c.clockwise);

    const zPasses =
      stepDown > CYCLE_EPS ? Math.max(1, Math.min(200, Math.ceil(totalDepth / stepDown))) : 1;
    const ringCount = Math.max(1, Math.min(200, Math.ceil(maxR / stepOver)));

    out.push({
      type: 'rapid',
      axes: { z: { value: numExpr(retractZ), incremental: false } },
      ...refPart,
    });

    for (let pz = 1; pz <= zPasses; pz++) {
      const zLevel = surfaceZ - Math.min(totalDepth, (totalDepth * pz) / zPasses);
      out.push({
        type: 'rapid',
        axes: {
          x: { value: numExpr(cx), incremental: false },
          y: { value: numExpr(cy), incremental: false },
        },
        ...refPart,
      });
      out.push({
        type: 'linear',
        axes: { z: { value: numExpr(zLevel), incremental: false } },
        feed: numExpr(plungeFeed),
        ...refPart,
      });

      for (let r = 1; r <= ringCount; r++) {
        const rad = (maxR * r) / ringCount;
        out.push({
          type: 'linear',
          axes: {
            x: { value: numExpr(cx + rad), incremental: false },
            y: { value: numExpr(cy), incremental: false },
          },
          feed: numExpr(feed),
          ...refPart,
        });
        out.push({
          type: 'arc',
          axes: {
            x: { value: numExpr(cx - rad), incremental: false },
            y: { value: numExpr(cy), incremental: false },
          },
          centerMode: 'absolute',
          center: { x: numExpr(cx), y: numExpr(cy) },
          clockwise,
          plane: 'XY',
          feed: numExpr(feed),
          ...refPart,
        });
        out.push({
          type: 'arc',
          axes: {
            x: { value: numExpr(cx + rad), incremental: false },
            y: { value: numExpr(cy), incremental: false },
          },
          centerMode: 'absolute',
          center: { x: numExpr(cx), y: numExpr(cy) },
          clockwise,
          plane: 'XY',
          feed: numExpr(feed),
          ...refPart,
        });
      }

      out.push({
        type: 'rapid',
        axes: { z: { value: numExpr(retractZ), incremental: false } },
        ...refPart,
      });
    }
    return out;
  }

  if (op.at && (op.at.x || op.at.y)) {
    out.push({
      type: 'rapid',
      axes: {
        ...(op.at.x ? { x: op.at.x } : {}),
        ...(op.at.y ? { y: op.at.y } : {}),
      },
      ...refPart,
    });
  }
  const surface = evalIgmExpr(c.surfaceZ, {});
  const depthRaw = evalIgmExpr(c.depth, {});
  const depth = depthRaw <= 0 ? depthRaw : -depthRaw;
  const retractZ = evalIgmExpr(c.retractZ, {});
  const feed = Math.abs(evalIgmExpr(c.feed, {})) || 200;
  const finalZ = surface + depth;

  out.push({
    type: 'rapid',
    axes: { z: { value: numExpr(retractZ), incremental: false } },
    ...(op.sourceRef ? { sourceRef: op.sourceRef } : {}),
  });

  if (c.kind === 'tap') {
    out.push({
      type: 'linear',
      axes: { z: { value: numExpr(finalZ), incremental: false } },
      feed: numExpr(feed),
      ...refPart,
    });
    out.push({
      type: 'linear',
      axes: { z: { value: numExpr(retractZ), incremental: false } },
      feed: numExpr(feed),
      ...refPart,
    });
    return out;
  }

  if (c.kind === 'bore') {
    out.push({
      type: 'linear',
      axes: { z: { value: numExpr(finalZ), incremental: false } },
      feed: numExpr(feed),
      ...refPart,
    });
    if (c.dwellSec) {
      out.push({
        type: 'dwell',
        seconds: c.dwellSec,
        ...refPart,
      });
    }
    if (c.retractFeed) {
      const retFeed = Math.abs(evalIgmExpr(c.retractFeed, {})) || feed;
      out.push({
        type: 'linear',
        axes: { z: { value: numExpr(retractZ), incremental: false } },
        feed: numExpr(retFeed),
        ...refPart,
      });
    } else {
      out.push({
        type: 'rapid',
        axes: { z: { value: numExpr(retractZ), incremental: false } },
        ...refPart,
      });
    }
    return out;
  }

  if (c.kind === 'peck_drill') {
    const peck = Math.abs(evalIgmExpr(c.peckDepth, {}));
    if (peck > 1e-6 && peck < Math.abs(depth) - 1e-6) {
      let cur = surface;
      let guard = 0;
      while (cur > finalZ + 1e-6 && guard < 1000) {
        guard += 1;
        const nextZ = Math.max(finalZ, cur - peck);
        out.push({
          type: 'linear',
          axes: { z: { value: numExpr(nextZ), incremental: false } },
          feed: numExpr(feed),
          ...(op.sourceRef ? { sourceRef: op.sourceRef } : {}),
        });
        if (nextZ > finalZ + 1e-6) {
          out.push({
            type: 'rapid',
            axes: {
              z: {
                value: numExpr(c.chipBreakOnly ? Math.min(retractZ, nextZ + 1) : retractZ),
                incremental: false,
              },
            },
            ...(op.sourceRef ? { sourceRef: op.sourceRef } : {}),
          });
        }
        cur = nextZ;
      }
    } else {
      out.push({
        type: 'linear',
        axes: { z: { value: numExpr(finalZ), incremental: false } },
        feed: numExpr(feed),
        ...(op.sourceRef ? { sourceRef: op.sourceRef } : {}),
      });
    }
  } else {
    out.push({
      type: 'linear',
      axes: { z: { value: numExpr(finalZ), incremental: false } },
      feed: numExpr(feed),
      ...(op.sourceRef ? { sourceRef: op.sourceRef } : {}),
    });
  }

  out.push({
    type: 'rapid',
    axes: { z: { value: numExpr(retractZ), incremental: false } },
    ...(op.sourceRef ? { sourceRef: op.sourceRef } : {}),
  });
  return out;
}

function isStaticConstExpr(expr: IgmExpr): boolean {
  if (expr.type === 'number') return true;
  if (expr.type === 'param') return false;
  if (expr.type === 'unary') return isStaticConstExpr(expr.operand);
  if (expr.type === 'binary') return isStaticConstExpr(expr.left) && isStaticConstExpr(expr.right);
  if (expr.type === 'call') return expr.args.every(isStaticConstExpr);
  return false;
}

export function lowerStaticPolarOps(program: IgmProgram): IgmProgram {
  const hasPolarInMain = program.main.some(
    (op) => op.type === 'polar_arc' || op.type === 'polar_linear',
  );
  if (!hasPolarInMain) return program;

  const hasPolarInSubs = program.subroutines.some((sub) =>
    sub.body.some((op) => op.type === 'polar_arc' || op.type === 'polar_linear'),
  );
  if (hasPolarInSubs) return program;

  let curX = 0;
  let curY = 0;
  let knownX = true;
  let knownY = true;
  let poleX = 0;
  let poleY = 0;
  let knownPole = false;
  let distMode: 'absolute' | 'incremental' = 'absolute';
  const staticParams: Record<number, number> = {};

  const outMain: IgmOp[] = [];
  let changed = false;
  let knownZ: number | undefined;

  for (const op of program.main) {
    knownZ = nextLiteralZ(op, distMode === 'incremental', knownZ);
    switch (op.type) {
      case 'param_assign':
        if (typeof op.target === 'number') {
          if (isStaticConstExpr(op.expr)) {
            staticParams[op.target] = evalIgmExpr(op.expr, staticParams);
          } else {
            delete staticParams[op.target];
          }
        }
        outMain.push(op);
        break;
      case 'distance_mode':
        distMode = op.mode;
        outMain.push(op);
        break;
      case 'rapid':
      case 'linear':
      case 'arc': {
        const xSpec = op.axes.x;
        const ySpec = op.axes.y;
        if (xSpec) {
          if (isStaticConstExpr(xSpec.value)) {
            const v = evalIgmExpr(xSpec.value, staticParams);
            const isInc = xSpec.incremental ?? distMode === 'incremental';
            if (!isInc) {
              curX = v;
              knownX = true;
            } else if (knownX) {
              curX += v;
            }
          } else {
            knownX = false;
          }
        }
        if (ySpec) {
          if (isStaticConstExpr(ySpec.value)) {
            const v = evalIgmExpr(ySpec.value, staticParams);
            const isInc = ySpec.incremental ?? distMode === 'incremental';
            if (!isInc) {
              curY = v;
              knownY = true;
            } else if (knownY) {
              curY += v;
            }
          } else {
            knownY = false;
          }
        }
        outMain.push(op);
        break;
      }
      case 'pole': {
        const xOk = !op.x || isStaticConstExpr(op.x.value);
        const yOk = !op.y || isStaticConstExpr(op.y.value);
        const xNeedsCur = !op.x || (op.x.incremental ?? distMode === 'incremental');
        const yNeedsCur = !op.y || (op.y.incremental ?? distMode === 'incremental');
        if (xOk && yOk && (!xNeedsCur || knownX) && (!yNeedsCur || knownY)) {
          if (op.x) {
            const v = evalIgmExpr(op.x.value, staticParams);
            poleX = (op.x.incremental ?? distMode === 'incremental') ? curX + v : v;
          } else {
            poleX = curX;
          }
          if (op.y) {
            const v = evalIgmExpr(op.y.value, staticParams);
            poleY = (op.y.incremental ?? distMode === 'incremental') ? curY + v : v;
          } else {
            poleY = curY;
          }
          knownPole = true;
        } else {
          knownPole = false;
        }
        outMain.push(op);
        break;
      }
      case 'polar_arc': {
        const angleOk = !op.angle || isStaticConstExpr(op.angle.value);
        const r = Math.hypot(curX - poleX, curY - poleY);
        if (knownX && knownY && knownPole && angleOk && r > 1e-9 && distMode === 'absolute' &&
            (!op.z?.incremental || knownZ !== undefined)) {
          const startADeg = (Math.atan2(curY - poleY, curX - poleX) * 180) / Math.PI;
          const isInc = op.angle?.incremental ?? false;
          const aVal = op.angle ? evalIgmExpr(op.angle.value, staticParams) : isInc ? 0 : startADeg;
          if (!isInc || Math.abs(aVal) <= 360) {
            const endADeg = isInc ? startADeg + aVal : aVal;
            const nextX = poleX + r * Math.cos(endADeg * DEG_TO_RAD);
            const nextY = poleY + r * Math.sin(endADeg * DEG_TO_RAD);
            outMain.push({
              type: 'arc',
              axes: {
                x: { value: { type: 'number', value: nextX }, incremental: false },
                y: { value: { type: 'number', value: nextY }, incremental: false },
                ...(op.z ? { z: op.z.incremental ? { value: numExpr(knownZ!), incremental: false } : op.z } : {}),
              },
              centerMode: 'absolute',
              center: {
                x: { type: 'number', value: poleX },
                y: { type: 'number', value: poleY },
              },
              clockwise: op.clockwise,
              plane: 'XY',
              ...(op.feed ? { feed: op.feed } : {}),
              ...(op.comp !== undefined ? { comp: op.comp } : {}),
              ...(op.mCodes ? { mCodes: op.mCodes } : {}),
              ...(op.sourceRef ? { sourceRef: op.sourceRef } : {}),
            });
            curX = nextX;
            curY = nextY;
            changed = true;
            break;
          }
        }
        knownX = false;
        knownY = false;
        outMain.push(op);
        break;
      }
      case 'polar_linear': {
        const rOk = !op.radius || isStaticConstExpr(op.radius.value);
        const aOk = !op.angle || isStaticConstExpr(op.angle.value);
        if (knownX && knownY && knownPole && rOk && aOk) {
          const prevR = Math.hypot(curX - poleX, curY - poleY);
          const prevA = prevR > 1e-9 ? (Math.atan2(curY - poleY, curX - poleX) * 180) / Math.PI : 0;
          const nextR = op.radius
            ? op.radius.incremental
              ? prevR + evalIgmExpr(op.radius.value, staticParams)
              : evalIgmExpr(op.radius.value, staticParams)
            : prevR;
          const nextA = op.angle
            ? op.angle.incremental
              ? prevA + evalIgmExpr(op.angle.value, staticParams)
              : evalIgmExpr(op.angle.value, staticParams)
            : prevA;
          const nextX = poleX + nextR * Math.cos(nextA * DEG_TO_RAD);
          const nextY = poleY + nextR * Math.sin(nextA * DEG_TO_RAD);
          outMain.push({
            type: op.rapid ? 'rapid' : 'linear',
            axes: {
              x: { value: { type: 'number', value: nextX }, incremental: false },
              y: { value: { type: 'number', value: nextY }, incremental: false },
              ...(op.z ? { z: op.z } : {}),
            },
            ...(!op.rapid && op.feed ? { feed: op.feed } : {}),
            ...(op.comp !== undefined ? { comp: op.comp } : {}),
            ...(op.mCodes ? { mCodes: op.mCodes } : {}),
            ...(op.sourceRef ? { sourceRef: op.sourceRef } : {}),
          });
          curX = nextX;
          curY = nextY;
          changed = true;
          break;
        }
        knownX = false;
        knownY = false;
        outMain.push(op);
        break;
      }
      case 'sub_call':
      case 'if_goto':
      case 'transform':
      case 'cycle':
        knownX = false;
        knownY = false;
        outMain.push(op);
        break;
      default:
        outMain.push(op);
        break;
    }
  }

  if (!changed) return program;

  const stillHasPolar = outMain.some((op) => op.type === 'polar_arc' || op.type === 'polar_linear');
  const cleanedMain = stillHasPolar ? outMain : outMain.filter((op) => op.type !== 'pole');
  return { ...program, main: cleanedMain };
}

/**
 * Lowers an `IgmProgram` to match a target dialect's `PostCapabilities`.
 *
 * - Unsupported cycles with static numeric parameters are partially lowered in-place,
 *   preserving subroutines and the rest of the program structure.
 * - Constructs that require full evaluation (unsupported subroutines, parameters,
 *   conditionals, mixed abs/inc blocks) trigger deterministic full flattening.
 */
export function lowerIgmProgram(
  rawProgram: IgmProgram,
  caps: PostCapabilities,
  options?: EvaluateProgramOptions,
): LowerProgramResult {
  const blocks = lowerHelixBlocks(rawProgram, caps);
  const program = !caps.polar ? lowerStaticPolarOps(blocks) : blocks;
  const warnings: string[] = [...(program.warnings ?? [])];
  const fullFlattenReasons: string[] = [];

  const allOps: IgmOp[] = [
    ...program.main,
    ...program.subroutines.flatMap((s) => s.body),
  ];

  if (!caps.subroutines && (program.subroutines.length > 0 || allOps.some((o) => o.type === 'sub_call'))) {
    fullFlattenReasons.push('target dialect does not support subroutines');
  }
  if (
    caps.subroutines &&
    !caps.namedSubroutines &&
    program.subroutines.some((s) => typeof s.id !== 'number')
  ) {
    fullFlattenReasons.push('target dialect does not support named subroutines');
  }
  if (!caps.params && allOps.some(opUsesParam)) {
    fullFlattenReasons.push('target dialect does not support parameters/expressions');
  }
  if (!caps.conditionals && allOps.some((o) => o.type === 'if_goto')) {
    fullFlattenReasons.push('target dialect does not support conditional IF/GOTO');
  }
  if (!caps.conditionals && allOps.some((o) => o.type === 'sub_call' && o.sectionRepeat === true)) {
    fullFlattenReasons.push('target dialect does not support backward section repeat loops');
  }
  if (!caps.mixedAbsIncPerBlock && allOps.some(opHasMixedAbsInc)) {
    fullFlattenReasons.push('target dialect does not support mixed absolute/incremental axes in one block');
  }
  if (!caps.polar && allOps.some((o) => o.type === 'polar_linear' || o.type === 'polar_arc')) {
    fullFlattenReasons.push('target dialect does not support polar moves');
  }
  if (!caps.transforms && allOps.some((o) => o.type === 'transform')) {
    fullFlattenReasons.push('target dialect does not support coordinate transforms');
  }
  if (
    !caps.incrementalArcs &&
    allOps.some((o) => o.type === 'arc' && Object.values(o.axes).some((a) => a?.incremental === true))
  ) {
    fullFlattenReasons.push('target dialect does not support incremental arc endpoints');
  }

  // Check if any unsupported cycle uses dynamic parameters (cannot be statically expanded in-place)
  for (const op of allOps) {
    if (op.type === 'cycle' && !caps.cycles.includes(op.cycle.kind)) {
      if (opUsesParam(op)) {
        fullFlattenReasons.push(`unsupported parameterized cycle "${op.cycle.kind}"`);
      }
    }
  }

  if (fullFlattenReasons.length > 0) {
    warnings.push(`Lowered program to flat moves: ${fullFlattenReasons.join('; ')}`);
    const evalRes = evaluateIgmProgram(program, options);
    for (const w of evalRes.warnings) {
      if (!warnings.includes(w)) warnings.push(w);
    }
    const flat = documentToFlatProgram(evalRes.document, program.name);
    return {
      program: { ...flat, warnings },
      warnings,
      lowered: true,
      fullyFlattened: true,
    };
  }

  // Partial lowering: expand only unsupported static cycles in-place
  let didLowerCycle = false;
  const lowerOpList = (ops: IgmOp[]): IgmOp[] => {
    const res: IgmOp[] = [];
    for (const op of ops) {
      if (op.type === 'cycle' && !caps.cycles.includes(op.cycle.kind)) {
        didLowerCycle = true;
        if (
          (op.cycle.kind === 'bolt_circle' || op.cycle.kind === 'hole_grid') &&
          caps.cycles.includes(op.cycle.drill.kind)
        ) {
          warnings.push(
            `Partially lowered unsupported cycle "${op.cycle.kind}" to "${op.cycle.drill.kind}" cycles.`,
          );
        } else {
          warnings.push(`Partially lowered unsupported cycle "${op.cycle.kind}" to linear/arc moves.`);
        }
        res.push(...lowerCycleOpToMoves(op, caps, program.units, options));
      } else {
        res.push(op);
      }
    }
    return res;
  };

  if (!didLowerCycle && !allOps.some((o) => o.type === 'cycle' && !caps.cycles.includes(o.cycle.kind))) {
    return { program, warnings, lowered: program !== rawProgram, fullyFlattened: false };
  }

  const loweredProgram: IgmProgram = {
    ...program,
    main: lowerOpList(program.main),
    subroutines: program.subroutines.map((s) => ({
      ...s,
      body: lowerOpList(s.body),
    })),
    warnings,
  };

  return {
    program: loweredProgram,
    warnings,
    lowered: didLowerCycle,
    fullyFlattened: false,
  };
}

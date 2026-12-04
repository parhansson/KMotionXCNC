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

const MM_PER_INCH = 25.4;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const DEFAULT_MAX_ITERATIONS = 20_000;
const DEFAULT_MAX_CALL_DEPTH = 32;

export interface EvaluateProgramOptions {
  /** Layer ID for generated segments (default: 'program'). */
  layerId?: string;
  /** Guard against infinite loops (default: 20_000). */
  maxIterations?: number;
  /** Guard against infinite subroutine recursion (default: 32). */
  maxCallDepth?: number;
  /** Optional initial parameter values. */
  initialParams?: Record<string | number, number>;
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
  if (!ref) return undefined;
  if (callStack.length === 0) return ref;
  if (ref.kind === 'gcode' || ref.kind === 'heidenhain' || ref.kind === 'dialect') {
    return { ...ref, callStack: [...callStack] };
  }
  return ref;
}

function getRefLine(ref: SourceRef | undefined): number | undefined {
  if (!ref) return undefined;
  if (ref.kind === 'gcode' || ref.kind === 'heidenhain' || ref.kind === 'dialect') {
    return ref.line;
  }
  return undefined;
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

  const warnings: string[] = [...(program.warnings ?? [])];
  const segments: IgmSegment[] = [];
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
  let plane: ArcPlane = 'G17';
  let distanceMode: 'absolute' | 'incremental' = 'absolute';
  let activeFeedMm: number | undefined;
  let activeTool: number | undefined;
  let activeComp: RadiusCompMode = 'none';
  let pos: Vec8 = { x: 0, y: 0, z: 0 };
  let iterations = 0;

  const isRotaryAxis = (ax: AxisName): boolean => ax === 'a' || ax === 'b' || ax === 'c';

  const emitLine = (
    kind: 'rapid' | 'cut',
    from: Vec8,
    to: Vec8,
    feed: number | undefined,
    ref: SourceRef | undefined,
  ) => {
    const seg: LineSegment = {
      type: 'line',
      kind,
      start: cloneVec8(from),
      end: cloneVec8(to),
      ...(kind === 'cut' && feed !== undefined ? { feedRate: feed } : {}),
      ...(activeTool !== undefined ? { toolNumber: activeTool } : {}),
      ...(activeComp !== 'none' ? { comp: activeComp } : {}),
      layer: layerId,
      ...(ref ? { sourceRef: ref } : {}),
    };
    segments.push(seg);
  };

  const expandCycleToSegments = (
    cycle: IgmCycleSpec,
    ref: SourceRef | undefined,
  ) => {
    const surfaceZ = evalIgmExpr(cycle.surfaceZ, params) * unitScale;
    const depthRaw = evalIgmExpr(cycle.depth, params) * unitScale;
    const depth = depthRaw <= 0 ? depthRaw : -depthRaw;
    const retractZ = evalIgmExpr(cycle.retractZ, params) * unitScale;
    const feed = Math.abs(evalIgmExpr(cycle.feed, params) * unitScale) || activeFeedMm || 200;
    const finalZ = surfaceZ + depth;
    const startZ = pos.z;

    // Rapid to retract plane
    if (Math.abs(pos.z - retractZ) > 1e-6) {
      const next = cloneVec8(pos);
      next.z = retractZ;
      emitLine('rapid', pos, next, undefined, ref);
      pos = next;
    }

    if (cycle.kind === 'drill') {
      const bottom = cloneVec8(pos);
      bottom.z = finalZ;
      emitLine('cut', pos, bottom, feed, ref);
      pos = bottom;

      const back = cloneVec8(pos);
      back.z = Math.max(retractZ, startZ);
      emitLine('rapid', pos, back, undefined, ref);
      pos = back;
      return;
    }

    // Peck drilling (G83 / G73 / CYCL DEF 200 with Q202)
    const peck = Math.abs(evalIgmExpr(cycle.peckDepth, params) * unitScale);
    if (peck <= 1e-6 || peck >= Math.abs(depth) - 1e-6) {
      const bottom = cloneVec8(pos);
      bottom.z = finalZ;
      emitLine('cut', pos, bottom, feed, ref);
      pos = bottom;
    } else {
      let currentDepthZ = surfaceZ;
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
    finalRetract.z = Math.max(retractZ, startZ);
    emitLine('rapid', pos, finalRetract, undefined, ref);
    pos = finalRetract;
  };

  const execOps = (ops: IgmOp[], callStack: number[], depth: number): void => {
    if (depth > maxCallDepth) {
      warnings.push(`Max subroutine call depth (${maxCallDepth}) exceeded — stopped evaluation.`);
      return;
    }

    for (const op of ops) {
      iterations += 1;
      if (iterations > maxIterations) {
        warnings.push(`Max iteration limit (${maxIterations}) exceeded — stopped evaluation.`);
        return;
      }

      const ref = attachCallStack(op.sourceRef, callStack);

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
          emitLine(op.type === 'rapid' ? 'rapid' : 'cut', pos, next, activeFeedMm, ref);
          pos = next;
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

          let center: { x: number; y: number; z?: number };
          if (op.centerMode === 'radius' && op.radius) {
            const r = evalIgmExpr(op.radius, params) * unitScale;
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

          const seg: ArcSegment = {
            type: 'arc',
            kind: 'cut',
            start: cloneVec8(pos),
            end: cloneVec8(next),
            center,
            clockwise: op.clockwise,
            plane,
            ...(activeFeedMm !== undefined ? { feedRate: activeFeedMm } : {}),
            ...(activeTool !== undefined ? { toolNumber: activeTool } : {}),
            ...(activeComp !== 'none' ? { comp: activeComp } : {}),
            layer: layerId,
            ...(ref ? { sourceRef: ref } : {}),
          };
          segments.push(seg);
          pos = next;
          break;
        }
        case 'cycle': {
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
          expandCycleToSegments(op.cycle, ref);
          break;
        }
        case 'sub_call': {
          const sub = subMap.get(String(op.target));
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
        case 'if_goto':
        case 'label':
        case 'spindle':
        case 'm_code':
        case 'comment':
          break;
      }
    }
  };

  execOps(program.main, [], 0);

  const layers = [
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
    case 'sub_call':
      return exprUsesParam(op.repeat);
    case 'cycle':
      return (
        exprUsesParam(op.cycle.surfaceZ) ||
        exprUsesParam(op.cycle.depth) ||
        exprUsesParam(op.cycle.retractZ) ||
        exprUsesParam(op.cycle.feed) ||
        (op.cycle.kind === 'peck_drill' && exprUsesParam(op.cycle.peckDepth)) ||
        (op.at ? Object.values(op.at).some((a) => exprUsesParam(a?.value)) : false)
      );
    default:
      return false;
  }
}

function lowerCycleOpToMoves(op: Extract<IgmOp, { type: 'cycle' }>): IgmOp[] {
  const out: IgmOp[] = [];
  if (op.at && (op.at.x || op.at.y)) {
    out.push({
      type: 'rapid',
      axes: {
        ...(op.at.x ? { x: op.at.x } : {}),
        ...(op.at.y ? { y: op.at.y } : {}),
      },
      ...(op.sourceRef ? { sourceRef: op.sourceRef } : {}),
    });
  }
  const c = op.cycle;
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

/**
 * Lowers an `IgmProgram` to match a target dialect's `PostCapabilities`.
 *
 * - Unsupported cycles with static numeric parameters are partially lowered in-place,
 *   preserving subroutines and the rest of the program structure.
 * - Constructs that require full evaluation (unsupported subroutines, parameters,
 *   conditionals, mixed abs/inc blocks) trigger deterministic full flattening.
 */
export function lowerIgmProgram(
  program: IgmProgram,
  caps: PostCapabilities,
  options?: EvaluateProgramOptions,
): LowerProgramResult {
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
  if (!caps.mixedAbsIncPerBlock && allOps.some(opHasMixedAbsInc)) {
    fullFlattenReasons.push('target dialect does not support mixed absolute/incremental axes in one block');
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
        warnings.push(`Partially lowered unsupported cycle "${op.cycle.kind}" to linear moves.`);
        res.push(...lowerCycleOpToMoves(op));
      } else {
        res.push(op);
      }
    }
    return res;
  };

  if (!didLowerCycle && !allOps.some((o) => o.type === 'cycle' && !caps.cycles.includes(o.cycle.kind))) {
    return { program, warnings, lowered: false, fullyFlattened: false };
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

import {
  type ArcPlane,
  type AxisName,
  type IgmCycleSpec,
  type IgmExpr,
  IgmModalTracker,
  type IgmOp,
  type IgmProgram,
  type PostCapabilities,
  type RadiusCompMode,
  documentToFlatProgram,
  partitionMCodesByTiming,
} from '@kmxcnc/igm';

import { KMOTION_CAPABILITIES } from './flavours/kmotion';
import { GRBL_CAPABILITIES } from './flavours/grbl';

export { KMOTION_CAPABILITIES, GRBL_CAPABILITIES };
/** Backward-compatible alias for `KMOTION_CAPABILITIES`. */
export const RS274_KMOTIONX_CAPABILITIES: PostCapabilities = KMOTION_CAPABILITIES;

export interface Rs274EmitterHooks {
  /** Optional extra header lines emitted at the very start of the program (e.g. `%` or `G54`). */
  emitHeader?: () => string[] | void;
  /** Optional extra footer lines emitted at the very end of the program (e.g. `%`). */
  emitFooter?: () => string[] | void;
}

export interface EmitRs274Options {
  /** Override capabilities used for automatic lowering (defaults to `KMOTION_CAPABILITIES`). */
  capabilities?: PostCapabilities;
  /** Optional controller-specific emitter hooks. */
  hooks?: Rs274EmitterHooks;
}
import {
  PostWriter,
  type EvaluateProgramOptions,
  type PostProcessorParams,
  type PostProcessorResult,
  createFormat,
  evalIgmExpr,
  evaluateIgmProgram,
  getSourceLine,
  lowerIgmProgram,
  lowerStaticPolarOps,
} from '@kmxcnc/cam-engine';

function collectExprParams(expr: IgmExpr | undefined, used: Set<number>): void {
  if (!expr) return;
  switch (expr.type) {
    case 'number':
      return;
    case 'param': {
      const num = typeof expr.id === 'number' ? expr.id : Number(expr.id);
      if (Number.isFinite(num) && num >= 1) {
        used.add(Math.floor(num));
      }
      return;
    }
    case 'unary':
      collectExprParams(expr.operand, used);
      return;
    case 'binary':
      collectExprParams(expr.left, used);
      collectExprParams(expr.right, used);
      return;
    case 'call':
      for (const arg of expr.args) {
        collectExprParams(arg, used);
      }
      return;
  }
}

function collectCycleParams(cycle: IgmCycleSpec, used: Set<number>): void {
  switch (cycle.kind) {
    case 'drill':
      collectExprParams(cycle.surfaceZ, used);
      collectExprParams(cycle.depth, used);
      collectExprParams(cycle.retractZ, used);
      collectExprParams(cycle.feed, used);
      collectExprParams(cycle.dwellSec, used);
      return;
    case 'peck_drill':
      collectExprParams(cycle.surfaceZ, used);
      collectExprParams(cycle.depth, used);
      collectExprParams(cycle.retractZ, used);
      collectExprParams(cycle.peckDepth, used);
      collectExprParams(cycle.feed, used);
      return;
    case 'tap':
      collectExprParams(cycle.surfaceZ, used);
      collectExprParams(cycle.depth, used);
      collectExprParams(cycle.retractZ, used);
      collectExprParams(cycle.feed, used);
      collectExprParams(cycle.pitch, used);
      return;
    case 'bore':
      collectExprParams(cycle.surfaceZ, used);
      collectExprParams(cycle.depth, used);
      collectExprParams(cycle.retractZ, used);
      collectExprParams(cycle.feed, used);
      collectExprParams(cycle.dwellSec, used);
      collectExprParams(cycle.retractFeed, used);
      return;
    case 'slot':
      collectExprParams(cycle.centerX, used);
      collectExprParams(cycle.centerY, used);
      collectExprParams(cycle.length, used);
      collectExprParams(cycle.width, used);
      collectExprParams(cycle.angleDeg, used);
      collectExprParams(cycle.surfaceZ, used);
      collectExprParams(cycle.depth, used);
      collectExprParams(cycle.retractZ, used);
      collectExprParams(cycle.stepDown, used);
      collectExprParams(cycle.feed, used);
      collectExprParams(cycle.plungeFeed, used);
      return;
    case 'hole_grid':
      collectExprParams(cycle.startX, used);
      collectExprParams(cycle.startY, used);
      collectExprParams(cycle.spacingX, used);
      collectExprParams(cycle.spacingY, used);
      collectExprParams(cycle.countX, used);
      collectExprParams(cycle.countY, used);
      collectExprParams(cycle.angleDeg, used);
      collectCycleParams(cycle.drill, used);
      return;
    case 'frame':
      collectExprParams(cycle.centerX, used);
      collectExprParams(cycle.centerY, used);
      collectExprParams(cycle.lengthX, used);
      collectExprParams(cycle.widthY, used);
      collectExprParams(cycle.radius, used);
      collectExprParams(cycle.cornerRadius, used);
      collectExprParams(cycle.surfaceZ, used);
      collectExprParams(cycle.depth, used);
      collectExprParams(cycle.retractZ, used);
      collectExprParams(cycle.stepDown, used);
      collectExprParams(cycle.feed, used);
      collectExprParams(cycle.plungeFeed, used);
      return;
    case 'bolt_circle':
      collectExprParams(cycle.centerX, used);
      collectExprParams(cycle.centerY, used);
      collectExprParams(cycle.radius, used);
      collectExprParams(cycle.startAngleDeg, used);
      collectExprParams(cycle.holeCount, used);
      collectExprParams(cycle.angleStepDeg, used);
      collectCycleParams(cycle.drill, used);
      return;
    case 'rect_pocket':
      collectExprParams(cycle.centerX, used);
      collectExprParams(cycle.centerY, used);
      collectExprParams(cycle.lengthX, used);
      collectExprParams(cycle.widthY, used);
      collectExprParams(cycle.surfaceZ, used);
      collectExprParams(cycle.depth, used);
      collectExprParams(cycle.retractZ, used);
      collectExprParams(cycle.stepDown, used);
      collectExprParams(cycle.stepOver, used);
      collectExprParams(cycle.cornerRadius, used);
      collectExprParams(cycle.feed, used);
      collectExprParams(cycle.plungeFeed, used);
      collectExprParams(cycle.toolDiameter, used);
      collectExprParams(cycle.finishAllowance, used);
      return;
    case 'circ_pocket':
      collectExprParams(cycle.centerX, used);
      collectExprParams(cycle.centerY, used);
      collectExprParams(cycle.radius, used);
      collectExprParams(cycle.surfaceZ, used);
      collectExprParams(cycle.depth, used);
      collectExprParams(cycle.retractZ, used);
      collectExprParams(cycle.stepDown, used);
      collectExprParams(cycle.stepOver, used);
      collectExprParams(cycle.feed, used);
      collectExprParams(cycle.plungeFeed, used);
      collectExprParams(cycle.toolDiameter, used);
      collectExprParams(cycle.finishAllowance, used);
      return;
  }
}

function collectOpParams(op: IgmOp, used: Set<number>): void {
  switch (op.type) {
    case 'param_assign': {
      const num = typeof op.target === 'number' ? op.target : Number(op.target);
      if (Number.isFinite(num) && num >= 1) {
        used.add(Math.floor(num));
      }
      collectExprParams(op.expr, used);
      return;
    }
    case 'rapid':
    case 'linear':
      for (const spec of Object.values(op.axes)) {
        if (spec) collectExprParams(spec.value, used);
      }
      collectExprParams(op.feed, used);
      return;
    case 'arc':
      for (const spec of Object.values(op.axes)) {
        if (spec) collectExprParams(spec.value, used);
      }
      if (op.center) {
        for (const expr of Object.values(op.center)) {
          collectExprParams(expr, used);
        }
      }
      collectExprParams(op.radius, used);
      collectExprParams(op.feed, used);
      return;
    case 'tool_change':
      collectExprParams(op.spindleSpeed, used);
      collectExprParams(op.feed, used);
      return;
    case 'spindle':
      collectExprParams(op.speed, used);
      return;
    case 'm_code':
      if (op.params) {
        for (const expr of Object.values(op.params)) {
          collectExprParams(expr, used);
        }
      }
      return;
    case 'sub_call':
      collectExprParams(op.repeat, used);
      return;
    case 'if_goto':
      collectExprParams(op.left, used);
      collectExprParams(op.right, used);
      return;
    case 'pole':
      collectExprParams(op.x?.value, used);
      collectExprParams(op.y?.value, used);
      return;
    case 'polar_linear':
      collectExprParams(op.radius?.value, used);
      collectExprParams(op.angle?.value, used);
      collectExprParams(op.z?.value, used);
      collectExprParams(op.feed, used);
      return;
    case 'polar_arc':
      collectExprParams(op.angle?.value, used);
      collectExprParams(op.z?.value, used);
      collectExprParams(op.feed, used);
      return;
    case 'transform':
      if (op.kind === 'datum_shift') {
        collectExprParams(op.x, used);
        collectExprParams(op.y, used);
        collectExprParams(op.z, used);
      } else if (op.kind === 'rotation') {
        collectExprParams(op.angleDeg, used);
      } else if (op.kind === 'scale') {
        collectExprParams(op.factor, used);
        collectExprParams(op.x, used);
        collectExprParams(op.y, used);
        collectExprParams(op.z, used);
      }
      return;
    case 'dwell':
      collectExprParams(op.seconds, used);
      return;
    case 'home':
      if (op.axes) {
        for (const spec of Object.values(op.axes)) {
          if (spec) collectExprParams(spec.value, used);
        }
      }
      return;
    case 'cycle':
      if (op.at) {
        for (const spec of Object.values(op.at)) {
          if (spec) collectExprParams(spec.value, used);
        }
      }
      collectCycleParams(op.cycle, used);
      return;
    case 'units':
    case 'plane':
    case 'distance_mode':
    case 'radius_comp':
    case 'comment':
    case 'label':
    case 'work_offset':
    case 'tool_length_comp':
    case 'coolant':
    case 'operation_marker':
      return;
  }
}

function allocateScratchParamBase(
  program: IgmProgram,
  preferredBase = 4900,
  maxParam = 5050,
  slotCount = 11,
): number {
  const used = new Set<number>();
  for (const op of program.main) collectOpParams(op, used);
  for (const sub of program.subroutines) {
    for (const op of sub.body) collectOpParams(op, used);
  }

  const isBlockFree = (base: number): boolean => {
    if (base < 1 || base + slotCount - 1 > maxParam) return false;
    for (let i = 0; i < slotCount; i++) {
      if (used.has(base + i)) return false;
    }
    return true;
  };

  if (isBlockFree(preferredBase)) return preferredBase;

  for (let b = preferredBase - 1; b >= 1; b--) {
    if (isBlockFree(b)) return b;
  }
  for (let b = preferredBase + 1; b <= maxParam - slotCount + 1; b++) {
    if (isBlockFree(b)) return b;
  }
  return preferredBase;
}

function mapParamId(id: number | string, zeroMapsTo = 4900): string {
  const num = typeof id === 'number' ? id : Number(id);
  if (Number.isFinite(num)) {
    const mapped = num === 0 ? zeroMapsTo : Math.max(1, Math.floor(num));
    return `#${mapped}`;
  }
  return `#${zeroMapsTo}`;
}

function formatExprRs274(
  expr: IgmExpr,
  numFmt: (v: number) => string,
  zeroParam = 4900,
): string {
  switch (expr.type) {
    case 'number':
      return numFmt(expr.value);
    case 'param':
      return mapParamId(expr.id, zeroParam);
    case 'unary': {
      const inner = formatExprRs274(expr.operand, numFmt, zeroParam);
      return expr.op === '-' ? `[-${inner}]` : inner;
    }
    case 'binary': {
      const l = formatExprRs274(expr.left, numFmt, zeroParam);
      const r = formatExprRs274(expr.right, numFmt, zeroParam);
      if (expr.op === 'mod') return `[${l} MOD ${r}]`;
      if (expr.op === 'pow') return `[${l} ** ${r}]`;
      return `[${l} ${expr.op} ${r}]`;
    }
    case 'call': {
      const a0 = expr.args[0] ? formatExprRs274(expr.args[0], numFmt, zeroParam) : '0';
      const a1 = expr.args[1] ? formatExprRs274(expr.args[1], numFmt, zeroParam) : '0';
      switch (expr.fn) {
        case 'sin':
          return `SIN[${a0}]`;
        case 'cos':
          return `COS[${a0}]`;
        case 'tan':
          return `TAN[${a0}]`;
        case 'asin':
          return `ASIN[${a0}]`;
        case 'acos':
          return `ACOS[${a0}]`;
        case 'atan':
          return expr.args.length >= 2 ? `ATAN[${a0}]/[${a1}]` : `ATAN[${a0}]/[1]`;
        case 'sqrt':
          return `SQRT[${a0}]`;
        case 'abs':
          return `ABS[${a0}]`;
        case 'round':
          return `ROUND[${a0}]`;
        case 'floor':
          return `FIX[${a0}]`;
        case 'ceil':
          return `FUP[${a0}]`;
        case 'hypot':
          return `SQRT[[${a0} * ${a0}] + [${a1} * ${a1}]]`;
      }
    }
  }
}

function formatWordVal(
  expr: IgmExpr,
  numFmt: (v: number) => string,
  zeroParam = 4900,
): string {
  if (expr.type === 'number') return numFmt(expr.value);
  if (expr.type === 'param') return mapParamId(expr.id, zeroParam);
  const rendered = formatExprRs274(expr, numFmt, zeroParam);
  return rendered.startsWith('[') || /^[A-Z]+\[/.test(rendered) ? rendered : `[${rendered}]`;
}

const AXIS_ORDER: readonly AxisName[] = ['x', 'y', 'z', 'a', 'b', 'c', 'u', 'v'];

export type CompileProgramToRs274Mode = 'structured' | 'flattened';

export interface CompileProgramToRs274Options {
  mode?: CompileProgramToRs274Mode;
  fractionalDigits?: number;
  evalOptions?: EvaluateProgramOptions;
}

export interface CompileProgramToRs274Result {
  gcode: string;
  lineMap: Record<number, number>;
  requestedMode: CompileProgramToRs274Mode;
  usedMode: CompileProgramToRs274Mode;
  fellBack: boolean;
  warnings: string[];
}

function emitLoweredRs274(
  program: IgmProgram,
  initialWarnings: readonly string[],
  params: PostProcessorParams = {},
): PostProcessorResult {
  const digits = params.fractionalDigits ?? 3;
  const outputUnit: 'mm' | 'in' = params.unit ?? program.units;
  const unitScale =
    outputUnit === program.units ? 1 : outputUnit === 'in' ? 1 / 25.4 : 25.4;
  const numFmtObj = createFormat({ decimals: digits, scale: unitScale });
  const rawFmtObj = createFormat({ decimals: digits, scale: 1 });
  const fmt = (v: number) => numFmtObj.format(v);
  const rawFmt = (v: number) => rawFmtObj.format(v);
  const arcFormatRaw =
    params.custom?.arcFormat ?? (params as Record<string, unknown>).arcFormat;
  const defaultPreferRadiusArcs = arcFormatRaw === 'r';
  let preferRadiusArcs = defaultPreferRadiusArcs;

  const writer = new PostWriter();
  for (const w of initialWarnings) {
    writer.warn(w);
  }

  if (program.name) {
    const safe = program.name.replace(/[()]/g, ' ').trim();
    if (safe) writer.writeLine(`(${safe})`);
  }

  // Emit stock comment if present
  if (program.stock?.type === 'box') {
    const { min, max } = program.stock;
    const dx = max.x - min.x;
    const dy = max.y - min.y;
    const dz = max.z - min.z;
    writer.writeLine(
      `(STOCK/BLOCK, ${fmt(dx)}, ${fmt(dy)}, ${fmt(dz)}, ${fmt(-min.x)}, ${fmt(-min.y)}, ${fmt(-min.z)})`,
    );
  } else if (program.stock?.type === 'cylinder') {
    const { center, radius, height, axis } = program.stock;
    writer.writeLine(
      `(STOCK/CYLINDER, ${fmt(radius * 2)}, ${fmt(height)}, ${fmt(center.x)}, ${fmt(center.y)}, ${fmt(center.z)}, ${axis})`,
    );
  }

  const allOps: IgmOp[] = [
    ...program.main,
    ...program.subroutines.flatMap((s) => s.body),
  ];
  const usesPolar = allOps.some((op) => op.type === 'polar_linear' || op.type === 'polar_arc');

  const scratchBase = allocateScratchParamBase(
    program,
    RS274_KMOTIONX_CAPABILITIES.zeroParamMapsTo ?? 4900,
  );
  const zeroParam = scratchBase;
  const regPoleX = `#${scratchBase + 1}`;
  const regPoleY = `#${scratchBase + 2}`;
  const regPolarR = `#${scratchBase + 3}`;
  const regPolarA = `#${scratchBase + 4}`;
  const regTargetA = `#${scratchBase + 5}`;
  const regCurX = `#${scratchBase + 6}`;
  const regCurY = `#${scratchBase + 7}`;
  const regArcI = `#${scratchBase + 8}`;
  const regArcJ = `#${scratchBase + 9}`;
  const regCurZ = `#${scratchBase + 10}`;

  writer.writeLine(outputUnit === 'in' ? 'G20' : 'G21');
  writer.writeLine('G90');
  writer.writeLine('G17');
  if (params.initCode) {
    for (const line of params.initCode) {
      if (line.trim()) writer.writeLine(line.trim());
    }
  }
  if (usesPolar) {
    writer.writeLine(`${regPoleX} = 0`);
    writer.writeLine(`${regPoleY} = 0`);
    writer.writeLine(`${regPolarR} = 0`);
    writer.writeLine(`${regPolarA} = 0`);
    writer.writeLine(`${regCurX} = 0`);
    writer.writeLine(`${regCurY} = 0`);
    writer.writeLine(`${regCurZ} = 0`);
  }

  const modals = new IgmModalTracker({
    units: outputUnit,
    distanceMode: 'absolute',
    plane: 'XY',
    radiusComp: 'none',
  });
  const planeToGcode = (plane: ArcPlane): 'G17' | 'G18' | 'G19' =>
    plane === 'XY' ? 'G17' : plane === 'ZX' ? 'G18' : 'G19';
  let curX = 0;
  let curY = 0;
  let curZ = 0;
  let mainEnded = false;
  const staticParams: Record<string, number> = {};

  const getDistMode = (): 'absolute' | 'incremental' =>
    modals.getState().distanceMode ?? 'absolute';

  const consumeInlineCompWords = (comp: RadiusCompMode | undefined): string[] => {
    if (comp === undefined || modals.getState().radiusComp === comp) return [];
    const activeToolNum = modals.getState().tool;
    const toolOffset =
      typeof activeToolNum === 'number' && activeToolNum > 0 ? activeToolNum : undefined;
    if (!modals.trackRadiusComp(comp, toolOffset)) return [];
    if (comp === 'left') return toolOffset !== undefined ? ['G41', `D${toolOffset}`] : ['G41'];
    if (comp === 'right') return toolOffset !== undefined ? ['G42', `D${toolOffset}`] : ['G42'];
    return ['G40'];
  };

  const emitCompIfChanged = (comp: RadiusCompMode | undefined, srcLine?: number) => {
    const words = consumeInlineCompWords(comp);
    if (words.length > 0) {
      writer.writeBlock(words, srcLine);
    }
  };

  const partitionAndFilterMCodes = (
    mCodes: readonly number[] | undefined,
    isSub: boolean,
  ): { before: number[]; during: number[]; after: number[] } => {
    if (!mCodes || mCodes.length === 0) {
      return { before: [], during: [], after: [] };
    }
    const partitioned = partitionMCodesByTiming(mCodes, 'rs274');
    const filterCodes = (codes: number[]): number[] => {
      const out: number[] = [];
      for (const m of codes) {
        if (!isSub && (m === 2 || m === 30)) mainEnded = true;
        if (modals.shouldEmitMCode(m)) {
          out.push(m);
        }
      }
      return out;
    };
    return {
      before: filterCodes(partitioned.before),
      during: filterCodes(partitioned.during),
      after: filterCodes(partitioned.after),
    };
  };

  const emitMCodesLine = (codes: readonly number[], srcLine?: number) => {
    if (codes.length === 0) return;
    writer.writeBlock(
      codes.map((m) => `M${m}`),
      srcLine,
    );
  };

  const emitOpList = (ops: IgmOp[], isSub: boolean) => {
    for (const op of ops) {
      const srcLine = getSourceLine(op.sourceRef);

      switch (op.type) {
        case 'units':
          if (modals.trackUnits(op.unit)) {
            writer.writeLine(op.unit === 'in' ? 'G20' : 'G21', srcLine);
          }
          break;
        case 'plane':
          if (modals.trackPlane(op.plane)) {
            writer.writeLine(planeToGcode(op.plane), srcLine);
          }
          break;
        case 'distance_mode':
          if (modals.trackDistanceMode(op.mode)) {
            writer.writeLine(op.mode === 'incremental' ? 'G91' : 'G90', srcLine);
          }
          break;
        case 'radius_comp':
          if (modals.trackRadiusComp(op.mode, op.toolOffset)) {
            if (op.mode === 'left') {
              writer.writeBlock(
                ['G41', op.toolOffset !== undefined ? `D${op.toolOffset}` : null],
                srcLine,
              );
            } else if (op.mode === 'right') {
              writer.writeBlock(
                ['G42', op.toolOffset !== undefined ? `D${op.toolOffset}` : null],
                srcLine,
              );
            } else {
              writer.writeLine('G40', srcLine);
            }
          }
          break;
        case 'tool_select':
          writer.writeLine(`T${op.tool}`, srcLine);
          break;
        case 'tool_change':
          if (typeof op.tool === 'number') {
            writer.writeLine(`T${op.tool} M6`, srcLine);
          } else {
            writer.writeLine(`(TOOL: ${op.tool.replace(/[()]/g, ' ')})`, srcLine);
          }
          modals.commitTool(op.tool);
          if (op.spindleSpeed) {
            const speedStr = formatWordVal(op.spindleSpeed, rawFmt, zeroParam);
            writer.writeLine(`S${speedStr} M3`, srcLine);
            modals.commitSpindle('cw', speedStr);
          }
          if (op.feed) {
            const feedStr = formatWordVal(op.feed, fmt, zeroParam);
            writer.writeLine(`F${feedStr}`, srcLine);
            modals.commitFeed(feedStr);
          }
          break;
        case 'spindle':
          if (op.state === 'off') {
            if (modals.trackSpindle('off')) {
              writer.writeLine('M5', srcLine);
            }
          } else {
            const speedStr = op.speed ? formatWordVal(op.speed, rawFmt, zeroParam) : undefined;
            const needSpindleM = modals.getState().spindle !== op.state;
            const needSpeed = speedStr !== undefined && modals.shouldEmitSpindleSpeed(speedStr);
            if (needSpindleM || needSpeed) {
              const m = needSpindleM ? (op.state === 'cw' ? 'M3' : 'M4') : null;
              writer.writeBlock([needSpeed ? `S${speedStr}` : null, m], srcLine);
              modals.commitSpindle(op.state, speedStr);
            }
          }
          break;
        case 'param_assign': {
          const target = mapParamId(op.target, zeroParam);
          writer.writeLine(`${target} = ${formatExprRs274(op.expr, fmt, zeroParam)}`, srcLine);
          staticParams[String(op.target)] = evalIgmExpr(op.expr, staticParams);
          break;
        }
        case 'rapid':
        case 'linear': {
          const inlineComp = op.type === 'linear' ? consumeInlineCompWords(op.comp) : [];
          if (op.type === 'rapid') emitCompIfChanged(op.comp, srcLine);
          const mPart = partitionAndFilterMCodes(op.mCodes, isSub);
          emitMCodesLine(mPart.before, srcLine);

          const entries = AXIS_ORDER.map((ax) => ({ ax, spec: op.axes[ax] })).filter(
            (e) => e.spec !== undefined,
          );
          const wantsInc = entries.some((e) => e.spec?.incremental === true);
          const wantsAbs = entries.some((e) => e.spec?.incremental === false);
          const curDistMode = getDistMode();
          let switchedMode = false;
          if (wantsInc && curDistMode !== 'incremental') {
            writer.writeLine('G91', srcLine);
            modals.commitDistanceMode('incremental');
            switchedMode = true;
          } else if (wantsAbs && !wantsInc && curDistMode !== 'absolute') {
            writer.writeLine('G90', srcLine);
            modals.commitDistanceMode('absolute');
            switchedMode = true;
          }

          const moveDistMode = getDistMode();
          const parts: Array<string | null> = [op.type === 'rapid' ? 'G0' : 'G1', ...inlineComp];
          for (const { ax, spec } of entries) {
            if (!spec) continue;
            parts.push(`${ax.toUpperCase()}${formatWordVal(spec.value, fmt, zeroParam)}`);
            const numVal = evalIgmExpr(spec.value, staticParams);
            const isInc = spec.incremental ?? moveDistMode === 'incremental';
            if (ax === 'x') curX = isInc ? curX + numVal : numVal;
            if (ax === 'y') curY = isInc ? curY + numVal : numVal;
            if (ax === 'z') curZ = isInc ? curZ + numVal : numVal;
          }
          if (op.type === 'linear' && op.feed) {
            const feedStr = formatWordVal(op.feed, fmt, zeroParam);
            if (modals.trackFeed(feedStr)) {
              parts.push(`F${feedStr}`);
            }
          }
          for (const m of mPart.during) {
            parts.push(`M${m}`);
          }
          writer.writeBlock(parts, srcLine);

          if (switchedMode && moveDistMode === 'incremental') {
            writer.writeLine('G90', srcLine);
            modals.commitDistanceMode('absolute');
          }
          emitMCodesLine(mPart.after, srcLine);
          if (usesPolar && (op.axes.x || op.axes.y || op.axes.z)) {
            if (op.axes.x) {
              const xv = formatExprRs274(op.axes.x.value, fmt, zeroParam);
              const xInc = op.axes.x.incremental ?? moveDistMode === 'incremental';
              writer.writeLine(xInc ? `${regCurX} = [${regCurX} + ${xv}]` : `${regCurX} = ${xv}`, srcLine);
            }
            if (op.axes.y) {
              const yv = formatExprRs274(op.axes.y.value, fmt, zeroParam);
              const yInc = op.axes.y.incremental ?? moveDistMode === 'incremental';
              writer.writeLine(yInc ? `${regCurY} = [${regCurY} + ${yv}]` : `${regCurY} = ${yv}`, srcLine);
            }
            if (op.axes.z) {
              const zv = formatExprRs274(op.axes.z.value, fmt, zeroParam);
              const zInc = op.axes.z.incremental ?? moveDistMode === 'incremental';
              writer.writeLine(zInc ? `${regCurZ} = [${regCurZ} + ${zv}]` : `${regCurZ} = ${zv}`, srcLine);
            }
            if (op.axes.x || op.axes.y) {
              writer.writeLine(
                `${regPolarR} = SQRT[[[${regCurX} - ${regPoleX}] * [${regCurX} - ${regPoleX}]] + [[${regCurY} - ${regPoleY}] * [${regCurY} - ${regPoleY}]]]`,
                srcLine,
              );
              writer.writeLine(
                `${regPolarA} = ATAN[${regCurY} - ${regPoleY}]/[${regCurX} - ${regPoleX}]`,
                srcLine,
              );
            }
          }
          break;
        }
        case 'arc': {
          emitCompIfChanged(op.comp, srcLine);
          const mPart = partitionAndFilterMCodes(op.mCodes, isSub);
          emitMCodesLine(mPart.before, srcLine);

          const cmd = op.clockwise ? 'G2' : 'G3';
          const parts: Array<string | null> = [cmd];
          for (const ax of ['x', 'y', 'z'] as const) {
            const spec = op.axes[ax];
            if (!spec) continue;
            parts.push(`${ax.toUpperCase()}${formatWordVal(spec.value, fmt, zeroParam)}`);
          }
          if (op.centerMode === 'radius' && op.radius) {
            parts.push(`R${formatWordVal(op.radius, fmt, zeroParam)}`);
          } else if (
            preferRadiusArcs &&
            (op.plane ?? 'XY') === 'XY' &&
            op.center &&
            op.axes.x?.value.type === 'number' &&
            op.axes.y?.value.type === 'number' &&
            (!op.center.x || op.center.x.type === 'number') &&
            (!op.center.y || op.center.y.type === 'number')
          ) {
            const arcDist = getDistMode();
            const ex =
              (op.axes.x.incremental ?? arcDist === 'incremental')
                ? curX + op.axes.x.value.value
                : op.axes.x.value.value;
            const ey =
              (op.axes.y.incremental ?? arcDist === 'incremental')
                ? curY + op.axes.y.value.value
                : op.axes.y.value.value;
            const cx =
              op.centerMode === 'absolute'
                ? (op.center.x?.value ?? curX)
                : curX + (op.center.x?.value ?? 0);
            const cy =
              op.centerMode === 'absolute'
                ? (op.center.y?.value ?? curY)
                : curY + (op.center.y?.value ?? 0);
            const isFullCircle = Math.hypot(ex - curX, ey - curY) < 1e-4;
            if (isFullCircle) {
              parts.push(`I${fmt(cx - curX)}`, `J${fmt(cy - curY)}`);
            } else {
              const r = Math.hypot(curX - cx, curY - cy);
              const startAng = Math.atan2(curY - cy, curX - cx);
              const endAng = Math.atan2(ey - cy, ex - cx);
              let sweep = op.clockwise ? startAng - endAng : endAng - startAng;
              if (sweep <= 0) sweep += Math.PI * 2;
              const signedR = sweep > Math.PI + 1e-6 ? -r : r;
              parts.push(`R${fmt(signedR)}`);
            }
          } else if (op.centerMode === 'absolute' && op.center) {
            const cx = op.center.x ? evalIgmExpr(op.center.x, staticParams) : curX;
            const cy = op.center.y ? evalIgmExpr(op.center.y, staticParams) : curY;
            const cz = op.center.z ? evalIgmExpr(op.center.z, staticParams) : curZ;
            const plane = op.plane ?? 'XY';
            if (plane === 'XY') {
              parts.push(`I${fmt(cx - curX)}`, `J${fmt(cy - curY)}`);
            } else if (plane === 'ZX') {
              parts.push(`I${fmt(cx - curX)}`, `K${fmt(cz - curZ)}`);
            } else {
              parts.push(`J${fmt(cy - curY)}`, `K${fmt(cz - curZ)}`);
            }
          } else if (op.center) {
            if (op.center.x) parts.push(`I${formatWordVal(op.center.x, fmt, zeroParam)}`);
            if (op.center.y) parts.push(`J${formatWordVal(op.center.y, fmt, zeroParam)}`);
            if (op.center.z) parts.push(`K${formatWordVal(op.center.z, fmt, zeroParam)}`);
          }
          if (op.feed) {
            const feedStr = formatWordVal(op.feed, fmt, zeroParam);
            if (modals.trackFeed(feedStr)) {
              parts.push(`F${feedStr}`);
            }
          }
          for (const m of mPart.during) {
            parts.push(`M${m}`);
          }
          writer.writeBlock(parts, srcLine);
          emitMCodesLine(mPart.after, srcLine);

          const arcDistMode = getDistMode();
          for (const ax of ['x', 'y', 'z'] as const) {
            const spec = op.axes[ax];
            if (!spec) continue;
            const numVal = evalIgmExpr(spec.value, staticParams);
            const isInc = spec.incremental ?? arcDistMode === 'incremental';
            if (ax === 'x') curX = isInc ? curX + numVal : numVal;
            if (ax === 'y') curY = isInc ? curY + numVal : numVal;
            if (ax === 'z') curZ = isInc ? curZ + numVal : numVal;
          }
          break;
        }
        case 'cycle': {
          const c = op.cycle;
          if (
            c.kind !== 'drill' &&
            c.kind !== 'peck_drill' &&
            c.kind !== 'tap' &&
            c.kind !== 'bore'
          ) {
            break;
          }
          const parts: Array<string | null> = [];
          if (c.retractMode && modals.trackRetractMode(c.retractMode)) {
            parts.push(c.retractMode === 'r_plane' ? 'G99' : 'G98');
          }
          if (c.kind === 'peck_drill') {
            parts.push(c.chipBreakOnly ? 'G73' : 'G83');
          } else if (c.kind === 'drill') {
            parts.push(c.dwellSec ? 'G82' : 'G81');
          } else if (c.kind === 'tap') {
            parts.push('G84');
          } else {
            if (c.retractFeed) {
              parts.push(c.dwellSec ? 'G89' : 'G85');
            } else if (c.stopSpindleAtBottom) {
              parts.push(c.dwellSec ? 'G88' : 'G86');
            } else {
              parts.push(c.dwellSec ? 'G89' : 'G87');
            }
          }
          if (op.at?.x) parts.push(`X${formatWordVal(op.at.x.value, fmt, zeroParam)}`);
          if (op.at?.y) parts.push(`Y${formatWordVal(op.at.y.value, fmt, zeroParam)}`);
          const zExpr: IgmExpr =
            c.surfaceZ.type === 'number' && c.surfaceZ.value === 0
              ? c.depth
              : { type: 'binary', op: '+', left: c.surfaceZ, right: c.depth };
          parts.push(`Z${formatWordVal(zExpr, fmt, zeroParam)}`);
          parts.push(`R${formatWordVal(c.retractZ, fmt, zeroParam)}`);
          if (c.kind === 'peck_drill') {
            parts.push(`Q${formatWordVal(c.peckDepth, fmt, zeroParam)}`);
          } else if (c.kind === 'drill' && c.dwellSec) {
            parts.push(`P${formatWordVal(c.dwellSec, fmt, zeroParam)}`);
          } else if (c.kind === 'tap' && c.pitch) {
            parts.push(`P${formatWordVal(c.pitch, fmt, zeroParam)}`);
          } else if (c.kind === 'bore' && c.dwellSec) {
            parts.push(`P${formatWordVal(c.dwellSec, fmt, zeroParam)}`);
          }
          const cycleFeedStr = formatWordVal(c.feed, fmt, zeroParam);
          parts.push(`F${cycleFeedStr}`);
          modals.commitFeed(cycleFeedStr);
          writer.writeBlock(parts, srcLine);
          writer.writeLine('G80', srcLine);
          break;
        }
        case 'sub_call': {
          const parts: Array<string | null> = ['M98', `P${op.target}`];
          if (op.repeat) {
            const staticRep = op.repeat.type === 'number' ? Math.max(1, Math.floor(op.repeat.value)) : null;
            if (staticRep === null || staticRep > 1) {
              parts.push(`L${formatWordVal(op.repeat, fmt, zeroParam)}`);
            }
          }
          writer.writeBlock(parts, srcLine);
          modals.resetForSubroutine();
          break;
        }
        case 'm_code':
          if (!isSub && (op.code === 2 || op.code === 30)) mainEnded = true;
          if (modals.shouldEmitMCode(op.code)) {
            writer.writeLine(`M${op.code}`, srcLine);
          }
          break;
        case 'comment':
          writer.writeLine(`(${op.text.replace(/[()]/g, ' ').trim()})`, srcLine);
          break;
        case 'operation_marker':
          preferRadiusArcs =
            op.arcFormat === 'r'
              ? true
              : op.arcFormat === 'ijk'
                ? false
                : defaultPreferRadiusArcs;
          if (op.name.trim()) {
            writer.writeLine(`(${op.name.replace(/[()]/g, ' ').trim()})`, srcLine);
          }
          break;
        case 'work_offset':
          writer.writeLine(op.system, srcLine);
          break;
        case 'tool_length_comp':
          if (modals.trackToolLengthComp(op.active, op.offsetIndex)) {
            if (op.active) {
              writer.writeBlock(
                ['G43', op.offsetIndex !== undefined ? `H${op.offsetIndex}` : null],
                srcLine,
              );
            } else {
              writer.writeLine('G49', srcLine);
            }
          }
          break;
        case 'home': {
          const entries = op.axes
            ? AXIS_ORDER.map((ax) => ({ ax, spec: op.axes?.[ax] })).filter(
                (e) => e.spec !== undefined,
              )
            : [];
          const wantsInc = entries.some((e) => e.spec?.incremental === true);
          const wantsAbs = entries.some((e) => e.spec?.incremental === false);
          const curDistMode = getDistMode();
          let switchedMode = false;
          if (wantsInc && curDistMode !== 'incremental') {
            writer.writeLine('G91', srcLine);
            modals.commitDistanceMode('incremental');
            switchedMode = true;
          } else if (wantsAbs && !wantsInc && curDistMode !== 'absolute') {
            writer.writeLine('G90', srcLine);
            modals.commitDistanceMode('absolute');
            switchedMode = true;
          }
          const parts: Array<string | null> = [`G${op.reference}`];
          for (const { ax, spec } of entries) {
            if (!spec) continue;
            parts.push(`${ax.toUpperCase()}${formatWordVal(spec.value, fmt, zeroParam)}`);
          }
          writer.writeBlock(parts, srcLine);
          if (switchedMode && getDistMode() === 'incremental') {
            writer.writeLine('G90', srcLine);
            modals.commitDistanceMode('absolute');
          }
          break;
        }
        case 'dwell':
          writer.writeLine(`G4 P${formatWordVal(op.seconds, fmt, zeroParam)}`, srcLine);
          break;
        case 'coolant':
          if (modals.trackCoolant(op.mode)) {
            if (op.mode === 'mist') writer.writeLine('M7', srcLine);
            else if (op.mode === 'flood') writer.writeLine('M8', srcLine);
            else writer.writeLine('M9', srcLine);
          }
          break;
        case 'pole': {
          if (usesPolar) {
            const poleDistMode = getDistMode();
            if (op.x) {
              const xv = formatExprRs274(op.x.value, fmt, zeroParam);
              const xInc = op.x.incremental ?? poleDistMode === 'incremental';
              writer.writeLine(xInc ? `${regPoleX} = [${regCurX} + ${xv}]` : `${regPoleX} = ${xv}`, srcLine);
            } else {
              writer.writeLine(`${regPoleX} = ${regCurX}`, srcLine);
            }
            if (op.y) {
              const yv = formatExprRs274(op.y.value, fmt, zeroParam);
              const yInc = op.y.incremental ?? poleDistMode === 'incremental';
              writer.writeLine(yInc ? `${regPoleY} = [${regCurY} + ${yv}]` : `${regPoleY} = ${yv}`, srcLine);
            } else {
              writer.writeLine(`${regPoleY} = ${regCurY}`, srcLine);
            }
            writer.writeLine(
              `${regPolarR} = SQRT[[[${regCurX} - ${regPoleX}] * [${regCurX} - ${regPoleX}]] + [[${regCurY} - ${regPoleY}] * [${regCurY} - ${regPoleY}]]]`,
              srcLine,
            );
            writer.writeLine(
              `${regPolarA} = ATAN[${regCurY} - ${regPoleY}]/[${regCurX} - ${regPoleX}]`,
              srcLine,
            );
          }
          break;
        }
        case 'polar_linear': {
          emitCompIfChanged(op.comp, srcLine);
          const mPart = partitionAndFilterMCodes(op.mCodes, isSub);
          emitMCodesLine(mPart.before, srcLine);

          if (op.radius) {
            const rv = formatExprRs274(op.radius.value, fmt, zeroParam);
            writer.writeLine(
              op.radius.incremental ? `${regPolarR} = [${regPolarR} + ${rv}]` : `${regPolarR} = ${rv}`,
              srcLine,
            );
          }
          if (op.angle) {
            const av = formatExprRs274(op.angle.value, fmt, zeroParam);
            writer.writeLine(
              op.angle.incremental ? `${regPolarA} = [${regPolarA} + ${av}]` : `${regPolarA} = ${av}`,
              srcLine,
            );
          }
          writer.writeLine(`${regCurX} = [${regPoleX} + [${regPolarR} * COS[${regPolarA}]]]`, srcLine);
          writer.writeLine(`${regCurY} = [${regPoleY} + [${regPolarR} * SIN[${regPolarA}]]]`, srcLine);
          if (op.z) {
            const zv = formatExprRs274(op.z.value, fmt, zeroParam);
            const zInc = op.z.incremental ?? getDistMode() === 'incremental';
            writer.writeLine(zInc ? `${regCurZ} = [${regCurZ} + ${zv}]` : `${regCurZ} = ${zv}`, srcLine);
          }
          const parts: Array<string | null> = [op.rapid ? 'G0' : 'G1', `X${regCurX}`, `Y${regCurY}`];
          if (op.z) {
            parts.push(`Z${regCurZ}`);
          }
          if (!op.rapid && op.feed) {
            const feedStr = formatWordVal(op.feed, fmt, zeroParam);
            if (modals.trackFeed(feedStr)) {
              parts.push(`F${feedStr}`);
            }
          }
          for (const m of mPart.during) {
            parts.push(`M${m}`);
          }
          writer.writeBlock(parts, srcLine);
          emitMCodesLine(mPart.after, srcLine);
          break;
        }
        case 'polar_arc': {
          emitCompIfChanged(op.comp, srcLine);
          const mPart = partitionAndFilterMCodes(op.mCodes, isSub);
          emitMCodesLine(mPart.before, srcLine);

          const cmd = op.clockwise ? 'G2' : 'G3';
          if (op.angle) {
            const av = formatExprRs274(op.angle.value, fmt, zeroParam);
            writer.writeLine(
              op.angle.incremental ? `${regTargetA} = [${regPolarA} + ${av}]` : `${regTargetA} = ${av}`,
              srcLine,
            );
          } else {
            writer.writeLine(`${regTargetA} = ${regPolarA}`, srcLine);
          }
          writer.writeLine(`${regArcI} = [${regPoleX} - ${regCurX}]`, srcLine);
          writer.writeLine(`${regArcJ} = [${regPoleY} - ${regCurY}]`, srcLine);
          writer.writeLine(`${regCurX} = [${regPoleX} + [${regPolarR} * COS[${regTargetA}]]]`, srcLine);
          writer.writeLine(`${regCurY} = [${regPoleY} + [${regPolarR} * SIN[${regTargetA}]]]`, srcLine);
          writer.writeLine(`${regPolarA} = ${regTargetA}`, srcLine);
          if (op.z) {
            const zv = formatExprRs274(op.z.value, fmt, zeroParam);
            const zInc = op.z.incremental ?? getDistMode() === 'incremental';
            writer.writeLine(zInc ? `${regCurZ} = [${regCurZ} + ${zv}]` : `${regCurZ} = ${zv}`, srcLine);
          }
          const parts: Array<string | null> = [cmd, `X${regCurX}`, `Y${regCurY}`];
          if (op.z) {
            parts.push(`Z${regCurZ}`);
          }
          parts.push(`I${regArcI}`, `J${regArcJ}`);
          if (op.feed) {
            const feedStr = formatWordVal(op.feed, fmt, zeroParam);
            if (modals.trackFeed(feedStr)) {
              parts.push(`F${feedStr}`);
            }
          }
          for (const m of mPart.during) {
            parts.push(`M${m}`);
          }
          writer.writeBlock(parts, srcLine);
          emitMCodesLine(mPart.after, srcLine);
          break;
        }
        case 'transform':
          if (op.kind === 'datum_shift') {
            if (op.reset || (!op.x && !op.y && !op.z)) {
              writer.writeLine('G92.1', srcLine);
            } else {
              const parts: Array<string | null> = ['G52'];
              if (op.x) parts.push(`X${formatWordVal(op.x, fmt, zeroParam)}`);
              if (op.y) parts.push(`Y${formatWordVal(op.y, fmt, zeroParam)}`);
              if (op.z) parts.push(`Z${formatWordVal(op.z, fmt, zeroParam)}`);
              writer.writeBlock(parts, srcLine);
            }
          }
          break;
        case 'label':
        case 'if_goto':
          break;
      }
    }
  };

  emitOpList(program.main, false);

  if (!mainEnded) {
    if (params.endCode && params.endCode.length > 0) {
      for (const line of params.endCode) {
        if (line.trim()) writer.writeLine(line.trim());
      }
    } else {
      writer.writeLine('M30');
    }
  }

  if (program.subroutines.length > 0) {
    for (const sub of program.subroutines) {
      modals.resetForSubroutine();
      writer.writeLine('');
      writer.writeLine(`O${sub.id}`, getSourceLine(sub.sourceRef));
      emitOpList(sub.body, true);
      writer.writeLine('M99', getSourceLine(sub.endSourceRef));
    }
  }

  return writer.build();
}

/**
 * Emits structured KMotionX RS274 G-code from an `IgmProgram`, automatically lowering
 * any unsupported constructs according to `RS274_KMOTIONX_CAPABILITIES`.
 */
export function emitRs274FromProgram(
  inputProgram: IgmProgram,
  params: PostProcessorParams = {},
  options: EmitRs274Options = {},
): PostProcessorResult {
  const caps = options.capabilities ?? RS274_KMOTIONX_CAPABILITIES;
  const lowered = lowerIgmProgram(inputProgram, caps);
  const res = emitLoweredRs274(lowerStaticPolarOps(lowered.program), lowered.warnings, params);
  const extraHeader = options.hooks?.emitHeader?.() ?? [];
  const extraFooter = options.hooks?.emitFooter?.() ?? [];
  if (extraHeader.length === 0 && extraFooter.length === 0) {
    return res;
  }
  const shiftedLineMap: Record<number, number> = {};
  const offset = extraHeader.length;
  for (const [outLine, srcLine] of Object.entries(res.lineMap)) {
    shiftedLineMap[Number(outLine) + offset] = srcLine;
  }
  return {
    ...res,
    code: [...extraHeader, res.code, ...extraFooter].join('\n'),
    lineMap: shiftedLineMap,
  };
}

/**
 * Compiles any dialect's `IgmProgram` to KMotionX RS274 G-code with bidirectional line mapping.
 * - `'structured'` (default): lowers against `RS274_KMOTIONX_CAPABILITIES`, preserving subroutines,
 *   parameters, and supported cycles (`G81`/`G82`/`G83`/`G73`), falling back to `'flattened'` when
 *   full evaluation is required.
 * - `'flattened'`: evaluates to canonical flat IGM first and emits flat linear/arc RS274 G-code.
 */
export function compileProgramToRs274(
  program: IgmProgram,
  options: CompileProgramToRs274Options = {},
): CompileProgramToRs274Result {
  const requestedMode: CompileProgramToRs274Mode =
    options.mode === 'flattened' ? 'flattened' : 'structured';
  const emitParams: PostProcessorParams =
    options.fractionalDigits !== undefined
      ? { fractionalDigits: options.fractionalDigits }
      : {};

  if (requestedMode === 'flattened') {
    const evaluated = evaluateIgmProgram(program, options.evalOptions);
    const flatProg = documentToFlatProgram(evaluated.document, program.name);
    const emitted = emitLoweredRs274(flatProg, evaluated.warnings, emitParams);
    return {
      gcode: emitted.code,
      lineMap: emitted.lineMap,
      requestedMode,
      usedMode: 'flattened',
      fellBack: false,
      warnings: Array.from(new Set(emitted.warnings)),
    };
  }

  const lowered = lowerIgmProgram(
    program,
    RS274_KMOTIONX_CAPABILITIES,
    options.evalOptions,
  );
  const emitted = emitLoweredRs274(lowered.program, lowered.warnings, emitParams);
  return {
    gcode: emitted.code,
    lineMap: emitted.lineMap,
    requestedMode,
    usedMode: lowered.fullyFlattened ? 'flattened' : 'structured',
    fellBack: lowered.fullyFlattened,
    warnings: Array.from(new Set(emitted.warnings)),
  };
}

/** Resolve only a complete, ordered series of generated CAM operation comments.
 * Never infer operation boundaries from tool changes or motion geometry. */
export function generatedOperationLookup(code: string, names: string[]) {
  const expected = names.map(name => `(${name.replace(/[()]/g, ' ').trim()})`);
  const known = new Set(expected);
  const markers: number[] = [];
  let line = 0;
  for (const text of code.split('\n')) {
    line++;
    const comment = text.trim();
    if (!known.has(comment)) continue;
    if (expected[markers.length] !== comment) return undefined;
    markers.push(line);
  }
  if (!markers.length || markers.length !== expected.length) return undefined;
  return (sourceLine: number) => {
    for (let i = markers.length - 1; i >= 0; i--) {
      if (markers[i]! < sourceLine) return names[i];
    }
    return undefined;
  };
}

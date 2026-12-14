import {
  type AxisName,
  type IgmDrillCycleSpec,
  type IgmExpr,
  IgmModalTracker,
  type IgmOp,
  type IgmProgram,
  type PostCapabilities,
  type RadiusCompMode,
  partitionMCodesByTiming,
} from '@kmxcnc/igm';

import {
  PostWriter,
  type PostProcessorParams,
  type PostProcessorResult,
  createFormat,
  evalIgmExpr,
  getSourceLine,
  lowerIgmProgram,
} from '@kmxcnc/cam-engine';
import type { RadiusComp } from './ast.js';


export type HeidenhainControllerFlavour = 'tnc640' | 'tnc155' | 'tnc145';

export const HEIDENHAIN_KLARTEXT_CAPABILITIES: PostCapabilities = {
  subroutines: true,
  namedSubroutines: true,
  params: true,
  conditionals: true,
  mixedAbsIncPerBlock: true,
  polar: true,
  transforms: true,
  incrementalArcs: true,
  cycles: [
    'drill',
    'peck_drill',
    'tap',
    'bore',
    'slot',
    'hole_grid',
    'bolt_circle',
    'rect_pocket',
    'circ_pocket',
  ],
  arcs: {
    planes: ['XY'],
    fullCircle: true,
    radiusFormat: true,
    helical: true,
    endpointToleranceMm: 0.01,
  },
  nativeCorners: { fillet: true, chamfer: true },
  radiusComp: { modes: ['left', 'right'], requireToolSmallerThanInnerArc: true },
  maxAxes: 5,
  coolant: ['flood', 'mist'],
};

export const HEIDENHAIN_TNC155_CAPABILITIES: PostCapabilities = {
  ...HEIDENHAIN_KLARTEXT_CAPABILITIES,
  namedSubroutines: false,
  cycles: ['drill', 'peck_drill', 'rect_pocket', 'circ_pocket', 'slot'],
  arcs: {
    planes: ['XY'],
    fullCircle: true,
    radiusFormat: false,
    helical: true,
    endpointToleranceMm: 0.01,
  },
  maxAxes: 4,
};

export const HEIDENHAIN_TNC145_CAPABILITIES: PostCapabilities = {
  ...HEIDENHAIN_TNC155_CAPABILITIES,
  cycles: ['drill', 'peck_drill', 'rect_pocket'],
  maxAxes: 3,
};

export function getHeidenhainCapabilities(
  flavour: HeidenhainControllerFlavour = 'tnc640',
): PostCapabilities {
  if (flavour === 'tnc145') return HEIDENHAIN_TNC145_CAPABILITIES;
  if (flavour === 'tnc155') return HEIDENHAIN_TNC155_CAPABILITIES;
  return HEIDENHAIN_KLARTEXT_CAPABILITIES;
}

export function resolveHeidenhainFlavour(
  params?: PostProcessorParams,
): HeidenhainControllerFlavour {
  const raw =
    params?.custom?.controllerFlavour ??
    (params as Record<string, unknown> | undefined)?.controllerFlavour;
  if (raw === 'tnc145' || raw === 'tnc155' || raw === 'tnc640') return raw;
  return 'tnc640';
}

function igmCompToHh(comp: RadiusCompMode | undefined): RadiusComp {
  if (comp === 'left') return 'RL';
  if (comp === 'right') return 'RR';
  return 'R0';
}


function sanitizeProgramName(raw: string | undefined): string {
  if (!raw) return 'PROGRAM';
  const cleaned = raw
    .split(/[\\/]/)
    .pop()!
    .replace(/\.[^.]+$/, '')
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || 'PROGRAM';
}

function formatHhAtom(expr: IgmExpr, signedFmt: (v: number) => string): string {
  if (expr.type === 'number') return signedFmt(expr.value);
  if (expr.type === 'param') return `Q${expr.id}`;
  if (expr.type === 'unary') {
    if (expr.op === '+') return formatHhAtom(expr.operand, signedFmt);
    if (expr.operand.type === 'number') return signedFmt(-expr.operand.value);
    if (expr.operand.type === 'param') return `-Q${expr.operand.id}`;
  }
  return signedFmt(evalIgmExpr(expr, {}));
}

function formatHhUnsigned(expr: IgmExpr, fmt: (v: number) => string): string {
  if (expr.type === 'number') return fmt(Math.abs(expr.value));
  if (expr.type === 'param') return `Q${expr.id}`;
  return fmt(Math.abs(evalIgmExpr(expr, {})));
}

function isAtomicExpr(expr: IgmExpr): boolean {
  if (expr.type === 'number' || expr.type === 'param') return true;
  if (expr.type === 'unary') {
    return expr.operand.type === 'number' || expr.operand.type === 'param';
  }
  return false;
}

function formatHhFormula(expr: IgmExpr, uFmt: (v: number) => string): string {
  switch (expr.type) {
    case 'number':
      return expr.value < 0 ? `-${uFmt(Math.abs(expr.value))}` : uFmt(expr.value);
    case 'param':
      return `Q${expr.id}`;
    case 'unary':
      return `${expr.op}(${formatHhFormula(expr.operand, uFmt)})`;
    case 'binary': {
      const l = formatHhFormula(expr.left, uFmt);
      const r = formatHhFormula(expr.right, uFmt);
      const op = expr.op === 'mod' ? '%' : expr.op === 'pow' ? '^' : expr.op;
      return `(${l} ${op} ${r})`;
    }
    case 'call': {
      const fnName = expr.fn.toUpperCase();
      const args = expr.args.map((a) => formatHhFormula(a, uFmt)).join(', ');
      return `${fnName}(${args})`;
    }
  }
}

const AXIS_ORDER: readonly AxisName[] = ['x', 'y', 'z', 'a', 'b', 'c'];

/**
 * Emits structured Heidenhain Klartext (.h) from an `IgmProgram`, preserving subroutines
 * (`LBL`/`CALL LBL REP`), Q-parameters (`FN 0..8`), drilling cycles (`CYCL DEF 200`),
 * tool calls (`TOOL CALL`), and radius compensation (`RL`/`RR`/`R0`).
 */
export function emitHeidenhainFromProgram(
  inputProgram: IgmProgram,
  params: PostProcessorParams = {},
): PostProcessorResult {
  const digits = params.fractionalDigits ?? 3;
  const flavour = resolveHeidenhainFlavour(params);
  const isLegacyTnc = flavour === 'tnc145' || flavour === 'tnc155';
  const targetCaps = getHeidenhainCapabilities(flavour);

  const lowered = lowerIgmProgram(inputProgram, targetCaps);
  const program = lowered.program;
  const outputUnit: 'mm' | 'in' = params.unit ?? program.units;
  const unitScale =
    outputUnit === program.units ? 1 : outputUnit === 'in' ? 1 / 25.4 : 25.4;
  const signedFmtObj = createFormat({ decimals: digits, scale: unitScale, forceSign: true });
  const rawSignedFmtObj = createFormat({ decimals: digits, scale: 1, forceSign: true });
  const unsignedFmtObj = createFormat({ decimals: digits, scale: unitScale });
  const rawUnsignedFmtObj = createFormat({ decimals: digits, scale: 1 });
  const sFmt = (v: number) => signedFmtObj.format(v);
  const rawSFmt = (v: number) => rawSignedFmtObj.format(v);
  const uFmt = (v: number) => unsignedFmtObj.format(v);
  const rawUFmt = (v: number) => rawUnsignedFmtObj.format(v);
  const nativeCornersParam =
    params.custom?.nativeCorners ?? (params as Record<string, unknown>).nativeCorners;
  const nativeCornersEnabled = nativeCornersParam !== false;

  const unitKeyword = outputUnit === 'in' ? 'INCH' : 'MM';
  const customProgName =
    params.custom?.programName ?? (params as Record<string, unknown>).programName;
  const progName = sanitizeProgramName(
    typeof customProgName === 'string' && customProgName.trim() ? customProgName : program.name,
  );

  const writer = new PostWriter({
    formatLine: (line, lineNumber) => `${lineNumber - 1} ${line}`,
  });
  for (const w of lowered.warnings) {
    writer.warn(w);
  }

  writer.writeLine(`BEGIN PGM ${progName} ${unitKeyword}`);

  if (program.stock?.type === 'box') {
    const { min, max } = program.stock;
    writer.writeLine(
      `BLK FORM 0.1 Z X${sFmt(min.x)} Y${sFmt(min.y)} Z${sFmt(min.z)}`,
    );
    writer.writeLine(
      `BLK FORM 0.2 X${sFmt(max.x)} Y${sFmt(max.y)} Z${sFmt(max.z)}`,
    );
  } else if (program.stock?.type === 'cylinder') {
    if (isLegacyTnc) {
      writer.warn(
        `BLK FORM CYLINDER is not supported on ${flavour.toUpperCase()}; cylinder stock kept in model only.`,
      );
    } else {
      const { center, radius, height, axis } = program.stock;
      const axisCenter = axis === 'X' ? center.x : axis === 'Y' ? center.y : center.z;
      const dist = axisCenter + height / 2;
      writer.writeLine(
        `BLK FORM CYLINDER ${axis} R${uFmt(radius)} L${uFmt(height)} DIST${sFmt(dist)}`,
      );
    }
  }

  if (program.tools && program.tools.length > 0) {
    for (const tool of program.tools) {
      if (tool.number > 0) {
        const len = tool.length ?? 0;
        const rad = (tool.diameter ?? 0) / 2;
        writer.writeLine(`TOOL DEF ${tool.number} L${sFmt(len)} R${sFmt(rad)}`);
      }
    }
  }

  if (params.initCode) {
    for (const line of params.initCode) {
      if (line.trim()) writer.writeLine(line.trim());
    }
  }

  const modal = new IgmModalTracker({ units: outputUnit });
  let activeComp: RadiusComp = 'R0';
  let currentDistMode: 'absolute' | 'incremental' = 'absolute';
  let curX = 0;
  let curY = 0;
  let curZ = 0;
  let mainEnded = false;
  const staticParams: Record<string, number> = {};

  const formatFeedWord = (feed: IgmExpr | undefined): string | null => {
    if (!feed) return null;
    const feedStr = formatHhUnsigned(feed, uFmt);
    return modal.trackFeed(feedStr) ? `F${feedStr}` : null;
  };

  const appendMotionMCodes = (
    parts: Array<string | null>,
    mCodes: readonly number[] | undefined,
    isSub: boolean,
  ) => {
    if (!mCodes || mCodes.length === 0) return;
    const { before, during, after } = partitionMCodesByTiming(mCodes, 'heidenhain');
    for (const m of [...before, ...during, ...after]) {
      if (!isSub && (m === 2 || m === 30)) mainEnded = true;
      if (modal.shouldEmitMCode(m)) {
        parts.push(`M${m}`);
      }
    }
  };

  const emitParamAssign = (target: number | string, expr: IgmExpr, srcLine?: number) => {
    const q = `Q${target}`;
    if (expr.type === 'binary' && isAtomicExpr(expr.left) && isAtomicExpr(expr.right)) {
      const fnMap: Partial<Record<typeof expr.op, { fn: number; sym: string }>> = {
        '+': { fn: 1, sym: '+' },
        '-': { fn: 2, sym: '-' },
        '*': { fn: 3, sym: '*' },
        '/': { fn: 4, sym: 'DIV' },
      };
      const mapped = fnMap[expr.op];
      if (mapped) {
        writer.writeLine(
          `FN ${mapped.fn}: ${q} = ${formatHhAtom(expr.left, sFmt)} ${mapped.sym} ${formatHhAtom(expr.right, sFmt)}`,
          srcLine,
        );
        return;
      }
    }
    if (expr.type === 'call' && expr.args.every(isAtomicExpr)) {
      const a0 = expr.args[0] ? formatHhAtom(expr.args[0], sFmt) : '+0';
      const a1 = expr.args[1] ? formatHhAtom(expr.args[1], sFmt) : '+0';
      if (expr.fn === 'sqrt') {
        writer.writeLine(`FN 5: ${q} = SQRT ${a0}`, srcLine);
        return;
      }
      if (expr.fn === 'sin') {
        writer.writeLine(`FN 6: ${q} = SIN ${a0}`, srcLine);
        return;
      }
      if (expr.fn === 'cos') {
        writer.writeLine(`FN 7: ${q} = COS ${a0}`, srcLine);
        return;
      }
      if (expr.fn === 'hypot') {
        writer.writeLine(`FN 8: ${q} = ${a0} LEN ${a1}`, srcLine);
        return;
      }
    }
    if (isAtomicExpr(expr)) {
      writer.writeLine(`FN 0: ${q} = ${formatHhAtom(expr, sFmt)}`, srcLine);
      return;
    }
    writer.writeLine(`${q} = ${formatHhFormula(expr, uFmt)}`, srcLine);
  };

  const emitOpList = (ops: IgmOp[], isSub: boolean) => {
    let lastDrillDefKey: string | null = null;
    for (let opIdx = 0; opIdx < ops.length; opIdx++) {
      const op = ops[opIdx]!;
      const srcLine = getSourceLine(op.sourceRef);
      const nextOp = ops[opIdx + 1];
      const pendingCorner =
        nativeCornersEnabled &&
        (op.type === 'linear' || op.type === 'arc') &&
        nextOp &&
        (nextOp.type === 'linear' || nextOp.type === 'arc') &&
        nextOp.cornerFeature
          ? nextOp.cornerFeature
          : undefined;

      switch (op.type) {
        case 'distance_mode':
          currentDistMode = op.mode;
          modal.commitDistanceMode(op.mode);
          break;
        case 'radius_comp':
          activeComp = igmCompToHh(op.mode);
          modal.commitRadiusComp(op.mode);
          break;
        case 'tool_change': {
          const parts: Array<string | null> = ['TOOL CALL', String(op.tool), 'Z'];
          if (op.spindleSpeed) {
            const sStr = formatHhUnsigned(op.spindleSpeed, rawUFmt);
            parts.push(`S${sStr}`);
            modal.commitSpindleSpeed(sStr);
          }
          if (op.feed) {
            const fStr = formatHhUnsigned(op.feed, uFmt);
            parts.push(`F${fStr}`);
            modal.commitFeed(fStr);
          }
          modal.commitTool(op.tool);
          writer.writeBlock(parts, srcLine);
          break;
        }
        case 'spindle': {
          const speedStr = op.speed ? formatHhUnsigned(op.speed, uFmt) : undefined;
          if (modal.trackSpindle(op.state, speedStr)) {
            if (op.state === 'off') {
              writer.writeLine('M5', srcLine);
            } else {
              writer.writeLine(op.state === 'cw' ? 'M3' : 'M4', srcLine);
            }
          }
          break;
        }
        case 'param_assign':
          emitParamAssign(op.target, op.expr, srcLine);
          staticParams[String(op.target)] = evalIgmExpr(op.expr, staticParams);
          break;
        case 'rapid':
        case 'linear': {
          if (op.comp !== undefined) {
            activeComp = igmCompToHh(op.comp);
            modal.commitRadiusComp(op.comp);
          }
          const parts: Array<string | null> = ['L'];
          for (const ax of AXIS_ORDER) {
            const spec = op.axes[ax];
            if (!spec && !(pendingCorner && (ax === 'x' || ax === 'y'))) continue;
            const axisFmt = ax === 'a' || ax === 'b' || ax === 'c' ? rawSFmt : sFmt;
            if (pendingCorner && ax === 'x') {
              parts.push(`X${sFmt(pendingCorner.cornerX)}`);
              curX = pendingCorner.cornerX;
              continue;
            }
            if (pendingCorner && ax === 'y') {
              parts.push(`Y${sFmt(pendingCorner.cornerY)}`);
              curY = pendingCorner.cornerY;
              continue;
            }
            if (!spec) continue;
            const isInc = spec.incremental ?? currentDistMode === 'incremental';
            const prefix = `${isInc ? 'I' : ''}${ax.toUpperCase()}`;
            parts.push(`${prefix}${formatHhAtom(spec.value, axisFmt)}`);
            const numVal = evalIgmExpr(spec.value, staticParams);
            if (ax === 'x') curX = isInc ? curX + numVal : numVal;
            if (ax === 'y') curY = isInc ? curY + numVal : numVal;
            if (ax === 'z') curZ = isInc ? curZ + numVal : numVal;
          }
          parts.push(activeComp);
          if (op.type === 'rapid') {
            parts.push('FMAX');
          } else {
            parts.push(formatFeedWord(op.feed));
          }
          appendMotionMCodes(parts, op.mCodes, isSub);
          writer.writeBlock(parts, srcLine);
          if (pendingCorner) {
            if (pendingCorner.kind === 'fillet') {
              writer.writeLine(`RND R${uFmt(pendingCorner.radius)}`, srcLine);
            } else {
              writer.writeLine(`CHF ${uFmt(pendingCorner.size)}`, srcLine);
            }
            opIdx++;
          }
          break;
        }
        case 'arc': {
          if (op.comp !== undefined) {
            activeComp = igmCompToHh(op.comp);
            modal.commitRadiusComp(op.comp);
          }
          if (op.plane && op.plane !== 'XY') {
            writer.warn(
              `Heidenhain postprocessor linearized a ${op.plane}-plane arc into L blocks (only XY/G17 arcs are emitted natively).`,
            );
            const endX = op.axes.x ? evalIgmExpr(op.axes.x.value, staticParams) : curX;
            const endY = op.axes.y ? evalIgmExpr(op.axes.y.value, staticParams) : curY;
            const endZ = op.axes.z ? evalIgmExpr(op.axes.z.value, staticParams) : curZ;
            const parts: Array<string | null> = [
              'L',
              `X${sFmt(endX)}`,
              `Y${sFmt(endY)}`,
              `Z${sFmt(endZ)}`,
              activeComp,
              formatFeedWord(op.feed),
            ];
            writer.writeBlock(parts, srcLine);
            curX = endX;
            curY = endY;
            curZ = endZ;
            break;
          }
          const dr = op.clockwise ? 'DR-' : 'DR+';
          if (op.centerMode === 'radius' && op.radius) {
            const parts: Array<string | null> = ['CR'];
            for (const ax of ['x', 'y', 'z'] as const) {
              const spec = op.axes[ax];
              if (!spec) continue;
              const isInc = spec.incremental ?? currentDistMode === 'incremental';
              parts.push(`${isInc ? 'I' : ''}${ax.toUpperCase()}${formatHhAtom(spec.value, sFmt)}`);
            }
            parts.push(`R${formatHhAtom(op.radius, sFmt)}`, dr, activeComp);
            parts.push(formatFeedWord(op.feed));
            appendMotionMCodes(parts, op.mCodes, isSub);
            writer.writeBlock(parts, srcLine);
          } else {
            let cx = curX;
            let cy = curY;
            if (op.centerMode === 'absolute' && op.center) {
              cx = op.center.x ? evalIgmExpr(op.center.x, staticParams) : curX;
              cy = op.center.y ? evalIgmExpr(op.center.y, staticParams) : curY;
            } else if (op.center) {
              cx = curX + (op.center.x ? evalIgmExpr(op.center.x, staticParams) : 0);
              cy = curY + (op.center.y ? evalIgmExpr(op.center.y, staticParams) : 0);
            }
            writer.writeLine(`CC X${sFmt(cx)} Y${sFmt(cy)}`, srcLine);

            const parts: Array<string | null> = ['C'];
            for (const ax of ['x', 'y', 'z'] as const) {
              const spec = op.axes[ax];
              if (!spec) continue;
              const isInc = spec.incremental ?? currentDistMode === 'incremental';
              parts.push(`${isInc ? 'I' : ''}${ax.toUpperCase()}${formatHhAtom(spec.value, sFmt)}`);
            }
            parts.push(dr, activeComp);
            parts.push(formatFeedWord(op.feed));
            appendMotionMCodes(parts, op.mCodes, isSub);
            writer.writeBlock(parts, srcLine);
          }

          for (const ax of ['x', 'y', 'z'] as const) {
            const spec = op.axes[ax];
            if (!spec) continue;
            const numVal = evalIgmExpr(spec.value, staticParams);
            const isInc = spec.incremental ?? currentDistMode === 'incremental';
            if (ax === 'x') curX = isInc ? curX + numVal : numVal;
            if (ax === 'y') curY = isInc ? curY + numVal : numVal;
            if (ax === 'z') curZ = isInc ? curZ + numVal : numVal;
          }
          if (pendingCorner) {
            if (pendingCorner.kind === 'fillet') {
              writer.writeLine(`RND R${uFmt(pendingCorner.radius)}`, srcLine);
            } else {
              writer.writeLine(`CHF ${uFmt(pendingCorner.size)}`, srcLine);
            }
            curX = pendingCorner.cornerX;
            curY = pendingCorner.cornerY;
            opIdx++;
          }
          break;
        }
        case 'cycle': {
          const c = op.cycle;
          const emitDrillCyclDef = (drill: IgmDrillCycleSpec) => {
            const surfVal = evalIgmExpr(drill.surfaceZ, staticParams);
            const retractVal = evalIgmExpr(drill.retractZ, staticParams);
            const clearance = Math.max(0.5, retractVal - surfVal);
            const depthVal = evalIgmExpr(drill.depth, staticParams);
            const signedDepth = depthVal <= 0 ? depthVal : -depthVal;
            const peckVal =
              drill.kind === 'peck_drill'
                ? Math.abs(evalIgmExpr(drill.peckDepth, staticParams))
                : Math.abs(signedDepth);
            const dwellVal =
              drill.kind === 'drill' && drill.dwellSec
                ? Math.max(0, evalIgmExpr(drill.dwellSec, staticParams))
                : 0;
            const feedVal = Math.abs(evalIgmExpr(drill.feed, staticParams)) || 200;

            const defKey = `${isLegacyTnc ? 'c1' : 'c200'}:${uFmt(clearance)}:${sFmt(signedDepth)}:${uFmt(peckVal)}:${uFmt(dwellVal)}:${uFmt(feedVal)}:${sFmt(surfVal)}`;
            if (lastDrillDefKey === defKey) return;
            lastDrillDefKey = defKey;

            if (isLegacyTnc) {
              writer.writeLine('CYCL DEF 1.0 PECKING', srcLine);
              writer.writeLine(`CYCL DEF 1.1 SET UP ${sFmt(-clearance)}`, srcLine);
              writer.writeLine(`CYCL DEF 1.2 DEPTH ${sFmt(signedDepth)}`, srcLine);
              writer.writeLine(`CYCL DEF 1.3 PECKG ${sFmt(-peckVal)}`, srcLine);
              writer.writeLine(`CYCL DEF 1.4 DWELL ${uFmt(dwellVal)}`, srcLine);
              writer.writeLine(`CYCL DEF 1.5 F${uFmt(feedVal)}`, srcLine);
            } else {
              writer.writeLine('CYCL DEF 200 DRILLING ~', srcLine);
              writer.writeLine(`  Q200=${uFmt(clearance)} ;SET-UP CLEARANCE ~`, srcLine);
              writer.writeLine(`  Q201=${sFmt(signedDepth)} ;DEPTH ~`, srcLine);
              writer.writeLine(`  Q206=${uFmt(feedVal)} ;FEED RATE FOR PLNGNG ~`, srcLine);
              writer.writeLine(`  Q202=${uFmt(peckVal)} ;PLUNGING DEPTH ~`, srcLine);
              writer.writeLine(`  Q203=${sFmt(surfVal)} ;SURFACE COORDINATE ~`, srcLine);
              writer.writeLine(`  Q204=${uFmt(clearance)} ;2ND SET-UP CLEARANCE`, srcLine);
            }
          };

          if (c.kind === 'drill' || c.kind === 'peck_drill') {
            emitDrillCyclDef(c);
            if (op.at && (op.at.x || op.at.y)) {
              const posParts: Array<string | null> = ['L'];
              if (op.at.x) {
                const isInc = op.at.x.incremental ?? currentDistMode === 'incremental';
                posParts.push(`${isInc ? 'I' : ''}X${formatHhAtom(op.at.x.value, sFmt)}`);
                const numVal = evalIgmExpr(op.at.x.value, staticParams);
                curX = isInc ? curX + numVal : numVal;
              }
              if (op.at.y) {
                const isInc = op.at.y.incremental ?? currentDistMode === 'incremental';
                posParts.push(`${isInc ? 'I' : ''}Y${formatHhAtom(op.at.y.value, sFmt)}`);
                const numVal = evalIgmExpr(op.at.y.value, staticParams);
                curY = isInc ? curY + numVal : numVal;
              }
              posParts.push('R0', 'FMAX', 'M99');
              writer.writeBlock(posParts, srcLine);
            } else {
              writer.writeLine('CYCL CALL', srcLine);
            }
          } else if (c.kind === 'bolt_circle') {
            emitDrillCyclDef(c.drill);
            const cx = evalIgmExpr(c.centerX, staticParams);
            const cy = evalIgmExpr(c.centerY, staticParams);
            const dia = Math.abs(evalIgmExpr(c.radius, staticParams)) * 2;
            const startAngle = evalIgmExpr(c.startAngleDeg, staticParams);
            const holeCount = Math.max(1, Math.round(evalIgmExpr(c.holeCount, staticParams)));
            const angleStep = c.angleStepDeg
              ? evalIgmExpr(c.angleStepDeg, staticParams)
              : 360 / holeCount;

            writer.writeLine('CYCL DEF 220 POLAR PATTERN ~', srcLine);
            writer.writeLine(`  Q216=${sFmt(cx)} ;CENTER IN 1ST AXIS ~`, srcLine);
            writer.writeLine(`  Q217=${sFmt(cy)} ;CENTER IN 2ND AXIS ~`, srcLine);
            writer.writeLine(`  Q244=${uFmt(dia)} ;PITCH CIRCLE DIAMETER ~`, srcLine);
            writer.writeLine(`  Q245=${sFmt(startAngle)} ;STARTING ANGLE ~`, srcLine);
            writer.writeLine(`  Q241=${holeCount} ;NUMBER OF OPERATIONS ~`, srcLine);
            writer.writeLine(`  Q247=${sFmt(angleStep)} ;ANGLE STEP`, srcLine);
            writer.writeLine('CYCL CALL', srcLine);
          } else if (c.kind === 'rect_pocket') {
            const cx = evalIgmExpr(c.centerX, staticParams);
            const cy = evalIgmExpr(c.centerY, staticParams);
            const lengthX = Math.abs(evalIgmExpr(c.lengthX, staticParams));
            const widthY = Math.abs(evalIgmExpr(c.widthY, staticParams));
            const cornerRadius = c.cornerRadius
              ? Math.max(0, evalIgmExpr(c.cornerRadius, staticParams))
              : 0;
            const surfVal = evalIgmExpr(c.surfaceZ, staticParams);
            const retractVal = evalIgmExpr(c.retractZ, staticParams);
            const clearance = Math.max(0.5, retractVal - surfVal);
            const depthVal = evalIgmExpr(c.depth, staticParams);
            const signedDepth = depthVal <= 0 ? depthVal : -depthVal;
            const stepDown = c.stepDown
              ? Math.abs(evalIgmExpr(c.stepDown, staticParams))
              : Math.abs(signedDepth);
            const feedVal = Math.abs(evalIgmExpr(c.feed, staticParams)) || 500;
            const plungeFeedVal = c.plungeFeed
              ? Math.abs(evalIgmExpr(c.plungeFeed, staticParams)) || feedVal
              : feedVal;

            if (Math.hypot(cx - curX, cy - curY) > 1e-6) {
              writer.writeBlock(['L', `X${sFmt(cx)}`, `Y${sFmt(cy)}`, 'R0', 'FMAX'], srcLine);
              curX = cx;
              curY = cy;
            }
            if (isLegacyTnc) {
              const dr = c.clockwise ? 'DR-' : 'DR+';
              const toolDia = c.toolDiameter
                ? Math.max(0, Math.abs(evalIgmExpr(c.toolDiameter, staticParams)))
                : 0;
              const toolR = toolDia / 2;
              const needsRoundedFinish = cornerRadius > toolR + 0.05;

              if (!needsRoundedFinish) {
                writer.writeLine('CYCL DEF 4.0 POCKET MILLING', srcLine);
                writer.writeLine(`CYCL DEF 4.1 SET UP ${sFmt(-clearance)}`, srcLine);
                writer.writeLine(`CYCL DEF 4.2 DEPTH ${sFmt(signedDepth)}`, srcLine);
                writer.writeLine(
                  `CYCL DEF 4.3 PLNGNG ${sFmt(-stepDown)} F${uFmt(plungeFeedVal)}`,
                  srcLine,
                );
                writer.writeLine(`CYCL DEF 4.4 X ${uFmt(lengthX)}`, srcLine);
                writer.writeLine(`CYCL DEF 4.5 Y ${uFmt(widthY)}`, srcLine);
                writer.writeLine(`CYCL DEF 4.6 F${uFmt(feedVal)} ${dr}`, srcLine);
                writer.writeLine('CYCL CALL', srcLine);
              } else {
                // Legacy TNC 155/145 CYCL DEF 4 has no corner-radius parameter:
                // 1) Rough out the largest inscribed 90-degree rectangle with CYCL DEF 4
                // 2) Finish the rounded walls with compact L + CC/C contour passes
                const effR = cornerRadius - toolR;
                const inset = (1 - Math.SQRT1_2) * effR + 0.05;
                const innerX = lengthX - 2 * inset;
                const innerY = widthY - 2 * inset;
                const canRoughWithCycle = innerX > toolDia + 0.2 && innerY > toolDia + 0.2;

                if (canRoughWithCycle) {
                  writer.writeLine('CYCL DEF 4.0 POCKET MILLING', srcLine);
                  writer.writeLine(`CYCL DEF 4.1 SET UP ${sFmt(-clearance)}`, srcLine);
                  writer.writeLine(`CYCL DEF 4.2 DEPTH ${sFmt(signedDepth)}`, srcLine);
                  writer.writeLine(
                    `CYCL DEF 4.3 PLNGNG ${sFmt(-stepDown)} F${uFmt(plungeFeedVal)}`,
                    srcLine,
                  );
                  writer.writeLine(`CYCL DEF 4.4 X ${uFmt(innerX)}`, srcLine);
                  writer.writeLine(`CYCL DEF 4.5 Y ${uFmt(innerY)}`, srcLine);
                  writer.writeLine(`CYCL DEF 4.6 F${uFmt(feedVal)} ${dr}`, srcLine);
                  writer.writeLine('CYCL CALL', srcLine);
                }

                const stepOverVal = c.stepOver
                  ? Math.max(0.1, Math.abs(evalIgmExpr(c.stepOver, staticParams)))
                  : Math.max(0.5, toolDia > 0 ? toolDia * 0.5 : 2);
                const finishAllow = c.finishAllowance
                  ? Math.max(0, evalIgmExpr(c.finishAllowance, staticParams))
                  : 0;
                const hx = Math.max(0, lengthX / 2 - toolR - finishAllow);
                const hy = Math.max(0, widthY / 2 - toolR - finishAllow);
                const rc = Math.max(0, cornerRadius - toolR - finishAllow);
                const radialSpan = canRoughWithCycle ? inset : Math.min(hx, hy);
                const radialSteps = Math.max(1, Math.ceil(radialSpan / stepOverVal));

                const absDepth = Math.abs(signedDepth);
                const zStep = Math.max(0.05, stepDown);
                const zLevels: number[] = [];
                for (let d = zStep; d < absDepth - 1e-6; d += zStep) {
                  zLevels.push(surfVal - d);
                }
                zLevels.push(surfVal - absDepth);

                const emitRoundedContour = (px: number, py: number, pr: number) => {
                  writer.writeBlock(
                    ['L', `X${sFmt(cx)}`, `Y${sFmt(cy - py)}`, 'R0', `F${uFmt(feedVal)}`],
                    srcLine,
                  );
                  if (!c.clockwise) {
                    // Climb (CCW / DR+)
                    writer.writeBlock(
                      ['L', `X${sFmt(cx + px - pr)}`, `Y${sFmt(cy - py)}`, 'R0', `F${uFmt(feedVal)}`],
                      srcLine,
                    );
                    if (pr > 1e-4) {
                      writer.writeBlock(
                        ['CC', `X${sFmt(cx + px - pr)}`, `Y${sFmt(cy - py + pr)}`],
                        srcLine,
                      );
                      writer.writeBlock(
                        ['C', `X${sFmt(cx + px)}`, `Y${sFmt(cy - py + pr)}`, 'DR+', 'R0', `F${uFmt(feedVal)}`],
                        srcLine,
                      );
                    }
                    writer.writeBlock(
                      ['L', `X${sFmt(cx + px)}`, `Y${sFmt(cy + py - pr)}`, 'R0', `F${uFmt(feedVal)}`],
                      srcLine,
                    );
                    if (pr > 1e-4) {
                      writer.writeBlock(
                        ['CC', `X${sFmt(cx + px - pr)}`, `Y${sFmt(cy + py - pr)}`],
                        srcLine,
                      );
                      writer.writeBlock(
                        ['C', `X${sFmt(cx + px - pr)}`, `Y${sFmt(cy + py)}`, 'DR+', 'R0', `F${uFmt(feedVal)}`],
                        srcLine,
                      );
                    }
                    writer.writeBlock(
                      ['L', `X${sFmt(cx - px + pr)}`, `Y${sFmt(cy + py)}`, 'R0', `F${uFmt(feedVal)}`],
                      srcLine,
                    );
                    if (pr > 1e-4) {
                      writer.writeBlock(
                        ['CC', `X${sFmt(cx - px + pr)}`, `Y${sFmt(cy + py - pr)}`],
                        srcLine,
                      );
                      writer.writeBlock(
                        ['C', `X${sFmt(cx - px)}`, `Y${sFmt(cy + py - pr)}`, 'DR+', 'R0', `F${uFmt(feedVal)}`],
                        srcLine,
                      );
                    }
                    writer.writeBlock(
                      ['L', `X${sFmt(cx - px)}`, `Y${sFmt(cy - py + pr)}`, 'R0', `F${uFmt(feedVal)}`],
                      srcLine,
                    );
                    if (pr > 1e-4) {
                      writer.writeBlock(
                        ['CC', `X${sFmt(cx - px + pr)}`, `Y${sFmt(cy - py + pr)}`],
                        srcLine,
                      );
                      writer.writeBlock(
                        ['C', `X${sFmt(cx - px + pr)}`, `Y${sFmt(cy - py)}`, 'DR+', 'R0', `F${uFmt(feedVal)}`],
                        srcLine,
                      );
                    }
                    writer.writeBlock(
                      ['L', `X${sFmt(cx)}`, `Y${sFmt(cy - py)}`, 'R0', `F${uFmt(feedVal)}`],
                      srcLine,
                    );
                  } else {
                    // Conventional (CW / DR-)
                    writer.writeBlock(
                      ['L', `X${sFmt(cx - px + pr)}`, `Y${sFmt(cy - py)}`, 'R0', `F${uFmt(feedVal)}`],
                      srcLine,
                    );
                    if (pr > 1e-4) {
                      writer.writeBlock(
                        ['CC', `X${sFmt(cx - px + pr)}`, `Y${sFmt(cy - py + pr)}`],
                        srcLine,
                      );
                      writer.writeBlock(
                        ['C', `X${sFmt(cx - px)}`, `Y${sFmt(cy - py + pr)}`, 'DR-', 'R0', `F${uFmt(feedVal)}`],
                        srcLine,
                      );
                    }
                    writer.writeBlock(
                      ['L', `X${sFmt(cx - px)}`, `Y${sFmt(cy + py - pr)}`, 'R0', `F${uFmt(feedVal)}`],
                      srcLine,
                    );
                    if (pr > 1e-4) {
                      writer.writeBlock(
                        ['CC', `X${sFmt(cx - px + pr)}`, `Y${sFmt(cy + py - pr)}`],
                        srcLine,
                      );
                      writer.writeBlock(
                        ['C', `X${sFmt(cx - px + pr)}`, `Y${sFmt(cy + py)}`, 'DR-', 'R0', `F${uFmt(feedVal)}`],
                        srcLine,
                      );
                    }
                    writer.writeBlock(
                      ['L', `X${sFmt(cx + px - pr)}`, `Y${sFmt(cy + py)}`, 'R0', `F${uFmt(feedVal)}`],
                      srcLine,
                    );
                    if (pr > 1e-4) {
                      writer.writeBlock(
                        ['CC', `X${sFmt(cx + px - pr)}`, `Y${sFmt(cy + py - pr)}`],
                        srcLine,
                      );
                      writer.writeBlock(
                        ['C', `X${sFmt(cx + px)}`, `Y${sFmt(cy + py - pr)}`, 'DR-', 'R0', `F${uFmt(feedVal)}`],
                        srcLine,
                      );
                    }
                    writer.writeBlock(
                      ['L', `X${sFmt(cx + px)}`, `Y${sFmt(cy - py + pr)}`, 'R0', `F${uFmt(feedVal)}`],
                      srcLine,
                    );
                    if (pr > 1e-4) {
                      writer.writeBlock(
                        ['CC', `X${sFmt(cx + px - pr)}`, `Y${sFmt(cy - py + pr)}`],
                        srcLine,
                      );
                      writer.writeBlock(
                        ['C', `X${sFmt(cx + px - pr)}`, `Y${sFmt(cy - py)}`, 'DR-', 'R0', `F${uFmt(feedVal)}`],
                        srcLine,
                      );
                    }
                    writer.writeBlock(
                      ['L', `X${sFmt(cx)}`, `Y${sFmt(cy - py)}`, 'R0', `F${uFmt(feedVal)}`],
                      srcLine,
                    );
                  }
                };

                for (const passZ of zLevels) {
                  // Plunge safely inside the already-roughed center
                  writer.writeBlock(['L', `X${sFmt(cx)}`, `Y${sFmt(cy)}`, 'R0', 'FMAX'], srcLine);
                  writer.writeBlock(
                    ['L', `Z${sFmt(passZ)}`, 'R0', `F${uFmt(plungeFeedVal)}`],
                    srcLine,
                  );
                  for (let stepIdx = radialSteps - 1; stepIdx >= 0; stepIdx--) {
                    const rem = (stepIdx * radialSpan) / radialSteps;
                    const px = Math.max(0.05, hx - rem);
                    const py = Math.max(0.05, hy - rem);
                    const pr = Math.min(Math.min(px, py), Math.max(0, rc - rem));
                    emitRoundedContour(px, py, pr);
                  }
                  writer.writeBlock(
                    ['L', `X${sFmt(cx)}`, `Y${sFmt(cy)}`, 'R0', `F${uFmt(feedVal)}`],
                    srcLine,
                  );
                }
                writer.writeBlock(['L', `Z${sFmt(retractVal)}`, 'R0', 'FMAX'], srcLine);
                curX = cx;
                curY = cy;
              }
            } else {
              writer.writeLine('CYCL DEF 251 RECTANGULAR POCKET ~', srcLine);
              writer.writeLine(`  Q218=${uFmt(lengthX)} ;FIRST SIDE LENGTH ~`, srcLine);
              writer.writeLine(`  Q219=${uFmt(widthY)} ;SECOND SIDE LENGTH ~`, srcLine);
              writer.writeLine(`  Q220=${uFmt(cornerRadius)} ;CORNER RADIUS ~`, srcLine);
              writer.writeLine(`  Q200=${uFmt(clearance)} ;SET-UP CLEARANCE ~`, srcLine);
              writer.writeLine(`  Q201=${sFmt(signedDepth)} ;DEPTH ~`, srcLine);
              writer.writeLine(`  Q202=${uFmt(stepDown)} ;PLUNGING DEPTH ~`, srcLine);
              writer.writeLine(`  Q203=${sFmt(surfVal)} ;SURFACE COORDINATE ~`, srcLine);
              writer.writeLine(`  Q204=${uFmt(clearance)} ;2ND SET-UP CLEARANCE ~`, srcLine);
              writer.writeLine(`  Q206=${uFmt(plungeFeedVal)} ;FEED RATE FOR PLNGNG ~`, srcLine);
              writer.writeLine(`  Q207=${uFmt(feedVal)} ;FEED RATE FOR MILLING`, srcLine);
              writer.writeLine('CYCL CALL', srcLine);
            }
          } else if (c.kind === 'circ_pocket') {
            const cx = evalIgmExpr(c.centerX, staticParams);
            const cy = evalIgmExpr(c.centerY, staticParams);
            const radius = Math.abs(evalIgmExpr(c.radius, staticParams));
            const dia = radius * 2;
            const surfVal = evalIgmExpr(c.surfaceZ, staticParams);
            const retractVal = evalIgmExpr(c.retractZ, staticParams);
            const clearance = Math.max(0.5, retractVal - surfVal);
            const depthVal = evalIgmExpr(c.depth, staticParams);
            const signedDepth = depthVal <= 0 ? depthVal : -depthVal;
            const stepDown = c.stepDown
              ? Math.abs(evalIgmExpr(c.stepDown, staticParams))
              : Math.abs(signedDepth);
            const feedVal = Math.abs(evalIgmExpr(c.feed, staticParams)) || 500;
            const plungeFeedVal = c.plungeFeed
              ? Math.abs(evalIgmExpr(c.plungeFeed, staticParams)) || feedVal
              : feedVal;

            if (Math.hypot(cx - curX, cy - curY) > 1e-6) {
              writer.writeBlock(['L', `X${sFmt(cx)}`, `Y${sFmt(cy)}`, 'R0', 'FMAX'], srcLine);
              curX = cx;
              curY = cy;
            }
            if (isLegacyTnc) {
              const dr = c.clockwise ? 'DR-' : 'DR+';
              writer.writeLine('CYCL DEF 5.0 CIRCULAR POCKET', srcLine);
              writer.writeLine(`CYCL DEF 5.1 SET UP ${sFmt(-clearance)}`, srcLine);
              writer.writeLine(`CYCL DEF 5.2 DEPTH ${sFmt(signedDepth)}`, srcLine);
              writer.writeLine(
                `CYCL DEF 5.3 PLNGNG ${sFmt(-stepDown)} F${uFmt(plungeFeedVal)}`,
                srcLine,
              );
              writer.writeLine(`CYCL DEF 5.4 RADIUS ${uFmt(radius)}`, srcLine);
              writer.writeLine(`CYCL DEF 5.5 F${uFmt(feedVal)} ${dr}`, srcLine);
              writer.writeLine('CYCL CALL', srcLine);
            } else {
              writer.writeLine('CYCL DEF 252 CIRCULAR POCKET ~', srcLine);
              writer.writeLine(`  Q223=${uFmt(dia)} ;CIRCLE DIAMETER ~`, srcLine);
              writer.writeLine(`  Q200=${uFmt(clearance)} ;SET-UP CLEARANCE ~`, srcLine);
              writer.writeLine(`  Q201=${sFmt(signedDepth)} ;DEPTH ~`, srcLine);
              writer.writeLine(`  Q202=${uFmt(stepDown)} ;PLUNGING DEPTH ~`, srcLine);
              writer.writeLine(`  Q203=${sFmt(surfVal)} ;SURFACE COORDINATE ~`, srcLine);
              writer.writeLine(`  Q204=${uFmt(clearance)} ;2ND SET-UP CLEARANCE ~`, srcLine);
              writer.writeLine(`  Q206=${uFmt(plungeFeedVal)} ;FEED RATE FOR PLNGNG ~`, srcLine);
              writer.writeLine(`  Q207=${uFmt(feedVal)} ;FEED RATE FOR MILLING`, srcLine);
              writer.writeLine('CYCL CALL', srcLine);
            }
          } else if (c.kind === 'tap') {
            const surfVal = evalIgmExpr(c.surfaceZ, staticParams);
            const retractVal = evalIgmExpr(c.retractZ, staticParams);
            const clearance = Math.max(0.5, retractVal - surfVal);
            const depthVal = evalIgmExpr(c.depth, staticParams);
            const signedDepth = depthVal <= 0 ? depthVal : -depthVal;
            const rawPitch = c.pitch ? Math.abs(evalIgmExpr(c.pitch, staticParams)) : 1;
            const signedPitch = c.leftHand ? -rawPitch : rawPitch;

            writer.writeLine('CYCL DEF 207 RIGID TAPPING ~', srcLine);
            writer.writeLine(`  Q200=${uFmt(clearance)} ;SET-UP CLEARANCE ~`, srcLine);
            writer.writeLine(`  Q201=${sFmt(signedDepth)} ;DEPTH ~`, srcLine);
            writer.writeLine(`  Q239=${sFmt(signedPitch)} ;PITCH ~`, srcLine);
            writer.writeLine(`  Q203=${sFmt(surfVal)} ;SURFACE COORDINATE ~`, srcLine);
            writer.writeLine(`  Q204=${uFmt(clearance)} ;2ND SET-UP CLEARANCE`, srcLine);
            if (op.at && (op.at.x || op.at.y)) {
              const posParts: Array<string | null> = ['L'];
              if (op.at.x) {
                const isInc = op.at.x.incremental ?? currentDistMode === 'incremental';
                posParts.push(`${isInc ? 'I' : ''}X${formatHhAtom(op.at.x.value, sFmt)}`);
                const numVal = evalIgmExpr(op.at.x.value, staticParams);
                curX = isInc ? curX + numVal : numVal;
              }
              if (op.at.y) {
                const isInc = op.at.y.incremental ?? currentDistMode === 'incremental';
                posParts.push(`${isInc ? 'I' : ''}Y${formatHhAtom(op.at.y.value, sFmt)}`);
                const numVal = evalIgmExpr(op.at.y.value, staticParams);
                curY = isInc ? curY + numVal : numVal;
              }
              posParts.push('R0', 'FMAX', 'M99');
              writer.writeBlock(posParts, srcLine);
            } else {
              writer.writeLine('CYCL CALL', srcLine);
            }
          } else if (c.kind === 'bore') {
            const surfVal = evalIgmExpr(c.surfaceZ, staticParams);
            const retractVal = evalIgmExpr(c.retractZ, staticParams);
            const clearance = Math.max(0.5, retractVal - surfVal);
            const depthVal = evalIgmExpr(c.depth, staticParams);
            const signedDepth = depthVal <= 0 ? depthVal : -depthVal;
            const feedVal = Math.abs(evalIgmExpr(c.feed, staticParams)) || 200;
            const dwellVal = c.dwellSec ? Math.max(0, evalIgmExpr(c.dwellSec, staticParams)) : 0;
            const retractFeedVal = c.retractFeed
              ? Math.abs(evalIgmExpr(c.retractFeed, staticParams))
              : feedVal;

            writer.writeLine('CYCL DEF 201 REAMING ~', srcLine);
            writer.writeLine(`  Q200=${uFmt(clearance)} ;SET-UP CLEARANCE ~`, srcLine);
            writer.writeLine(`  Q201=${sFmt(signedDepth)} ;DEPTH ~`, srcLine);
            writer.writeLine(`  Q206=${uFmt(feedVal)} ;FEED RATE FOR PLNGNG ~`, srcLine);
            writer.writeLine(`  Q211=${uFmt(dwellVal)} ;DWELL TIME AT DEPTH ~`, srcLine);
            writer.writeLine(`  Q208=${uFmt(retractFeedVal)} ;RETRACTION FEED RATE ~`, srcLine);
            writer.writeLine(`  Q203=${sFmt(surfVal)} ;SURFACE COORDINATE ~`, srcLine);
            writer.writeLine(`  Q204=${uFmt(clearance)} ;2ND SET-UP CLEARANCE`, srcLine);
            if (op.at && (op.at.x || op.at.y)) {
              const posParts: Array<string | null> = ['L'];
              if (op.at.x) {
                const isInc = op.at.x.incremental ?? currentDistMode === 'incremental';
                posParts.push(`${isInc ? 'I' : ''}X${formatHhAtom(op.at.x.value, sFmt)}`);
                const numVal = evalIgmExpr(op.at.x.value, staticParams);
                curX = isInc ? curX + numVal : numVal;
              }
              if (op.at.y) {
                const isInc = op.at.y.incremental ?? currentDistMode === 'incremental';
                posParts.push(`${isInc ? 'I' : ''}Y${formatHhAtom(op.at.y.value, sFmt)}`);
                const numVal = evalIgmExpr(op.at.y.value, staticParams);
                curY = isInc ? curY + numVal : numVal;
              }
              posParts.push('R0', 'FMAX', 'M99');
              writer.writeBlock(posParts, srcLine);
            } else {
              writer.writeLine('CYCL CALL', srcLine);
            }
          } else if (c.kind === 'slot') {
            const cx = evalIgmExpr(c.centerX, staticParams);
            const cy = evalIgmExpr(c.centerY, staticParams);
            const length = Math.abs(evalIgmExpr(c.length, staticParams));
            const width = Math.abs(evalIgmExpr(c.width, staticParams));
            const angle = c.angleDeg ? evalIgmExpr(c.angleDeg, staticParams) : 0;
            const surfVal = evalIgmExpr(c.surfaceZ, staticParams);
            const retractVal = evalIgmExpr(c.retractZ, staticParams);
            const clearance = Math.max(0.5, retractVal - surfVal);
            const depthVal = evalIgmExpr(c.depth, staticParams);
            const signedDepth = depthVal <= 0 ? depthVal : -depthVal;
            const stepDown = c.stepDown
              ? Math.abs(evalIgmExpr(c.stepDown, staticParams))
              : Math.abs(signedDepth);
            const feedVal = Math.abs(evalIgmExpr(c.feed, staticParams)) || 500;
            const plungeFeedVal = c.plungeFeed
              ? Math.abs(evalIgmExpr(c.plungeFeed, staticParams)) || feedVal
              : feedVal;

            if (Math.hypot(cx - curX, cy - curY) > 1e-6) {
              writer.writeBlock(['L', `X${sFmt(cx)}`, `Y${sFmt(cy)}`, 'R0', 'FMAX'], srcLine);
              curX = cx;
              curY = cy;
            }
            if (isLegacyTnc) {
              writer.writeLine('CYCL DEF 3.0 SLOT MILLING', srcLine);
              writer.writeLine(`CYCL DEF 3.1 SET UP ${sFmt(-clearance)}`, srcLine);
              writer.writeLine(`CYCL DEF 3.2 DEPTH ${sFmt(signedDepth)}`, srcLine);
              writer.writeLine(
                `CYCL DEF 3.3 PLNGNG ${sFmt(-stepDown)} F${uFmt(plungeFeedVal)}`,
                srcLine,
              );
              writer.writeLine(`CYCL DEF 3.4 X ${uFmt(length)}`, srcLine);
              writer.writeLine(`CYCL DEF 3.5 Y ${uFmt(width)}`, srcLine);
              writer.writeLine(`CYCL DEF 3.6 F${uFmt(feedVal)}`, srcLine);
              writer.writeLine('CYCL CALL', srcLine);
            } else {
              writer.writeLine('CYCL DEF 253 SLOT MILLING ~', srcLine);
              writer.writeLine(`  Q218=${uFmt(length)} ;SLOT LENGTH ~`, srcLine);
              writer.writeLine(`  Q219=${uFmt(width)} ;SLOT WIDTH ~`, srcLine);
              writer.writeLine(`  Q224=${sFmt(angle)} ;ANGLE OF ROTATION ~`, srcLine);
              writer.writeLine(`  Q200=${uFmt(clearance)} ;SET-UP CLEARANCE ~`, srcLine);
              writer.writeLine(`  Q201=${sFmt(signedDepth)} ;DEPTH ~`, srcLine);
              writer.writeLine(`  Q202=${uFmt(stepDown)} ;PLUNGING DEPTH ~`, srcLine);
              writer.writeLine(`  Q203=${sFmt(surfVal)} ;SURFACE COORDINATE ~`, srcLine);
              writer.writeLine(`  Q204=${uFmt(clearance)} ;2ND SET-UP CLEARANCE ~`, srcLine);
              writer.writeLine(`  Q206=${uFmt(plungeFeedVal)} ;FEED RATE FOR PLNGNG ~`, srcLine);
              writer.writeLine(`  Q207=${uFmt(feedVal)} ;FEED RATE FOR MILLING`, srcLine);
              writer.writeLine('CYCL CALL', srcLine);
            }
          } else if (c.kind === 'hole_grid') {
            emitDrillCyclDef(c.drill);
            const sx = evalIgmExpr(c.startX, staticParams);
            const sy = evalIgmExpr(c.startY, staticParams);
            const spacingX = evalIgmExpr(c.spacingX, staticParams);
            const spacingY = evalIgmExpr(c.spacingY, staticParams);
            const countX = Math.max(1, Math.round(evalIgmExpr(c.countX, staticParams)));
            const countY = Math.max(1, Math.round(evalIgmExpr(c.countY, staticParams)));
            const angle = c.angleDeg ? evalIgmExpr(c.angleDeg, staticParams) : 0;

            writer.writeLine('CYCL DEF 221 CARTESIAN PATTERN ~', srcLine);
            writer.writeLine(`  Q225=${sFmt(sx)} ;STARTING POINT 1ST AXIS ~`, srcLine);
            writer.writeLine(`  Q226=${sFmt(sy)} ;STARTING POINT 2ND AXIS ~`, srcLine);
            writer.writeLine(`  Q237=${sFmt(spacingX)} ;SPACING IN 1ST AXIS ~`, srcLine);
            writer.writeLine(`  Q238=${sFmt(spacingY)} ;SPACING IN 2ND AXIS ~`, srcLine);
            writer.writeLine(`  Q242=${countX} ;NUMBER OF COLUMNS ~`, srcLine);
            writer.writeLine(`  Q243=${countY} ;NUMBER OF LINES ~`, srcLine);
            writer.writeLine(`  Q224=${sFmt(angle)} ;ANGLE OF ROTATION`, srcLine);
            writer.writeLine('CYCL CALL', srcLine);
          }
          break;
        }
        case 'sub_call': {
          const targetStr =
            typeof op.target === 'number' ? String(op.target) : `"${op.target}"`;
          if (op.repeat) {
            if (op.repeat.type === 'number') {
              const rep = Math.max(0, Math.floor(op.repeat.value) - 1);
              writer.writeLine(
                rep > 0 ? `CALL LBL ${targetStr} REP ${rep}` : `CALL LBL ${targetStr}`,
                srcLine,
              );
            } else {
              writer.writeLine(
                `CALL LBL ${targetStr} REP ${formatHhUnsigned(op.repeat, uFmt)}`,
                srcLine,
              );
            }
          } else {
            writer.writeLine(`CALL LBL ${targetStr}`, srcLine);
          }
          break;
        }
        case 'm_code':
          if (!isSub && (op.code === 2 || op.code === 30)) {
            mainEnded = true;
            writer.writeLine(`M${op.code}`, srcLine);
          } else if (modal.shouldEmitMCode(op.code)) {
            writer.writeLine(`M${op.code}`, srcLine);
          }
          break;
        case 'comment':
          writer.writeLine(`; ${op.text}`, srcLine);
          break;
        case 'operation_marker':
          break;
        case 'pole': {
          const parts: Array<string | null> = ['CC'];
          if (op.x) {
            const isInc = op.x.incremental ?? currentDistMode === 'incremental';
            parts.push(`${isInc ? 'I' : ''}X${formatHhAtom(op.x.value, sFmt)}`);
          }
          if (op.y) {
            const isInc = op.y.incremental ?? currentDistMode === 'incremental';
            parts.push(`${isInc ? 'I' : ''}Y${formatHhAtom(op.y.value, sFmt)}`);
          }
          writer.writeBlock(parts, srcLine);
          break;
        }
        case 'polar_linear': {
          if (op.comp !== undefined) {
            activeComp = igmCompToHh(op.comp);
            modal.commitRadiusComp(op.comp);
          }
          const parts: Array<string | null> = ['LP'];
          if (op.radius) {
            parts.push(`${op.radius.incremental ? 'I' : ''}PR${formatHhAtom(op.radius.value, sFmt)}`);
          }
          if (op.angle) {
            parts.push(`${op.angle.incremental ? 'I' : ''}PA${formatHhAtom(op.angle.value, sFmt)}`);
          }
          if (op.z) {
            const zInc = op.z.incremental ?? currentDistMode === 'incremental';
            parts.push(`${zInc ? 'I' : ''}Z${formatHhAtom(op.z.value, sFmt)}`);
          }
          parts.push(activeComp);
          if (op.rapid) {
            parts.push('FMAX');
          } else {
            parts.push(formatFeedWord(op.feed));
          }
          appendMotionMCodes(parts, op.mCodes, isSub);
          writer.writeBlock(parts, srcLine);
          break;
        }
        case 'polar_arc': {
          if (op.comp !== undefined) {
            activeComp = igmCompToHh(op.comp);
            modal.commitRadiusComp(op.comp);
          }
          const parts: Array<string | null> = ['CP'];
          if (op.angle) {
            parts.push(`${op.angle.incremental ? 'I' : ''}PA${formatHhAtom(op.angle.value, rawSFmt)}`);
          }
          if (op.z) {
            const zInc = op.z.incremental ?? currentDistMode === 'incremental';
            parts.push(`${zInc ? 'I' : ''}Z${formatHhAtom(op.z.value, sFmt)}`);
          }
          parts.push(op.clockwise ? 'DR-' : 'DR+', activeComp);
          parts.push(formatFeedWord(op.feed));
          appendMotionMCodes(parts, op.mCodes, isSub);
          writer.writeBlock(parts, srcLine);
          break;
        }
        case 'label': {
          const lblStr = typeof op.id === 'number' ? String(op.id) : `"${op.id}"`;
          writer.writeLine(`LBL ${lblStr}`, srcLine);
          break;
        }
        case 'if_goto': {
          const left = formatHhAtom(op.left, sFmt);
          const right = formatHhAtom(op.right, sFmt);
          const lblStr =
            typeof op.targetLabel === 'number' ? String(op.targetLabel) : `"${op.targetLabel}"`;
          if (op.op === '==') {
            writer.writeLine(`FN 9: IF ${left} EQU ${right} GOTO LBL ${lblStr}`, srcLine);
          } else if (op.op === '!=') {
            writer.writeLine(`FN 10: IF ${left} NE ${right} GOTO LBL ${lblStr}`, srcLine);
          } else if (op.op === '>') {
            writer.writeLine(`FN 11: IF ${left} GT ${right} GOTO LBL ${lblStr}`, srcLine);
          } else if (op.op === '<') {
            writer.writeLine(`FN 12: IF ${left} LT ${right} GOTO LBL ${lblStr}`, srcLine);
          } else if (op.op === '>=') {
            writer.writeLine(`FN 11: IF ${left} GT ${right} GOTO LBL ${lblStr}`, srcLine);
            writer.writeLine(`FN 9: IF ${left} EQU ${right} GOTO LBL ${lblStr}`, srcLine);
          } else if (op.op === '<=') {
            writer.writeLine(`FN 12: IF ${left} LT ${right} GOTO LBL ${lblStr}`, srcLine);
            writer.writeLine(`FN 9: IF ${left} EQU ${right} GOTO LBL ${lblStr}`, srcLine);
          }
          break;
        }
        case 'transform': {
          if (op.kind === 'datum_shift') {
            writer.writeLine('CYCL DEF 7.0 DATUM SHIFT', srcLine);
            if (!op.reset || op.x || op.y || op.z) {
              let sub = 1;
              if (op.x) {
                writer.writeLine(`CYCL DEF 7.${sub++} X${formatHhAtom(op.x, sFmt)}`, srcLine);
              }
              if (op.y) {
                writer.writeLine(`CYCL DEF 7.${sub++} Y${formatHhAtom(op.y, sFmt)}`, srcLine);
              }
              if (op.z) {
                writer.writeLine(`CYCL DEF 7.${sub++} Z${formatHhAtom(op.z, sFmt)}`, srcLine);
              }
            }
          } else if (op.kind === 'mirror') {
            writer.writeLine('CYCL DEF 8.0 MIRRORING', srcLine);
            const axesStr = op.axes.map((a) => a.toUpperCase()).join(' ');
            writer.writeLine(axesStr ? `CYCL DEF 8.1 ${axesStr}` : 'CYCL DEF 8.1', srcLine);
          } else if (op.kind === 'rotation') {
            writer.writeLine('CYCL DEF 10.0 ROTATION', srcLine);
            writer.writeLine(
              `CYCL DEF 10.1 ${op.incremental ? 'IROT' : 'ROT'}${formatHhAtom(op.angleDeg, sFmt)}`,
              srcLine,
            );
          } else if (op.kind === 'scale') {
            writer.writeLine('CYCL DEF 11.0 SCALING', srcLine);
            writer.writeLine(`CYCL DEF 11.1 SCL${formatHhUnsigned(op.factor, uFmt)}`, srcLine);
          }
          break;
        }
        case 'dwell': {
          writer.writeLine('CYCL DEF 9.0 DWELL TIME', srcLine);
          writer.writeLine(`CYCL DEF 9.1 DWELL ${formatHhUnsigned(op.seconds, uFmt)}`, srcLine);
          writer.writeLine('CYCL CALL', srcLine);
          break;
        }
        case 'coolant': {
          if (modal.trackCoolant(op.mode)) {
            if (op.mode === 'flood') {
              writer.writeLine('M8', srcLine);
            } else if (op.mode === 'mist') {
              writer.writeLine('M7', srcLine);
            } else {
              writer.writeLine('M9', srcLine);
            }
          }
          break;
        }
        case 'units':
        case 'plane':
          break;
      }
    }
  };

  emitOpList(program.main, false);

  if (!mainEnded && program.subroutines.length > 0) {
    writer.writeLine('M30');
  }

  for (const sub of program.subroutines) {
    modal.resetForSubroutine();
    const lblStr = typeof sub.id === 'number' ? String(sub.id) : `"${sub.id}"`;
    writer.writeLine(`LBL ${lblStr}`, getSourceLine(sub.sourceRef));
    emitOpList(sub.body, true);
    writer.writeLine('LBL 0', getSourceLine(sub.endSourceRef));
  }

  if (params.endCode && params.endCode.length > 0) {
    for (const line of params.endCode) {
      if (line.trim()) writer.writeLine(line.trim());
    }
  }

  writer.writeLine(`END PGM ${progName} ${unitKeyword}`);
  return writer.build();
}


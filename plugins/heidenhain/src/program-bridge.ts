import {
  type AxisName,
  type IgmAxisExpr,
  type IgmCycleSpec,
  type IgmExpr,
  type IgmOp,
  type IgmProgram,
  type IgmStock,
  type IgmSubroutine,
  type PostCapabilities,
  type RadiusCompMode,
  type SourceRef,
  numExpr,
} from '@kmxcnc/igm';

export const HEIDENHAIN_KLARTEXT_CAPABILITIES: PostCapabilities = {
  subroutines: true,
  namedSubroutines: true,
  params: true,
  conditionals: true,
  mixedAbsIncPerBlock: true,
  cycles: ['drill', 'peck_drill'],
};
import {
  PostWriter,
  type PostProcessorParams,
  type PostProcessorResult,
  createFormat,
  evalIgmExpr,
  getSourceLine,
  lowerIgmProgram,
} from '@kmxcnc/cam-engine';
import type {
  CyclDefNode,
  HeidenhainExpr,
  HeidenhainProgram,
  RadiusComp,
} from './ast.js';
import { evalHeidenhainExpr } from './evaluator.js';

function hhExprToIgmExpr(expr: HeidenhainExpr): IgmExpr {
  switch (expr.type) {
    case 'number':
      return numExpr(expr.value);
    case 'qparam':
      return { type: 'param', id: expr.index };
    case 'unary':
      return { type: 'unary', op: expr.op, operand: hhExprToIgmExpr(expr.operand) };
    case 'binary':
      return {
        type: 'binary',
        op: expr.op,
        left: hhExprToIgmExpr(expr.left),
        right: hhExprToIgmExpr(expr.right),
      };
  }
}

function hhCompToIgm(comp: RadiusComp | undefined): RadiusCompMode | undefined {
  if (!comp) return undefined;
  if (comp === 'RL') return 'left';
  if (comp === 'RR') return 'right';
  return 'none';
}

function igmCompToHh(comp: RadiusCompMode | undefined): RadiusComp {
  if (comp === 'left') return 'RL';
  if (comp === 'right') return 'RR';
  return 'R0';
}

/**
 * Converts a parsed Heidenhain Klartext AST into a dialect-neutral structured `IgmProgram`.
 * Covers subroutines (`LBL`/`CALL LBL REP`), Q-parameters (`FN 0..8`), drilling cycles (`CYCL DEF 1/200`),
 * tool calls, radius compensation (`RL`/`RR`/`R0`), and `L`/`CC`/`C`/`CR` moves.
 */
export function heidenhainAstToProgram(ast: HeidenhainProgram): IgmProgram {
  const main: IgmOp[] = [];
  const subroutines: IgmSubroutine[] = [];
  let currentSub: IgmSubroutine | null = null;
  let activeDrillCycle: CyclDefNode | undefined;
  let ccX: IgmExpr | undefined;
  let ccY: IgmExpr | undefined;
  let blk1: { x: number; y: number; z: number } | null = null;
  let blk2: { x: number; y: number; z: number } | null = null;
  const staticQ: Record<number, number> = {};

  const pushOp = (op: IgmOp) => {
    if (currentSub) currentSub.body.push(op);
    else main.push(op);
  };

  const buildDrillCycleSpec = (cyc: CyclDefNode): IgmCycleSpec => {
    const getExpr = (q: number, def: number): IgmExpr =>
      cyc.params[q] ? hhExprToIgmExpr(cyc.params[q]!) : numExpr(def);
    const setupClearance = getExpr(200, 2);
    const depth = getExpr(201, -10);
    const peck = cyc.params[202] ? hhExprToIgmExpr(cyc.params[202]!) : undefined;
    const surfaceZ = getExpr(203, 0);
    const feed = getExpr(206, 200);
    const retractZ: IgmExpr =
      surfaceZ.type === 'number' && setupClearance.type === 'number'
        ? numExpr(surfaceZ.value + Math.abs(setupClearance.value))
        : { type: 'binary', op: '+', left: surfaceZ, right: setupClearance };

    const staticPeck = peck?.type === 'number' ? Math.abs(peck.value) : null;
    if (peck && (staticPeck === null || staticPeck > 1e-6)) {
      return {
        kind: 'peck_drill',
        surfaceZ,
        depth,
        retractZ,
        peckDepth: peck,
        feed,
      };
    }
    return {
      kind: 'drill',
      surfaceZ,
      depth,
      retractZ,
      feed,
    };
  };

  for (const stmt of ast.statements) {
    const sourceRef: SourceRef = { kind: 'heidenhain', line: stmt.line };

    switch (stmt.type) {
      case 'begin_pgm':
      case 'end_pgm':
        break;

      case 'blk_form': {
        const pt = {
          x: evalHeidenhainExpr(stmt.x, staticQ),
          y: evalHeidenhainExpr(stmt.y, staticQ),
          z: evalHeidenhainExpr(stmt.z, staticQ),
        };
        if (stmt.point === 1) blk1 = pt;
        else blk2 = pt;
        break;
      }

      case 'tool_call':
        pushOp({
          type: 'tool_change',
          tool: stmt.tool,
          ...(stmt.spindleSpeed ? { spindleSpeed: hhExprToIgmExpr(stmt.spindleSpeed) } : {}),
          ...(stmt.feedRate ? { feed: hhExprToIgmExpr(stmt.feedRate) } : {}),
          sourceRef,
        });
        break;

      case 'qparam_assign': {
        const e1 = hhExprToIgmExpr(stmt.expr);
        const e2 = stmt.operand2 ? hhExprToIgmExpr(stmt.operand2) : numExpr(0);
        let expr: IgmExpr;
        switch (stmt.op) {
          case 'assign':
            expr = e1;
            break;
          case 'add':
            expr = { type: 'binary', op: '+', left: e1, right: e2 };
            break;
          case 'sub':
            expr = { type: 'binary', op: '-', left: e1, right: e2 };
            break;
          case 'mul':
            expr = { type: 'binary', op: '*', left: e1, right: e2 };
            break;
          case 'div':
            expr = { type: 'binary', op: '/', left: e1, right: e2 };
            break;
          case 'sqrt':
            expr = { type: 'call', fn: 'sqrt', args: [e1] };
            break;
          case 'sin':
            expr = { type: 'call', fn: 'sin', args: [e1] };
            break;
          case 'cos':
            expr = { type: 'call', fn: 'cos', args: [e1] };
            break;
          case 'len':
            expr = { type: 'call', fn: 'hypot', args: [e1, e2] };
            break;
        }
        pushOp({ type: 'param_assign', target: stmt.target, expr, sourceRef });
        staticQ[stmt.target] = evalIgmExpr(
          expr,
          Object.fromEntries(Object.entries(staticQ).map(([k, v]) => [k, v])),
        );
        break;
      }

      case 'label_def':
        if (stmt.label === 0) {
          currentSub = null;
        } else {
          currentSub = { id: stmt.label, body: [], sourceRef };
          subroutines.push(currentSub);
        }
        break;

      case 'call_label': {
        // Heidenhain REP n means execute (n + 1) times total
        let repeat: IgmExpr | undefined;
        if (stmt.repeat) {
          repeat =
            stmt.repeat.type === 'number'
              ? numExpr(Math.max(1, Math.floor(stmt.repeat.value) + 1))
              : { type: 'binary', op: '+', left: hhExprToIgmExpr(stmt.repeat), right: numExpr(1) };
        }
        pushOp({
          type: 'sub_call',
          target: stmt.label,
          ...(repeat ? { repeat } : {}),
          sourceRef,
        });
        break;
      }

      case 'cycl_def':
        if (stmt.cycleNumber === 1 || stmt.cycleNumber === 200) {
          activeDrillCycle = stmt;
        }
        break;

      case 'cycl_call':
        if (activeDrillCycle) {
          pushOp({
            type: 'cycle',
            cycle: buildDrillCycleSpec(activeDrillCycle),
            sourceRef,
          });
        }
        break;

      case 'circle_center':
        ccX = stmt.x ? hhExprToIgmExpr(stmt.x) : undefined;
        ccY = stmt.y ? hhExprToIgmExpr(stmt.y) : undefined;
        break;

      case 'linear': {
        const comp = hhCompToIgm(stmt.comp);
        if (comp !== undefined) {
          pushOp({ type: 'radius_comp', mode: comp, sourceRef });
        }
        const axes: Partial<Record<AxisName, IgmAxisExpr>> = {};
        for (const ax of ['x', 'y', 'z', 'a', 'b', 'c'] as const) {
          const val = stmt[ax];
          if (val) {
            axes[ax] = {
              value: hhExprToIgmExpr(val),
              incremental: Boolean(stmt.incremental[ax]),
            };
          }
        }
        const nonCycleMCodes = (stmt.mCodes ?? []).filter((m) => m !== 99);
        pushOp({
          type: stmt.fMax ? 'rapid' : 'linear',
          axes,
          ...(!stmt.fMax && stmt.feedRate ? { feed: hhExprToIgmExpr(stmt.feedRate) } : {}),
          ...(comp !== undefined ? { comp } : {}),
          ...(nonCycleMCodes.length > 0 ? { mCodes: nonCycleMCodes } : {}),
          sourceRef,
        });
        if ((stmt.mCodes?.includes(99) || stmt.mCode === 99) && activeDrillCycle) {
          pushOp({
            type: 'cycle',
            cycle: buildDrillCycleSpec(activeDrillCycle),
            sourceRef,
          });
        }
        break;
      }

      case 'arc': {
        const comp = hhCompToIgm(stmt.comp);
        if (comp !== undefined) {
          pushOp({ type: 'radius_comp', mode: comp, sourceRef });
        }
        const axes: Partial<Record<'x' | 'y' | 'z', IgmAxisExpr>> = {};
        for (const ax of ['x', 'y', 'z'] as const) {
          const val = stmt[ax];
          if (val) {
            axes[ax] = {
              value: hhExprToIgmExpr(val),
              incremental: Boolean(stmt.incremental[ax]),
            };
          }
        }
        pushOp({
          type: 'arc',
          axes,
          centerMode: 'absolute',
          center: {
            ...(ccX ? { x: ccX } : {}),
            ...(ccY ? { y: ccY } : {}),
          },
          clockwise: stmt.dr === '-',
          plane: 'G17',
          ...(stmt.feedRate ? { feed: hhExprToIgmExpr(stmt.feedRate) } : {}),
          ...(comp !== undefined ? { comp } : {}),
          sourceRef,
        });
        break;
      }

      case 'arc_radius': {
        const comp = hhCompToIgm(stmt.comp);
        if (comp !== undefined) {
          pushOp({ type: 'radius_comp', mode: comp, sourceRef });
        }
        const axes: Partial<Record<'x' | 'y' | 'z', IgmAxisExpr>> = {};
        for (const ax of ['x', 'y', 'z'] as const) {
          const val = stmt[ax];
          if (val) {
            axes[ax] = {
              value: hhExprToIgmExpr(val),
              incremental: Boolean(stmt.incremental[ax]),
            };
          }
        }
        pushOp({
          type: 'arc',
          axes,
          centerMode: 'radius',
          radius: hhExprToIgmExpr(stmt.radius),
          clockwise: stmt.dr === '-',
          plane: 'G17',
          ...(stmt.feedRate ? { feed: hhExprToIgmExpr(stmt.feedRate) } : {}),
          ...(comp !== undefined ? { comp } : {}),
          sourceRef,
        });
        break;
      }

      case 'm_code':
        if (stmt.code === 99 && activeDrillCycle) {
          pushOp({
            type: 'cycle',
            cycle: buildDrillCycleSpec(activeDrillCycle),
            sourceRef,
          });
        } else if (stmt.code === 3) {
          pushOp({ type: 'spindle', state: 'cw', sourceRef });
        } else if (stmt.code === 4) {
          pushOp({ type: 'spindle', state: 'ccw', sourceRef });
        } else if (stmt.code === 5) {
          pushOp({ type: 'spindle', state: 'off', sourceRef });
        } else {
          pushOp({ type: 'm_code', code: stmt.code, sourceRef });
        }
        break;

      default:
        break;
    }
  }

  let stock: IgmStock | undefined;
  if (blk1 && blk2) {
    const unitScale = ast.units === 'in' ? 25.4 : 1;
    stock = {
      type: 'box',
      min: {
        x: Math.min(blk1.x, blk2.x) * unitScale,
        y: Math.min(blk1.y, blk2.y) * unitScale,
        z: Math.min(blk1.z, blk2.z) * unitScale,
      },
      max: {
        x: Math.max(blk1.x, blk2.x) * unitScale,
        y: Math.max(blk1.y, blk2.y) * unitScale,
        z: Math.max(blk1.z, blk2.z) * unitScale,
      },
    };
  }

  return {
    version: 1,
    name: ast.name || 'PROGRAM',
    units: ast.units,
    sourceDialect: 'heidenhain',
    ...(stock ? { stock } : {}),
    main,
    subroutines,
    ...(ast.warnings.length > 0 ? { warnings: [...ast.warnings] } : {}),
  };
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
  if (expr.type === 'unary' && expr.op === '-' && expr.operand.type === 'number') {
    return signedFmt(-expr.operand.value);
  }
  return signedFmt(evalIgmExpr(expr, {}));
}

function formatHhUnsigned(expr: IgmExpr, fmt: (v: number) => string): string {
  if (expr.type === 'number') return fmt(Math.abs(expr.value));
  if (expr.type === 'param') return `Q${expr.id}`;
  return fmt(Math.abs(evalIgmExpr(expr, {})));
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
  const signedFmtObj = createFormat({ decimals: digits, scale: 1, forceSign: true });
  const unsignedFmtObj = createFormat({ decimals: digits, scale: 1 });
  const sFmt = (v: number) => signedFmtObj.format(v);
  const uFmt = (v: number) => unsignedFmtObj.format(v);

  const lowered = lowerIgmProgram(inputProgram, HEIDENHAIN_KLARTEXT_CAPABILITIES);
  const program = lowered.program;
  const unitKeyword = program.units === 'in' ? 'INCH' : 'MM';
  const progName = sanitizeProgramName(program.name);

  const writer = new PostWriter({
    formatLine: (line, lineNumber) => `${lineNumber - 1} ${line}`,
  });
  for (const w of lowered.warnings) {
    writer.warn(w);
  }

  writer.writeLine(`BEGIN PGM ${progName} ${unitKeyword}`);

  if (program.stock?.type === 'box') {
    const scale = program.units === 'in' ? 1 / 25.4 : 1;
    const { min, max } = program.stock;
    writer.writeLine(
      `BLK FORM 0.1 Z X${sFmt(min.x * scale)} Y${sFmt(min.y * scale)} Z${sFmt(min.z * scale)}`,
    );
    writer.writeLine(
      `BLK FORM 0.2 X${sFmt(max.x * scale)} Y${sFmt(max.y * scale)} Z${sFmt(max.z * scale)}`,
    );
  }

  let activeComp: RadiusComp = 'R0';
  let currentDistMode: 'absolute' | 'incremental' = 'absolute';
  let curX = 0;
  let curY = 0;
  let curZ = 0;
  let mainEnded = false;
  const staticParams: Record<string, number> = {};

  const emitParamAssign = (target: number | string, expr: IgmExpr, srcLine?: number) => {
    const q = `Q${target}`;
    if (expr.type === 'binary') {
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
    if (expr.type === 'call') {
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
    writer.writeLine(`FN 0: ${q} = ${formatHhAtom(expr, sFmt)}`, srcLine);
  };

  const emitOpList = (ops: IgmOp[], isSub: boolean) => {
    for (const op of ops) {
      const srcLine = getSourceLine(op.sourceRef);

      switch (op.type) {
        case 'distance_mode':
          currentDistMode = op.mode;
          break;
        case 'radius_comp':
          activeComp = igmCompToHh(op.mode);
          break;
        case 'tool_change': {
          const parts: Array<string | null> = ['TOOL CALL', String(op.tool), 'Z'];
          if (op.spindleSpeed) parts.push(`S${formatHhUnsigned(op.spindleSpeed, uFmt)}`);
          if (op.feed) parts.push(`F${formatHhUnsigned(op.feed, uFmt)}`);
          writer.writeBlock(parts, srcLine);
          break;
        }
        case 'spindle':
          if (op.state === 'off') {
            writer.writeLine('M5', srcLine);
          } else {
            writer.writeLine(op.state === 'cw' ? 'M3' : 'M4', srcLine);
          }
          break;
        case 'param_assign':
          emitParamAssign(op.target, op.expr, srcLine);
          staticParams[String(op.target)] = evalIgmExpr(op.expr, staticParams);
          break;
        case 'rapid':
        case 'linear': {
          if (op.comp !== undefined) activeComp = igmCompToHh(op.comp);
          const parts: Array<string | null> = ['L'];
          for (const ax of AXIS_ORDER) {
            const spec = op.axes[ax];
            if (!spec) continue;
            const isInc = spec.incremental ?? currentDistMode === 'incremental';
            const prefix = `${isInc ? 'I' : ''}${ax.toUpperCase()}`;
            parts.push(`${prefix}${formatHhAtom(spec.value, sFmt)}`);
            const numVal = evalIgmExpr(spec.value, staticParams);
            if (ax === 'x') curX = isInc ? curX + numVal : numVal;
            if (ax === 'y') curY = isInc ? curY + numVal : numVal;
            if (ax === 'z') curZ = isInc ? curZ + numVal : numVal;
          }
          parts.push(activeComp);
          if (op.type === 'rapid') {
            parts.push('FMAX');
          } else if (op.feed) {
            parts.push(`F${formatHhUnsigned(op.feed, uFmt)}`);
          }
          if (op.mCodes) {
            for (const m of op.mCodes) {
              if (!isSub && (m === 2 || m === 30)) mainEnded = true;
              parts.push(`M${m}`);
            }
          }
          writer.writeBlock(parts, srcLine);
          break;
        }
        case 'arc': {
          if (op.comp !== undefined) activeComp = igmCompToHh(op.comp);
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
            if (op.feed) parts.push(`F${formatHhUnsigned(op.feed, uFmt)}`);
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
            if (op.feed) parts.push(`F${formatHhUnsigned(op.feed, uFmt)}`);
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
          break;
        }
        case 'cycle': {
          const c = op.cycle;
          const surfVal = evalIgmExpr(c.surfaceZ, staticParams);
          const retractVal = evalIgmExpr(c.retractZ, staticParams);
          const clearance = Math.max(0.5, retractVal - surfVal);
          const depthVal = evalIgmExpr(c.depth, staticParams);
          const signedDepth = depthVal <= 0 ? depthVal : -depthVal;
          const peckVal =
            c.kind === 'peck_drill'
              ? Math.abs(evalIgmExpr(c.peckDepth, staticParams))
              : Math.abs(signedDepth);
          const feedVal = Math.abs(evalIgmExpr(c.feed, staticParams)) || 200;

          writer.writeLine('CYCL DEF 200 DRILLING ~', srcLine);
          writer.writeLine(`  Q200=${uFmt(clearance)} ;SET-UP CLEARANCE ~`, srcLine);
          writer.writeLine(`  Q201=${sFmt(signedDepth)} ;DEPTH ~`, srcLine);
          writer.writeLine(`  Q206=${uFmt(feedVal)} ;FEED RATE FOR PLNGNG ~`, srcLine);
          writer.writeLine(`  Q202=${uFmt(peckVal)} ;PLUNGING DEPTH ~`, srcLine);
          writer.writeLine(`  Q203=${sFmt(surfVal)} ;SURFACE COORDINATE ~`, srcLine);
          writer.writeLine(`  Q204=${uFmt(clearance)} ;2ND SET-UP CLEARANCE`, srcLine);

          if (op.at && (op.at.x || op.at.y)) {
            const posParts: Array<string | null> = ['L'];
            if (op.at.x) {
              const isInc = op.at.x.incremental ?? currentDistMode === 'incremental';
              posParts.push(`${isInc ? 'I' : ''}X${formatHhAtom(op.at.x.value, sFmt)}`);
            }
            if (op.at.y) {
              const isInc = op.at.y.incremental ?? currentDistMode === 'incremental';
              posParts.push(`${isInc ? 'I' : ''}Y${formatHhAtom(op.at.y.value, sFmt)}`);
            }
            posParts.push('R0', 'FMAX', 'M99');
            writer.writeBlock(posParts, srcLine);
          } else {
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
          } else {
            writer.writeLine(`M${op.code}`, srcLine);
          }
          break;
        case 'comment':
          writer.writeLine(`; ${op.text}`, srcLine);
          break;
        case 'units':
        case 'plane':
        case 'label':
        case 'if_goto':
          break;
      }
    }
  };

  emitOpList(program.main, false);

  if (!mainEnded && program.subroutines.length > 0) {
    writer.writeLine('M30');
  }

  for (const sub of program.subroutines) {
    const lblStr = typeof sub.id === 'number' ? String(sub.id) : `"${sub.id}"`;
    writer.writeLine(`LBL ${lblStr}`, getSourceLine(sub.sourceRef));
    emitOpList(sub.body, true);
    writer.writeLine('LBL 0');
  }

  writer.writeLine(`END PGM ${progName} ${unitKeyword}`);
  return writer.build();
}

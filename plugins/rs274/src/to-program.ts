import {
  type ArcPlane,
  type AxisName,
  type IgmAxisExpr,
  type IgmCycleSpec,
  type IgmExpr,
  type IgmOp,
  type IgmProgram,
  type IgmStock,
  type IgmSubroutine,
  type IgmTool,
  type RadiusCompMode,
  type SourceRef,
  getMCodeTiming,
  numExpr,
} from '@kmxcnc/igm';
import type { Rs274Program } from './ast';
import { parseRs274ToAst, parseStockComment } from './parser';

export interface GcodeProgramParseOptions {
  defaultUnits?: 'mm' | 'in';
  defaultPlane?: ArcPlane;
  blockDelete?: boolean;
  programName?: string;
}

function staticNumber(expr: IgmExpr | undefined): number | undefined {
  return expr?.type === 'number' ? expr.value : undefined;
}

/**
 * Lowers a parsed RS274NGC AST (`Rs274Program`) into a dialect-neutral structured `IgmProgram`.
 */
export function rs274AstToProgram(
  ast: Rs274Program,
  options: GcodeProgramParseOptions = {},
): IgmProgram {
  const defaultUnits = options.defaultUnits ?? 'mm';
  const main: IgmOp[] = [];
  const subroutines: IgmSubroutine[] = [];
  let currentSub: IgmSubroutine | null = null;
  let detectedUnits: 'mm' | 'in' = defaultUnits;
  let unitsSeen = false;
  let stock: IgmStock | undefined;

  let motionMode: 'G0' | 'G1' | 'G2' | 'G3' = 'G0';
  let activePlane: ArcPlane = options.defaultPlane ?? 'XY';
  let distanceMode: 'absolute' | 'incremental' = 'absolute';
  type Rs274CycleCode =
    | 'G81'
    | 'G82'
    | 'G83'
    | 'G73'
    | 'G84'
    | 'G85'
    | 'G86'
    | 'G87'
    | 'G88'
    | 'G89';
  let activeCycleKind: Rs274CycleCode | null = null;
  let cycleZ: IgmExpr = numExpr(0);
  let cycleR: IgmExpr = numExpr(2);
  let cycleQ: IgmExpr = numExpr(0);
  let cycleHasQ = false;
  let cycleP: IgmExpr = numExpr(0);
  let cycleHasP = false;
  let cycleRetractMode: 'initial' | 'r_plane' | undefined;
  let activeFeed: IgmExpr = numExpr(200);
  let activeComp: RadiusCompMode = 'none';
  let currentUnits: 'mm' | 'in' = options.defaultUnits ?? 'mm';
  let pendingTool: number | undefined;
  const seenTools = new Set<number>();
  const warnings: string[] = [];

  const pushOp = (op: IgmOp) => {
    if (currentSub) currentSub.body.push(op);
    else main.push(op);
  };

  let stockCursor = 0;
  const consumeStockCommentsUpTo = (lineNum: number) => {
    while (stockCursor < ast.rawStockLines.length && ast.rawStockLines[stockCursor]!.line <= lineNum) {
      if (!stock) {
        const parsedStock = parseStockComment(
          ast.rawStockLines[stockCursor]!.rawLine,
          detectedUnits === 'in' ? 25.4 : 1,
        );
        if (parsedStock) stock = parsedStock;
      }
      stockCursor += 1;
    }
  };

  for (const block of ast.blocks) {
    const sourceRef: SourceRef = {
      source: 'gcode',
      key: String(block.line),
      line: block.line,
      label: `G-Code Line ${block.line}`,
    };
    consumeStockCommentsUpTo(block.line);

    if (block.type === 'sub_header') {
      currentSub = { id: block.id, body: [], sourceRef };
      subroutines.push(currentSub);
      continue;
    }

    if (block.type === 'param_assign') {
      pushOp({ type: 'param_assign', target: block.target, expr: block.expr, sourceRef });
      continue;
    }

    const words = block.words;
    if (words.length === 0) continue;

    const gCodes: number[] = [];
    const mCodes: number[] = [];
    const axisWords: Partial<Record<AxisName, IgmExpr>> = {};
    const centerWords: Partial<Record<'x' | 'y' | 'z', IgmExpr>> = {};
    let rWord: IgmExpr | undefined;
    let fWord: IgmExpr | undefined;
    let sWord: IgmExpr | undefined;
    let tWord: number | undefined;
    let pWord: IgmExpr | undefined;
    let qWord: IgmExpr | undefined;
    let lWord: IgmExpr | undefined;
    let dWord: number | undefined;
    let hWord: number | undefined;

    for (const w of words) {
      const n = staticNumber(w.expr);
      switch (w.letter) {
        case 'G':
          if (n !== undefined) gCodes.push(Math.round(n * 10) / 10);
          break;
        case 'M':
          if (n !== undefined) mCodes.push(Math.round(n));
          break;
        case 'X':
          axisWords.x = w.expr;
          break;
        case 'Y':
          axisWords.y = w.expr;
          break;
        case 'Z':
          axisWords.z = w.expr;
          break;
        case 'A':
          axisWords.a = w.expr;
          break;
        case 'B':
          axisWords.b = w.expr;
          break;
        case 'C':
          axisWords.c = w.expr;
          break;
        case 'U':
          axisWords.u = w.expr;
          break;
        case 'V':
          axisWords.v = w.expr;
          break;
        case 'I':
          centerWords.x = w.expr;
          break;
        case 'J':
          centerWords.y = w.expr;
          break;
        case 'K':
          centerWords.z = w.expr;
          break;
        case 'R':
          rWord = w.expr;
          break;
        case 'F':
          fWord = w.expr;
          activeFeed = w.expr;
          break;
        case 'S':
          sWord = w.expr;
          break;
        case 'T':
          if (n !== undefined) {
            tWord = Math.round(n);
            pendingTool = tWord;
          }
          break;
        case 'P':
          pWord = w.expr;
          break;
        case 'Q':
          qWord = w.expr;
          break;
        case 'L':
          lWord = w.expr;
          break;
        case 'D':
          if (n !== undefined) dWord = Math.round(n);
          break;
        case 'H':
          if (n !== undefined) hWord = Math.round(n);
          break;
      }
    }

    // M99 ends current subroutine
    if (mCodes.includes(99)) {
      if (currentSub) {
        currentSub = null;
      }
      continue;
    }

    // M98 P<subId> [L<repeat>]
    if (mCodes.includes(98)) {
      const targetNum = staticNumber(pWord);
      if (targetNum !== undefined) {
        pushOp({
          type: 'sub_call',
          target: Math.round(targetNum),
          ...(lWord ? { repeat: lWord } : {}),
          sourceRef,
        });
      }
      continue;
    }

    // Modal G-codes
    let blockComp: RadiusCompMode | undefined;
    for (const g of gCodes) {
      if (g === 20) {
        if (activeComp !== 'none' && currentUnits !== 'in') {
          warnings.push(`Line ${block.line}: Cannot change units with cutter radius comp.`);
        }
        currentUnits = 'in';
        if (!unitsSeen) {
          detectedUnits = 'in';
          unitsSeen = true;
        }
        pushOp({ type: 'units', unit: 'in', sourceRef });
      } else if (g === 21) {
        if (activeComp !== 'none' && currentUnits !== 'mm') {
          warnings.push(`Line ${block.line}: Cannot change units with cutter radius comp.`);
        }
        currentUnits = 'mm';
        if (!unitsSeen) {
          detectedUnits = 'mm';
          unitsSeen = true;
        }
        pushOp({ type: 'units', unit: 'mm', sourceRef });
      } else if (g === 17 || g === 18 || g === 19) {
        if (g === 18 && activeComp !== 'none') {
          warnings.push(`Line ${block.line}: Cannot use xz plane with cutter radius comp.`);
        } else if (g === 19 && activeComp !== 'none') {
          warnings.push(`Line ${block.line}: Cannot use yz plane with cutter radius comp.`);
        }
        activePlane = g === 17 ? 'XY' : g === 18 ? 'ZX' : 'YZ';
        pushOp({ type: 'plane', plane: activePlane, sourceRef });
      } else if (g === 90) {
        distanceMode = 'absolute';
        pushOp({ type: 'distance_mode', mode: 'absolute', sourceRef });
      } else if (g === 91) {
        distanceMode = 'incremental';
        pushOp({ type: 'distance_mode', mode: 'incremental', sourceRef });
      } else if (g === 40) {
        blockComp = 'none';
        activeComp = 'none';
        pushOp({ type: 'radius_comp', mode: 'none', sourceRef });
      } else if (g === 41) {
        if (activePlane !== 'XY') {
          warnings.push(`Line ${block.line}: Cannot turn cutter radius comp on out of xy plane.`);
        }
        blockComp = 'left';
        activeComp = 'left';
        pushOp({
          type: 'radius_comp',
          mode: 'left',
          ...(dWord !== undefined ? { toolOffset: dWord } : {}),
          sourceRef,
        });
      } else if (g === 42) {
        if (activePlane !== 'XY') {
          warnings.push(`Line ${block.line}: Cannot turn cutter radius comp on out of xy plane.`);
        }
        blockComp = 'right';
        activeComp = 'right';
        pushOp({
          type: 'radius_comp',
          mode: 'right',
          ...(dWord !== undefined ? { toolOffset: dWord } : {}),
          sourceRef,
        });
      } else if (g === 43) {
        pushOp({
          type: 'tool_length_comp',
          active: true,
          ...(hWord !== undefined ? { offsetIndex: hWord } : {}),
          sourceRef,
        });
      } else if (g === 49) {
        pushOp({ type: 'tool_length_comp', active: false, sourceRef });
      } else if (
        g === 53 ||
        (g >= 54 && g <= 59) ||
        g === 59.1 ||
        g === 59.2 ||
        g === 59.3
      ) {
        if (g === 53 && activeComp !== 'none') {
          warnings.push(`Line ${block.line}: Cannot use g53 with cutter radius comp.`);
        }
        pushOp({ type: 'work_offset', system: `G${g}`, sourceRef });
      } else if (g === 98) {
        cycleRetractMode = 'initial';
      } else if (g === 99) {
        cycleRetractMode = 'r_plane';
      } else if (g === 0) {
        motionMode = 'G0';
        activeCycleKind = null;
        cycleHasP = false;
      } else if (g === 1) {
        motionMode = 'G1';
        activeCycleKind = null;
        cycleHasP = false;
      } else if (g === 2) {
        motionMode = 'G2';
        activeCycleKind = null;
        cycleHasP = false;
      } else if (g === 3) {
        motionMode = 'G3';
        activeCycleKind = null;
        cycleHasP = false;
      } else if (g === 80) {
        activeCycleKind = null;
        cycleHasP = false;
      } else if (
        g === 73 ||
        g === 81 ||
        g === 82 ||
        g === 83 ||
        g === 84 ||
        g === 85 ||
        g === 86 ||
        g === 87 ||
        g === 88 ||
        g === 89
      ) {
        const nextCycle = `G${g}` as Rs274CycleCode;
        if (nextCycle !== activeCycleKind) {
          cycleHasP = false;
        }
        activeCycleKind = nextCycle;
      }
    }

    // Non-modal G-codes that depend on modal distance mode or consume axis words
    let consumedAxes = false;
    if (gCodes.includes(4)) {
      pushOp({ type: 'dwell', seconds: pWord ?? numExpr(0), sourceRef });
    }
    if (gCodes.includes(92.1) || gCodes.includes(92.2)) {
      pushOp({ type: 'transform', kind: 'datum_shift', reset: true, sourceRef });
      consumedAxes = true;
    } else if (gCodes.includes(52) || gCodes.includes(92)) {
      const hasAnyDatumAxis = Boolean(axisWords.x || axisWords.y || axisWords.z);
      pushOp({
        type: 'transform',
        kind: 'datum_shift',
        ...(axisWords.x ? { x: axisWords.x } : {}),
        ...(axisWords.y ? { y: axisWords.y } : {}),
        ...(axisWords.z ? { z: axisWords.z } : {}),
        ...(!hasAnyDatumAxis ? { reset: true } : {}),
        sourceRef,
      });
      consumedAxes = true;
    }
    const homeCode = gCodes.includes(28) ? 28 : gCodes.includes(30) ? 30 : null;
    if (homeCode !== null) {
      if (activeComp !== 'none') {
        warnings.push(`Line ${block.line}: Cannot use g28 or g30 with cutter radius comp.`);
      }
      const isInc = distanceMode === 'incremental';
      const axes: Partial<Record<AxisName, IgmAxisExpr>> = {};
      for (const [k, expr] of Object.entries(axisWords)) {
        if (expr) axes[k as AxisName] = { value: expr, incremental: isInc };
      }
      pushOp({
        type: 'home',
        reference: homeCode,
        ...(Object.keys(axes).length > 0 ? { axes } : {}),
        sourceRef,
      });
      consumedAxes = true;
    }

    // Tool change (T<n> M6 or standalone M6 with pending tool)
    if (mCodes.includes(6)) {
      const toolNum = tWord ?? pendingTool ?? 0;
      if (toolNum > 0) seenTools.add(toolNum);
      pushOp({
        type: 'tool_change',
        tool: toolNum,
        ...(sWord ? { spindleSpeed: sWord } : {}),
        ...(fWord ? { feed: fWord } : {}),
        sourceRef,
      });
    }

    const hasMotionAxes = Object.keys(axisWords).length > 0;
    const hasCycleGCode = gCodes.some((g) => g === 73 || (g >= 81 && g <= 89));
    const isCycleBlock = !consumedAxes && Boolean(activeCycleKind) && (hasCycleGCode || hasMotionAxes);
    const hasArcParams = Object.keys(centerWords).length > 0 || rWord !== undefined;
    const isRegularMotionBlock = !consumedAxes && !isCycleBlock && (hasMotionAxes || hasArcParams);

    // On a regular motion block, preserve block M-codes on the motion op (rapid/linear/arc) so
    // before/during/after timing is respected (except M6/M98/M99, and M3/M4 when paired with S<speed>).
    let motionMCodes: number[] | undefined;
    if (isRegularMotionBlock) {
      if (sWord && mCodes.includes(3)) {
        pushOp({ type: 'spindle', state: 'cw', speed: sWord, sourceRef });
      } else if (sWord && mCodes.includes(4)) {
        pushOp({ type: 'spindle', state: 'ccw', speed: sWord, sourceRef });
      }
      const attached = mCodes.filter((m) => {
        if (m === 6 || m === 98 || m === 99) return false;
        if (sWord && (m === 3 || m === 4)) return false;
        return true;
      });
      if (attached.length > 0) {
        motionMCodes = attached;
      }
    } else {
      // Spindle control
      if (mCodes.includes(3)) {
        pushOp({ type: 'spindle', state: 'cw', ...(sWord ? { speed: sWord } : {}), sourceRef });
      } else if (mCodes.includes(4)) {
        pushOp({ type: 'spindle', state: 'ccw', ...(sWord ? { speed: sWord } : {}), sourceRef });
      } else if (mCodes.includes(5)) {
        pushOp({ type: 'spindle', state: 'off', sourceRef });
      }

      // Coolant control
      if (mCodes.includes(7)) {
        pushOp({ type: 'coolant', mode: 'mist', sourceRef });
      }
      if (mCodes.includes(8)) {
        pushOp({ type: 'coolant', mode: 'flood', sourceRef });
      }
      if (mCodes.includes(9)) {
        pushOp({ type: 'coolant', mode: 'off', sourceRef });
      }
    }

    // Canned drilling/tapping/boring cycle execution
    if (isCycleBlock && activeCycleKind) {
      if (axisWords.z) cycleZ = axisWords.z;
      if (rWord) cycleR = rWord;
      if (qWord) {
        const qVal = staticNumber(qWord);
        if (activeCycleKind === 'G83' && qVal !== undefined && qVal <= 0) {
          warnings.push(`Line ${block.line}: Invalid Q Value in G83 Canned Cycle.`);
        }
        cycleQ = qWord;
        cycleHasQ = true;
      } else if (activeCycleKind === 'G83' && !cycleHasQ) {
        warnings.push(`Line ${block.line}: Q word missing with g83.`);
      }
      if (pWord) {
        cycleP = pWord;
        cycleHasP = true;
      }

      const cycleFeed = fWord ?? activeFeed;
      const retractModePart = cycleRetractMode ? { retractMode: cycleRetractMode } : {};
      let cycle: IgmCycleSpec;
      if (activeCycleKind === 'G83' || activeCycleKind === 'G73') {
        cycle = {
          kind: 'peck_drill',
          surfaceZ: numExpr(0),
          depth: cycleZ,
          retractZ: cycleR,
          peckDepth: cycleQ,
          feed: cycleFeed,
          ...(activeCycleKind === 'G73' ? { chipBreakOnly: true } : {}),
          ...retractModePart,
        };
      } else if (activeCycleKind === 'G84') {
        cycle = {
          kind: 'tap',
          surfaceZ: numExpr(0),
          depth: cycleZ,
          retractZ: cycleR,
          feed: cycleFeed,
          ...(cycleHasP ? { pitch: cycleP } : {}),
          ...retractModePart,
        };
      } else if (
        activeCycleKind === 'G85' ||
        activeCycleKind === 'G86' ||
        activeCycleKind === 'G87' ||
        activeCycleKind === 'G88' ||
        activeCycleKind === 'G89'
      ) {
        cycle = {
          kind: 'bore',
          surfaceZ: numExpr(0),
          depth: cycleZ,
          retractZ: cycleR,
          feed: cycleFeed,
          ...(activeCycleKind === 'G85' || activeCycleKind === 'G89'
            ? { retractFeed: cycleFeed }
            : {}),
          ...(activeCycleKind === 'G86' || activeCycleKind === 'G88'
            ? { stopSpindleAtBottom: true }
            : {}),
          ...(activeCycleKind === 'G88' || activeCycleKind === 'G89'
            ? { dwellSec: cycleP }
            : {}),
          ...retractModePart,
        };
      } else {
        cycle = {
          kind: 'drill',
          surfaceZ: numExpr(0),
          depth: cycleZ,
          retractZ: cycleR,
          feed: cycleFeed,
          ...(activeCycleKind === 'G82' ? { dwellSec: cycleP } : {}),
          ...retractModePart,
        };
      }

      const at: Partial<Record<'x' | 'y', IgmAxisExpr>> = {};
      if (axisWords.x) at.x = { value: axisWords.x, incremental: distanceMode === 'incremental' };
      if (axisWords.y) at.y = { value: axisWords.y, incremental: distanceMode === 'incremental' };

      pushOp({
        type: 'cycle',
        cycle,
        ...(Object.keys(at).length > 0 ? { at } : {}),
        ...(lWord ? { repeat: lWord } : {}),
        ...(distanceMode === 'incremental' ? { incrementalZ: true } : {}),
        sourceRef,
      });
      continue;
    }

    // Regular motion (G0 / G1 / G2 / G3)
    if (isRegularMotionBlock) {
      const isInc = distanceMode === 'incremental';
      if (motionMode === 'G2' || motionMode === 'G3') {
        const axes: Partial<Record<'x' | 'y' | 'z', IgmAxisExpr>> = {};
        if (axisWords.x) axes.x = { value: axisWords.x, incremental: isInc };
        if (axisWords.y) axes.y = { value: axisWords.y, incremental: isInc };
        if (axisWords.z) axes.z = { value: axisWords.z, incremental: isInc };

        const hasIjk = Object.keys(centerWords).length > 0;
        if (rWord !== undefined && hasIjk) {
          warnings.push(`Line ${block.line}: Mixed radius ijk format for arc.`);
        } else if (rWord === undefined && !hasIjk) {
          warnings.push(`Line ${block.line}: R i j k words all missing for arc.`);
        }
        const useRadius = rWord !== undefined && !hasIjk;
        pushOp({
          type: 'arc',
          axes,
          centerMode: useRadius ? 'radius' : 'offset',
          ...(useRadius ? { radius: rWord } : { center: centerWords }),
          clockwise: motionMode === 'G2',
          plane: activePlane,
          ...(fWord ? { feed: fWord } : {}),
          ...(blockComp !== undefined ? { comp: blockComp } : {}),
          ...(motionMCodes ? { mCodes: motionMCodes } : {}),
          sourceRef,
        });
      } else {
        const axes: Partial<Record<AxisName, IgmAxisExpr>> = {};
        for (const [k, expr] of Object.entries(axisWords)) {
          if (expr) axes[k as AxisName] = { value: expr, incremental: isInc };
        }
        pushOp({
          type: motionMode === 'G0' ? 'rapid' : 'linear',
          axes,
          ...(motionMode === 'G1' && fWord ? { feed: fWord } : {}),
          ...(blockComp !== undefined ? { comp: blockComp } : {}),
          ...(motionMCodes ? { mCodes: motionMCodes } : {}),
          sourceRef,
        });
      }
    }

    // Pass through standalone M-codes (M0, M1, M2, M30, M100..) when not attached to a motion op
    if (!isRegularMotionBlock) {
      for (const m of mCodes) {
        if (
          m === 3 ||
          m === 4 ||
          m === 5 ||
          m === 6 ||
          m === 7 ||
          m === 8 ||
          m === 9 ||
          m === 98 ||
          m === 99
        ) {
          continue;
        }
        pushOp({ type: 'm_code', code: m, timing: getMCodeTiming(m, 'rs274'), sourceRef });
      }
    }
  }

  consumeStockCommentsUpTo(Number.MAX_SAFE_INTEGER);

  if (activeComp !== 'none') {
    warnings.push(
      'Cutter radius compensation (G41/G42) still active at end of program — missing G40.',
    );
  }

  const tools: IgmTool[] | undefined =
    seenTools.size > 0
      ? [...seenTools]
          .sort((a, b) => a - b)
          .map((n) => ({
            number: n,
            type: 'flat' as const,
            diameter: 6,
            length: 40,
            name: `T${n}`,
          }))
      : undefined;

  const resolvedName = options.programName ?? ast.name;
  return {
    version: 1,
    ...(resolvedName ? { name: resolvedName } : {}),
    units: detectedUnits,
    sourceDialect: 'rs274',
    ...(stock ? { stock } : {}),
    ...(tools ? { tools } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    main,
    subroutines,
  };
}

/**
 * Parse an RS274 / G-code program text into a typed `IgmProgram` AST.
 */
export function parseGcodeToProgram(
  gcodeText: string,
  options: GcodeProgramParseOptions = {},
): IgmProgram {
  const ast = parseRs274ToAst(gcodeText, options);
  return rs274AstToProgram(ast, options);
}

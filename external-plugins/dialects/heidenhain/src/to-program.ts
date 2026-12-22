import type {
  AxisName,
  ContourElement2D,
  IgmAxisExpr,
  IgmCompareOp,
  IgmCycleSpec,
  IgmDrillCycleSpec,
  IgmExpr,
  IgmOp,
  IgmProgram,
  IgmStock,
  IgmSubroutine,
  KmxExternalPluginSdk,
  RadiusCompMode,
  SourceRef,
} from '@kmxcnc/plugin-sdk';
import type {
  CyclDefNode,
  HeidenhainExpr,
  HeidenhainProgram,
  HeidenhainStatement,
  RadiusComp,
} from './ast.js';

function numExpr(value: number): IgmExpr {
  return { type: 'number', value };
}


const DEG_TO_RAD = Math.PI / 180;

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
    case 'call':
      return {
        type: 'call',
        fn: expr.fn,
        args: expr.args.map(hhExprToIgmExpr),
      };
  }
}

function hhCompToIgm(comp: RadiusComp | undefined): RadiusCompMode | undefined {
  if (!comp) return undefined;
  if (comp === 'RL') return 'left';
  if (comp === 'RR') return 'right';
  return 'none';
}


function hasSubroutineEnd(statements: HeidenhainStatement[], labelIp: number): boolean {
  for (let i = labelIp + 1; i < statements.length; i++) {
    const s = statements[i]!;
    if (s.type === 'label_def' && s.label === 0) return true;
    if (s.type === 'end_pgm') return false;
    if (s.type === 'm_code' && (s.code === 2 || s.code === 30)) return false;
    if (
      (s.type === 'linear' || s.type === 'polar_linear' || s.type === 'polar_arc') &&
      (s.mCodes?.includes(30) || s.mCodes?.includes(2))
    ) {
      return false;
    }
  }
  return false;
}

/**
 * Converts a parsed Heidenhain Klartext AST into a dialect-neutral structured `IgmProgram`.
 * Covers subroutines (`LBL`/`CALL LBL REP`), inline labels (`FN 9..12` / backward section repeats),
 * Q-parameters (`FN 0..8`), cycles (`CYCL DEF 1/4/5/200/220/251/252`), transforms (`CYCL DEF 7/8/10`),
 * polar moves (`CC`/`LP`/`CP`), tool calls, radius compensation (`RL`/`RR`/`R0`), and `L`/`CC`/`C`/`CR` moves.
 */
export function heidenhainAstToProgram(
  ast: HeidenhainProgram,
  sdk?: KmxExternalPluginSdk,
): IgmProgram {
  if (!sdk) {
    throw new Error('heidenhainAstToProgram requires KmxExternalPluginSdk');
  }
  const { getMCodeTiming, solveCornerFillet } = sdk.igm;
  const { evalIgmExpr } = sdk.cam;
  const main: IgmOp[] = [];
  const subroutines: IgmSubroutine[] = [];
  const inlineLabels = new Set<string>();
  let currentSub: IgmSubroutine | null = null;
  let activeCycle: CyclDefNode | undefined;
  let activeDrillCycle: CyclDefNode | undefined;
  let pendingAutoPatternCycle = false;
  let curX: IgmExpr = numExpr(0);
  let curY: IgmExpr = numExpr(0);
  let numX = 0;
  let numY = 0;
  let numCcX = 0;
  let numCcY = 0;
  let lastLinearStartX = 0;
  let lastLinearStartY = 0;
  let lastContourElem: ContourElement2D | null = null;
  let lastTangent: { dx: number; dy: number } | null = null;
  let activeCompMode: RadiusCompMode = 'none';
  let savedMainCompMode: RadiusCompMode | null = null;
  let activeFeedExpr: IgmExpr | undefined;
  let ccX: IgmExpr | undefined;
  let ccY: IgmExpr | undefined;
  let blk1: { x: number; y: number; z: number } | null = null;
  let blk2: { x: number; y: number; z: number } | null = null;
  let blkCylinder: {
    axis: 'X' | 'Y' | 'Z';
    radius: number;
    length: number;
    dist: number;
  } | null = null;
  const staticQ: Record<string, number> = {};

  interface PendingCorner {
    kind: 'chamfer' | 'round';
    value: number;
    feedRate?: IgmExpr;
    sourceRef: SourceRef;
    targetList: IgmOp[];
    opIndex: number;
    prevElement: ContourElement2D;
    startX: number;
    startY: number;
    cornerX: number;
    cornerY: number;
  }
  let pendingCorner: PendingCorner | null = null;

  const activeOpList = () => (currentSub ? currentSub.body : main);

  const pushOp = (op: IgmOp) => {
    activeOpList().push(op);
  };

  const setCompMode = (comp: RadiusCompMode | undefined, sourceRef: SourceRef) => {
    if (comp !== undefined && comp !== activeCompMode) {
      activeCompMode = comp;
      pushOp({ type: 'radius_comp', mode: comp, sourceRef });
    }
  };

  const evalStatic = (expr: HeidenhainExpr): number => evalIgmExpr(hhExprToIgmExpr(expr), staticQ);

  const addAxisExpr = (base: IgmExpr, delta: IgmExpr): IgmExpr => {
    if (base.type === 'number' && delta.type === 'number') {
      return numExpr(base.value + delta.value);
    }
    return { type: 'binary', op: '+', left: base, right: delta };
  };

  const updateCurXY = (
    xExpr: HeidenhainExpr | undefined,
    incX: boolean | undefined,
    yExpr: HeidenhainExpr | undefined,
    incY: boolean | undefined,
  ): { prevX: number; prevY: number; nextX: number; nextY: number } => {
    const prevX = numX;
    const prevY = numY;
    if (xExpr) {
      const ex = hhExprToIgmExpr(xExpr);
      curX = incX ? addAxisExpr(curX, ex) : ex;
      const vx = evalIgmExpr(ex, staticQ);
      numX = incX ? prevX + vx : vx;
    }
    if (yExpr) {
      const ey = hhExprToIgmExpr(yExpr);
      curY = incY ? addAxisExpr(curY, ey) : ey;
      const vy = evalIgmExpr(ey, staticQ);
      numY = incY ? prevY + vy : vy;
    }
    return { prevX, prevY, nextX: numX, nextY: numY };
  };

  const setLinearTangent = (x0: number, y0: number, x1: number, y1: number) => {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const len = Math.hypot(dx, dy);
    if (len > 1e-9) {
      lastTangent = { dx: dx / len, dy: dy / len };
    }
  };

  const setArcEndTangent = (
    cx: number,
    cy: number,
    ex: number,
    ey: number,
    clockwise: boolean,
  ) => {
    const rx = ex - cx;
    const ry = ey - cy;
    const r = Math.hypot(rx, ry);
    if (r > 1e-9) {
      lastTangent = clockwise
        ? { dx: ry / r, dy: -rx / r }
        : { dx: -ry / r, dy: rx / r };
    }
  };

  const emitTangentialArcTo = (
    sx: number,
    sy: number,
    ex: number,
    ey: number,
    zSpec: IgmAxisExpr | undefined,
    comp: RadiusCompMode | undefined,
    feedExpr: IgmExpr | undefined,
    sourceRef: SourceRef,
    mCodes?: number[],
  ) => {
    const t = lastTangent ?? { dx: 1, dy: 0 };
    const dx = ex - sx;
    const dy = ey - sy;
    const dist2 = dx * dx + dy * dy;
    const nx = -t.dy;
    const ny = t.dx;
    const denom = 2 * (nx * dx + ny * dy);

    const axes: Partial<Record<'x' | 'y' | 'z', IgmAxisExpr>> = {
      x: { value: numExpr(ex), incremental: false },
      y: { value: numExpr(ey), incremental: false },
      ...(zSpec ? { z: zSpec } : {}),
    };

    if (dist2 < 1e-12 || Math.abs(denom) < 1e-9) {
      pushOp({
        type: 'linear',
        axes,
        ...(feedExpr ? { feed: feedExpr } : {}),
        ...(comp !== undefined ? { comp } : {}),
        ...(mCodes && mCodes.length > 0 ? { mCodes } : {}),
        sourceRef,
      });
      lastContourElem = { kind: 'line', startX: sx, startY: sy, endX: ex, endY: ey };
      setLinearTangent(sx, sy, ex, ey);
      return;
    }

    const k = dist2 / denom;
    const cx = sx + k * nx;
    const cy = sy + k * ny;
    const clockwise = k < 0;

    pushOp({
      type: 'arc',
      axes,
      centerMode: 'absolute',
      center: { x: numExpr(cx), y: numExpr(cy) },
      clockwise,
      plane: 'XY',
      ...(feedExpr ? { feed: feedExpr } : {}),
      ...(comp !== undefined ? { comp } : {}),
      ...(mCodes && mCodes.length > 0 ? { mCodes } : {}),
      sourceRef,
    });
    lastContourElem = {
      kind: 'arc',
      startX: sx,
      startY: sy,
      endX: ex,
      endY: ey,
      centerX: cx,
      centerY: cy,
      clockwise,
    };
    setArcEndTangent(cx, cy, ex, ey, clockwise);
  };

  const resolvePendingCorner = (
    nextElement: ContourElement2D,
  ): { startX: number; startY: number } | null => {
    const corner = pendingCorner;
    pendingCorner = null;
    if (!corner) return null;

    const prevOp = corner.targetList[corner.opIndex];
    if (!prevOp || (prevOp.type !== 'linear' && prevOp.type !== 'arc')) return null;

    if (corner.kind === 'chamfer') {
      if (prevOp.type !== 'linear' || nextElement.kind !== 'line') return null;

      const v1x = corner.cornerX - corner.startX;
      const v1y = corner.cornerY - corner.startY;
      const L1 = Math.hypot(v1x, v1y);
      const v2x = nextElement.endX - corner.cornerX;
      const v2y = nextElement.endY - corner.cornerY;
      const L2 = Math.hypot(v2x, v2y);
      if (L1 < 1e-9 || L2 < 1e-9) return null;

      const u1x = v1x / L1;
      const u1y = v1y / L1;
      const u2x = v2x / L2;
      const u2y = v2y / L2;

      const d = Math.min(Math.abs(corner.value), L1 * 0.999, L2 * 0.999);
      if (d < 1e-9) return null;
      const ax = corner.cornerX - u1x * d;
      const ay = corner.cornerY - u1y * d;
      const bx = corner.cornerX + u2x * d;
      const by = corner.cornerY + u2y * d;

      prevOp.axes = {
        ...prevOp.axes,
        x: { value: numExpr(ax), incremental: false },
        y: { value: numExpr(ay), incremental: false },
      };

      const feed = corner.feedRate ?? activeFeedExpr;
      pushOp({
        type: 'linear',
        axes: {
          x: { value: numExpr(bx), incremental: false },
          y: { value: numExpr(by), incremental: false },
        },
        ...(feed ? { feed } : {}),
        ...(activeCompMode !== 'none' ? { comp: activeCompMode } : {}),
        cornerFeature: {
          kind: 'chamfer',
          size: d,
          cornerX: corner.cornerX,
          cornerY: corner.cornerY,
        },
        sourceRef: corner.sourceRef,
      });
      return { startX: bx, startY: by };
    }

    // RND corner rounding: supports Line→Line, Arc→Line, Line→Arc, and Arc→Arc
    const sol = solveCornerFillet(corner.prevElement, nextElement, corner.value);
    if (!sol) return null;

    prevOp.axes = {
      ...prevOp.axes,
      x: { value: numExpr(sol.trimEndX), incremental: false },
      y: { value: numExpr(sol.trimEndY), incremental: false },
    };
    // If trimming a CR (radius-mode) arc, lock its absolute center so trimming cannot flip the arc
    if (prevOp.type === 'arc' && corner.prevElement.kind === 'arc' && prevOp.centerMode === 'radius') {
      prevOp.centerMode = 'absolute';
      prevOp.center = {
        x: numExpr(corner.prevElement.centerX),
        y: numExpr(corner.prevElement.centerY),
      };
      delete prevOp.radius;
    }

    const feed = corner.feedRate ?? activeFeedExpr;
    pushOp({
      type: 'arc',
      axes: {
        x: { value: numExpr(sol.trimStartX), incremental: false },
        y: { value: numExpr(sol.trimStartY), incremental: false },
      },
      centerMode: 'absolute',
      center: { x: numExpr(sol.centerX), y: numExpr(sol.centerY) },
      clockwise: sol.clockwise,
      plane: 'XY',
      ...(feed ? { feed } : {}),
      ...(activeCompMode !== 'none' ? { comp: activeCompMode } : {}),
      cornerFeature: {
        kind: 'fillet',
        radius: sol.radius,
        cornerX: corner.cornerX,
        cornerY: corner.cornerY,
      },
      sourceRef: corner.sourceRef,
    });
    return { startX: sol.trimStartX, startY: sol.trimStartY };
  };

  const lookaheadDirectionFrom = (
    fromIdx: number,
    px: number,
    py: number,
  ): { dx: number; dy: number } => {
    for (let j = fromIdx + 1; j < ast.statements.length; j++) {
      const nextStmt = ast.statements[j]!;
      if (nextStmt.type === 'linear') {
        const nx = nextStmt.x
          ? nextStmt.incremental.x
            ? px + evalStatic(nextStmt.x)
            : evalStatic(nextStmt.x)
          : px;
        const ny = nextStmt.y
          ? nextStmt.incremental.y
            ? py + evalStatic(nextStmt.y)
            : evalStatic(nextStmt.y)
          : py;
        const len = Math.hypot(nx - px, ny - py);
        if (len > 1e-9) {
          return { dx: (nx - px) / len, dy: (ny - py) / len };
        }
      } else if (nextStmt.type === 'label_def') {
        continue;
      } else {
        break;
      }
    }
    return lastTangent ?? { dx: 1, dy: 0 };
  };

  const computeRetractZ = (surfaceZ: IgmExpr, setupClearance: IgmExpr): IgmExpr =>
    surfaceZ.type === 'number' && setupClearance.type === 'number'
      ? numExpr(surfaceZ.value + Math.abs(setupClearance.value))
      : { type: 'binary', op: '+', left: surfaceZ, right: setupClearance };

  const halfDiameterExpr = (diaExpr: HeidenhainExpr | undefined, defaultDia: number): IgmExpr => {
    if (!diaExpr) return numExpr(defaultDia / 2);
    if (diaExpr.type === 'number') return numExpr(Math.abs(diaExpr.value) / 2);
    // Simplify `expr * 2` produced by legacy CYCL DEF 5 (radius stored as Q223 = radius * 2)
    if (
      diaExpr.type === 'binary' &&
      diaExpr.op === '*' &&
      diaExpr.right.type === 'number' &&
      Math.abs(diaExpr.right.value - 2) < 1e-9
    ) {
      return hhExprToIgmExpr(diaExpr.left);
    }
    return { type: 'binary', op: '/', left: hhExprToIgmExpr(diaExpr), right: numExpr(2) };
  };

  const buildDrillCycleSpec = (cyc: CyclDefNode): IgmDrillCycleSpec => {
    const getExpr = (q: number, def: number): IgmExpr =>
      cyc.params[q] ? hhExprToIgmExpr(cyc.params[q]!) : numExpr(def);
    const setupClearance = getExpr(200, 2);
    const depth = getExpr(201, -10);
    const peck = cyc.params[202] ? hhExprToIgmExpr(cyc.params[202]!) : undefined;
    const surfaceZ = getExpr(203, 0);
    const feed = getExpr(206, 200);
    const retractZ = computeRetractZ(surfaceZ, setupClearance);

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

  const buildBoltCircleSpec = (cyc: CyclDefNode): IgmCycleSpec => {
    const centerX = cyc.params[216] ? hhExprToIgmExpr(cyc.params[216]!) : curX;
    const centerY = cyc.params[217] ? hhExprToIgmExpr(cyc.params[217]!) : curY;
    const radius = halfDiameterExpr(cyc.params[244] ?? cyc.params[222], 50);
    const startAngleParam = cyc.params[245] ?? cyc.params[224];
    const startAngleDeg = startAngleParam ? hhExprToIgmExpr(startAngleParam) : numExpr(0);
    const holeCount = cyc.params[241] ? hhExprToIgmExpr(cyc.params[241]!) : numExpr(4);
    const stepParam = cyc.params[247] ?? cyc.params[225];
    const stepExpr = stepParam ? hhExprToIgmExpr(stepParam) : undefined;
    const includeStep =
      stepExpr !== undefined && (stepExpr.type !== 'number' || Math.abs(stepExpr.value) > 1e-9);
    const drill: IgmDrillCycleSpec = activeDrillCycle
      ? buildDrillCycleSpec(activeDrillCycle)
      : {
          kind: 'drill',
          surfaceZ: numExpr(0),
          depth: numExpr(-5),
          retractZ: numExpr(2),
          feed: numExpr(200),
        };
    return {
      kind: 'bolt_circle',
      centerX,
      centerY,
      radius,
      startAngleDeg,
      holeCount,
      ...(includeStep ? { angleStepDeg: stepExpr } : {}),
      drill,
    };
  };

  const buildRectPocketSpec = (cyc: CyclDefNode): IgmCycleSpec => {
    const getExpr = (q: number, def: number): IgmExpr =>
      cyc.params[q] ? hhExprToIgmExpr(cyc.params[q]!) : numExpr(def);
    const centerX = cyc.params[216] ? hhExprToIgmExpr(cyc.params[216]!) : curX;
    const centerY = cyc.params[217] ? hhExprToIgmExpr(cyc.params[217]!) : curY;
    const lengthX = getExpr(218, 20);
    const widthY = getExpr(219, 20);
    const cornerRadius = cyc.params[220] ? hhExprToIgmExpr(cyc.params[220]!) : undefined;
    const includeCornerRadius =
      cornerRadius !== undefined &&
      (cornerRadius.type !== 'number' || Math.abs(cornerRadius.value) > 1e-9);
    const setupClearance = getExpr(200, 2);
    const depth = getExpr(201, -5);
    const stepDown = cyc.params[202] ? hhExprToIgmExpr(cyc.params[202]!) : undefined;
    const surfaceZ = getExpr(203, 0);
    const retractZ = computeRetractZ(surfaceZ, setupClearance);
    const plungeFeed = cyc.params[206] ? hhExprToIgmExpr(cyc.params[206]!) : undefined;
    const feed = getExpr(207, 500);
    return {
      kind: 'rect_pocket',
      centerX,
      centerY,
      lengthX,
      widthY,
      surfaceZ,
      depth,
      retractZ,
      ...(stepDown ? { stepDown } : {}),
      ...(includeCornerRadius ? { cornerRadius } : {}),
      feed,
      ...(plungeFeed ? { plungeFeed } : {}),
    };
  };

  const buildCircPocketSpec = (cyc: CyclDefNode): IgmCycleSpec => {
    const getExpr = (q: number, def: number): IgmExpr =>
      cyc.params[q] ? hhExprToIgmExpr(cyc.params[q]!) : numExpr(def);
    const centerX = cyc.params[216] ? hhExprToIgmExpr(cyc.params[216]!) : curX;
    const centerY = cyc.params[217] ? hhExprToIgmExpr(cyc.params[217]!) : curY;
    const radius = halfDiameterExpr(cyc.params[223], 20);
    const setupClearance = getExpr(200, 2);
    const depth = getExpr(201, -5);
    const stepDown = cyc.params[202] ? hhExprToIgmExpr(cyc.params[202]!) : undefined;
    const surfaceZ = getExpr(203, 0);
    const retractZ = computeRetractZ(surfaceZ, setupClearance);
    const plungeFeed = cyc.params[206] ? hhExprToIgmExpr(cyc.params[206]!) : undefined;
    const feed = getExpr(207, 500);
    return {
      kind: 'circ_pocket',
      centerX,
      centerY,
      radius,
      surfaceZ,
      depth,
      retractZ,
      ...(stepDown ? { stepDown } : {}),
      feed,
      ...(plungeFeed ? { plungeFeed } : {}),
    };
  };

  const buildTapCycleSpec = (cyc: CyclDefNode): IgmCycleSpec => {
    const getExpr = (q: number, def: number): IgmExpr =>
      cyc.params[q] ? hhExprToIgmExpr(cyc.params[q]!) : numExpr(def);
    const setupClearance = getExpr(200, 2);
    const depth = getExpr(201, -10);
    const surfaceZ = getExpr(203, 0);
    const retractZ = computeRetractZ(surfaceZ, setupClearance);
    const feed = getExpr(206, 200);
    const rawPitch = cyc.params[239] ? hhExprToIgmExpr(cyc.params[239]!) : undefined;
    let pitch = rawPitch;
    let leftHand = false;
    if (rawPitch && rawPitch.type === 'number' && rawPitch.value < 0) {
      leftHand = true;
      pitch = numExpr(Math.abs(rawPitch.value));
    }
    return {
      kind: 'tap',
      surfaceZ,
      depth,
      retractZ,
      feed,
      ...(pitch ? { pitch } : {}),
      ...(leftHand ? { leftHand: true } : {}),
    };
  };

  const buildBoreCycleSpec = (cyc: CyclDefNode): IgmCycleSpec => {
    const getExpr = (q: number, def: number): IgmExpr =>
      cyc.params[q] ? hhExprToIgmExpr(cyc.params[q]!) : numExpr(def);
    const setupClearance = getExpr(200, 2);
    const depth = getExpr(201, -10);
    const surfaceZ = getExpr(203, 0);
    const retractZ = computeRetractZ(surfaceZ, setupClearance);
    const feed = getExpr(206, 200);
    const dwellSec = cyc.params[211] ? hhExprToIgmExpr(cyc.params[211]!) : undefined;
    const includeDwell =
      dwellSec !== undefined && (dwellSec.type !== 'number' || Math.abs(dwellSec.value) > 1e-9);
    const retractFeed = cyc.params[208] ? hhExprToIgmExpr(cyc.params[208]!) : undefined;
    const includeRetractFeed =
      retractFeed !== undefined &&
      (retractFeed.type !== 'number' || Math.abs(retractFeed.value) > 1e-9);
    return {
      kind: 'bore',
      surfaceZ,
      depth,
      retractZ,
      feed,
      ...(includeDwell ? { dwellSec } : {}),
      ...(includeRetractFeed ? { retractFeed } : {}),
      ...(cyc.cycleNumber === 202 ? { stopSpindleAtBottom: true } : {}),
    };
  };

  const buildSlotCycleSpec = (cyc: CyclDefNode): IgmCycleSpec => {
    const getExpr = (q: number, def: number): IgmExpr =>
      cyc.params[q] ? hhExprToIgmExpr(cyc.params[q]!) : numExpr(def);
    const centerX = cyc.params[216] ? hhExprToIgmExpr(cyc.params[216]!) : curX;
    const centerY = cyc.params[217] ? hhExprToIgmExpr(cyc.params[217]!) : curY;
    const length = getExpr(218, 30);
    const width = getExpr(219, 10);
    const angleDeg = cyc.params[224] ? hhExprToIgmExpr(cyc.params[224]!) : undefined;
    const includeAngle =
      angleDeg !== undefined && (angleDeg.type !== 'number' || Math.abs(angleDeg.value) > 1e-9);
    const setupClearance = getExpr(200, 2);
    const depth = getExpr(201, -5);
    const stepDown = cyc.params[202] ? hhExprToIgmExpr(cyc.params[202]!) : undefined;
    const surfaceZ = getExpr(203, 0);
    const retractZ = computeRetractZ(surfaceZ, setupClearance);
    const plungeFeed = cyc.params[206] ? hhExprToIgmExpr(cyc.params[206]!) : undefined;
    const feed = getExpr(207, 500);
    return {
      kind: 'slot',
      centerX,
      centerY,
      length,
      width,
      ...(includeAngle ? { angleDeg } : {}),
      surfaceZ,
      depth,
      retractZ,
      ...(stepDown ? { stepDown } : {}),
      feed,
      ...(plungeFeed ? { plungeFeed } : {}),
    };
  };

  const buildHoleGridSpec = (cyc: CyclDefNode): IgmCycleSpec => {
    const getExpr = (q: number, def: number): IgmExpr =>
      cyc.params[q] ? hhExprToIgmExpr(cyc.params[q]!) : numExpr(def);
    const startX = cyc.params[225]
      ? hhExprToIgmExpr(cyc.params[225]!)
      : cyc.params[216]
        ? hhExprToIgmExpr(cyc.params[216]!)
        : curX;
    const startY = cyc.params[226]
      ? hhExprToIgmExpr(cyc.params[226]!)
      : cyc.params[217]
        ? hhExprToIgmExpr(cyc.params[217]!)
        : curY;
    const spacingX = getExpr(237, 10);
    const spacingY = getExpr(238, 10);
    const countX = getExpr(242, 2);
    const countY = getExpr(243, 2);
    const angleDeg = cyc.params[224] ? hhExprToIgmExpr(cyc.params[224]!) : undefined;
    const includeAngle =
      angleDeg !== undefined && (angleDeg.type !== 'number' || Math.abs(angleDeg.value) > 1e-9);
    const drill: IgmDrillCycleSpec = activeDrillCycle
      ? buildDrillCycleSpec(activeDrillCycle)
      : {
          kind: 'drill',
          surfaceZ: numExpr(0),
          depth: numExpr(-5),
          retractZ: numExpr(2),
          feed: numExpr(200),
        };
    return {
      kind: 'hole_grid',
      startX,
      startY,
      spacingX,
      spacingY,
      countX,
      countY,
      ...(includeAngle ? { angleDeg } : {}),
      drill,
    };
  };

  const emitActiveCycle = (sourceRef: SourceRef) => {
    if (!activeCycle) return;
    const cNum = activeCycle.cycleNumber;
    if (cNum === 9) {
      pushOp({
        type: 'dwell',
        seconds: activeCycle.dwellTime ? hhExprToIgmExpr(activeCycle.dwellTime) : numExpr(0),
        sourceRef,
      });
      return;
    }
    let spec: IgmCycleSpec | undefined;
    if (cNum === 1 || cNum === 200) {
      spec = buildDrillCycleSpec(activeCycle);
    } else if (cNum === 2 || cNum === 206 || cNum === 207) {
      spec = buildTapCycleSpec(activeCycle);
    } else if (cNum === 201 || cNum === 202) {
      spec = buildBoreCycleSpec(activeCycle);
    } else if (cNum === 3 || cNum === 253 || cNum === 254) {
      spec = buildSlotCycleSpec(activeCycle);
    } else if (cNum === 220) {
      pendingAutoPatternCycle = false;
      spec = buildBoltCircleSpec(activeCycle);
    } else if (cNum === 221) {
      pendingAutoPatternCycle = false;
      spec = buildHoleGridSpec(activeCycle);
    } else if (cNum === 251 || cNum === 4) {
      spec = buildRectPocketSpec(activeCycle);
    } else if (cNum === 252 || cNum === 5) {
      spec = buildCircPocketSpec(activeCycle);
    }
    if (spec) {
      pushOp({ type: 'cycle', cycle: spec, sourceRef });
    }
  };

  const flushPendingPatternCycle = () => {
    if (pendingAutoPatternCycle && activeCycle) {
      if (activeCycle.cycleNumber === 220) {
        pendingAutoPatternCycle = false;
        pushOp({
          type: 'cycle',
          cycle: buildBoltCircleSpec(activeCycle),
          sourceRef: {
            source: 'heidenhain',
            key: String(activeCycle.line),
            line: activeCycle.line,
            label: `Klartext Line ${activeCycle.line}`,
          },
        });
      } else if (activeCycle.cycleNumber === 221) {
        pendingAutoPatternCycle = false;
        pushOp({
          type: 'cycle',
          cycle: buildHoleGridSpec(activeCycle),
          sourceRef: {
            source: 'heidenhain',
            key: String(activeCycle.line),
            line: activeCycle.line,
            label: `Klartext Line ${activeCycle.line}`,
          },
        });
      }
    }
  };

  for (let stmtIdx = 0; stmtIdx < ast.statements.length; stmtIdx++) {
    const stmt = ast.statements[stmtIdx]!;
    const sourceRef: SourceRef = {
      source: 'heidenhain',
      key: String(stmt.line),
      line: stmt.line,
      label: `Klartext Line ${stmt.line}`,
    };

    if (pendingAutoPatternCycle && stmt.type !== 'cycl_call') {
      flushPendingPatternCycle();
    }

    switch (stmt.type) {
      case 'begin_pgm':
      case 'end_pgm':
        break;

      case 'blk_form': {
        const pt = {
          x: evalStatic(stmt.x),
          y: evalStatic(stmt.y),
          z: evalStatic(stmt.z),
        };
        if (stmt.point === 1) blk1 = pt;
        else blk2 = pt;
        break;
      }

      case 'blk_form_cylinder': {
        blkCylinder = {
          axis: stmt.axis,
          radius: Math.abs(evalStatic(stmt.radius)),
          length: Math.abs(evalStatic(stmt.length)),
          dist: evalStatic(stmt.dist),
        };
        break;
      }

      case 'tool_def':
        // Collected below, independently of motion order.
        break;

      case 'tool_call':
        if (stmt.feedRate) activeFeedExpr = hhExprToIgmExpr(stmt.feedRate);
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
        staticQ[String(stmt.target)] = evalIgmExpr(expr, staticQ);
        break;
      }

      case 'label_def':
        if (stmt.label === 0) {
          if (currentSub) {
            currentSub.endSourceRef = sourceRef;
            if (savedMainCompMode !== null) {
              activeCompMode = savedMainCompMode;
              savedMainCompMode = null;
            }
          }
          currentSub = null;
        } else if (!currentSub && hasSubroutineEnd(ast.statements, stmtIdx)) {
          savedMainCompMode = activeCompMode;
          activeCompMode = 'none';
          currentSub = { id: stmt.label, body: [], sourceRef };
          subroutines.push(currentSub);
        } else {
          inlineLabels.add(String(stmt.label));
          pushOp({ type: 'label', id: stmt.label, sourceRef });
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
        const isSectionRepeat = inlineLabels.has(String(stmt.label));
        pushOp({
          type: 'sub_call',
          target: stmt.label,
          ...(repeat ? { repeat } : {}),
          ...(isSectionRepeat ? { sectionRepeat: true } : {}),
          sourceRef,
        });
        break;
      }

      case 'fn_goto': {
        const opMap: Record<typeof stmt.op, IgmCompareOp> = {
          eq: '==',
          ne: '!=',
          gt: '>',
          lt: '<',
        };
        pushOp({
          type: 'if_goto',
          left: hhExprToIgmExpr(stmt.left),
          op: opMap[stmt.op],
          right: hhExprToIgmExpr(stmt.right),
          targetLabel: stmt.targetLabel,
          sourceRef,
        });
        break;
      }

      case 'cycl_def':
        if (stmt.cycleNumber === 7) {
          pushOp({
            type: 'transform',
            kind: 'datum_shift',
            ...(stmt.datumShift?.x ? { x: hhExprToIgmExpr(stmt.datumShift.x) } : {}),
            ...(stmt.datumShift?.y ? { y: hhExprToIgmExpr(stmt.datumShift.y) } : {}),
            ...(stmt.datumShift?.z ? { z: hhExprToIgmExpr(stmt.datumShift.z) } : {}),
            reset: !stmt.datumShift,
            sourceRef,
          });
        } else if (stmt.cycleNumber === 8) {
          const axes = (stmt.mirrorAxes ?? [])
            .map((a) => a.toLowerCase())
            .filter((a): a is 'x' | 'y' => a === 'x' || a === 'y');
          pushOp({
            type: 'transform',
            kind: 'mirror',
            axes,
            sourceRef,
          });
        } else if (stmt.cycleNumber === 10) {
          pushOp({
            type: 'transform',
            kind: 'rotation',
            angleDeg: stmt.rotationAngle ? hhExprToIgmExpr(stmt.rotationAngle) : numExpr(0),
            incremental: Boolean(stmt.rotationIncremental),
            sourceRef,
          });
        } else if (stmt.cycleNumber === 11) {
          pushOp({
            type: 'transform',
            kind: 'scale',
            factor: stmt.scaleFactor ? hhExprToIgmExpr(stmt.scaleFactor) : numExpr(1),
            sourceRef,
          });
        } else if (stmt.cycleNumber === 1 || stmt.cycleNumber === 200) {
          activeCycle = stmt;
          activeDrillCycle = stmt;
        } else if (stmt.cycleNumber === 220 || stmt.cycleNumber === 221) {
          activeCycle = stmt;
          pendingAutoPatternCycle = true;
        } else if (
          stmt.cycleNumber === 2 ||
          stmt.cycleNumber === 3 ||
          stmt.cycleNumber === 4 ||
          stmt.cycleNumber === 5 ||
          stmt.cycleNumber === 9 ||
          stmt.cycleNumber === 201 ||
          stmt.cycleNumber === 202 ||
          stmt.cycleNumber === 206 ||
          stmt.cycleNumber === 207 ||
          stmt.cycleNumber === 251 ||
          stmt.cycleNumber === 252 ||
          stmt.cycleNumber === 253 ||
          stmt.cycleNumber === 254
        ) {
          activeCycle = stmt;
        }
        break;

      case 'cycl_call':
        emitActiveCycle(sourceRef);
        break;

      case 'circle_center': {
        if (stmt.x) {
          const ex = hhExprToIgmExpr(stmt.x);
          ccX = stmt.incremental.x ? addAxisExpr(curX, ex) : ex;
          numCcX = stmt.incremental.x ? numX + evalIgmExpr(ex, staticQ) : evalIgmExpr(ex, staticQ);
        } else {
          ccX = curX;
          numCcX = numX;
        }
        if (stmt.y) {
          const ey = hhExprToIgmExpr(stmt.y);
          ccY = stmt.incremental.y ? addAxisExpr(curY, ey) : ey;
          numCcY = stmt.incremental.y ? numY + evalIgmExpr(ey, staticQ) : evalIgmExpr(ey, staticQ);
        } else {
          ccY = curY;
          numCcY = numY;
        }
        pushOp({
          type: 'pole',
          ...(stmt.x
            ? { x: { value: hhExprToIgmExpr(stmt.x), incremental: Boolean(stmt.incremental.x) } }
            : {}),
          ...(stmt.y
            ? { y: { value: hhExprToIgmExpr(stmt.y), incremental: Boolean(stmt.incremental.y) } }
            : {}),
          sourceRef,
        });
        break;
      }

      case 'polar_linear': {
        const comp = hhCompToIgm(stmt.comp);
        setCompMode(comp, sourceRef);
        const nonCycleMCodes = (stmt.mCodes ?? []).filter((m) => m !== 99);
        pushOp({
          type: 'polar_linear',
          ...(stmt.fMax ? { rapid: true } : {}),
          ...(stmt.pr
            ? { radius: { value: hhExprToIgmExpr(stmt.pr), incremental: stmt.incrementalPr } }
            : {}),
          ...(stmt.pa
            ? { angle: { value: hhExprToIgmExpr(stmt.pa), incremental: stmt.incrementalPa } }
            : {}),
          ...(stmt.z
            ? { z: { value: hhExprToIgmExpr(stmt.z), incremental: Boolean(stmt.incrementalZ) } }
            : {}),
          ...(!stmt.fMax && stmt.feedRate ? { feed: hhExprToIgmExpr(stmt.feedRate) } : {}),
          ...(comp !== undefined ? { comp } : {}),
          ...(nonCycleMCodes.length > 0 ? { mCodes: nonCycleMCodes } : {}),
          sourceRef,
        });
        if (stmt.mCodes?.includes(99) || stmt.mCode === 99) {
          emitActiveCycle(sourceRef);
        }
        break;
      }

      case 'polar_arc': {
        const comp = hhCompToIgm(stmt.comp);
        setCompMode(comp, sourceRef);
        if (stmt.feedRate) activeFeedExpr = hhExprToIgmExpr(stmt.feedRate);
        const clockwise = stmt.dr === '-';
        const prevX = numX;
        const prevY = numY;
        const r = Math.hypot(prevX - numCcX, prevY - numCcY);
        const startADeg = r > 1e-9 ? (Math.atan2(prevY - numCcY, prevX - numCcX) * 180) / Math.PI : 0;
        const aVal = stmt.pa ? evalStatic(stmt.pa) : stmt.incrementalPa ? 0 : startADeg;
        const isFullOrMultiTurn = stmt.incrementalPa && Math.abs(aVal) >= 360 - 1e-6;
        const endADeg = stmt.incrementalPa ? startADeg + aVal : aVal;
        const nextX = r > 1e-9 ? numCcX + r * Math.cos(endADeg * DEG_TO_RAD) : prevX;
        const nextY = r > 1e-9 ? numCcY + r * Math.sin(endADeg * DEG_TO_RAD) : prevY;

        let elemStartX = prevX;
        let elemStartY = prevY;
        let cornerResolved = false;
        if (pendingCorner && r > 1e-9 && !isFullOrMultiTurn) {
          const resolved = resolvePendingCorner({
            kind: 'arc',
            startX: prevX,
            startY: prevY,
            endX: nextX,
            endY: nextY,
            centerX: numCcX,
            centerY: numCcY,
            clockwise,
          });
          if (resolved) {
            elemStartX = resolved.startX;
            elemStartY = resolved.startY;
            cornerResolved = true;
          }
        } else {
          pendingCorner = null;
        }

        numX = nextX;
        numY = nextY;
        lastContourElem =
          r > 1e-9
            ? {
                kind: 'arc',
                startX: elemStartX,
                startY: elemStartY,
                endX: nextX,
                endY: nextY,
                centerX: numCcX,
                centerY: numCcY,
                clockwise,
              }
            : null;
        if (r > 1e-9) {
          setArcEndTangent(numCcX, numCcY, nextX, nextY, clockwise);
        }

        const nonCycleMCodes = (stmt.mCodes ?? []).filter((m) => m !== 99);
        if (cornerResolved) {
          // Emit explicit Cartesian arc ending at exact original (nextX, nextY) so trimming
          // the start point with RND does not shift an incremental IPA sweep angle!
          pushOp({
            type: 'arc',
            axes: {
              x: { value: numExpr(nextX), incremental: false },
              y: { value: numExpr(nextY), incremental: false },
              ...(stmt.z
                ? {
                    z: {
                      value: hhExprToIgmExpr(stmt.z),
                      incremental: Boolean(stmt.incrementalZ),
                    },
                  }
                : {}),
            },
            centerMode: 'absolute',
            center: {
              x: numExpr(numCcX),
              y: numExpr(numCcY),
            },
            clockwise,
            plane: 'XY',
            ...(stmt.feedRate ? { feed: hhExprToIgmExpr(stmt.feedRate) } : {}),
            ...(comp !== undefined ? { comp } : {}),
            ...(nonCycleMCodes.length > 0 ? { mCodes: nonCycleMCodes } : {}),
            sourceRef,
          });
        } else {
          pushOp({
            type: 'polar_arc',
            ...(stmt.pa
              ? { angle: { value: hhExprToIgmExpr(stmt.pa), incremental: stmt.incrementalPa } }
              : {}),
            clockwise,
            ...(stmt.z
              ? { z: { value: hhExprToIgmExpr(stmt.z), incremental: Boolean(stmt.incrementalZ) } }
              : {}),
            ...(stmt.feedRate ? { feed: hhExprToIgmExpr(stmt.feedRate) } : {}),
            ...(comp !== undefined ? { comp } : {}),
            ...(nonCycleMCodes.length > 0 ? { mCodes: nonCycleMCodes } : {}),
            sourceRef,
          });
        }
        if (stmt.mCodes?.includes(99) || stmt.mCode === 99) {
          emitActiveCycle(sourceRef);
        }
        break;
      }

      case 'linear': {
        const comp = hhCompToIgm(stmt.comp);
        setCompMode(comp, sourceRef);
        if (!stmt.fMax && stmt.feedRate) {
          activeFeedExpr = hhExprToIgmExpr(stmt.feedRate);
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
        const { prevX, prevY, nextX, nextY } = updateCurXY(
          stmt.x,
          stmt.incremental.x,
          stmt.y,
          stmt.incremental.y,
        );
        let elemStartX = prevX;
        let elemStartY = prevY;
        if (pendingCorner && !stmt.fMax) {
          const resolved = resolvePendingCorner({
            kind: 'line',
            startX: prevX,
            startY: prevY,
            endX: nextX,
            endY: nextY,
          });
          if (resolved) {
            elemStartX = resolved.startX;
            elemStartY = resolved.startY;
          }
        } else {
          pendingCorner = null;
        }
        lastLinearStartX = elemStartX;
        lastLinearStartY = elemStartY;
        lastContourElem = stmt.fMax
          ? null
          : { kind: 'line', startX: elemStartX, startY: elemStartY, endX: nextX, endY: nextY };
        setLinearTangent(elemStartX, elemStartY, nextX, nextY);
        const nonCycleMCodes = (stmt.mCodes ?? []).filter((m) => m !== 99);
        pushOp({
          type: stmt.fMax ? 'rapid' : 'linear',
          axes,
          ...(!stmt.fMax && stmt.feedRate ? { feed: hhExprToIgmExpr(stmt.feedRate) } : {}),
          ...(comp !== undefined ? { comp } : {}),
          ...(nonCycleMCodes.length > 0 ? { mCodes: nonCycleMCodes } : {}),
          sourceRef,
        });
        if (stmt.mCodes?.includes(99) || stmt.mCode === 99) {
          emitActiveCycle(sourceRef);
        }
        break;
      }

      case 'chamfer': {
        const list = activeOpList();
        const lastIdx = list.length - 1;
        const prevOp = lastIdx >= 0 ? list[lastIdx] : undefined;
        if (prevOp && prevOp.type === 'linear') {
          pendingCorner = {
            kind: 'chamfer',
            value: evalStatic(stmt.length),
            ...(stmt.feedRate ? { feedRate: hhExprToIgmExpr(stmt.feedRate) } : {}),
            sourceRef,
            targetList: list,
            opIndex: lastIdx,
            prevElement: lastContourElem ?? {
              kind: 'line',
              startX: lastLinearStartX,
              startY: lastLinearStartY,
              endX: numX,
              endY: numY,
            },
            startX: lastLinearStartX,
            startY: lastLinearStartY,
            cornerX: numX,
            cornerY: numY,
          };
        }
        break;
      }

      case 'round_corner': {
        const list = activeOpList();
        const lastIdx = list.length - 1;
        const prevOp = lastIdx >= 0 ? list[lastIdx] : undefined;
        if (prevOp && (prevOp.type === 'linear' || prevOp.type === 'arc') && lastContourElem) {
          pendingCorner = {
            kind: 'round',
            value: evalStatic(stmt.radius),
            ...(stmt.feedRate ? { feedRate: hhExprToIgmExpr(stmt.feedRate) } : {}),
            sourceRef,
            targetList: list,
            opIndex: lastIdx,
            prevElement: lastContourElem,
            startX: lastLinearStartX,
            startY: lastLinearStartY,
            cornerX: numX,
            cornerY: numY,
          };
        }
        break;
      }

      case 'tangential_arc': {
        pendingCorner = null;
        const comp = hhCompToIgm(stmt.comp);
        setCompMode(comp, sourceRef);
        if (stmt.feedRate) activeFeedExpr = hhExprToIgmExpr(stmt.feedRate);
        const { prevX, prevY, nextX, nextY } = updateCurXY(
          stmt.x,
          stmt.incremental.x,
          stmt.y,
          stmt.incremental.y,
        );
        const zSpec: IgmAxisExpr | undefined = stmt.z
          ? { value: hhExprToIgmExpr(stmt.z), incremental: Boolean(stmt.incremental.z) }
          : undefined;
        const nonCycleMCodes = (stmt.mCodes ?? []).filter((m) => m !== 99);
        emitTangentialArcTo(
          prevX,
          prevY,
          nextX,
          nextY,
          zSpec,
          comp,
          stmt.feedRate ? hhExprToIgmExpr(stmt.feedRate) : undefined,
          sourceRef,
          nonCycleMCodes,
        );
        if (stmt.mCodes?.includes(99) || stmt.mCode === 99) {
          emitActiveCycle(sourceRef);
        }
        break;
      }

      case 'polar_tangential_arc': {
        pendingCorner = null;
        const comp = hhCompToIgm(stmt.comp);
        setCompMode(comp, sourceRef);
        if (stmt.feedRate) activeFeedExpr = hhExprToIgmExpr(stmt.feedRate);
        const sx = numX;
        const sy = numY;
        const curR = Math.hypot(sx - numCcX, sy - numCcY);
        const curA = (Math.atan2(sy - numCcY, sx - numCcX) * 180) / Math.PI;
        const targetR = stmt.pr
          ? stmt.incrementalPr
            ? curR + evalStatic(stmt.pr)
            : evalStatic(stmt.pr)
          : curR;
        const targetA = stmt.pa
          ? stmt.incrementalPa
            ? curA + evalStatic(stmt.pa)
            : evalStatic(stmt.pa)
          : curA;
        const ex = numCcX + targetR * Math.cos(targetA * DEG_TO_RAD);
        const ey = numCcY + targetR * Math.sin(targetA * DEG_TO_RAD);
        curX = numExpr(ex);
        curY = numExpr(ey);
        numX = ex;
        numY = ey;
        const zSpec: IgmAxisExpr | undefined = stmt.z
          ? { value: hhExprToIgmExpr(stmt.z), incremental: Boolean(stmt.incrementalZ) }
          : undefined;
        const nonCycleMCodes = (stmt.mCodes ?? []).filter((m) => m !== 99);
        emitTangentialArcTo(
          sx,
          sy,
          ex,
          ey,
          zSpec,
          comp,
          stmt.feedRate ? hhExprToIgmExpr(stmt.feedRate) : undefined,
          sourceRef,
          nonCycleMCodes,
        );
        if (stmt.mCodes?.includes(99) || stmt.mCode === 99) {
          emitActiveCycle(sourceRef);
        }
        break;
      }

      case 'approach': {
        pendingCorner = null;
        const comp = hhCompToIgm(stmt.comp);
        const prevCompMode = activeCompMode;
        const compChanged = comp !== undefined && comp !== prevCompMode;
        if (comp !== undefined) activeCompMode = comp;
        if (!stmt.fMax && stmt.feedRate) activeFeedExpr = hhExprToIgmExpr(stmt.feedRate);
        const feedExpr = !stmt.fMax && stmt.feedRate ? hhExprToIgmExpr(stmt.feedRate) : undefined;
        const px = stmt.x
          ? stmt.incremental.x
            ? numX + evalStatic(stmt.x)
            : evalStatic(stmt.x)
          : numX;
        const py = stmt.y
          ? stmt.incremental.y
            ? numY + evalStatic(stmt.y)
            : evalStatic(stmt.y)
          : numY;
        const zSpec: IgmAxisExpr | undefined = stmt.z
          ? { value: hhExprToIgmExpr(stmt.z), incremental: Boolean(stmt.incremental.z) }
          : undefined;
        const u = lookaheadDirectionFrom(stmtIdx, px, py);
        const sideRight = activeCompMode === 'right';
        const nx = sideRight ? u.dy : -u.dy;
        const ny = sideRight ? -u.dx : u.dx;

        if (stmt.mode === 'LT' || stmt.mode === 'LN') {
          const len = stmt.len ? Math.abs(evalStatic(stmt.len)) : 5;
          const auxX = stmt.mode === 'LT' ? px - u.dx * len : px + nx * len;
          const auxY = stmt.mode === 'LT' ? py - u.dy * len : py + ny * len;
          pushOp({
            type: 'rapid',
            axes: {
              x: { value: numExpr(auxX), incremental: false },
              y: { value: numExpr(auxY), incremental: false },
              ...(zSpec ? { z: zSpec } : {}),
            },
            sourceRef,
          });
          if (compChanged) {
            pushOp({ type: 'radius_comp', mode: comp, sourceRef });
          }
          pushOp({
            type: stmt.fMax ? 'rapid' : 'linear',
            axes: {
              x: { value: numExpr(px), incremental: false },
              y: { value: numExpr(py), incremental: false },
            },
            ...(feedExpr ? { feed: feedExpr } : {}),
            ...(comp !== undefined ? { comp } : {}),
            sourceRef,
          });
        } else {
          // CT or LCT
          const r = stmt.radius ? Math.abs(evalStatic(stmt.radius)) : 5;
          const ccaDeg = stmt.cca ? Math.abs(evalStatic(stmt.cca)) : 90;
          const cx = px + nx * r;
          const cy = py + ny * r;
          const clockwise = sideRight;
          const backRad = (clockwise ? ccaDeg : -ccaDeg) * DEG_TO_RAD;
          const vx = px - cx;
          const vy = py - cy;
          const auxX = cx + vx * Math.cos(backRad) - vy * Math.sin(backRad);
          const auxY = cy + vx * Math.sin(backRad) + vy * Math.cos(backRad);

          if (stmt.mode === 'CT') {
            pushOp({
              type: 'rapid',
              axes: {
                x: { value: numExpr(auxX), incremental: false },
                y: { value: numExpr(auxY), incremental: false },
                ...(zSpec ? { z: zSpec } : {}),
              },
              sourceRef,
            });
            if (compChanged) {
              pushOp({ type: 'radius_comp', mode: comp, sourceRef });
            }
          } else {
            if (compChanged) {
              pushOp({ type: 'radius_comp', mode: comp, sourceRef });
            }
            pushOp({
              type: stmt.fMax ? 'rapid' : 'linear',
              axes: {
                x: { value: numExpr(auxX), incremental: false },
                y: { value: numExpr(auxY), incremental: false },
                ...(zSpec ? { z: zSpec } : {}),
              },
              ...(feedExpr ? { feed: feedExpr } : {}),
              ...(comp !== undefined ? { comp } : {}),
              sourceRef,
            });
          }
          pushOp({
            type: 'arc',
            axes: {
              x: { value: numExpr(px), incremental: false },
              y: { value: numExpr(py), incremental: false },
            },
            centerMode: 'absolute',
            center: { x: numExpr(cx), y: numExpr(cy) },
            clockwise,
            plane: 'XY',
            ...(feedExpr ? { feed: feedExpr } : {}),
            ...(comp !== undefined ? { comp } : {}),
            sourceRef,
          });
        }

        lastLinearStartX = numX;
        lastLinearStartY = numY;
        curX = numExpr(px);
        curY = numExpr(py);
        numX = px;
        numY = py;
        lastTangent = u;
        break;
      }

      case 'depart': {
        pendingCorner = null;
        if (!stmt.fMax && stmt.feedRate) activeFeedExpr = hhExprToIgmExpr(stmt.feedRate);
        const feedExpr = !stmt.fMax && stmt.feedRate ? hhExprToIgmExpr(stmt.feedRate) : undefined;
        const u = lastTangent ?? { dx: 1, dy: 0 };
        const sideRight = activeCompMode === 'right';
        const nx = sideRight ? u.dy : -u.dy;
        const ny = sideRight ? -u.dx : u.dx;
        const zSpec: IgmAxisExpr | undefined = stmt.z
          ? { value: hhExprToIgmExpr(stmt.z), incremental: Boolean(stmt.incremental.z) }
          : undefined;

        if (stmt.mode === 'LT' || stmt.mode === 'LN') {
          const len = stmt.len ? Math.abs(evalStatic(stmt.len)) : 5;
          const ex = stmt.mode === 'LT' ? numX + u.dx * len : numX + nx * len;
          const ey = stmt.mode === 'LT' ? numY + u.dy * len : numY + ny * len;
          setCompMode('none', sourceRef);
          pushOp({
            type: stmt.fMax ? 'rapid' : 'linear',
            axes: {
              x: { value: numExpr(ex), incremental: false },
              y: { value: numExpr(ey), incremental: false },
              ...(zSpec ? { z: zSpec } : {}),
            },
            ...(feedExpr ? { feed: feedExpr } : {}),
            comp: 'none',
            sourceRef,
          });
          setLinearTangent(numX, numY, ex, ey);
          curX = numExpr(ex);
          curY = numExpr(ey);
          numX = ex;
          numY = ey;
        } else {
          // CT or LCT
          const r = stmt.radius ? Math.abs(evalStatic(stmt.radius)) : 5;
          const ccaDeg = stmt.cca ? Math.abs(evalStatic(stmt.cca)) : 90;
          const cx = numX + nx * r;
          const cy = numY + ny * r;
          const clockwise = sideRight;
          const sweepRad = (clockwise ? -ccaDeg : ccaDeg) * DEG_TO_RAD;
          const vx = numX - cx;
          const vy = numY - cy;
          const arcEndX = cx + vx * Math.cos(sweepRad) - vy * Math.sin(sweepRad);
          const arcEndY = cy + vx * Math.sin(sweepRad) + vy * Math.cos(sweepRad);
          pushOp({
            type: 'arc',
            axes: {
              x: { value: numExpr(arcEndX), incremental: false },
              y: { value: numExpr(arcEndY), incremental: false },
            },
            centerMode: 'absolute',
            center: { x: numExpr(cx), y: numExpr(cy) },
            clockwise,
            plane: 'XY',
            ...(feedExpr ? { feed: feedExpr } : {}),
            sourceRef,
          });
          setCompMode('none', sourceRef);

          if (stmt.mode === 'LCT' && (stmt.x || stmt.y)) {
            const tx = stmt.x
              ? stmt.incremental.x
                ? numX + evalStatic(stmt.x)
                : evalStatic(stmt.x)
              : arcEndX;
            const ty = stmt.y
              ? stmt.incremental.y
                ? numY + evalStatic(stmt.y)
                : evalStatic(stmt.y)
              : arcEndY;
            pushOp({
              type: stmt.fMax ? 'rapid' : 'linear',
              axes: {
                x: { value: numExpr(tx), incremental: false },
                y: { value: numExpr(ty), incremental: false },
                ...(zSpec ? { z: zSpec } : {}),
              },
              ...(feedExpr ? { feed: feedExpr } : {}),
              comp: 'none',
              sourceRef,
            });
            setLinearTangent(arcEndX, arcEndY, tx, ty);
            curX = numExpr(tx);
            curY = numExpr(ty);
            numX = tx;
            numY = ty;
          } else {
            setArcEndTangent(cx, cy, arcEndX, arcEndY, clockwise);
            curX = numExpr(arcEndX);
            curY = numExpr(arcEndY);
            numX = arcEndX;
            numY = arcEndY;
          }
        }
        break;
      }

      case 'arc': {
        const comp = hhCompToIgm(stmt.comp);
        setCompMode(comp, sourceRef);
        if (stmt.feedRate) activeFeedExpr = hhExprToIgmExpr(stmt.feedRate);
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
        const { prevX, prevY, nextX, nextY } = updateCurXY(
          stmt.x,
          stmt.incremental.x,
          stmt.y,
          stmt.incremental.y,
        );
        const clockwise = stmt.dr === '-';
        let elemStartX = prevX;
        let elemStartY = prevY;
        if (pendingCorner) {
          const resolved = resolvePendingCorner({
            kind: 'arc',
            startX: prevX,
            startY: prevY,
            endX: nextX,
            endY: nextY,
            centerX: numCcX,
            centerY: numCcY,
            clockwise,
          });
          if (resolved) {
            elemStartX = resolved.startX;
            elemStartY = resolved.startY;
          }
        }
        lastContourElem = {
          kind: 'arc',
          startX: elemStartX,
          startY: elemStartY,
          endX: nextX,
          endY: nextY,
          centerX: numCcX,
          centerY: numCcY,
          clockwise,
        };
        setArcEndTangent(numCcX, numCcY, nextX, nextY, clockwise);
        const nonCycleMCodes = (stmt.mCodes ?? []).filter((m) => m !== 99);
        pushOp({
          type: 'arc',
          axes,
          centerMode: 'absolute',
          center: {
            ...(ccX ? { x: ccX } : {}),
            ...(ccY ? { y: ccY } : {}),
          },
          clockwise,
          plane: 'XY',
          ...(stmt.feedRate ? { feed: hhExprToIgmExpr(stmt.feedRate) } : {}),
          ...(comp !== undefined ? { comp } : {}),
          ...(nonCycleMCodes.length > 0 ? { mCodes: nonCycleMCodes } : {}),
          sourceRef,
        });
        if (stmt.mCodes?.includes(99) || stmt.mCode === 99) {
          emitActiveCycle(sourceRef);
        }
        break;
      }

      case 'arc_radius': {
        const comp = hhCompToIgm(stmt.comp);
        setCompMode(comp, sourceRef);
        if (stmt.feedRate) activeFeedExpr = hhExprToIgmExpr(stmt.feedRate);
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
        const { prevX, prevY, nextX, nextY } = updateCurXY(
          stmt.x,
          stmt.incremental.x,
          stmt.y,
          stmt.incremental.y,
        );
        const clockwise = stmt.dr === '-';
        // Compute circle center from start, end, radius, and DR
        const rVal = evalStatic(stmt.radius);
        const chordDx = nextX - prevX;
        const chordDy = nextY - prevY;
        const chordLen = Math.hypot(chordDx, chordDy);
        let computedCenter: { x: number; y: number } | null = null;
        if (chordLen > 1e-9) {
          const half = chordLen / 2;
          const absR = Math.max(Math.abs(rVal), half);
          const h = Math.sqrt(Math.max(0, absR * absR - half * half));
          const sign = (stmt.dr === '+' ? 1 : -1) * (rVal >= 0 ? 1 : -1);
          computedCenter = {
            x: (prevX + nextX) / 2 + (sign * -chordDy * h) / chordLen,
            y: (prevY + nextY) / 2 + (sign * chordDx * h) / chordLen,
          };
          setArcEndTangent(computedCenter.x, computedCenter.y, nextX, nextY, clockwise);
        }
        let elemStartX = prevX;
        let elemStartY = prevY;
        let cornerResolved = false;
        if (pendingCorner && computedCenter) {
          const resolved = resolvePendingCorner({
            kind: 'arc',
            startX: prevX,
            startY: prevY,
            endX: nextX,
            endY: nextY,
            centerX: computedCenter.x,
            centerY: computedCenter.y,
            clockwise,
          });
          if (resolved) {
            elemStartX = resolved.startX;
            elemStartY = resolved.startY;
            cornerResolved = true;
          }
        } else {
          pendingCorner = null;
        }
        lastContourElem = computedCenter
          ? {
              kind: 'arc',
              startX: elemStartX,
              startY: elemStartY,
              endX: nextX,
              endY: nextY,
              centerX: computedCenter.x,
              centerY: computedCenter.y,
              clockwise,
            }
          : null;
        const nonCycleMCodes = (stmt.mCodes ?? []).filter((m) => m !== 99);
        pushOp({
          type: 'arc',
          axes,
          ...(cornerResolved && computedCenter
            ? {
                centerMode: 'absolute' as const,
                center: { x: numExpr(computedCenter.x), y: numExpr(computedCenter.y) },
              }
            : {
                centerMode: 'radius' as const,
                radius: hhExprToIgmExpr(stmt.radius),
              }),
          clockwise,
          plane: 'XY',
          ...(stmt.feedRate ? { feed: hhExprToIgmExpr(stmt.feedRate) } : {}),
          ...(comp !== undefined ? { comp } : {}),
          ...(nonCycleMCodes.length > 0 ? { mCodes: nonCycleMCodes } : {}),
          sourceRef,
        });
        if (stmt.mCodes?.includes(99) || stmt.mCode === 99) {
          emitActiveCycle(sourceRef);
        }
        break;
      }

      case 'm_code':
        if (stmt.code === 99) {
          emitActiveCycle(sourceRef);
        } else if (stmt.code === 3) {
          pushOp({ type: 'spindle', state: 'cw', sourceRef });
        } else if (stmt.code === 4) {
          pushOp({ type: 'spindle', state: 'ccw', sourceRef });
        } else if (stmt.code === 5) {
          pushOp({ type: 'spindle', state: 'off', sourceRef });
        } else if (stmt.code === 7) {
          pushOp({ type: 'coolant', mode: 'mist', sourceRef });
        } else if (stmt.code === 8) {
          pushOp({ type: 'coolant', mode: 'flood', sourceRef });
        } else if (stmt.code === 9) {
          pushOp({ type: 'coolant', mode: 'off', sourceRef });
        } else {
          pushOp({
            type: 'm_code',
            code: stmt.code,
            timing: getMCodeTiming(stmt.code, 'heidenhain'),
            sourceRef,
          });
        }
        break;

      default:
        break;
    }
  }

  flushPendingPatternCycle();

  let stock: IgmStock | undefined;
  const stockUnitScale = ast.units === 'in' ? 25.4 : 1;
  if (blkCylinder && blkCylinder.radius > 0 && blkCylinder.length > 0) {
    const r = blkCylinder.radius * stockUnitScale;
    const h = blkCylinder.length * stockUnitScale;
    const top = blkCylinder.dist * stockUnitScale;
    const centerOffset = top - h / 2;
    stock = {
      type: 'cylinder',
      axis: blkCylinder.axis,
      radius: r,
      height: h,
      center: {
        x: blkCylinder.axis === 'X' ? centerOffset : 0,
        y: blkCylinder.axis === 'Y' ? centerOffset : 0,
        z: blkCylinder.axis === 'Z' ? centerOffset : 0,
      },
    };
  } else if (blk1 && blk2) {
    stock = {
      type: 'box',
      min: {
        x: Math.min(blk1.x, blk2.x) * stockUnitScale,
        y: Math.min(blk1.y, blk2.y) * stockUnitScale,
        z: Math.min(blk1.z, blk2.z) * stockUnitScale,
      },
      max: {
        x: Math.max(blk1.x, blk2.x) * stockUnitScale,
        y: Math.max(blk1.y, blk2.y) * stockUnitScale,
        z: Math.max(blk1.z, blk2.z) * stockUnitScale,
      },
    };
  }

  const definitions = new Map<number, NonNullable<IgmProgram['pendingTools']>[number]>();
  for (const stmt of ast.statements) {
    if (stmt.type !== 'tool_def' || stmt.tool <= 0) continue;
    definitions.set(stmt.tool, {
      number: stmt.tool,
      ...definitions.get(stmt.tool),
      ...(stmt.radius && stmt.radius > 0 ? { diameter: 2 * stmt.radius * stockUnitScale } : {}),
      ...(stmt.length && stmt.length > 0 ? { length: stmt.length * stockUnitScale } : {}),
    });
  }
  return {
    version: 1,
    ...(definitions.size ? { pendingTools: [...definitions.values()] } : {}),
    name: ast.name || 'PROGRAM',
    units: ast.units,
    sourceDialect: 'heidenhain',
    ...(stock ? { stock } : {}),
    main,
    subroutines,
    ...(ast.warnings.length > 0 ? { warnings: [...ast.warnings] } : {}),
  };
}

/**
 * Lowers statically known top-level `polar_arc` / `polar_linear` ops in `program.main`
 * into plain Cartesian `arc` / `linear` / `rapid` ops so RS274 output emits clean
 * `G1`/`G2`/`G3` blocks instead of `#4901-#4910` scratch-register trig formulas whenever
 * no dynamic polar loop or Q-parameterized polar move is present.
 */
function isConstExpr(expr: IgmExpr | undefined): boolean {
  if (!expr) return true;
  if (expr.type === 'number') return true;
  if (expr.type === 'unary') return isConstExpr(expr.operand);
  if (expr.type === 'binary') return isConstExpr(expr.left) && isConstExpr(expr.right);
  if (expr.type === 'call') return expr.args.every(isConstExpr);
  return false;
}

function evalConstIgmExpr(expr: IgmExpr, params: Record<number, number> = {}): number {
  switch (expr.type) {
    case 'number':
      return expr.value;
    case 'param':
      return params[Number(expr.id)] ?? 0;
    case 'unary': {
      const v = evalConstIgmExpr(expr.operand, params);
      return expr.op === '-' ? -v : v;
    }
    case 'binary': {
      const l = evalConstIgmExpr(expr.left, params);
      const r = evalConstIgmExpr(expr.right, params);
      switch (expr.op) {
        case '+': return l + r;
        case '-': return l - r;
        case '*': return l * r;
        case '/': return Math.abs(r) < 1e-12 ? 0 : l / r;
        case 'mod': return Math.abs(r) < 1e-12 ? 0 : l % r;
        case 'pow': return Math.pow(l, r);
      }
    }
    case 'call': {
      const args = expr.args.map((a) => evalConstIgmExpr(a, params));
      const a0 = args[0] ?? 0;
      const a1 = args[1] ?? 0;
      switch (expr.fn) {
        case 'sin': return Math.sin(a0 * DEG_TO_RAD);
        case 'cos': return Math.cos(a0 * DEG_TO_RAD);
        case 'tan': return Math.tan(a0 * DEG_TO_RAD);
        case 'asin': return (Math.asin(Math.max(-1, Math.min(1, a0))) * 180) / Math.PI;
        case 'acos': return (Math.acos(Math.max(-1, Math.min(1, a0))) * 180) / Math.PI;
        case 'atan': return args.length >= 2 ? (Math.atan2(a0, a1) * 180) / Math.PI : (Math.atan(a0) * 180) / Math.PI;
        case 'sqrt': return Math.sqrt(Math.max(0, a0));
        case 'abs': return Math.abs(a0);
        case 'round': return Math.round(a0);
        case 'floor': return Math.floor(a0);
        case 'ceil': return Math.ceil(a0);
        default: return 0;
      }
    }
  }
}

export function lowerStaticPolarOps(
  program: IgmProgram,
  evalIgmExpr: (expr: IgmExpr, params: Record<number, number>) => number = evalConstIgmExpr,
): IgmProgram {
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

  for (const op of program.main) {
    switch (op.type) {
      case 'param_assign':
        if (typeof op.target === 'number') {
          if (isConstExpr(op.expr)) {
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
          if (isConstExpr(xSpec.value)) {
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
          if (isConstExpr(ySpec.value)) {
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
        const xOk = !op.x || isConstExpr(op.x.value);
        const yOk = !op.y || isConstExpr(op.y.value);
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
        const angleOk = !op.angle || isConstExpr(op.angle.value);
        const r = Math.hypot(curX - poleX, curY - poleY);
        if (knownX && knownY && knownPole && angleOk && r > 1e-9) {
          const startADeg = (Math.atan2(curY - poleY, curX - poleX) * 180) / Math.PI;
          const isInc = op.angle?.incremental ?? false;
          const aVal = op.angle ? evalIgmExpr(op.angle.value, staticParams) : isInc ? 0 : startADeg;
          if (!isInc || Math.abs(aVal) < 360 - 1e-6) {
            const endADeg = isInc ? startADeg + aVal : aVal;
            const nextX = poleX + r * Math.cos(endADeg * DEG_TO_RAD);
            const nextY = poleY + r * Math.sin(endADeg * DEG_TO_RAD);
            outMain.push({
              type: 'arc',
              axes: {
                x: { value: numExpr(nextX), incremental: false },
                y: { value: numExpr(nextY), incremental: false },
                ...(op.z ? { z: op.z } : {}),
              },
              centerMode: 'absolute',
              center: { x: numExpr(poleX), y: numExpr(poleY) },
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
        const rOk = !op.radius || isConstExpr(op.radius.value);
        const aOk = !op.angle || isConstExpr(op.angle.value);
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
              x: { value: numExpr(nextX), incremental: false },
              y: { value: numExpr(nextY), incremental: false },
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

  // Drop now-unused `pole` ops if no polar ops remain in main
  const stillHasPolar = outMain.some((op) => op.type === 'polar_arc' || op.type === 'polar_linear');
  const cleanedMain = stillHasPolar ? outMain : outMain.filter((op) => op.type !== 'pole');

  return { ...program, main: cleanedMain };
}

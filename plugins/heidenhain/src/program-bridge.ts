import {
  type AxisName,
  type ContourElement2D,
  type IgmAxisExpr,
  type IgmCompareOp,
  type IgmCycleSpec,
  type IgmDrillCycleSpec,
  type IgmExpr,
  IgmModalTracker,
  type IgmOp,
  type IgmProgram,
  type IgmStock,
  type IgmSubroutine,
  type PostCapabilities,
  type RadiusCompMode,
  type SourceRef,
  getMCodeTiming,
  numExpr,
  partitionMCodesByTiming,
  solveCornerFillet,
} from '@kmxcnc/igm';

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
  HeidenhainStatement,
  RadiusComp,
} from './ast.js';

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

function igmCompToHh(comp: RadiusCompMode | undefined): RadiusComp {
  if (comp === 'left') return 'RL';
  if (comp === 'right') return 'RR';
  return 'R0';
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
export function heidenhainAstToProgram(ast: HeidenhainProgram): IgmProgram {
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
          sourceRef: { kind: 'heidenhain', line: activeCycle.line },
        });
      } else if (activeCycle.cycleNumber === 221) {
        pendingAutoPatternCycle = false;
        pushOp({
          type: 'cycle',
          cycle: buildHoleGridSpec(activeCycle),
          sourceRef: { kind: 'heidenhain', line: activeCycle.line },
        });
      }
    }
  };

  for (let stmtIdx = 0; stmtIdx < ast.statements.length; stmtIdx++) {
    const stmt = ast.statements[stmtIdx]!;
    const sourceRef: SourceRef = { kind: 'heidenhain', line: stmt.line };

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

      case 'tool_def':
        // Tool geometry declarations are extracted into `document.tools` by the evaluator.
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

function isConstExpr(expr: IgmExpr | undefined): boolean {
  if (!expr) return true;
  if (expr.type === 'number') return true;
  if (expr.type === 'unary') return isConstExpr(expr.operand);
  if (expr.type === 'binary') return isConstExpr(expr.left) && isConstExpr(expr.right);
  if (expr.type === 'call') return expr.args.every(isConstExpr);
  return false;
}

/**
 * Lowers statically known top-level `polar_arc` / `polar_linear` ops in `program.main`
 * into plain Cartesian `arc` / `linear` / `rapid` ops so RS274 output emits clean
 * `G1`/`G2`/`G3` blocks instead of `#4901-#4910` scratch-register trig formulas whenever
 * no dynamic polar loop or Q-parameterized polar move is present.
 */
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
  let knownPos = true;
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
        if (knownPos) {
          const xSpec = op.axes.x;
          const ySpec = op.axes.y;
          if (xSpec) {
            if (isConstExpr(xSpec.value)) {
              const v = evalIgmExpr(xSpec.value, staticParams);
              curX = (xSpec.incremental ?? distMode === 'incremental') ? curX + v : v;
            } else {
              knownPos = false;
            }
          }
          if (ySpec) {
            if (isConstExpr(ySpec.value)) {
              const v = evalIgmExpr(ySpec.value, staticParams);
              curY = (ySpec.incremental ?? distMode === 'incremental') ? curY + v : v;
            } else {
              knownPos = false;
            }
          }
        }
        outMain.push(op);
        break;
      }
      case 'pole': {
        const xOk = !op.x || isConstExpr(op.x.value);
        const yOk = !op.y || isConstExpr(op.y.value);
        if (xOk && yOk && (knownPos || (op.x && !op.x.incremental && op.y && !op.y.incremental))) {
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
        if (knownPos && knownPole && angleOk && r > 1e-9) {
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
        knownPos = false;
        outMain.push(op);
        break;
      }
      case 'polar_linear': {
        const rOk = !op.radius || isConstExpr(op.radius.value);
        const aOk = !op.angle || isConstExpr(op.angle.value);
        if (knownPos && knownPole && rOk && aOk) {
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
        knownPos = false;
        outMain.push(op);
        break;
      }
      case 'sub_call':
      case 'if_goto':
      case 'transform':
      case 'cycle':
        knownPos = false;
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

import {
  type IgmCycleSpec,
  type IgmDrillCycleSpec,
  type IgmOp,
  type IgmProgram,
  type PostCapabilities,
  type RadiusCompMode,
  type SourceRef,
  numExpr,
} from '@kmxcnc/igm';
import {
  PostWriter,
  type PostProcessorResult,
  createFormat,
  evalIgmExpr,
  getSourceLine,
  lowerIgmProgram,
} from '@kmxcnc/cam-engine';
import type {
  PrototrakArcNode,
  PrototrakBoltHoleNode,
  PrototrakCircPocketNode,
  PrototrakFrameNode,
  PrototrakMillNode,
  PrototrakPositionDrillNode,
  PrototrakProgram,
  PrototrakRectPocketNode,
  PrototrakStatement,
} from './ast.js';

export const PROTOTRAK_MX3_CAPABILITIES: PostCapabilities = {
  subroutines: false,
  namedSubroutines: false,
  params: false,
  conditionals: false,
  mixedAbsIncPerBlock: false,
  cycles: ['drill', 'peck_drill', 'bolt_circle', 'rect_pocket', 'circ_pocket', 'frame', 'hole_grid'],
  arcs: {
    planes: ['XY'],
    fullCircle: true,
    radiusFormat: false,
    helical: false,
    endpointToleranceMm: 0.02,
  },
  nativeCorners: { fillet: false, chamfer: false },
  radiusComp: { modes: ['left', 'right'], requireToolSmallerThanInnerArc: false },
  maxAxes: 3,
  coolant: [],
};

const EPS = 1e-4;
const DEG_TO_RAD = Math.PI / 180;

interface Transform2D {
  dx: number;
  dy: number;
  dz: number;
  mirrorX?: boolean;
  mirrorY?: boolean;
  xAxis?: number;
  yAxis?: number;
}

const IDENTITY_TX: Transform2D = { dx: 0, dy: 0, dz: 0 };

function txX(x: number, tx: Transform2D): number {
  const shifted = x + tx.dx;
  if (!tx.mirrorX) return shifted;
  const axis = tx.xAxis ?? 0;
  return 2 * axis - shifted;
}

function txY(y: number, tx: Transform2D): number {
  const shifted = y + tx.dy;
  if (!tx.mirrorY) return shifted;
  const axis = tx.yAxis ?? 0;
  return 2 * axis - shifted;
}

function txZ(z: number, tx: Transform2D): number {
  return z + tx.dz;
}

function txClockwise(cw: boolean, tx: Transform2D): boolean {
  const flip = Boolean(tx.mirrorX) !== Boolean(tx.mirrorY);
  return flip ? !cw : cw;
}

function txComp(comp: RadiusCompMode | undefined, tx: Transform2D): RadiusCompMode | undefined {
  if (!comp || comp === 'none') return comp;
  const flip = Boolean(tx.mirrorX) !== Boolean(tx.mirrorY);
  if (!flip) return comp;
  return comp === 'left' ? 'right' : 'left';
}

function makeSourceRef(line: number, callStack?: number[]): SourceRef {
  return {
    kind: 'dialect',
    dialect: 'prototrak',
    line,
    ...(callStack && callStack.length > 0 ? { callStack } : {}),
  };
}

interface PendingCorner {
  opIndex: number;
  startX: number;
  startY: number;
  cornerX: number;
  cornerY: number;
  cornerZ: number;
  radius: number;
  feed: number;
  comp: RadiusCompMode;
  sourceRef: SourceRef;
}

interface BridgeState {
  x: number;
  y: number;
  z: number;
  zRapid: number;
  feed: number;
  feedZ: number;
  tool?: number;
  spindleSpeed?: number;
  comp: RadiusCompMode;
  pendingCorner?: PendingCorner;
  ops: IgmOp[];
  warnings: string[];
}

function maybeEmitTool(
  state: BridgeState,
  tool: number | undefined,
  spindleSpeed: number | undefined,
  sourceRef: SourceRef,
): void {
  if (tool !== undefined && tool !== state.tool) {
    state.tool = tool;
    if (spindleSpeed !== undefined) state.spindleSpeed = spindleSpeed;
    state.ops.push({
      type: 'tool_change',
      tool,
      ...(spindleSpeed !== undefined ? { spindleSpeed: numExpr(spindleSpeed) } : {}),
      sourceRef,
    });
  } else if (spindleSpeed !== undefined && spindleSpeed !== state.spindleSpeed) {
    state.spindleSpeed = spindleSpeed;
    state.ops.push({
      type: 'spindle',
      state: 'cw',
      speed: numExpr(spindleSpeed),
      sourceRef,
    });
  }
}

function maybeEmitComp(
  state: BridgeState,
  comp: RadiusCompMode | undefined,
  sourceRef: SourceRef,
): void {
  if (comp !== undefined && comp !== state.comp) {
    state.comp = comp;
    state.ops.push({
      type: 'radius_comp',
      mode: comp,
      sourceRef,
    });
  }
}

function moveToContourStart(
  state: BridgeState,
  startX: number,
  startY: number,
  startZ: number,
  zRapid: number,
  feedZ: number,
  sourceRef: SourceRef,
): void {
  const xyMoved = Math.abs(startX - state.x) > EPS || Math.abs(startY - state.y) > EPS;
  if (xyMoved) {
    if (state.z < zRapid - EPS) {
      state.ops.push({
        type: 'rapid',
        axes: { z: { value: numExpr(zRapid) } },
        sourceRef,
      });
      state.z = zRapid;
    }
    state.ops.push({
      type: 'rapid',
      axes: {
        x: { value: numExpr(startX) },
        y: { value: numExpr(startY) },
      },
      sourceRef,
    });
    state.x = startX;
    state.y = startY;
  }
  if (Math.abs(startZ - state.z) > EPS) {
    state.ops.push({
      type: startZ > state.z ? 'rapid' : 'linear',
      axes: { z: { value: numExpr(startZ) } },
      ...(startZ <= state.z ? { feed: numExpr(feedZ) } : {}),
      sourceRef,
    });
    state.z = startZ;
  }
}

function emitPositionDrill(
  node: PrototrakPositionDrillNode,
  state: BridgeState,
  tx: Transform2D,
  sourceRef: SourceRef,
): void {
  maybeEmitTool(state, node.tool, node.spindleSpeed, sourceRef);
  const rawX = node.x !== undefined ? (node.xIncremental ? state.x + node.x : node.x) : state.x;
  const rawY = node.y !== undefined ? (node.yIncremental ? state.y + node.y : node.y) : state.y;
  const x = node.x !== undefined ? txX(rawX, tx) : state.x;
  const y = node.y !== undefined ? txY(rawY, tx) : state.y;
  const zRapid = node.zRapid !== undefined ? txZ(node.zRapid, tx) : state.zRapid;
  state.zRapid = zRapid;
  const feedZ = node.feedZ ?? state.feedZ;
  state.feedZ = feedZ;

  if (node.zEnd !== undefined) {
    const zEnd = txZ(node.zEnd, tx);
    if (zEnd < zRapid - EPS) {
      const surfaceZ = Math.min(zRapid, 0);
      const depth = zEnd - surfaceZ;
      const cycle: IgmCycleSpec =
        node.zPeck !== undefined && Math.abs(node.zPeck) > EPS
          ? {
              kind: 'peck_drill',
              surfaceZ: numExpr(surfaceZ),
              depth: numExpr(depth),
              retractZ: numExpr(zRapid),
              peckDepth: numExpr(Math.abs(node.zPeck)),
              feed: numExpr(feedZ),
            }
          : {
              kind: 'drill',
              surfaceZ: numExpr(surfaceZ),
              depth: numExpr(depth),
              retractZ: numExpr(zRapid),
              feed: numExpr(feedZ),
              ...(node.dwellSec !== undefined && node.dwellSec > 0
                ? { dwellSec: numExpr(node.dwellSec) }
                : {}),
            };
      state.ops.push({
        type: 'cycle',
        cycle,
        at: {
          x: { value: numExpr(x) },
          y: { value: numExpr(y) },
        },
        sourceRef,
      });
      state.x = x;
      state.y = y;
      state.z = zRapid;
      return;
    }
  }

  // Position-only rapid move
  const axes: Partial<Record<'x' | 'y' | 'z', { value: ReturnType<typeof numExpr> }>> = {};
  if (node.x !== undefined) {
    axes.x = { value: numExpr(x) };
    state.x = x;
  }
  if (node.y !== undefined) {
    axes.y = { value: numExpr(y) };
    state.y = y;
  }
  const targetZ = node.zEnd !== undefined ? txZ(node.zEnd, tx) : node.zRapid !== undefined ? zRapid : undefined;
  if (targetZ !== undefined) {
    axes.z = { value: numExpr(targetZ) };
    state.z = targetZ;
  }
  if (Object.keys(axes).length > 0) {
    state.ops.push({ type: 'rapid', axes, sourceRef });
  }
}

function emitMill(
  node: PrototrakMillNode,
  state: BridgeState,
  tx: Transform2D,
  sourceRef: SourceRef,
): void {
  maybeEmitTool(state, node.tool, node.spindleSpeed, sourceRef);
  const comp = txComp(node.comp, tx);
  maybeEmitComp(state, comp, sourceRef);

  const zRapid = node.zRapid !== undefined ? txZ(node.zRapid, tx) : state.zRapid;
  state.zRapid = zRapid;
  const feed = node.feed ?? state.feed;
  state.feed = feed;
  const feedZ = node.feedZ ?? state.feedZ;
  state.feedZ = feedZ;

  // Standard G00 rapid move
  if (node.rapid) {
    state.pendingCorner = undefined;
    const axes: Partial<Record<'x' | 'y' | 'z', { value: ReturnType<typeof numExpr> }>> = {};
    if (node.xEnd !== undefined) {
      const x = txX(node.incremental ? state.x + node.xEnd : node.xEnd, tx);
      axes.x = { value: numExpr(x) };
      state.x = x;
    }
    if (node.yEnd !== undefined) {
      const y = txY(node.incremental ? state.y + node.yEnd : node.yEnd, tx);
      axes.y = { value: numExpr(y) };
      state.y = y;
    }
    if (node.zEnd !== undefined) {
      const z = txZ(node.incremental ? state.z + node.zEnd : node.zEnd, tx);
      axes.z = { value: numExpr(z) };
      state.z = z;
    }
    if (Object.keys(axes).length > 0) {
      state.ops.push({ type: 'rapid', axes, sourceRef });
    }
    return;
  }

  // Check if the previous mill segment had a cornerRadius (CR/CONRAD) to blend into this mill segment
  const pending = state.pendingCorner;
  state.pendingCorner = undefined;
  let trimmedFromPendingCorner = false;
  let incOriginX = state.x;
  let incOriginY = state.y;

  if (pending) {
    const candStartX = node.xBegin !== undefined ? txX(node.xBegin, tx) : state.x;
    const candStartY = node.yBegin !== undefined ? txY(node.yBegin, tx) : state.y;
    const candEndX =
      node.xEnd !== undefined
        ? txX(node.incremental ? candStartX + node.xEnd : node.xEnd, tx)
        : candStartX;
    const candEndY =
      node.yEnd !== undefined
        ? txY(node.incremental ? candStartY + node.yEnd : node.yEnd, tx)
        : candStartY;

    if (
      Math.hypot(candStartX - pending.cornerX, candStartY - pending.cornerY) <= EPS &&
      Math.hypot(candEndX - pending.cornerX, candEndY - pending.cornerY) > EPS
    ) {
      const v1x = pending.cornerX - pending.startX;
      const v1y = pending.cornerY - pending.startY;
      const l1 = Math.hypot(v1x, v1y);
      const v2x = candEndX - pending.cornerX;
      const v2y = candEndY - pending.cornerY;
      const l2 = Math.hypot(v2x, v2y);

      if (l1 > EPS && l2 > EPS) {
        const u1x = v1x / l1;
        const u1y = v1y / l1;
        const u2x = v2x / l2;
        const u2y = v2y / l2;
        const cross = u1x * u2y - u1y * u2x;

        if (Math.abs(cross) > 1e-6) {
          const dot = Math.max(-1, Math.min(1, -u1x * u2x + -u1y * u2y));
          const theta = Math.acos(dot);
          const halfTan = Math.tan(theta / 2);
          const trimDist = halfTan > 1e-6 ? pending.radius / halfTan : Number.POSITIVE_INFINITY;

          if (trimDist < l1 - EPS && trimDist < l2 - EPS) {
            const t1x = pending.cornerX - trimDist * u1x;
            const t1y = pending.cornerY - trimDist * u1y;
            const t2x = pending.cornerX + trimDist * u2x;
            const t2y = pending.cornerY + trimDist * u2y;
            const cw = cross < 0;
            const nx = cw ? u1y : -u1y;
            const ny = cw ? -u1x : u1x;
            const cx = t1x + pending.radius * nx;
            const cy = t1y + pending.radius * ny;

            const prevOp = state.ops[pending.opIndex];
            if (prevOp && prevOp.type === 'linear') {
              prevOp.axes.x = { value: numExpr(t1x) };
              prevOp.axes.y = { value: numExpr(t1y) };
            }

            state.ops.splice(pending.opIndex + 1, 0, {
              type: 'arc',
              axes: {
                x: { value: numExpr(t2x) },
                y: { value: numExpr(t2y) },
              },
              centerMode: 'absolute',
              center: { x: numExpr(cx), y: numExpr(cy) },
              clockwise: cw,
              plane: 'XY',
              feed: numExpr(pending.feed),
              ...(pending.comp !== 'none' ? { comp: pending.comp } : {}),
              sourceRef: pending.sourceRef,
            });
            incOriginX = pending.cornerX;
            incOriginY = pending.cornerY;
            state.x = t2x;
            state.y = t2y;
            trimmedFromPendingCorner = true;
          } else {
            const warnLine = getSourceLine(pending.sourceRef) ?? node.line;
            state.warnings.push(
              `Line ${warnLine}: Corner radius ${pending.radius} too large for adjacent mill segments; keeping sharp corner.`,
            );
          }
        }
      }
    }
  }

  // If explicit XB/YB/ZB is given, position & plunge to start of mill segment
  if (
    !trimmedFromPendingCorner &&
    (node.xBegin !== undefined || node.yBegin !== undefined || node.zBegin !== undefined)
  ) {
    const startX = node.xBegin !== undefined ? txX(node.xBegin, tx) : state.x;
    const startY = node.yBegin !== undefined ? txY(node.yBegin, tx) : state.y;
    const startZ =
      node.zBegin !== undefined
        ? txZ(node.zBegin, tx)
        : node.zEnd !== undefined
          ? txZ(node.zEnd, tx)
          : state.z;
    moveToContourStart(state, startX, startY, startZ, zRapid, feedZ, sourceRef);
    incOriginX = state.x;
    incOriginY = state.y;
  }

  const segStartX = state.x;
  const segStartY = state.y;

  const endX =
    node.xEnd !== undefined
      ? txX(node.incremental ? incOriginX + node.xEnd : node.xEnd, tx)
      : state.x;
  const endY =
    node.yEnd !== undefined
      ? txY(node.incremental ? incOriginY + node.yEnd : node.yEnd, tx)
      : state.y;
  const endZ =
    node.zEnd !== undefined
      ? txZ(node.incremental ? state.z + node.zEnd : node.zEnd, tx)
      : state.z;

  const axes: Partial<Record<'x' | 'y' | 'z', { value: ReturnType<typeof numExpr> }>> = {};
  if (node.xEnd !== undefined || Math.abs(endX - state.x) > EPS) axes.x = { value: numExpr(endX) };
  if (node.yEnd !== undefined || Math.abs(endY - state.y) > EPS) axes.y = { value: numExpr(endY) };
  if (node.zEnd !== undefined || Math.abs(endZ - state.z) > EPS) axes.z = { value: numExpr(endZ) };

  if (Object.keys(axes).length > 0) {
    const opIndex = state.ops.length;
    state.ops.push({
      type: 'linear',
      axes,
      feed: numExpr(feed),
      ...(state.comp !== 'none' ? { comp: state.comp } : {}),
      sourceRef,
    });
    state.x = endX;
    state.y = endY;
    state.z = endZ;

    if (
      node.cornerRadius !== undefined &&
      node.cornerRadius > EPS &&
      Math.hypot(endX - segStartX, endY - segStartY) > EPS
    ) {
      state.pendingCorner = {
        opIndex,
        startX: segStartX,
        startY: segStartY,
        cornerX: endX,
        cornerY: endY,
        cornerZ: endZ,
        radius: node.cornerRadius,
        feed,
        comp: state.comp,
        sourceRef,
      };
    }
  }
}

function emitArc(
  node: PrototrakArcNode,
  state: BridgeState,
  tx: Transform2D,
  sourceRef: SourceRef,
): void {
  maybeEmitTool(state, node.tool, node.spindleSpeed, sourceRef);
  const comp = txComp(node.comp, tx);
  maybeEmitComp(state, comp, sourceRef);

  const zRapid = node.zRapid !== undefined ? txZ(node.zRapid, tx) : state.zRapid;
  state.zRapid = zRapid;
  const feed = node.feed ?? state.feed;
  state.feed = feed;
  const feedZ = node.feedZ ?? state.feedZ;
  state.feedZ = feedZ;

  if (node.xBegin !== undefined || node.yBegin !== undefined || node.zBegin !== undefined) {
    const startX = node.xBegin !== undefined ? txX(node.xBegin, tx) : state.x;
    const startY = node.yBegin !== undefined ? txY(node.yBegin, tx) : state.y;
    const startZ =
      node.zBegin !== undefined
        ? txZ(node.zBegin, tx)
        : node.zEnd !== undefined
          ? txZ(node.zEnd, tx)
          : state.z;
    moveToContourStart(state, startX, startY, startZ, zRapid, feedZ, sourceRef);
  }

  const endX = node.xEnd !== undefined ? txX(node.xEnd, tx) : state.x;
  const endY = node.yEnd !== undefined ? txY(node.yEnd, tx) : state.y;
  const endZ = node.zEnd !== undefined ? txZ(node.zEnd, tx) : state.z;
  const clockwise = txClockwise(node.clockwise, tx);

  if (node.xCenter !== undefined || node.yCenter !== undefined) {
    if (node.centerIsOffset) {
      const iVal = (node.xCenter ?? 0) * (tx.mirrorX ? -1 : 1);
      const jVal = (node.yCenter ?? 0) * (tx.mirrorY ? -1 : 1);
      state.ops.push({
        type: 'arc',
        axes: {
          x: { value: numExpr(endX) },
          y: { value: numExpr(endY) },
          ...(node.zEnd !== undefined ? { z: { value: numExpr(endZ) } } : {}),
        },
        centerMode: 'offset',
        center: {
          x: numExpr(iVal),
          y: numExpr(jVal),
        },
        clockwise,
        plane: 'XY',
        feed: numExpr(feed),
        ...(state.comp !== 'none' ? { comp: state.comp } : {}),
        sourceRef,
      });
    } else {
      const cx = txX(node.xCenter ?? state.x, tx);
      const cy = txY(node.yCenter ?? state.y, tx);
      state.ops.push({
        type: 'arc',
        axes: {
          x: { value: numExpr(endX) },
          y: { value: numExpr(endY) },
          ...(node.zEnd !== undefined ? { z: { value: numExpr(endZ) } } : {}),
        },
        centerMode: 'absolute',
        center: {
          x: numExpr(cx),
          y: numExpr(cy),
        },
        clockwise,
        plane: 'XY',
        feed: numExpr(feed),
        ...(state.comp !== 'none' ? { comp: state.comp } : {}),
        sourceRef,
      });
    }
  } else if (node.radius !== undefined) {
    state.ops.push({
      type: 'arc',
      axes: {
        x: { value: numExpr(endX) },
        y: { value: numExpr(endY) },
        ...(node.zEnd !== undefined ? { z: { value: numExpr(endZ) } } : {}),
      },
      centerMode: 'radius',
      radius: numExpr(node.radius),
      clockwise,
      plane: 'XY',
      feed: numExpr(feed),
      ...(state.comp !== 'none' ? { comp: state.comp } : {}),
      sourceRef,
    });
  } else {
    state.warnings.push(`Line ${node.line}: Arc event missing XC/YC, I/J, or R; falling back to linear move.`);
    state.ops.push({
      type: 'linear',
      axes: {
        x: { value: numExpr(endX) },
        y: { value: numExpr(endY) },
        ...(node.zEnd !== undefined ? { z: { value: numExpr(endZ) } } : {}),
      },
      feed: numExpr(feed),
      sourceRef,
    });
  }

  state.x = endX;
  state.y = endY;
  state.z = endZ;
}

function emitBoltHole(
  node: PrototrakBoltHoleNode,
  state: BridgeState,
  tx: Transform2D,
  sourceRef: SourceRef,
): void {
  maybeEmitTool(state, node.tool, node.spindleSpeed, sourceRef);
  const zRapid = node.zRapid !== undefined ? txZ(node.zRapid, tx) : state.zRapid;
  state.zRapid = zRapid;
  const feedZ = node.feedZ ?? state.feedZ;
  state.feedZ = feedZ;
  const zEnd = txZ(node.zEnd, tx);
  const surfaceZ = Math.min(zRapid, 0);
  const depth = zEnd - surfaceZ;

  const cx = txX(node.xCenter, tx);
  const cy = txY(node.yCenter, tx);
  const radius = Math.abs(node.radius);

  const mirrorX = Boolean(tx.mirrorX);
  const mirrorY = Boolean(tx.mirrorY);
  let startAngle = node.startAngleDeg;
  let angleStepDeg: number | undefined;
  if (mirrorX && mirrorY) {
    startAngle = node.startAngleDeg + 180;
  } else if (mirrorX) {
    startAngle = 180 - node.startAngleDeg;
    angleStepDeg = -(360 / node.holeCount);
  } else if (mirrorY) {
    startAngle = -node.startAngleDeg;
    angleStepDeg = -(360 / node.holeCount);
  }

  const drill: IgmDrillCycleSpec =
    node.zPeck !== undefined && Math.abs(node.zPeck) > EPS
      ? {
          kind: 'peck_drill',
          surfaceZ: numExpr(surfaceZ),
          depth: numExpr(depth),
          retractZ: numExpr(zRapid),
          peckDepth: numExpr(Math.abs(node.zPeck)),
          feed: numExpr(feedZ),
        }
      : {
          kind: 'drill',
          surfaceZ: numExpr(surfaceZ),
          depth: numExpr(depth),
          retractZ: numExpr(zRapid),
          feed: numExpr(feedZ),
        };

  state.ops.push({
    type: 'cycle',
    cycle: {
      kind: 'bolt_circle',
      centerX: numExpr(cx),
      centerY: numExpr(cy),
      radius: numExpr(radius),
      startAngleDeg: numExpr(startAngle),
      holeCount: numExpr(node.holeCount),
      ...(angleStepDeg !== undefined ? { angleStepDeg: numExpr(angleStepDeg) } : {}),
      drill,
    },
    sourceRef,
  });

  const step = angleStepDeg ?? 360 / node.holeCount;
  const lastRad = (startAngle + (node.holeCount - 1) * step) * DEG_TO_RAD;
  state.x = cx + radius * Math.cos(lastRad);
  state.y = cy + radius * Math.sin(lastRad);
  state.z = zRapid;
}

function emitRectPocket(
  node: PrototrakRectPocketNode,
  state: BridgeState,
  tx: Transform2D,
  sourceRef: SourceRef,
): void {
  maybeEmitTool(state, node.tool, node.spindleSpeed, sourceRef);
  const zRapid = node.zRapid !== undefined ? txZ(node.zRapid, tx) : state.zRapid;
  state.zRapid = zRapid;
  const feed = node.feed ?? state.feed;
  state.feed = feed;
  const feedZ = node.feedZ ?? state.feedZ;
  state.feedZ = feedZ;

  const p1x = txX(node.x1, tx);
  const p1y = txY(node.y1, tx);
  const p2x = txX(node.x2, tx);
  const p2y = txY(node.y2, tx);
  const minX = Math.min(p1x, p2x);
  const maxX = Math.max(p1x, p2x);
  const minY = Math.min(p1y, p2y);
  const maxY = Math.max(p1y, p2y);
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const lengthX = maxX - minX;
  const widthY = maxY - minY;
  const cw = txClockwise(node.clockwise, tx);
  const surfaceZ = Math.min(zRapid, 0);
  const zEnd = txZ(node.zEnd, tx);
  const depth = zEnd - surfaceZ;

  state.ops.push({
    type: 'cycle',
    cycle: {
      kind: 'rect_pocket',
      centerX: numExpr(cx),
      centerY: numExpr(cy),
      lengthX: numExpr(lengthX),
      widthY: numExpr(widthY),
      surfaceZ: numExpr(surfaceZ),
      depth: numExpr(depth),
      retractZ: numExpr(zRapid),
      ...(node.zStep !== undefined && Math.abs(node.zStep) > EPS
        ? { stepDown: numExpr(Math.abs(node.zStep)) }
        : {}),
      ...(node.cornerRadius !== undefined && node.cornerRadius > EPS
        ? { cornerRadius: numExpr(node.cornerRadius) }
        : {}),
      ...(node.finishAllowance !== undefined && Math.abs(node.finishAllowance) > EPS
        ? { finishAllowance: numExpr(Math.abs(node.finishAllowance)) }
        : {}),
      clockwise: cw,
      feed: numExpr(feed),
      plungeFeed: numExpr(feedZ),
    },
    sourceRef,
  });
  state.x = cx;
  state.y = cy;
  state.z = zRapid;
}

function emitCircPocket(
  node: PrototrakCircPocketNode,
  state: BridgeState,
  tx: Transform2D,
  sourceRef: SourceRef,
): void {
  maybeEmitTool(state, node.tool, node.spindleSpeed, sourceRef);
  const zRapid = node.zRapid !== undefined ? txZ(node.zRapid, tx) : state.zRapid;
  state.zRapid = zRapid;
  const feed = node.feed ?? state.feed;
  state.feed = feed;
  const feedZ = node.feedZ ?? state.feedZ;
  state.feedZ = feedZ;

  const cx = txX(node.xCenter, tx);
  const cy = txY(node.yCenter, tx);
  const cw = txClockwise(node.clockwise, tx);
  const surfaceZ = Math.min(zRapid, 0);
  const zEnd = txZ(node.zEnd, tx);
  const depth = zEnd - surfaceZ;

  state.ops.push({
    type: 'cycle',
    cycle: {
      kind: 'circ_pocket',
      centerX: numExpr(cx),
      centerY: numExpr(cy),
      radius: numExpr(Math.abs(node.radius)),
      surfaceZ: numExpr(surfaceZ),
      depth: numExpr(depth),
      retractZ: numExpr(zRapid),
      ...(node.zStep !== undefined && Math.abs(node.zStep) > EPS
        ? { stepDown: numExpr(Math.abs(node.zStep)) }
        : {}),
      ...(node.finishAllowance !== undefined && Math.abs(node.finishAllowance) > EPS
        ? { finishAllowance: numExpr(Math.abs(node.finishAllowance)) }
        : {}),
      clockwise: cw,
      feed: numExpr(feed),
      plungeFeed: numExpr(feedZ),
    },
    sourceRef,
  });
  state.x = cx;
  state.y = cy;
  state.z = zRapid;
}

function emitFrame(
  node: PrototrakFrameNode,
  state: BridgeState,
  tx: Transform2D,
  sourceRef: SourceRef,
): void {
  maybeEmitTool(state, node.tool, node.spindleSpeed, sourceRef);
  const comp = txComp(node.comp, tx);
  const zRapid = node.zRapid !== undefined ? txZ(node.zRapid, tx) : state.zRapid;
  state.zRapid = zRapid;
  const feed = node.feed ?? state.feed;
  state.feed = feed;
  const feedZ = node.feedZ ?? state.feedZ;
  state.feedZ = feedZ;
  const cw = txClockwise(node.clockwise, tx);
  const surfaceZ = Math.min(zRapid, 0);
  const zEnd = txZ(node.zEnd, tx);
  const depth = zEnd - surfaceZ;

  if (node.shape === 'circle') {
    const cx = txX(node.xCenter ?? 0, tx);
    const cy = txY(node.yCenter ?? 0, tx);
    const rad = Math.abs(node.radius ?? 10);
    state.ops.push({
      type: 'cycle',
      cycle: {
        kind: 'frame',
        shape: 'circle',
        centerX: numExpr(cx),
        centerY: numExpr(cy),
        radius: numExpr(rad),
        surfaceZ: numExpr(surfaceZ),
        depth: numExpr(depth),
        retractZ: numExpr(zRapid),
        ...(node.zStep !== undefined && Math.abs(node.zStep) > EPS
          ? { stepDown: numExpr(Math.abs(node.zStep)) }
          : {}),
        clockwise: cw,
        ...(comp !== undefined ? { comp } : {}),
        feed: numExpr(feed),
        plungeFeed: numExpr(feedZ),
      },
      sourceRef,
    });
    state.x = cx;
    state.y = cy;
    state.z = zRapid;
  } else {
    const p1x = txX(node.x1 ?? 0, tx);
    const p1y = txY(node.y1 ?? 0, tx);
    const p2x = txX(node.x2 ?? 10, tx);
    const p2y = txY(node.y2 ?? 10, tx);
    const minX = Math.min(p1x, p2x);
    const maxX = Math.max(p1x, p2x);
    const minY = Math.min(p1y, p2y);
    const maxY = Math.max(p1y, p2y);
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    const lengthX = maxX - minX;
    const widthY = maxY - minY;
    state.ops.push({
      type: 'cycle',
      cycle: {
        kind: 'frame',
        shape: 'rect',
        centerX: numExpr(cx),
        centerY: numExpr(cy),
        lengthX: numExpr(lengthX),
        widthY: numExpr(widthY),
        ...(node.cornerRadius !== undefined && node.cornerRadius > EPS
          ? { cornerRadius: numExpr(node.cornerRadius) }
          : {}),
        surfaceZ: numExpr(surfaceZ),
        depth: numExpr(depth),
        retractZ: numExpr(zRapid),
        ...(node.zStep !== undefined && Math.abs(node.zStep) > EPS
          ? { stepDown: numExpr(Math.abs(node.zStep)) }
          : {}),
        clockwise: cw,
        ...(comp !== undefined ? { comp } : {}),
        feed: numExpr(feed),
        plungeFeed: numExpr(feedZ),
      },
      sourceRef,
    });
    state.x = cx;
    state.y = cy;
    state.z = zRapid;
  }
}

function collectEventRange(
  statements: readonly PrototrakStatement[],
  firstEvent: number,
  lastEvent: number,
): PrototrakStatement[] {
  const byEventNum = statements.filter(
    (s) =>
      s.eventNumber !== undefined &&
      s.eventNumber >= firstEvent &&
      s.eventNumber <= lastEvent &&
      s.type !== 'repeat' &&
      s.type !== 'mirror',
  );
  if (byEventNum.length > 0) return byEventNum;
  // Fallback: 1-based motion statement index
  return statements.slice(Math.max(0, firstEvent - 1), Math.max(0, lastEvent));
}

/**
 * Converts a parsed ProtoTRAK MX3 AST into a dialect-neutral structured `IgmProgram`.
 */
export function prototrakAstToProgram(ast: PrototrakProgram): IgmProgram {
  const defaultRapidZ = ast.units === 'in' ? 0.2 : 5;
  const defaultFeed = ast.units === 'in' ? 15 : 400;
  const defaultFeedZ = ast.units === 'in' ? 5 : 150;

  const state: BridgeState = {
    x: 0,
    y: 0,
    z: defaultRapidZ,
    zRapid: defaultRapidZ,
    feed: defaultFeed,
    feedZ: defaultFeedZ,
    comp: 'none',
    ops: [{ type: 'units', unit: ast.units }],
    warnings: [...ast.warnings],
  };

  const processStatement = (
    stmt: PrototrakStatement,
    tx: Transform2D,
    callStack?: number[],
  ): void => {
    const sourceRef = makeSourceRef(stmt.line, callStack);
    if (stmt.type !== 'mill' && stmt.type !== 'comment') {
      state.pendingCorner = undefined;
    }
    switch (stmt.type) {
      case 'header':
        if (stmt.units) {
          state.ops.push({ type: 'units', unit: stmt.units, sourceRef });
        }
        break;
      case 'units':
        state.ops.push({ type: 'units', unit: stmt.units, sourceRef });
        break;
      case 'position_drill':
        emitPositionDrill(stmt, state, tx, sourceRef);
        break;
      case 'mill':
        emitMill(stmt, state, tx, sourceRef);
        break;
      case 'arc':
        emitArc(stmt, state, tx, sourceRef);
        break;
      case 'bolt_hole':
        emitBoltHole(stmt, state, tx, sourceRef);
        break;
      case 'rect_pocket':
        emitRectPocket(stmt, state, tx, sourceRef);
        break;
      case 'circ_pocket':
        emitCircPocket(stmt, state, tx, sourceRef);
        break;
      case 'frame':
        emitFrame(stmt, state, tx, sourceRef);
        break;
      case 'repeat': {
        const range = collectEventRange(ast.statements, stmt.firstEvent, stmt.lastEvent);
        if (range.length === 0) {
          state.warnings.push(
            `Line ${stmt.line}: G108 repeat range ${stmt.firstEvent}..${stmt.lastEvent} matched no events.`,
          );
          break;
        }
        for (let rep = 1; rep <= stmt.count; rep++) {
          const repTx: Transform2D = {
            dx: tx.dx + rep * stmt.xOffset,
            dy: tx.dy + rep * stmt.yOffset,
            dz: tx.dz + rep * stmt.zOffset,
            ...(tx.mirrorX ? { mirrorX: tx.mirrorX } : {}),
            ...(tx.mirrorY ? { mirrorY: tx.mirrorY } : {}),
            ...(tx.xAxis !== undefined ? { xAxis: tx.xAxis } : {}),
            ...(tx.yAxis !== undefined ? { yAxis: tx.yAxis } : {}),
          };
          for (const sub of range) {
            processStatement(sub, repTx, [...(callStack ?? []), stmt.line]);
          }
        }
        break;
      }
      case 'mirror': {
        const range = collectEventRange(ast.statements, stmt.firstEvent, stmt.lastEvent);
        if (range.length === 0) {
          state.warnings.push(
            `Line ${stmt.line}: G109 mirror range ${stmt.firstEvent}..${stmt.lastEvent} matched no events.`,
          );
          break;
        }
        const mirTx: Transform2D = {
          dx: tx.dx,
          dy: tx.dy,
          dz: tx.dz,
          mirrorX: Boolean(tx.mirrorX) !== stmt.mirrorX,
          mirrorY: Boolean(tx.mirrorY) !== stmt.mirrorY,
          ...(stmt.xAxis !== undefined ? { xAxis: stmt.xAxis } : tx.xAxis !== undefined ? { xAxis: tx.xAxis } : {}),
          ...(stmt.yAxis !== undefined ? { yAxis: stmt.yAxis } : tx.yAxis !== undefined ? { yAxis: tx.yAxis } : {}),
        };
        for (const sub of range) {
          processStatement(sub, mirTx, [...(callStack ?? []), stmt.line]);
        }
        break;
      }
      case 'tool_change':
        maybeEmitTool(state, stmt.tool, stmt.spindleSpeed, sourceRef);
        break;
      case 'spindle':
        state.ops.push({
          type: 'spindle',
          state: stmt.state,
          ...(stmt.speed !== undefined ? { speed: numExpr(stmt.speed) } : {}),
          sourceRef,
        });
        break;
      case 'coolant':
        state.ops.push({
          type: 'coolant',
          mode: stmt.mode,
          sourceRef,
        });
        break;
      case 'dwell':
        state.ops.push({
          type: 'dwell',
          seconds: numExpr(stmt.seconds),
          sourceRef,
        });
        break;
      case 'program_end':
        state.ops.push({ type: 'm_code', code: stmt.code ?? 2, sourceRef });
        break;
      case 'comment':
        state.ops.push({ type: 'comment', text: stmt.text, sourceRef });
        break;
      case 'unknown':
        break;
    }
  };

  for (const stmt of ast.statements) {
    processStatement(stmt, IDENTITY_TX);
  }

  return {
    version: 1,
    ...(ast.name ? { name: ast.name } : {}),
    units: ast.units,
    sourceDialect: 'prototrak',
    main: state.ops,
    subroutines: [],
    ...(state.warnings.length > 0 ? { warnings: state.warnings } : {}),
  };
}

function sanitizeProgramName(raw: string | undefined): string {
  if (!raw) return '100';
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '')
    .slice(0, 16);
  return cleaned || '100';
}

function compToTc(comp: RadiusCompMode): string {
  if (comp === 'left') return 'TC1';
  if (comp === 'right') return 'TC2';
  return 'TC0';
}

function computeArcCenterFromRadius(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  radius: number,
  clockwise: boolean,
): { cx: number; cy: number } {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const dist = Math.hypot(dx, dy);
  const absR = Math.abs(radius);
  if (dist < 1e-9 || absR < dist / 2) {
    return { cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 };
  }
  const h = Math.sqrt(Math.max(0, absR * absR - (dist / 2) * (dist / 2)));
  const mx = (x0 + x1) / 2;
  const my = (y0 + y1) / 2;
  // Normal vector to chord
  const nx = -dy / dist;
  const ny = dx / dist;
  // Positive radius: smaller arc; negative radius: larger arc
  const sign = (clockwise ? -1 : 1) * (radius < 0 ? -1 : 1);
  return {
    cx: mx + sign * h * nx,
    cy: my + sign * h * ny,
  };
}

/**
 * Emits a ProtoTRAK MX3 conversational ASCII program (`.mx3`) from a structured `IgmProgram`.
 * Automatically lowers unsupported features (subroutines, parameters, conditionals) while
 * preserving `drill`/`peck_drill` (`G100`), `bolt_circle` (`G104`), `rect_pocket` (`G105`),
 * and `circ_pocket` (`G106`) cycles natively.
 */
export function emitPrototrakFromProgram(
  program: IgmProgram,
  options: { fractionalDigits?: number; unit?: 'mm' | 'in' } = {},
): PostProcessorResult {
  const lowered = lowerIgmProgram(program, PROTOTRAK_MX3_CAPABILITIES);
  const prog = lowered.program;
  const warnings = [...lowered.warnings];

  const outUnits: 'mm' | 'in' = options.unit ?? prog.units;
  const scale =
    prog.units === outUnits ? 1 : outUnits === 'in' ? 1 / 25.4 : 25.4;

  const digits = options.fractionalDigits ?? (outUnits === 'in' ? 4 : 3);
  const coordFmt = createFormat({ decimals: digits, trimZeros: false });
  const feedFormat = createFormat({ decimals: 1, trimZeros: true });
  const angleFormat = createFormat({ decimals: 3, trimZeros: true });
  const fmt = (v: number) => coordFmt.format(v);
  const feedFmt = (v: number) => feedFormat.format(v);
  const angleFmt = (v: number) => angleFormat.format(v);

  const writer = new PostWriter();
  const progName = sanitizeProgramName(prog.name);
  const unitG = outUnits === 'in' ? 'G20' : 'G21';
  writer.writeLine(`PN${progName} ${unitG};`);

  let eventNum = 1;
  let curX = 0;
  let curY = 0;
  let curZ = outUnits === 'in' ? 0.2 : 5;
  let rapidZ = curZ;
  let curFeed = outUnits === 'in' ? 15 : 400;
  let curTool = 1;
  let curComp: RadiusCompMode = 'none';
  let distanceMode: 'absolute' | 'incremental' = 'absolute';
  const emptyParams: Record<string, number> = {};

  const evalAxis = (
    axis: { value: import('@kmxcnc/igm').IgmExpr; incremental?: boolean } | undefined,
    current: number,
  ): number => {
    if (!axis) return current;
    const v = evalIgmExpr(axis.value, emptyParams) * scale;
    const isInc = axis.incremental ?? distanceMode === 'incremental';
    return isInc ? current + v : v;
  };

  for (let opIdx = 0; opIdx < prog.main.length; opIdx++) {
    const op = prog.main[opIdx]!;
    const srcLine = getSourceLine(op.sourceRef);

    switch (op.type) {
      case 'units':
        // Handled in PN header (units are already scaled to outUnits)
        break;

      case 'distance_mode':
        distanceMode = op.mode;
        break;

      case 'plane':
        if (op.plane !== 'XY') {
          warnings.push(`ProtoTRAK MX3 only supports XY (G17) arcs; ignoring ${op.plane}.`);
        }
        break;

      case 'tool_change': {
        const t = typeof op.tool === 'number' ? Math.max(1, Math.floor(op.tool)) : 1;
        curTool = t;
        break;
      }

      case 'spindle': {
        const mCode = op.state === 'cw' ? 'M03' : op.state === 'ccw' ? 'M04' : 'M05';
        const speedPart =
          op.speed && op.state !== 'off'
            ? ` S${Math.round(Math.abs(evalIgmExpr(op.speed, emptyParams)))}`
            : '';
        writer.writeLine(`N${eventNum++} ${mCode}${speedPart};`, srcLine);
        break;
      }

      case 'coolant': {
        const mCode = op.mode === 'flood' ? 'M08' : op.mode === 'mist' ? 'M07' : 'M09';
        writer.writeLine(`N${eventNum++} ${mCode};`, srcLine);
        break;
      }

      case 'dwell': {
        const sec = Math.max(0, evalIgmExpr(op.seconds, emptyParams));
        if (sec > EPS) {
          writer.writeLine(`N${eventNum++} G04 P${feedFmt(sec)};`, srcLine);
        }
        break;
      }

      case 'radius_comp':
        curComp = op.mode;
        break;

      case 'comment':
        writer.writeLine(`(${op.text})`, srcLine);
        break;

      case 'operation_marker':
        if (op.name.trim()) {
          writer.writeLine(`(${op.name.replace(/[()]/g, ' ').trim()})`, srcLine);
        }
        break;

      case 'rapid': {
        const nextX = evalAxis(op.axes.x, curX);
        const nextY = evalAxis(op.axes.y, curY);
        const nextZ = evalAxis(op.axes.z, curZ);
        if (op.axes.z && nextZ > curZ) {
          rapidZ = nextZ;
        }
        curX = nextX;
        curY = nextY;
        curZ = nextZ;
        break;
      }

      case 'linear': {
        const nextX = evalAxis(op.axes.x, curX);
        const nextY = evalAxis(op.axes.y, curY);
        const nextZ = evalAxis(op.axes.z, curZ);
        if (op.feed) {
          curFeed = Math.max(0.1, evalIgmExpr(op.feed, emptyParams) * scale);
        }
        if (op.comp) curComp = op.comp;

        const xyChanged = Math.abs(nextX - curX) > EPS || Math.abs(nextY - curY) > EPS;
        const zChanged = Math.abs(nextZ - curZ) > EPS;

        if (!xyChanged && zChanged) {
          if (nextZ < curZ - EPS) {
            // Check if this Z plunge leads directly into an XY contour cut;
            // if not, emit it as a G100 drill event so flattened drilling is never dropped.
            let nextMotion: IgmOp | undefined;
            for (let k = opIdx + 1; k < prog.main.length; k++) {
              const cand = prog.main[k]!;
              if (
                cand.type === 'rapid' ||
                cand.type === 'linear' ||
                cand.type === 'arc' ||
                cand.type === 'cycle'
              ) {
                nextMotion = cand;
                break;
              }
            }
            const feedsIntoContour =
              nextMotion !== undefined &&
              (nextMotion.type === 'arc' ||
                (nextMotion.type === 'linear' &&
                  (nextMotion.axes.x !== undefined || nextMotion.axes.y !== undefined)));
            if (!feedsIntoContour) {
              writer.writeLine(
                `N${eventNum++} G100 XA${fmt(curX)} YA${fmt(curY)} ZR${fmt(rapidZ)} ZE${fmt(nextZ)} FZ${feedFmt(curFeed)} T${curTool};`,
                srcLine,
              );
            }
          }
          curZ = nextZ;
          break;
        }

        if (xyChanged) {
          const parts: string[] = [
            `N${eventNum++}`,
            'G101',
            `XB${fmt(curX)}`,
            `YB${fmt(curY)}`,
            `ZB${fmt(curZ)}`,
            `XE${fmt(nextX)}`,
            `YE${fmt(nextY)}`,
            `ZE${fmt(nextZ)}`,
            `ZR${fmt(rapidZ)}`,
            compToTc(curComp),
            `F${feedFmt(curFeed)}`,
            `T${curTool}`,
          ];
          writer.writeLine(`${parts.join(' ')};`, srcLine);
          curX = nextX;
          curY = nextY;
          curZ = nextZ;
        }
        break;
      }

      case 'arc': {
        const nextX = evalAxis(op.axes.x, curX);
        const nextY = evalAxis(op.axes.y, curY);
        const nextZ = evalAxis(op.axes.z, curZ);
        if (op.feed) {
          curFeed = Math.max(0.1, evalIgmExpr(op.feed, emptyParams) * scale);
        }
        if (op.comp) curComp = op.comp;

        let cx = curX;
        let cy = curY;
        if (op.centerMode === 'absolute' && op.center) {
          cx = op.center.x ? evalIgmExpr(op.center.x, emptyParams) * scale : curX;
          cy = op.center.y ? evalIgmExpr(op.center.y, emptyParams) * scale : curY;
        } else if (op.centerMode === 'offset' && op.center) {
          const i = op.center.x ? evalIgmExpr(op.center.x, emptyParams) * scale : 0;
          const j = op.center.y ? evalIgmExpr(op.center.y, emptyParams) * scale : 0;
          cx = curX + i;
          cy = curY + j;
        } else if (op.centerMode === 'radius' && op.radius) {
          const r = evalIgmExpr(op.radius, emptyParams) * scale;
          const computed = computeArcCenterFromRadius(curX, curY, nextX, nextY, r, op.clockwise);
          cx = computed.cx;
          cy = computed.cy;
        }

        const gCode = op.clockwise ? 'G102' : 'G103';
        const parts: string[] = [
          `N${eventNum++}`,
          gCode,
          `XB${fmt(curX)}`,
          `YB${fmt(curY)}`,
          `XE${fmt(nextX)}`,
          `YE${fmt(nextY)}`,
          `XC${fmt(cx)}`,
          `YC${fmt(cy)}`,
          `ZE${fmt(nextZ)}`,
          `ZR${fmt(rapidZ)}`,
          compToTc(curComp),
          `F${feedFmt(curFeed)}`,
          `T${curTool}`,
        ];
        writer.writeLine(`${parts.join(' ')};`, srcLine);
        curX = nextX;
        curY = nextY;
        curZ = nextZ;
        break;
      }

      case 'cycle': {
        const c = op.cycle;
        if (c.kind === 'bolt_circle') {
          const cx = evalIgmExpr(c.centerX, emptyParams) * scale;
          const cy = evalIgmExpr(c.centerY, emptyParams) * scale;
          const radius = Math.abs(evalIgmExpr(c.radius, emptyParams) * scale);
          const startAngle = evalIgmExpr(c.startAngleDeg, emptyParams);
          const holeCount = Math.max(1, Math.round(evalIgmExpr(c.holeCount, emptyParams)));
          const surfaceZ = evalIgmExpr(c.drill.surfaceZ, emptyParams) * scale;
          const depthRaw = evalIgmExpr(c.drill.depth, emptyParams) * scale;
          const depth = depthRaw <= 0 ? depthRaw : -depthRaw;
          const zEnd = surfaceZ + depth;
          const zRetract = evalIgmExpr(c.drill.retractZ, emptyParams) * scale;
          const fz = Math.max(0.1, evalIgmExpr(c.drill.feed, emptyParams) * scale);
          rapidZ = zRetract;

          const parts: string[] = [
            `N${eventNum++}`,
            'G104',
            `XC${fmt(cx)}`,
            `YC${fmt(cy)}`,
            `R${fmt(radius)}`,
            `A${angleFmt(startAngle)}`,
            `H${holeCount}`,
            `ZR${fmt(zRetract)}`,
            `ZE${fmt(zEnd)}`,
          ];
          if (c.drill.kind === 'peck_drill') {
            const peck = Math.abs(evalIgmExpr(c.drill.peckDepth, emptyParams) * scale);
            if (peck > EPS) parts.push(`ZC${fmt(peck)}`);
          }
          parts.push(`FZ${feedFmt(fz)}`, `T${curTool}`);
          writer.writeLine(`${parts.join(' ')};`, srcLine);
          curX = cx;
          curY = cy;
          curZ = zRetract;
          break;
        }

        if (c.kind === 'rect_pocket') {
          const cx = evalIgmExpr(c.centerX, emptyParams) * scale;
          const cy = evalIgmExpr(c.centerY, emptyParams) * scale;
          const halfX = Math.abs(evalIgmExpr(c.lengthX, emptyParams) * scale) / 2;
          const halfY = Math.abs(evalIgmExpr(c.widthY, emptyParams) * scale) / 2;
          const x1 = cx - halfX;
          const y1 = cy - halfY;
          const x2 = cx + halfX;
          const y2 = cy + halfY;
          const surfaceZ = evalIgmExpr(c.surfaceZ, emptyParams) * scale;
          const depthRaw = evalIgmExpr(c.depth, emptyParams) * scale;
          const depth = depthRaw <= 0 ? depthRaw : -depthRaw;
          const zEnd = surfaceZ + depth;
          const zRetract = evalIgmExpr(c.retractZ, emptyParams) * scale;
          const feed = Math.max(0.1, evalIgmExpr(c.feed, emptyParams) * scale);
          const fz = c.plungeFeed
            ? Math.max(0.1, evalIgmExpr(c.plungeFeed, emptyParams) * scale)
            : feed;
          rapidZ = zRetract;
          curFeed = feed;

          const parts: string[] = [
            `N${eventNum++}`,
            'G105',
            `XB${fmt(x1)}`,
            `YB${fmt(y1)}`,
            `XE${fmt(x2)}`,
            `YE${fmt(y2)}`,
            `ZR${fmt(zRetract)}`,
            `ZE${fmt(zEnd)}`,
          ];
          if (c.stepDown) {
            const zc = Math.abs(evalIgmExpr(c.stepDown, emptyParams) * scale);
            if (zc > EPS) parts.push(`ZC${fmt(zc)}`);
          }
          if (c.cornerRadius) {
            const cr = Math.abs(evalIgmExpr(c.cornerRadius, emptyParams) * scale);
            if (cr > EPS) parts.push(`CR${fmt(cr)}`);
          }
          if (c.finishAllowance) {
            const fc = Math.abs(evalIgmExpr(c.finishAllowance, emptyParams) * scale);
            if (fc > EPS) parts.push(`FC${fmt(fc)}`);
          }
          parts.push(c.clockwise ? 'D1' : 'D2', `F${feedFmt(feed)}`, `FZ${feedFmt(fz)}`, `T${curTool}`);
          writer.writeLine(`${parts.join(' ')};`, srcLine);
          curX = cx;
          curY = cy;
          curZ = zRetract;
          break;
        }

        if (c.kind === 'circ_pocket') {
          const cx = evalIgmExpr(c.centerX, emptyParams) * scale;
          const cy = evalIgmExpr(c.centerY, emptyParams) * scale;
          const radius = Math.abs(evalIgmExpr(c.radius, emptyParams) * scale);
          const surfaceZ = evalIgmExpr(c.surfaceZ, emptyParams) * scale;
          const depthRaw = evalIgmExpr(c.depth, emptyParams) * scale;
          const depth = depthRaw <= 0 ? depthRaw : -depthRaw;
          const zEnd = surfaceZ + depth;
          const zRetract = evalIgmExpr(c.retractZ, emptyParams) * scale;
          const feed = Math.max(0.1, evalIgmExpr(c.feed, emptyParams) * scale);
          const fz = c.plungeFeed
            ? Math.max(0.1, evalIgmExpr(c.plungeFeed, emptyParams) * scale)
            : feed;
          rapidZ = zRetract;
          curFeed = feed;

          const parts: string[] = [
            `N${eventNum++}`,
            'G106',
            `XC${fmt(cx)}`,
            `YC${fmt(cy)}`,
            `R${fmt(radius)}`,
            `ZR${fmt(zRetract)}`,
            `ZE${fmt(zEnd)}`,
          ];
          if (c.stepDown) {
            const zc = Math.abs(evalIgmExpr(c.stepDown, emptyParams) * scale);
            if (zc > EPS) parts.push(`ZC${fmt(zc)}`);
          }
          if (c.finishAllowance) {
            const fc = Math.abs(evalIgmExpr(c.finishAllowance, emptyParams) * scale);
            if (fc > EPS) parts.push(`FC${fmt(fc)}`);
          }
          parts.push(c.clockwise ? 'D1' : 'D2', `F${feedFmt(feed)}`, `FZ${feedFmt(fz)}`, `T${curTool}`);
          writer.writeLine(`${parts.join(' ')};`, srcLine);
          curX = cx;
          curY = cy;
          curZ = zRetract;
          break;
        }

        if (c.kind === 'frame') {
          const cx = evalIgmExpr(c.centerX, emptyParams) * scale;
          const cy = evalIgmExpr(c.centerY, emptyParams) * scale;
          const surfaceZ = evalIgmExpr(c.surfaceZ, emptyParams) * scale;
          const depthRaw = evalIgmExpr(c.depth, emptyParams) * scale;
          const depth = depthRaw <= 0 ? depthRaw : -depthRaw;
          const zEnd = surfaceZ + depth;
          const zRetract = evalIgmExpr(c.retractZ, emptyParams) * scale;
          const feed = Math.max(0.1, evalIgmExpr(c.feed, emptyParams) * scale);
          const fz = c.plungeFeed
            ? Math.max(0.1, evalIgmExpr(c.plungeFeed, emptyParams) * scale)
            : feed;
          rapidZ = zRetract;
          curFeed = feed;

          const parts: string[] = [`N${eventNum++}`, 'G107'];
          if (c.shape === 'circle') {
            const radius = Math.abs(
              (c.radius ? evalIgmExpr(c.radius, emptyParams) : 10) * scale,
            );
            parts.push(`XC${fmt(cx)}`, `YC${fmt(cy)}`, `R${fmt(radius)}`);
          } else {
            const halfX =
              Math.abs((c.lengthX ? evalIgmExpr(c.lengthX, emptyParams) : 10) * scale) / 2;
            const halfY =
              Math.abs((c.widthY ? evalIgmExpr(c.widthY, emptyParams) : 10) * scale) / 2;
            parts.push(
              `XB${fmt(cx - halfX)}`,
              `YB${fmt(cy - halfY)}`,
              `XE${fmt(cx + halfX)}`,
              `YE${fmt(cy + halfY)}`,
            );
          }
          parts.push(`ZR${fmt(zRetract)}`, `ZE${fmt(zEnd)}`);
          if (c.stepDown) {
            const zc = Math.abs(evalIgmExpr(c.stepDown, emptyParams) * scale);
            if (zc > EPS) parts.push(`ZC${fmt(zc)}`);
          }
          if (c.shape === 'rect' && c.cornerRadius) {
            const cr = Math.abs(evalIgmExpr(c.cornerRadius, emptyParams) * scale);
            if (cr > EPS) parts.push(`CR${fmt(cr)}`);
          }
          parts.push(c.clockwise ? 'D1' : 'D2');
          if (c.comp !== undefined) {
            parts.push(compToTc(c.comp));
          }
          parts.push(`F${feedFmt(feed)}`, `FZ${feedFmt(fz)}`, `T${curTool}`);
          writer.writeLine(`${parts.join(' ')};`, srcLine);
          curX = cx;
          curY = cy;
          curZ = zRetract;
          break;
        }

        if (c.kind === 'hole_grid') {
          const startX = evalIgmExpr(c.startX, emptyParams) * scale;
          const startY = evalIgmExpr(c.startY, emptyParams) * scale;
          const spacingX = evalIgmExpr(c.spacingX, emptyParams) * scale;
          const spacingY = evalIgmExpr(c.spacingY, emptyParams) * scale;
          const countX = Math.max(1, Math.min(200, Math.round(evalIgmExpr(c.countX, emptyParams))));
          const countY = Math.max(1, Math.min(200, Math.round(evalIgmExpr(c.countY, emptyParams))));
          const angleDeg = c.angleDeg ? evalIgmExpr(c.angleDeg, emptyParams) : 0;
          const rad = angleDeg * DEG_TO_RAD;
          const cos = Math.cos(rad);
          const sin = Math.sin(rad);
          const surfaceZ = evalIgmExpr(c.drill.surfaceZ, emptyParams) * scale;
          const depthRaw = evalIgmExpr(c.drill.depth, emptyParams) * scale;
          const depth = depthRaw <= 0 ? depthRaw : -depthRaw;
          const zEnd = surfaceZ + depth;
          const zRetract = evalIgmExpr(c.drill.retractZ, emptyParams) * scale;
          const fz = Math.max(0.1, evalIgmExpr(c.drill.feed, emptyParams) * scale);
          const peck =
            c.drill.kind === 'peck_drill'
              ? Math.abs(evalIgmExpr(c.drill.peckDepth, emptyParams) * scale)
              : 0;
          const dwell =
            c.drill.kind === 'drill' && c.drill.dwellSec
              ? evalIgmExpr(c.drill.dwellSec, emptyParams)
              : 0;
          rapidZ = zRetract;

          for (let iy = 0; iy < countY; iy++) {
            for (let ix = 0; ix < countX; ix++) {
              const dx = ix * spacingX;
              const dy = iy * spacingY;
              const hx = startX + dx * cos - dy * sin;
              const hy = startY + dx * sin + dy * cos;
              const parts: string[] = [
                `N${eventNum++}`,
                'G100',
                `XA${fmt(hx)}`,
                `YA${fmt(hy)}`,
                `ZR${fmt(zRetract)}`,
                `ZE${fmt(zEnd)}`,
              ];
              if (c.drill.kind === 'peck_drill' && peck > EPS) {
                parts.push(`ZC${fmt(peck)}`);
              } else if (dwell > EPS) {
                parts.push(`P${feedFmt(dwell)}`);
              }
              parts.push(`FZ${feedFmt(fz)}`, `T${curTool}`);
              writer.writeLine(`${parts.join(' ')};`, srcLine);
              curX = hx;
              curY = hy;
              curZ = zRetract;
            }
          }
          break;
        }

        if (c.kind !== 'drill' && c.kind !== 'peck_drill') {
          break;
        }
        const hx = evalAxis(op.at?.x, curX);
        const hy = evalAxis(op.at?.y, curY);
        const surfaceZ = evalIgmExpr(c.surfaceZ, emptyParams) * scale;
        const depthRaw = evalIgmExpr(c.depth, emptyParams) * scale;
        const depth = depthRaw <= 0 ? depthRaw : -depthRaw;
        const zEnd = surfaceZ + depth;
        const zRetract = evalIgmExpr(c.retractZ, emptyParams) * scale;
        const fz = Math.max(0.1, evalIgmExpr(c.feed, emptyParams) * scale);
        rapidZ = zRetract;

        const parts: string[] = [
          `N${eventNum++}`,
          'G100',
          `XA${fmt(hx)}`,
          `YA${fmt(hy)}`,
          `ZR${fmt(zRetract)}`,
          `ZE${fmt(zEnd)}`,
        ];
        if (c.kind === 'peck_drill') {
          const peck = Math.abs(evalIgmExpr(c.peckDepth, emptyParams) * scale);
          if (peck > EPS) parts.push(`ZC${fmt(peck)}`);
        } else if (c.dwellSec) {
          const dwell = evalIgmExpr(c.dwellSec, emptyParams);
          if (dwell > EPS) parts.push(`P${feedFmt(dwell)}`);
        }
        parts.push(`FZ${feedFmt(fz)}`, `T${curTool}`);
        writer.writeLine(`${parts.join(' ')};`, srcLine);
        curX = hx;
        curY = hy;
        curZ = zRetract;
        break;
      }

      case 'm_code':
        if (op.code === 2 || op.code === 30) {
          // Emitted at footer
        }
        break;

      default:
        break;
    }
  }

  writer.writeLine(`N${eventNum} M02;`);
  writer.writeLine('%');

  const built = writer.build();
  return {
    code: built.code,
    lineMap: built.lineMap,
    warnings: [...built.warnings, ...warnings],
  };
}

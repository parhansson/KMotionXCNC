import type {
  IgmCycleSpec,
  IgmDrillCycleSpec,
  IgmExpr,
  IgmOp,
  IgmProgram,
  RadiusCompMode,
  SourceRef,
} from '@kmxcnc/plugin-sdk';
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

function numExpr(value: number): IgmExpr {
  return { type: 'number', value };
}

function getSourceLine(ref?: SourceRef): number | undefined {
  return ref?.line;
}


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
    source: 'prototrak',
    key: String(line),
    line,
    label: `ProtoTRAK Line ${line}`,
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

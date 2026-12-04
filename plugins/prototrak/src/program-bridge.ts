import {
  type IgmCycleSpec,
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
  cycles: ['drill', 'peck_drill'],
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
  ops: IgmOp[];
  warnings: string[];
}

function computeZLevels(surfaceZ: number, finalZ: number, zStep?: number): number[] {
  if (zStep === undefined || zStep <= EPS || finalZ >= surfaceZ - EPS) {
    return [finalZ];
  }
  const levels: number[] = [];
  const step = Math.abs(zStep);
  let cur = surfaceZ;
  while (cur - step > finalZ + EPS) {
    cur -= step;
    levels.push(cur);
  }
  levels.push(finalZ);
  return levels;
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

  // If explicit XB/YB/ZB is given, position & plunge to start of mill segment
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

  const endX =
    node.xEnd !== undefined
      ? txX(node.incremental ? state.x + node.xEnd : node.xEnd, tx)
      : state.x;
  const endY =
    node.yEnd !== undefined
      ? txY(node.incremental ? state.y + node.yEnd : node.yEnd, tx)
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
        plane: 'G17',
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
        plane: 'G17',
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
      plane: 'G17',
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

  const angleStep = 360 / node.holeCount;
  for (let i = 0; i < node.holeCount; i++) {
    const rad = (node.startAngleDeg + i * angleStep) * DEG_TO_RAD;
    const hx = txX(node.xCenter + node.radius * Math.cos(rad), tx);
    const hy = txY(node.yCenter + node.radius * Math.sin(rad), tx);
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
          };
    state.ops.push({
      type: 'cycle',
      cycle,
      at: {
        x: { value: numExpr(hx) },
        y: { value: numExpr(hy) },
      },
      sourceRef,
    });
    state.x = hx;
    state.y = hy;
    state.z = zRapid;
  }
}

function emitRectLoop(
  state: BridgeState,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
  z: number,
  clockwise: boolean,
  feed: number,
  cornerRadius: number,
  sourceRef: SourceRef,
): void {
  const cr = Math.min(
    Math.max(0, cornerRadius),
    (maxX - minX) / 2 - EPS,
    (maxY - minY) / 2 - EPS,
  );
  if (cr <= EPS) {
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
    for (const [px, py] of pts) {
      state.ops.push({
        type: 'linear',
        axes: { x: { value: numExpr(px) }, y: { value: numExpr(py) }, z: { value: numExpr(z) } },
        feed: numExpr(feed),
        ...(state.comp !== 'none' ? { comp: state.comp } : {}),
        sourceRef,
      });
      state.x = px;
      state.y = py;
      state.z = z;
    }
    return;
  }

  // Rounded rectangle starting at (minX + cr, minY)
  if (clockwise) {
    const moves: Array<
      | { line: [number, number] }
      | { arc: [number, number]; center: [number, number] }
    > = [
      { arc: [minX, minY + cr], center: [minX + cr, minY + cr] },
      { line: [minX, maxY - cr] },
      { arc: [minX + cr, maxY], center: [minX + cr, maxY - cr] },
      { line: [maxX - cr, maxY] },
      { arc: [maxX, maxY - cr], center: [maxX - cr, maxY - cr] },
      { line: [maxX, minY + cr] },
      { arc: [maxX - cr, minY], center: [maxX - cr, minY + cr] },
      { line: [minX + cr, minY] },
    ];
    for (const m of moves) {
      if ('line' in m) {
        state.ops.push({
          type: 'linear',
          axes: { x: { value: numExpr(m.line[0]) }, y: { value: numExpr(m.line[1]) } },
          feed: numExpr(feed),
          sourceRef,
        });
        state.x = m.line[0];
        state.y = m.line[1];
      } else {
        state.ops.push({
          type: 'arc',
          axes: { x: { value: numExpr(m.arc[0]) }, y: { value: numExpr(m.arc[1]) } },
          centerMode: 'absolute',
          center: { x: numExpr(m.center[0]), y: numExpr(m.center[1]) },
          clockwise: true,
          plane: 'G17',
          feed: numExpr(feed),
          sourceRef,
        });
        state.x = m.arc[0];
        state.y = m.arc[1];
      }
    }
  } else {
    const moves: Array<
      | { line: [number, number] }
      | { arc: [number, number]; center: [number, number] }
    > = [
      { line: [maxX - cr, minY] },
      { arc: [maxX, minY + cr], center: [maxX - cr, minY + cr] },
      { line: [maxX, maxY - cr] },
      { arc: [maxX - cr, maxY], center: [maxX - cr, maxY - cr] },
      { line: [minX + cr, maxY] },
      { arc: [minX, maxY - cr], center: [minX + cr, maxY - cr] },
      { line: [minX, minY + cr] },
      { arc: [minX + cr, minY], center: [minX + cr, minY + cr] },
    ];
    for (const m of moves) {
      if ('line' in m) {
        state.ops.push({
          type: 'linear',
          axes: { x: { value: numExpr(m.line[0]) }, y: { value: numExpr(m.line[1]) } },
          feed: numExpr(feed),
          sourceRef,
        });
        state.x = m.line[0];
        state.y = m.line[1];
      } else {
        state.ops.push({
          type: 'arc',
          axes: { x: { value: numExpr(m.arc[0]) }, y: { value: numExpr(m.arc[1]) } },
          centerMode: 'absolute',
          center: { x: numExpr(m.center[0]), y: numExpr(m.center[1]) },
          clockwise: false,
          plane: 'G17',
          feed: numExpr(feed),
          sourceRef,
        });
        state.x = m.arc[0];
        state.y = m.arc[1];
      }
    }
  }
}

function emitRectPocket(
  node: PrototrakRectPocketNode,
  state: BridgeState,
  tx: Transform2D,
  sourceRef: SourceRef,
  units: 'mm' | 'in',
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
  const halfW = (maxX - minX) / 2;
  const halfH = (maxY - minY) / 2;
  const cw = txClockwise(node.clockwise, tx);
  const stepOver = units === 'in' ? 0.15 : 4;
  const zLevels = computeZLevels(Math.min(zRapid, 0), txZ(node.zEnd, tx), node.zStep);

  for (const z of zLevels) {
    moveToContourStart(state, cx, cy, z, zRapid, feedZ, sourceRef);
    const maxDim = Math.min(halfW, halfH);
    const rings = Math.max(1, Math.ceil(maxDim / stepOver));
    for (let r = 1; r <= rings; r++) {
      const frac = r / rings;
      const rx1 = cx - halfW * frac;
      const rx2 = cx + halfW * frac;
      const ry1 = cy - halfH * frac;
      const ry2 = cy + halfH * frac;
      const cr = r === rings ? (node.cornerRadius ?? 0) : 0;
      const startX = cr > EPS ? rx1 + Math.min(cr, (rx2 - rx1) / 2 - EPS) : rx1;
      state.ops.push({
        type: 'linear',
        axes: { x: { value: numExpr(startX) }, y: { value: numExpr(ry1) } },
        feed: numExpr(feed),
        sourceRef,
      });
      state.x = startX;
      state.y = ry1;
      emitRectLoop(state, rx1, ry1, rx2, ry2, z, cw, feed, cr, sourceRef);
    }
  }
  state.ops.push({ type: 'rapid', axes: { z: { value: numExpr(zRapid) } }, sourceRef });
  state.z = zRapid;
}

function emitCircPocket(
  node: PrototrakCircPocketNode,
  state: BridgeState,
  tx: Transform2D,
  sourceRef: SourceRef,
  units: 'mm' | 'in',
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
  const stepOver = units === 'in' ? 0.15 : 4;
  const zLevels = computeZLevels(Math.min(zRapid, 0), txZ(node.zEnd, tx), node.zStep);
  const rings = Math.max(1, Math.ceil(node.radius / stepOver));

  for (const z of zLevels) {
    moveToContourStart(state, cx, cy, z, zRapid, feedZ, sourceRef);
    for (let r = 1; r <= rings; r++) {
      const rad = (node.radius * r) / rings;
      // Step out to +X on ring
      state.ops.push({
        type: 'linear',
        axes: { x: { value: numExpr(cx + rad) }, y: { value: numExpr(cy) } },
        feed: numExpr(feed),
        sourceRef,
      });
      state.x = cx + rad;
      state.y = cy;
      // Full circle as two 180-degree arcs for maximum compatibility
      state.ops.push({
        type: 'arc',
        axes: { x: { value: numExpr(cx - rad) }, y: { value: numExpr(cy) } },
        centerMode: 'absolute',
        center: { x: numExpr(cx), y: numExpr(cy) },
        clockwise: cw,
        plane: 'G17',
        feed: numExpr(feed),
        sourceRef,
      });
      state.ops.push({
        type: 'arc',
        axes: { x: { value: numExpr(cx + rad) }, y: { value: numExpr(cy) } },
        centerMode: 'absolute',
        center: { x: numExpr(cx), y: numExpr(cy) },
        clockwise: cw,
        plane: 'G17',
        feed: numExpr(feed),
        sourceRef,
      });
      state.x = cx + rad;
      state.y = cy;
    }
  }
  state.ops.push({ type: 'rapid', axes: { z: { value: numExpr(zRapid) } }, sourceRef });
  state.z = zRapid;
}

function emitFrame(
  node: PrototrakFrameNode,
  state: BridgeState,
  tx: Transform2D,
  sourceRef: SourceRef,
): void {
  maybeEmitTool(state, node.tool, node.spindleSpeed, sourceRef);
  maybeEmitComp(state, txComp(node.comp, tx), sourceRef);
  const zRapid = node.zRapid !== undefined ? txZ(node.zRapid, tx) : state.zRapid;
  state.zRapid = zRapid;
  const feed = node.feed ?? state.feed;
  state.feed = feed;
  const feedZ = node.feedZ ?? state.feedZ;
  state.feedZ = feedZ;
  const cw = txClockwise(node.clockwise, tx);
  const zLevels = computeZLevels(Math.min(zRapid, 0), txZ(node.zEnd, tx), node.zStep);

  if (node.shape === 'circle') {
    const cx = txX(node.xCenter ?? 0, tx);
    const cy = txY(node.yCenter ?? 0, tx);
    const rad = node.radius ?? 10;
    for (const z of zLevels) {
      moveToContourStart(state, cx + rad, cy, z, zRapid, feedZ, sourceRef);
      state.ops.push({
        type: 'arc',
        axes: { x: { value: numExpr(cx - rad) }, y: { value: numExpr(cy) } },
        centerMode: 'absolute',
        center: { x: numExpr(cx), y: numExpr(cy) },
        clockwise: cw,
        plane: 'G17',
        feed: numExpr(feed),
        ...(state.comp !== 'none' ? { comp: state.comp } : {}),
        sourceRef,
      });
      state.ops.push({
        type: 'arc',
        axes: { x: { value: numExpr(cx + rad) }, y: { value: numExpr(cy) } },
        centerMode: 'absolute',
        center: { x: numExpr(cx), y: numExpr(cy) },
        clockwise: cw,
        plane: 'G17',
        feed: numExpr(feed),
        ...(state.comp !== 'none' ? { comp: state.comp } : {}),
        sourceRef,
      });
      state.x = cx + rad;
      state.y = cy;
    }
  } else {
    const p1x = txX(node.x1 ?? 0, tx);
    const p1y = txY(node.y1 ?? 0, tx);
    const p2x = txX(node.x2 ?? 10, tx);
    const p2y = txY(node.y2 ?? 10, tx);
    const minX = Math.min(p1x, p2x);
    const maxX = Math.max(p1x, p2x);
    const minY = Math.min(p1y, p2y);
    const maxY = Math.max(p1y, p2y);
    const cr = node.cornerRadius ?? 0;
    const startX = cr > EPS ? minX + Math.min(cr, (maxX - minX) / 2 - EPS) : minX;
    for (const z of zLevels) {
      moveToContourStart(state, startX, minY, z, zRapid, feedZ, sourceRef);
      emitRectLoop(state, minX, minY, maxX, maxY, z, cw, feed, cr, sourceRef);
    }
  }
  state.ops.push({ type: 'rapid', axes: { z: { value: numExpr(zRapid) } }, sourceRef });
  state.z = zRapid;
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
        emitRectPocket(stmt, state, tx, sourceRef, ast.units);
        break;
      case 'circ_pocket':
        emitCircPocket(stmt, state, tx, sourceRef, ast.units);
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
 * preserving `drill` and `peck_drill` cycles natively as `G100` events.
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
  const fmt = (v: number) => coordFmt.format(v);
  const feedFmt = (v: number) => feedFormat.format(v);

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
        if (op.plane !== 'G17') {
          warnings.push(`ProtoTRAK MX3 only supports XY (G17) arcs; ignoring ${op.plane}.`);
        }
        break;

      case 'tool_change': {
        const t = typeof op.tool === 'number' ? Math.max(1, Math.floor(op.tool)) : 1;
        curTool = t;
        break;
      }

      case 'spindle':
        break;

      case 'radius_comp':
        curComp = op.mode;
        break;

      case 'comment':
        writer.writeLine(`(${op.text})`, srcLine);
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
        const hx = evalAxis(op.at?.x, curX);
        const hy = evalAxis(op.at?.y, curY);
        const surfaceZ = evalIgmExpr(op.cycle.surfaceZ, emptyParams) * scale;
        const depth = evalIgmExpr(op.cycle.depth, emptyParams) * scale;
        const zEnd = surfaceZ + depth;
        const zRetract = evalIgmExpr(op.cycle.retractZ, emptyParams) * scale;
        const fz = Math.max(0.1, evalIgmExpr(op.cycle.feed, emptyParams) * scale);
        rapidZ = zRetract;

        const parts: string[] = [
          `N${eventNum++}`,
          'G100',
          `XA${fmt(hx)}`,
          `YA${fmt(hy)}`,
          `ZR${fmt(zRetract)}`,
          `ZE${fmt(zEnd)}`,
        ];
        if (op.cycle.kind === 'peck_drill') {
          const peck = Math.abs(evalIgmExpr(op.cycle.peckDepth, emptyParams) * scale);
          if (peck > EPS) parts.push(`ZC${fmt(peck)}`);
        } else if (op.cycle.dwellSec) {
          const dwell = evalIgmExpr(op.cycle.dwellSec, emptyParams);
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

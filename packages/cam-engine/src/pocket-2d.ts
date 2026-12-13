import type { CompiledCamLayer } from './cam-to-program';
import {
  Clipper,
  EndType,
  FillRule,
  JoinType,
  type PathD,
  type PathsD,
} from 'clipper2-ts';
import {
  computeBounds,
  ensureSegmentIds,
  getArcGeometry,
  sampleBezier,
  sampleSpline,
  type ArcSegment,
  type CamOperation,
  type CamOperationContourParams,
  type CamOperationDrillParams,
  type CamOperationTarget,
  type IgmCycleSpec,
  type IgmDocument,
  type IgmLayer,
  type IgmSegment,
  type IgmTool,
  type LineSegment,
  type RadiusCompMode,
} from '@kmxcnc/igm';
import { pocketSpecToCycle } from './pocket';
import { applyRadiusCompensation } from './radius-comp';
import {
  buildContour3DToolpath,
  chainContourSegments,
  shouldCompileContour3D,
  type ContourLeadPreview,
} from './contour-lead';

export type Pocket2DStrategy = 'offset' | 'zigzag';
export type Pocket2DEntry = 'plunge' | 'ramp' | 'helix';

export interface ContourPocketOptions {
  /** Tool diameter in mm. */
  toolDiameter: number;
  /** Optional tool number from tool table. */
  toolNumber?: number;
  /** Clearing strategy: contour-parallel offset or zig-zag raster (default: 'offset'). */
  strategy?: Pocket2DStrategy;
  /** Top surface Z in mm (default: 0). */
  surfaceZ?: number;
  /** Total cut depth below surfaceZ in mm (positive value, e.g. 6 cuts down to -6). */
  depth: number;
  /** Safe clearance Z in mm for operation entry/exit moves (default: 5). */
  clearanceZ?: number;
  /** Local retract / approach plane Z in mm above surfaceZ (default: surfaceZ + 2). */
  retractZ?: number;
  /** Max Z depth per pass in mm (default: depth). */
  stepDown?: number;
  /** Radial step-over percentage of tool diameter (10..95, default: 50). */
  stepOverPct?: number;
  /** Optional wall finishing allowance in mm (default: 0). */
  finishAllowance?: number;
  /** Entry strategy: 'plunge' or 'ramp' (default: 'plunge'). */
  entry?: Pocket2DEntry;
  /** false = climb / CCW outer walls (default), true = conventional / CW. */
  clockwise?: boolean;
  /** XY cutting feed rate in mm/min (default: 400). */
  feed?: number;
  /** Z plunge / ramp feed rate in mm/min (default: 120). */
  plungeFeed?: number;
  /** Endpoint tolerance in mm when chaining segments into closed loops (default: 0.05). */
  closeToleranceMm?: number;
  /** Maximum chord error in mm when sampling arcs into polygons (default: 0.025). */
  arcToleranceMm?: number;
  /** Optional starting tool position from a previous CAM operation (e.g., Safe Transfer). */
  initialPos?: { x: number; y: number; z: number };
}

export interface ContourPocketResult {
  segments: IgmSegment[];
  warnings: string[];
  loopCount: number;
  islandCount: number;
}

const CLIPPER_PRECISION = 3; // 0.001 mm (1 micron)
const EPS = 1e-6;

interface Pt2 {
  x: number;
  y: number;
}

function toClipperPath(pts: readonly Pt2[]): PathD {
  return pts.map((p) => ({ x: p.x, y: p.y }));
}

function fromClipperPath(path: PathD): Pt2[] {
  return path.map((p) => ({ x: p.x, y: p.y }));
}

function sampleSegmentPoints(seg: IgmSegment, arcTolMm: number): Pt2[] {
  if (seg.type === 'point') {
    return [{ x: seg.start.x, y: seg.start.y }];
  }
  if (seg.type === 'line') {
    return [
      { x: seg.start.x, y: seg.start.y },
      { x: seg.end.x, y: seg.end.y },
    ];
  }
  if (seg.type === 'bezier') {
    return sampleBezier(seg, arcTolMm).map((p) => ({ x: p.x, y: p.y }));
  }
  if (seg.type === 'spline') {
    return sampleSpline(seg, arcTolMm).map((p) => ({ x: p.x, y: p.y }));
  }
  const { cu, cv, radius, startAngle, sweep } = getArcGeometry(seg);
  if (radius < EPS) {
    return [{ x: seg.start.x, y: seg.start.y }];
  }
  const cosArg = Math.max(-1, Math.min(1, 1 - arcTolMm / radius));
  const maxStep = Math.max(0.02, Math.min(Math.PI / 12, 2 * Math.acos(cosArg)));
  const steps = Math.max(4, Math.ceil(Math.abs(sweep) / maxStep));
  const pts: Pt2[] = [];
  for (let i = 0; i <= steps; i++) {
    const a = startAngle + (sweep * i) / steps;
    pts.push({
      x: cu + radius * Math.cos(a),
      y: cv + radius * Math.sin(a),
    });
  }
  return pts;
}

/**
 * Chains unordered 2D IGM segments into closed polygon loops (with tolerance).
 */
export function extractClosedLoops(
  segments: readonly IgmSegment[],
  closeTolMm = 0.05,
  arcTolMm = 0.025,
): { loops: Pt2[][]; openCount: number } {
  const polylines: Pt2[][] = [];
  for (const seg of segments) {
    if (seg.kind === 'rapid') continue;
    const pts = sampleSegmentPoints(seg, arcTolMm);
    if (pts.length >= 2) {
      polylines.push(pts);
    }
  }

  const used = new Array<boolean>(polylines.length).fill(false);
  const loops: Pt2[][] = [];
  let openCount = 0;

  const dist = (a: Pt2, b: Pt2) => Math.hypot(a.x - b.x, a.y - b.y);

  for (let i = 0; i < polylines.length; i++) {
    if (used[i]) continue;
    used[i] = true;
    const chain = [...polylines[i]!];

    // Check if single segment is already a closed loop (e.g. full circle arc)
    if (chain.length >= 4 && dist(chain[0]!, chain[chain.length - 1]!) <= closeTolMm) {
      chain.pop();
      loops.push(chain);
      continue;
    }

    let grew = true;
    while (grew) {
      grew = false;
      const head = chain[0]!;
      const tail = chain[chain.length - 1]!;
      if (chain.length >= 3 && dist(head, tail) <= closeTolMm) {
        break;
      }

      let bestIdx = -1;
      let bestDist = closeTolMm;
      let bestAttach: 'tail-fwd' | 'tail-rev' | 'head-fwd' | 'head-rev' = 'tail-fwd';

      for (let j = 0; j < polylines.length; j++) {
        if (used[j]) continue;
        const cand = polylines[j]!;
        const cStart = cand[0]!;
        const cEnd = cand[cand.length - 1]!;

        const dTF = dist(tail, cStart);
        if (dTF <= bestDist) {
          bestDist = dTF;
          bestIdx = j;
          bestAttach = 'tail-fwd';
        }
        const dTR = dist(tail, cEnd);
        if (dTR <= bestDist) {
          bestDist = dTR;
          bestIdx = j;
          bestAttach = 'tail-rev';
        }
        const dHF = dist(head, cEnd);
        if (dHF <= bestDist) {
          bestDist = dHF;
          bestIdx = j;
          bestAttach = 'head-fwd';
        }
        const dHR = dist(head, cStart);
        if (dHR <= bestDist) {
          bestDist = dHR;
          bestIdx = j;
          bestAttach = 'head-rev';
        }
      }

      if (bestIdx >= 0) {
        used[bestIdx] = true;
        const cand = polylines[bestIdx]!;
        if (bestAttach === 'tail-fwd') {
          chain.push(...cand.slice(1));
        } else if (bestAttach === 'tail-rev') {
          chain.push(...[...cand].reverse().slice(1));
        } else if (bestAttach === 'head-fwd') {
          chain.unshift(...cand.slice(0, -1));
        } else {
          chain.unshift(...[...cand].reverse().slice(0, -1));
        }
        grew = true;
      }
    }

    if (chain.length >= 3 && dist(chain[0]!, chain[chain.length - 1]!) <= closeTolMm) {
      chain.pop();
      if (chain.length >= 3) {
        loops.push(chain);
      }
    } else {
      openCount++;
    }
  }

  return { loops, openCount };
}

function inflateRegion(region: PathsD, deltaMm: number): PathsD {
  if (region.length === 0) return [];
  const res = Clipper.inflatePathsD(
    region,
    deltaMm,
    JoinType.Round,
    EndType.Polygon,
    2,
    CLIPPER_PRECISION,
  );
  // Simplify tiny micro-edges (< 0.005 mm) so G-code stays clean and compact
  return Clipper.simplifyPathsD(res, 0.005, true);
}

/**
 * Generates horizontal zig-zag scanline spans clipped strictly inside `region` (respecting all islands).
 */
function buildZigZagSpans(region: PathsD, stepOverMm: number): Array<[Pt2, Pt2]> {
  const polys = region.map(fromClipperPath).filter((p) => p.length >= 3);
  if (polys.length === 0) return [];

  let minY = Infinity;
  let maxY = -Infinity;
  for (const poly of polys) {
    for (const p of poly) {
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
  }

  const spans: Array<[Pt2, Pt2]> = [];
  let rowIdx = 0;

  for (let y = minY + stepOverMm * 0.5; y < maxY - 1e-4; y += stepOverMm) {
    const xs: number[] = [];
    for (const poly of polys) {
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i]!;
        const b = poly[(i + 1) % poly.length]!;
        if ((a.y <= y && b.y > y) || (b.y <= y && a.y > y)) {
          const t = (y - a.y) / (b.y - a.y);
          xs.push(a.x + t * (b.x - a.x));
        }
      }
    }
    xs.sort((a, b) => a - b);
    const rowSpans: Array<[Pt2, Pt2]> = [];
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const x1 = xs[k]!;
      const x2 = xs[k + 1]!;
      if (x2 - x1 > 0.02) {
        rowSpans.push([
          { x: x1, y },
          { x: x2, y },
        ]);
      }
    }
    if (rowIdx % 2 === 1) {
      rowSpans.reverse();
      for (const [p1, p2] of rowSpans) {
        spans.push([p2, p1]);
      }
    } else {
      spans.push(...rowSpans);
    }
    rowIdx++;
  }

  return spans;
}

function makeLine(
  from: { x: number; y: number; z: number },
  to: { x: number; y: number; z: number },
  kind: 'rapid' | 'cut',
  layerId: string,
  feedRate?: number,
  toolNumber?: number,
): LineSegment {
  return {
    type: 'line',
    kind,
    start: { x: from.x, y: from.y, z: from.z },
    end: { x: to.x, y: to.y, z: to.z },
    layer: layerId,
    ...(kind === 'cut' && feedRate !== undefined ? { feedRate } : {}),
    ...(toolNumber !== undefined ? { toolNumber } : {}),
  };
}

/**
 * Generates 2.5D pocket clearing toolpath segments for arbitrary closed IGM contours
 * (supporting arbitrary concavity, split regions, and multiple nested islands).
 */
export function generateContourPocket(
  inputSegments: readonly IgmSegment[],
  options: ContourPocketOptions,
  layerId = 'pocket-2d',
): ContourPocketResult {
  const warnings: string[] = [];
  const toolD = Math.max(0.1, options.toolDiameter);
  const toolR = toolD / 2;
  const strategy = options.strategy ?? 'offset';
  const surfaceZ = options.surfaceZ ?? 0;
  const totalDepth = Math.abs(options.depth);
  const rawClearance = options.clearanceZ ?? Math.max(surfaceZ + 5, 5);
  const defaultRetract =
    rawClearance > surfaceZ + 0.5 ? Math.min(rawClearance, surfaceZ + 2) : surfaceZ + 2;
  const retractZ = options.retractZ ?? defaultRetract;
  const clearanceZ =
    options.clearanceZ !== undefined ? options.clearanceZ : Math.max(rawClearance, retractZ);
  const stepDown = Math.max(0.05, options.stepDown ?? totalDepth);
  const stepOverPct = Math.max(5, Math.min(95, options.stepOverPct ?? 50));
  const stepOverMm = Math.max(0.05, (toolD * stepOverPct) / 100);
  const finishAllowance = Math.max(0, options.finishAllowance ?? 0);
  const entry = options.entry ?? 'plunge';
  const clockwise = options.clockwise ?? false;
  const feed = Math.max(1, options.feed ?? 400);
  const plungeFeed = Math.max(1, options.plungeFeed ?? 120);
  const toolNumber = options.toolNumber;

  const { loops, openCount } = extractClosedLoops(
    inputSegments,
    options.closeToleranceMm ?? 0.05,
    options.arcToleranceMm ?? 0.025,
  );
  if (openCount > 0) {
    warnings.push(
      `Skipped ${openCount} open contour(s) — 2.5D pocketing requires closed loops.`,
    );
  }
  if (loops.length === 0) {
    warnings.push('No closed contours found for 2.5D pocketing.');
    return { segments: [], warnings, loopCount: 0, islandCount: 0 };
  }

  // Normalize all loops with EvenOdd union: positive area = outer pocket, negative area = island!
  const rawPaths: PathsD = loops.map(toClipperPath);
  const normalized = Clipper.unionD(rawPaths, [], FillRule.EvenOdd, CLIPPER_PRECISION);

  let loopCount = 0;
  let islandCount = 0;
  for (const p of normalized) {
    if (Clipper.areaD(p) >= 0) loopCount++;
    else islandCount++;
  }

  // Compute tool-center boundary for finish wall and roughing area
  const finishRegion = inflateRegion(normalized, -toolR);
  if (finishRegion.length === 0) {
    warnings.push(
      `Tool diameter (${toolD.toFixed(2)} mm) is too large to fit inside the selected pocket contour.`,
    );
    return { segments: [], warnings, loopCount, islandCount };
  }

  const roughRegion =
    finishAllowance > 1e-4 ? inflateRegion(normalized, -(toolR + finishAllowance)) : finishRegion;

  // Build 2D clearing paths (either concentric offset rings or zig-zag spans + wall pass)
  const closedRingLoops: Pt2[][] = [];
  let zigZagSpans: Array<[Pt2, Pt2]> = [];

  if (strategy === 'offset') {
    const levels: PathsD[] = [];
    let current = roughRegion;
    let guard = 0;
    while (current.length > 0 && guard < 200) {
      levels.push(current);
      current = inflateRegion(current, -stepOverMm);
      guard++;
    }
    // Cut inside-out (deepest inner rings first, expanding toward wall)
    levels.reverse();
    for (const lvl of levels) {
      for (const p of lvl) {
        const pts = fromClipperPath(p);
        if (pts.length >= 3) {
          const isPositive = Clipper.areaD(p) >= 0;
          // Outer rings: CCW for climb (!clockwise), CW for conventional (clockwise)
          // Island rings naturally have opposite winding, which keeps climb/conventional consistent!
          const shouldReverse = clockwise ? isPositive : !isPositive;
          closedRingLoops.push(shouldReverse ? [...pts].reverse() : pts);
        }
      }
    }
  } else {
    zigZagSpans = buildZigZagSpans(roughRegion, stepOverMm);
    // Add perimeter cleanup pass around roughRegion if no separate finish pass
    if (finishAllowance <= 1e-4) {
      for (const p of roughRegion) {
        const pts = fromClipperPath(p);
        if (pts.length >= 3) {
          const isPositive = Clipper.areaD(p) >= 0;
          const shouldReverse = clockwise ? isPositive : !isPositive;
          closedRingLoops.push(shouldReverse ? [...pts].reverse() : pts);
        }
      }
    }
  }

  // Optional wall finishing pass
  const finishLoops: Pt2[][] = [];
  if (finishAllowance > 1e-4) {
    for (const p of finishRegion) {
      const pts = fromClipperPath(p);
      if (pts.length >= 3) {
        const isPositive = Clipper.areaD(p) >= 0;
        const shouldReverse = clockwise ? isPositive : !isPositive;
        finishLoops.push(shouldReverse ? [...pts].reverse() : pts);
      }
    }
  }

  // Compute Z depth passes
  const passCount = Math.max(1, Math.ceil(totalDepth / stepDown - 1e-9));
  const passZs: number[] = [];
  for (let i = 1; i <= passCount; i++) {
    passZs.push(surfaceZ - Math.min(totalDepth, i * stepDown));
  }

  const out: IgmSegment[] = [];
  let curPos = options.initialPos
    ? { ...options.initialPos }
    : { x: 0, y: 0, z: clearanceZ };
  let hasStarted = Boolean(options.initialPos);

  const rapidToXY = (x: number, y: number) => {
    if (!hasStarted) {
      out.push(
        makeLine(
          { x, y, z: clearanceZ },
          { x, y, z: clearanceZ },
          'rapid',
          layerId,
          undefined,
          toolNumber,
        ),
      );
      curPos = { x, y, z: clearanceZ };
      if (Math.abs(curPos.z - retractZ) > EPS) {
        out.push(
          makeLine(
            curPos,
            { x, y, z: retractZ },
            'rapid',
            layerId,
            undefined,
            toolNumber,
          ),
        );
        curPos = { x, y, z: retractZ };
      }
      hasStarted = true;
      return;
    }

    const travelZ = Math.max(curPos.z, clearanceZ);
    if (curPos.z < travelZ - EPS) {
      out.push(
        makeLine(
          curPos,
          { x: curPos.x, y: curPos.y, z: travelZ },
          'rapid',
          layerId,
          undefined,
          toolNumber,
        ),
      );
      curPos = { x: curPos.x, y: curPos.y, z: travelZ };
    }
    if (Math.hypot(x - curPos.x, y - curPos.y) > EPS) {
      out.push(
        makeLine(
          curPos,
          { x, y, z: travelZ },
          'rapid',
          layerId,
          undefined,
          toolNumber,
        ),
      );
      curPos = { x, y, z: travelZ };
    }
    if (Math.abs(curPos.z - retractZ) > EPS) {
      out.push(
        makeLine(
          curPos,
          { x: curPos.x, y: curPos.y, z: retractZ },
          'rapid',
          layerId,
          undefined,
          toolNumber,
        ),
      );
      curPos = { x: curPos.x, y: curPos.y, z: retractZ };
    }
  };

  const emitClosedLoopAtZ = (pts: Pt2[], z: number, prevZ: number) => {
    const p0 = pts[0]!;
    rapidToXY(p0.x, p0.y);

    if (entry === 'helix' && pts.length >= 2) {
      const helixStartZ = Math.min(retractZ, prevZ + 0.5);
      if (Math.abs(curPos.z - helixStartZ) > EPS) {
        out.push(makeLine(curPos, { x: p0.x, y: p0.y, z: helixStartZ }, 'rapid', layerId, undefined, toolNumber));
        curPos = { x: p0.x, y: p0.y, z: helixStartZ };
      }
      // 360-degree helical ramp smoothly descending around the closed pocket loop, then a flat cleanup pass at Z
      let perim = 0;
      for (let idx = 0; idx < pts.length; idx++) {
        const a = pts[idx]!;
        const b = pts[(idx + 1) % pts.length]!;
        perim += Math.hypot(b.x - a.x, b.y - a.y);
      }
      if (perim > EPS) {
        let accum = 0;
        for (let idx = 0; idx < pts.length; idx++) {
          const a = pts[idx]!;
          const b = pts[(idx + 1) % pts.length]!;
          accum += Math.hypot(b.x - a.x, b.y - a.y);
          const nextZ = helixStartZ + (z - helixStartZ) * (accum / perim);
          out.push(makeLine(curPos, { x: b.x, y: b.y, z: nextZ }, 'cut', layerId, plungeFeed, toolNumber));
          curPos = { x: b.x, y: b.y, z: nextZ };
        }
      } else {
        out.push(makeLine(curPos, { x: p0.x, y: p0.y, z }, 'cut', layerId, plungeFeed, toolNumber));
        curPos = { x: p0.x, y: p0.y, z };
      }
      // Flat full-depth cleanup loop at target Z
      for (let idx = 1; idx < pts.length; idx++) {
        const pt = pts[idx]!;
        out.push(makeLine(curPos, { x: pt.x, y: pt.y, z }, 'cut', layerId, feed, toolNumber));
        curPos = { x: pt.x, y: pt.y, z };
      }
      out.push(makeLine(curPos, { x: p0.x, y: p0.y, z }, 'cut', layerId, feed, toolNumber));
      curPos = { x: p0.x, y: p0.y, z };
    } else if (entry === 'ramp' && pts.length >= 2) {
      const rampStartZ = Math.min(retractZ, prevZ + 0.5);
      if (Math.abs(curPos.z - rampStartZ) > EPS) {
        out.push(makeLine(curPos, { x: p0.x, y: p0.y, z: rampStartZ }, 'rapid', layerId, undefined, toolNumber));
        curPos = { x: p0.x, y: p0.y, z: rampStartZ };
      }
      // Linear ramp along first edge down to target Z, then finish the full closed loop flat at Z
      const p1 = pts[1]!;
      out.push(makeLine(curPos, { x: p1.x, y: p1.y, z }, 'cut', layerId, plungeFeed, toolNumber));
      curPos = { x: p1.x, y: p1.y, z };
      for (let idx = 2; idx < pts.length; idx++) {
        const pt = pts[idx]!;
        out.push(makeLine(curPos, { x: pt.x, y: pt.y, z }, 'cut', layerId, feed, toolNumber));
        curPos = { x: pt.x, y: pt.y, z };
      }
      out.push(makeLine(curPos, { x: p0.x, y: p0.y, z }, 'cut', layerId, feed, toolNumber));
      curPos = { x: p0.x, y: p0.y, z };
      // Re-cut first edge flat at full Z to remove the ramp wedge
      out.push(makeLine(curPos, { x: p1.x, y: p1.y, z }, 'cut', layerId, feed, toolNumber));
      curPos = { x: p1.x, y: p1.y, z };
    } else {
      // Plunge directly to Z
      out.push(makeLine(curPos, { x: p0.x, y: p0.y, z }, 'cut', layerId, plungeFeed, toolNumber));
      curPos = { x: p0.x, y: p0.y, z };
      for (let idx = 1; idx < pts.length; idx++) {
        const pt = pts[idx]!;
        out.push(makeLine(curPos, { x: pt.x, y: pt.y, z }, 'cut', layerId, feed, toolNumber));
        curPos = { x: pt.x, y: pt.y, z };
      }
      out.push(makeLine(curPos, { x: p0.x, y: p0.y, z }, 'cut', layerId, feed, toolNumber));
      curPos = { x: p0.x, y: p0.y, z };
    }
  };

  let prevZ = surfaceZ;
  for (const z of passZs) {
    // 1. Zig-zag spans (if zigzag strategy)
    for (const [a, b] of zigZagSpans) {
      rapidToXY(a.x, a.y);
      out.push(makeLine(curPos, { x: a.x, y: a.y, z }, 'cut', layerId, plungeFeed, toolNumber));
      curPos = { x: a.x, y: a.y, z };
      out.push(makeLine(curPos, { x: b.x, y: b.y, z }, 'cut', layerId, feed, toolNumber));
      curPos = { x: b.x, y: b.y, z };
    }

    // 2. Concentric offset rings (or zigzag perimeter cleanup)
    for (const loop of closedRingLoops) {
      emitClosedLoopAtZ(loop, z, prevZ);
    }

    // 3. Finishing wall pass at this Z
    for (const loop of finishLoops) {
      emitClosedLoopAtZ(loop, z, prevZ);
    }

    prevZ = z;
  }

  // Final retract to clearance Z
  if (hasStarted && Math.abs(curPos.z - clearanceZ) > EPS) {
    out.push(
      makeLine(curPos, { x: curPos.x, y: curPos.y, z: clearanceZ }, 'rapid', layerId, undefined, toolNumber),
    );
  }

  return { segments: out, warnings, loopCount, islandCount };
}

export type ContourCutSide = 'on' | 'inside' | 'outside' | 'left' | 'right';
export type ContourCompMode = 'cam' | 'controller';

/**
 * Resolves a `CamOperationTarget` (`layer`, `shapes`, or `segments`) against
 * the visible CAD layers of `doc`, returning the matching 2D segments.
 */
export function resolveOperationSegments(
  doc: IgmDocument,
  target: CamOperationTarget,
): IgmSegment[] {
  const isMachinableLayer = (l: IgmLayer) => l.visible && l.role !== 'reference';
  if (target.type === 'layer') {
    const layer = doc.layers.find((l) => l.id === target.layerId && isMachinableLayer(l));
    return layer ? [...layer.segments] : [];
  }
  if (target.type === 'shapes') {
    const idSet = new Set(target.shapeIds);
    if (idSet.size === 0) return [];
    const out: IgmSegment[] = [];
    for (const layer of doc.layers) {
      if (!isMachinableLayer(layer)) continue;

      // Expand any targeted IgmGroupObject IDs recursively through parentGroupId
      const matchedGroupIds = new Set<string>();
      const layerGroups = layer.groups ?? [];
      for (const g of layerGroups) {
        if (idSet.has(g.id)) matchedGroupIds.add(g.id);
      }
      if (matchedGroupIds.size > 0) {
        let grew = true;
        while (grew) {
          grew = false;
          for (const g of layerGroups) {
            if (g.parentGroupId && matchedGroupIds.has(g.parentGroupId) && !matchedGroupIds.has(g.id)) {
              matchedGroupIds.add(g.id);
              grew = true;
            }
          }
        }
      }

      // Collect shapeIds belonging to any matched group (in addition to directly targeted shapeIds)
      const matchedShapeIds = new Set<string>(idSet);
      if (matchedGroupIds.size > 0) {
        for (const sh of layer.shapes ?? []) {
          if (sh.groupId && matchedGroupIds.has(sh.groupId)) {
            matchedShapeIds.add(sh.id);
          }
        }
      }

      for (const seg of layer.segments) {
        if (
          (seg.shapeId && matchedShapeIds.has(seg.shapeId)) ||
          (seg.groupId && matchedGroupIds.has(seg.groupId))
        ) {
          out.push(seg);
        }
      }
    }
    return out;
  }
  const segSet = new Set(target.segmentIds);
  if (segSet.size === 0) return [];
  const out: IgmSegment[] = [];
  for (const layer of doc.layers) {
    if (!isMachinableLayer(layer)) continue;
    for (const seg of layer.segments) {
      if (seg.id && segSet.has(seg.id)) out.push(seg);
    }
  }
  return out;
}

const SHAPE_DETECT_TOL = 1e-2;

/**
 * Attempts to recognize a simple axis-aligned rectangle (sharp or rounded) or full circle
 * from a single-loop, island-free 2D contour layer so native CNC pocket cycles
 * (Heidenhain CYCL DEF 4/5/251/252, ProtoTRAK G105/G106) can be emitted automatically.
 */
export function detectSemanticPocketCycle(
  segments: readonly IgmSegment[],
  opts: ContourPocketOptions,
): IgmCycleSpec | undefined {
  if (segments.length === 0) return undefined;

  const toolD = Math.max(0.1, opts.toolDiameter);
  const depth = Math.max(0.05, Math.abs(opts.depth));
  const surfaceZ = opts.surfaceZ ?? 0;
  const rawClearance = opts.clearanceZ ?? Math.max(surfaceZ + 5, 5);
  const defaultRetract =
    rawClearance > surfaceZ + 0.5 ? Math.min(rawClearance, surfaceZ + 2) : surfaceZ + 2;
  const retractZ = opts.retractZ ?? defaultRetract;
  const stepDown = Math.max(0.05, opts.stepDown ?? depth);
  const stepOverPct = Math.min(95, Math.max(10, opts.stepOverPct ?? 50));
  const feed = Math.max(1, opts.feed ?? 400);
  const plungeFeed = Math.max(1, opts.plungeFeed ?? 120);
  const clockwise = opts.clockwise ?? false;
  const finish = Math.max(0, opts.finishAllowance ?? 0);

  const base = {
    toolDiameter: toolD,
    ...(opts.toolNumber !== undefined ? { toolNumber: opts.toolNumber } : {}),
    surfaceZ,
    depth,
    retractZ,
    stepDown,
    stepOverPct,
    feed,
    plungeFeed,
    clockwise,
    ...(finish > 0 ? { finishAllowance: finish } : {}),
  };

  // 1. Single full-circle arc -> circ_pocket
  if (segments.length === 1 && segments[0]!.type === 'arc') {
    const arc = segments[0]!;
    if (arc.plane !== 'XY') return undefined;
    const isFull = Math.hypot(arc.start.x - arc.end.x, arc.start.y - arc.end.y) <= SHAPE_DETECT_TOL;
    if (!isFull) return undefined;
    const r = Math.hypot(arc.start.x - arc.center.x, arc.start.y - arc.center.y);
    const dia = r * 2;
    if (dia < toolD + finish * 2 - SHAPE_DETECT_TOL) return undefined;
    return pocketSpecToCycle({
      ...base,
      kind: 'circ_pocket',
      centerX: arc.center.x,
      centerY: arc.center.y,
      diameter: dia,
    });
  }

  // 2. Stadium / Slot (2 parallel lines + 2 equal-radius semicircles)
  const lines: LineSegment[] = [];
  const arcs: ArcSegment[] = [];
  for (const s of segments) {
    if (s.type === 'line') lines.push(s);
    else if (s.type === 'arc') arcs.push(s);
  }

  if (lines.length === 2 && arcs.length === 2) {
    const [a0, a1] = [arcs[0]!, arcs[1]!];
    if (a0.plane === 'XY' && a1.plane === 'XY') {
      const g0 = getArcGeometry(a0);
      const g1 = getArcGeometry(a1);
      const r0 = g0.radius;
      const r1 = g1.radius;
      const semiTol = 0.02; // rad (~1.1 deg)
      if (
        r0 > SHAPE_DETECT_TOL &&
        Math.abs(r0 - r1) <= SHAPE_DETECT_TOL &&
        Math.abs(Math.abs(g0.sweep) - Math.PI) <= semiTol &&
        Math.abs(Math.abs(g1.sweep) - Math.PI) <= semiTol
      ) {
        const dxC = a1.center.x - a0.center.x;
        const dyC = a1.center.y - a0.center.y;
        const centerDist = Math.hypot(dxC, dyC);
        if (centerDist > SHAPE_DETECT_TOL) {
          const ux = dxC / centerDist;
          const uy = dyC / centerDist;
          const nx = -uy;
          const ny = ux;
          const r = (r0 + r1) / 2;
          const midX = (a0.center.x + a1.center.x) / 2;
          const midY = (a0.center.y + a1.center.y) / 2;

          let linesValid = true;
          const signedOffsets: number[] = [];
          for (const l of lines) {
            const ldx = l.end.x - l.start.x;
            const ldy = l.end.y - l.start.y;
            const lLen = Math.hypot(ldx, ldy);
            if (Math.abs(lLen - centerDist) > SHAPE_DETECT_TOL) {
              linesValid = false;
              break;
            }
            // Check parallel to centerline
            const cross = Math.abs((ldx * uy - ldy * ux) / lLen);
            if (cross > 0.01) {
              linesValid = false;
              break;
            }
            const offStart = (l.start.x - midX) * nx + (l.start.y - midY) * ny;
            const offEnd = (l.end.x - midX) * nx + (l.end.y - midY) * ny;
            if (
              Math.abs(Math.abs(offStart) - r) > SHAPE_DETECT_TOL ||
              Math.abs(offStart - offEnd) > SHAPE_DETECT_TOL
            ) {
              linesValid = false;
              break;
            }
            signedOffsets.push(offStart);
          }

          if (
            linesValid &&
            signedOffsets.length === 2 &&
            signedOffsets[0]! * signedOffsets[1]! < 0
          ) {
            const width = r * 2;
            const length = centerDist + width;
            if (width >= toolD + finish * 2 - SHAPE_DETECT_TOL) {
              let angleDeg = (Math.atan2(dyC, dxC) * 180) / Math.PI;
              // Normalize to (-90, 90] for canonical slot orientation
              if (angleDeg <= -90) angleDeg += 180;
              else if (angleDeg > 90) angleDeg -= 180;
              if (Math.abs(angleDeg) < 1e-6) angleDeg = 0;
              return pocketSpecToCycle({
                ...base,
                kind: 'slot',
                centerX: midX,
                centerY: midY,
                length,
                width,
                angleDeg,
              });
            }
          }
        }
      }
    }
    return undefined;
  }

  // 3. Axis-aligned sharp rectangle (4 lines) or rounded rectangle (4 lines + 4 quarter arcs)
  if (lines.length !== 4 || (arcs.length !== 0 && arcs.length !== 4)) {
    return undefined;
  }

  const horizontals: LineSegment[] = [];
  const verticals: LineSegment[] = [];
  for (const l of lines) {
    const dx = Math.abs(l.end.x - l.start.x);
    const dy = Math.abs(l.end.y - l.start.y);
    if (dy <= SHAPE_DETECT_TOL && dx > SHAPE_DETECT_TOL) {
      horizontals.push(l);
    } else if (dx <= SHAPE_DETECT_TOL && dy > SHAPE_DETECT_TOL) {
      verticals.push(l);
    } else {
      return undefined;
    }
  }
  if (horizontals.length !== 2 || verticals.length !== 2) return undefined;

  const xs = verticals.map((v) => (v.start.x + v.end.x) / 2);
  const ys = horizontals.map((h) => (h.start.y + h.end.y) / 2);
  const minX = Math.min(xs[0]!, xs[1]!);
  const maxX = Math.max(xs[0]!, xs[1]!);
  const minY = Math.min(ys[0]!, ys[1]!);
  const maxY = Math.max(ys[0]!, ys[1]!);
  const lengthX = maxX - minX;
  const widthY = maxY - minY;
  if (lengthX < toolD + finish * 2 - SHAPE_DETECT_TOL || widthY < toolD + finish * 2 - SHAPE_DETECT_TOL) {
    return undefined;
  }

  let cornerRadius = 0;
  if (arcs.length === 4) {
    const radii: number[] = [];
    for (const a of arcs) {
      if (a.plane !== 'XY') return undefined;
      const rStart = Math.hypot(a.start.x - a.center.x, a.start.y - a.center.y);
      const rEnd = Math.hypot(a.end.x - a.center.x, a.end.y - a.center.y);
      if (Math.abs(rStart - rEnd) > SHAPE_DETECT_TOL || rStart <= SHAPE_DETECT_TOL) {
        return undefined;
      }
      radii.push(rStart);
    }
    cornerRadius = radii.reduce((acc, r) => acc + r, 0) / 4;
    if (radii.some((r) => Math.abs(r - cornerRadius) > SHAPE_DETECT_TOL)) return undefined;
    if (cornerRadius > Math.min(lengthX, widthY) / 2 + SHAPE_DETECT_TOL) return undefined;

    const expectedCenters = [
      { x: minX + cornerRadius, y: minY + cornerRadius },
      { x: maxX - cornerRadius, y: minY + cornerRadius },
      { x: maxX - cornerRadius, y: maxY - cornerRadius },
      { x: minX + cornerRadius, y: maxY - cornerRadius },
    ];
    const used = new Set<number>();
    for (const ec of expectedCenters) {
      const idx = arcs.findIndex(
        (a, i) => !used.has(i) && Math.hypot(a.center.x - ec.x, a.center.y - ec.y) <= SHAPE_DETECT_TOL,
      );
      if (idx < 0) return undefined;
      used.add(idx);
    }
  }

  // Verify line spans match the rectangle sides (inset by cornerRadius)
  for (const h of horizontals) {
    const x0 = Math.min(h.start.x, h.end.x);
    const x1 = Math.max(h.start.x, h.end.x);
    if (
      Math.abs(x0 - (minX + cornerRadius)) > SHAPE_DETECT_TOL ||
      Math.abs(x1 - (maxX - cornerRadius)) > SHAPE_DETECT_TOL
    ) {
      return undefined;
    }
  }
  for (const v of verticals) {
    const y0 = Math.min(v.start.y, v.end.y);
    const y1 = Math.max(v.start.y, v.end.y);
    if (
      Math.abs(y0 - (minY + cornerRadius)) > SHAPE_DETECT_TOL ||
      Math.abs(y1 - (maxY - cornerRadius)) > SHAPE_DETECT_TOL
    ) {
      return undefined;
    }
  }

  return pocketSpecToCycle({
    ...base,
    kind: 'rect_pocket',
    centerX: (minX + maxX) / 2,
    centerY: (minY + maxY) / 2,
    lengthX,
    widthY,
    cornerRadius,
  });
}

function reverseSegment(seg: IgmSegment): IgmSegment {
  if (seg.type === 'point') {
    return { ...seg, start: { ...seg.start }, end: { ...seg.end } };
  }
  if (seg.type === 'line') {
    return { ...seg, start: { ...seg.end }, end: { ...seg.start } };
  }
  if (seg.type === 'bezier') {
    return {
      ...seg,
      start: { ...seg.end },
      cp1: { ...seg.cp2 },
      cp2: { ...seg.cp1 },
      end: { ...seg.start },
    };
  }
  if (seg.type === 'spline') {
    const reversedCtrl = [...seg.controlPoints].reverse().map((cp) => ({ ...cp }));
    let reversedKnots: number[] | undefined;
    if (seg.knots && seg.knots.length > 0) {
      const kMin = seg.knots[0]!;
      const kMax = seg.knots[seg.knots.length - 1]!;
      reversedKnots = [...seg.knots].reverse().map((k) => kMin + kMax - k);
    }
    const reversedWeights = seg.weights ? [...seg.weights].reverse() : undefined;
    return {
      ...seg,
      start: { ...seg.end },
      end: { ...seg.start },
      controlPoints: reversedCtrl,
      ...(reversedKnots ? { knots: reversedKnots } : {}),
      ...(reversedWeights ? { weights: reversedWeights } : {}),
    };
  }
  return {
    ...seg,
    start: { ...seg.end },
    end: { ...seg.start },
    clockwise: !seg.clockwise,
  };
}

function isFullCircleArc(seg: IgmSegment): seg is ArcSegment {
  if (seg.type !== 'arc' || seg.plane !== 'XY') return false;
  return Math.hypot(seg.start.x - seg.end.x, seg.start.y - seg.end.y) <= 1e-3;
}

function segmentsProperlyIntersect2D(a: Pt2, b: Pt2, c: Pt2, d: Pt2): boolean {
  const cross = (p: Pt2, q: Pt2, r: Pt2) =>
    (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  const d1 = cross(a, b, c);
  const d2 = cross(a, b, d);
  const d3 = cross(c, d, a);
  const d4 = cross(c, d, b);
  return ((d1 > 1e-6 && d2 < -1e-6) || (d1 < -1e-6 && d2 > 1e-6)) &&
    ((d3 > 1e-6 && d4 < -1e-6) || (d3 < -1e-6 && d4 > 1e-6));
}

function hasPolygonSelfIntersection(pts: readonly Pt2[]): boolean {
  const n = pts.length;
  if (n < 4) return false;
  for (let i = 0; i < n; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % n]!;
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue; // adjacent wrap-around edge
      const c = pts[j]!;
      const d = pts[(j + 1) % n]!;
      if (segmentsProperlyIntersect2D(a, b, c, d)) {
        return true;
      }
    }
  }
  return false;
}

function computePointsBBox(pts: readonly Pt2[]): {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
} {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  return { minX, maxX, minY, maxY };
}

function sampleClosedChainPolygon(segments: readonly IgmSegment[], arcTolMm = 0.05): Pt2[] {
  const pts: Pt2[] = [];
  for (const seg of segments) {
    const sPts = sampleSegmentPoints(seg, arcTolMm);
    for (let k = 0; k < sPts.length - 1; k++) {
      pts.push(sPts[k]!);
    }
  }
  return pts;
}

function signedPolygonArea(pts: readonly Pt2[]): number {
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % pts.length]!;
    area += a.x * b.y - b.x * a.y;
  }
  return area * 0.5;
}

/**
 * Orients closed loops in a segment list (preserving exact lines & arcs) so each closed loop
 * winds CCW (`wantCCW = true`) or CW (`wantCCW = false`). Open chains are preserved as-is.
 */
function orientContourSegments(segments: readonly IgmSegment[], wantCCW: boolean): IgmSegment[] {
  const out: IgmSegment[] = [];
  const used = new Array<boolean>(segments.length).fill(false);
  const tol = 0.05;
  const dist2 = (a: { x: number; y: number }, b: { x: number; y: number }) =>
    Math.hypot(a.x - b.x, a.y - b.y);

  for (let i = 0; i < segments.length; i++) {
    if (used[i]) continue;
    used[i] = true;
    const first = segments[i]!;

    if (isFullCircleArc(first)) {
      out.push({ ...first, clockwise: !wantCCW });
      continue;
    }

    const chain: IgmSegment[] = [first];
    let grew = true;
    while (grew) {
      grew = false;
      const head = chain[0]!.start;
      const tail = chain[chain.length - 1]!.end;
      if (chain.length >= 2 && dist2(head, tail) <= tol) break;

      for (let j = 0; j < segments.length; j++) {
        if (used[j]) continue;
        const cand = segments[j]!;
        if (isFullCircleArc(cand)) continue;
        if (dist2(tail, cand.start) <= tol) {
          used[j] = true;
          chain.push(cand);
          grew = true;
          break;
        }
        if (dist2(tail, cand.end) <= tol) {
          used[j] = true;
          chain.push(reverseSegment(cand));
          grew = true;
          break;
        }
      }
    }

    const closed =
      chain.length >= 2 && dist2(chain[0]!.start, chain[chain.length - 1]!.end) <= tol;
    if (closed) {
      const sampled: Pt2[] = [];
      for (const s of chain) {
        const pts = sampleSegmentPoints(s, 0.25);
        for (let k = 0; k < pts.length - 1; k++) sampled.push(pts[k]!);
      }
      const isCCW = signedPolygonArea(sampled) > 0;
      if (isCCW !== wantCCW) {
        for (let k = chain.length - 1; k >= 0; k--) {
          out.push(reverseSegment(chain[k]!));
        }
      } else {
        out.push(...chain);
      }
    } else {
      out.push(...chain);
    }
  }
  return out;
}

function reverseSingleSegment(seg: IgmSegment): IgmSegment {
  if (seg.type === 'line') {
    return { ...seg, start: { ...seg.end }, end: { ...seg.start } };
  }
  if (seg.type === 'arc') {
    return {
      ...seg,
      start: { ...seg.end },
      end: { ...seg.start },
      clockwise: !seg.clockwise,
    };
  }
  if (seg.type === 'bezier') {
    return {
      ...seg,
      start: { ...seg.end },
      cp1: { ...seg.cp2 },
      cp2: { ...seg.cp1 },
      end: { ...seg.start },
    };
  }
  if (seg.type === 'point') {
    return { ...seg, start: { ...seg.start }, end: { ...seg.end } };
  }
  return {
    ...seg,
    start: { ...seg.end },
    end: { ...seg.start },
    controlPoints: [...seg.controlPoints].reverse().map((p) => ({ ...p })),
  };
}

function reverseContourSegments(segments: readonly IgmSegment[]): IgmSegment[] {
  return [...segments].reverse().map(reverseSingleSegment);
}

function applyContourLayerOp(
  layer: IgmLayer,
  contour: CamOperationContourParams,
  jobDefaults?: CamJobDefaults,
  initialPos?: { x: number; y: number; z: number },
): {
  layer: IgmLayer;
  warnings: string[];
  executable: boolean;
  previews: ContourLeadPreview[];
} {
  const warnings: string[] = [];
  const feedOverride = contour.feed && contour.feed > 0 ? contour.feed : undefined;
  const toolOverride = contour.toolNumber;
  const cutSide: ContourCutSide = contour.cutSide ?? 'on';
  const compMode: ContourCompMode = contour.compMode ?? 'cam';
  const clockwise = Boolean(contour.clockwise);
  const reverse = Boolean(contour.reverse);

  const stampSegment = (s: IgmSegment, comp?: RadiusCompMode): IgmSegment => ({
    ...s,
    ...(feedOverride !== undefined ? { feedRate: feedOverride } : {}),
    ...(toolOverride !== undefined ? { toolNumber: toolOverride } : {}),
    ...(comp !== undefined ? { comp } : {}),
  });

  const layerDepthMeta: Partial<Pick<CompiledCamLayer, 'cutZ' | 'passCount' | 'arcFormat'>> = {
    ...(contour.cutZ !== undefined ? { cutZ: contour.cutZ } : {}),
    ...(contour.passCount !== undefined && contour.passCount >= 1
      ? { passCount: Math.floor(contour.passCount) }
      : {}),
    ...(contour.arcFormat && contour.arcFormat !== 'auto' ? { arcFormat: contour.arcFormat } : {}),
  };

  const finalize = (
    preparedSegs: IgmSegment[],
    activeComp: RadiusCompMode,
    sideSign: 1 | -1,
  ): {
    layer: IgmLayer;
    warnings: string[];
    executable: boolean;
    previews: ContourLeadPreview[];
  } => {
    if (shouldCompileContour3D(contour)) {
      const res3d = buildContour3DToolpath(preparedSegs, {
        contour,
        layerId: layer.id,
        activeComp,
        sideSign,
        ...(initialPos ? { initialPos } : {}),
        jobDefaults,
      });
      for (const w of res3d.warnings) warnings.push(w);
      return {
        layer: {
          ...layer,
          ...(contour.arcFormat && contour.arcFormat !== 'auto'
            ? { arcFormat: contour.arcFormat }
            : {}),
          segments: res3d.segments,
        },
        warnings,
        executable: true,
        previews: res3d.previews,
      };
    }

    return {
      layer: {
        ...layer,
        ...layerDepthMeta,
        segments: preparedSegs.map((s) => stampSegment(s, activeComp)),
      },
      warnings,
      executable: false,
      previews: [],
    };
  };

  if (cutSide === 'on') {
    const ordered = reverse ? reverseContourSegments(layer.segments) : layer.segments;
    return finalize(ordered, 'none', 1);
  }

  // Open or closed path with explicit Left (G41/RL) or Right (G42/RR) compensation
  if (cutSide === 'left' || cutSide === 'right') {
    const ordered = reverse ? reverseContourSegments(layer.segments) : layer.segments;
    const sideSign: 1 | -1 = cutSide === 'left' ? 1 : -1;
    if (compMode === 'controller') {
      return finalize(ordered, cutSide, sideSign);
    }

    const toolD = contour.toolDiameter ?? 0;
    if (!Number.isFinite(toolD) || toolD <= 0) {
      warnings.push(
        `[${layer.name || layer.id}] Tool diameter > 0 mm is required for CAM contour offset.`,
      );
      return finalize(ordered, 'none', sideSign);
    }

    // Offset each independent connected contour chain separately so disconnected shapes
    // on the same layer are never bridged with stray cut lines or corner arcs!
    const chains = chainContourSegments(ordered);
    const compensatedSegs: IgmSegment[] = [];
    for (const ch of chains) {
      const stampedForComp = ch.segments.map((s) => stampSegment(s, cutSide));
      const tempLayers: IgmLayer[] = [{ ...layer, segments: stampedForComp }];
      const tempDoc: IgmDocument = {
        version: 1,
        units: 'mm',
        executable: false,
        layers: tempLayers,
        bounds: computeBounds(tempLayers),
      };
      const compRes = applyRadiusCompensation(tempDoc, {
        defaultToolDiameterMm: toolD,
        includeProgrammedContourLayer: false,
        includeLeadInOut: false,
      });
      for (const w of compRes.warnings) warnings.push(w);
      const outChain = (compRes.document.layers[0]?.segments ?? stampedForComp).map((s) =>
        stampSegment({ ...s, kind: 'geometry' }, 'none'),
      );
      compensatedSegs.push(...outChain);
    }
    return finalize(compensatedSegs, 'none', sideSign);
  }

  // Climb (clockwise=false): inside->CCW, outside->CW; both place tool to LEFT of motion (G41/RL/TC1).
  // Conventional (clockwise=true): inside->CW, outside->CCW; both place tool to RIGHT of motion (G42/RR/TC2).
  const wantCCW = (cutSide === 'inside') !== clockwise;
  const sideSign: 1 | -1 = clockwise ? -1 : 1;

  if (compMode === 'controller') {
    const comp: RadiusCompMode = clockwise ? 'right' : 'left';
    const oriented = orientContourSegments(layer.segments, wantCCW);
    return finalize(oriented, comp, sideSign);
  }

  // compMode === 'cam': offset closed contours by +/- toolDiameter / 2
  const toolD = contour.toolDiameter ?? 0;
  if (!Number.isFinite(toolD) || toolD <= 0) {
    warnings.push(`[${layer.name || layer.id}] Tool diameter > 0 mm is required for CAM contour offset.`);
    return finalize(layer.segments, 'none', sideSign);
  }

  // Optional roughing + full-depth finish pass when finishAllowance > 0
  const finishAllowance = contour.finishAllowance ?? 0;
  if (Number.isFinite(finishAllowance) && finishAllowance > 1e-4) {
    const { finishAllowance: _drop, ...baseContour } = contour;
    const roughRes = applyContourLayerOp(
      layer,
      { ...baseContour, toolDiameter: toolD + 2 * finishAllowance },
      jobDefaults,
      initialPos,
    );
    const roughLast = roughRes.layer.segments[roughRes.layer.segments.length - 1];
    const finishInitialPos = roughLast
      ? {
          x: roughLast.end.x,
          y: roughLast.end.y,
          z: roughRes.executable ? roughLast.end.z : (jobDefaults?.clearanceZ ?? 5),
        }
      : initialPos;
    const finishRes = applyContourLayerOp(
      layer,
      { ...baseContour, toolDiameter: toolD, passCount: 1 },
      jobDefaults,
      finishInitialPos,
    );
    return {
      layer: {
        ...roughRes.layer,
        segments: [...roughRes.layer.segments, ...finishRes.layer.segments],
      },
      warnings: [...roughRes.warnings, ...finishRes.warnings],
      executable: roughRes.executable || finishRes.executable,
      previews: [...roughRes.previews, ...finishRes.previews],
    };
  }

  const delta = cutSide === 'outside' ? toolD / 2 : -toolD / 2;
  const outSegs: IgmSegment[] = [];
  const nonCircleSegs: IgmSegment[] = [];

  for (const seg of layer.segments) {
    if (isFullCircleArc(seg)) {
      const r = Math.hypot(seg.start.x - seg.center.x, seg.start.y - seg.center.y);
      const newR = r + delta;
      if (newR <= 0.01) {
        warnings.push(
          `[${layer.name || layer.id}] Tool Ø${toolD.toFixed(2)} mm does not fit inside Ø${(r * 2).toFixed(2)} mm circle.`,
        );
        continue;
      }
      const startX = seg.center.x + newR;
      const startY = seg.center.y;
      outSegs.push(
        stampSegment(
          {
            ...seg,
            start: { x: startX, y: startY, z: seg.start.z },
            end: { x: startX, y: startY, z: seg.end.z },
            clockwise: !wantCCW,
          },
          'none',
        ),
      );
    } else {
      nonCircleSegs.push(seg);
    }
  }

  if (nonCircleSegs.length > 0) {
    const oriented = orientContourSegments(nonCircleSegs, wantCCW);
    const chains = chainContourSegments(oriented);
    const openCount = chains.filter((ch) => !ch.closed).length;
    if (openCount > 0) {
      warnings.push(
        `[${layer.name || layer.id}] ${openCount} open contour(s) cannot be offset in CAM; kept on center.`,
      );
    }

    const compForExact: RadiusCompMode = clockwise ? 'right' : 'left';

    for (const ch of chains) {
      if (!ch.closed) continue;

      const sampledInput = sampleClosedChainPolygon(ch.segments, 0.025);
      if (sampledInput.length < 3) continue;

      const cPath = toClipperPath(sampledInput);
      const normPath = Clipper.areaD(cPath) < 0 ? [...cPath].reverse() : cPath;
      const inflated = inflateRegion([normPath], delta);
      if (inflated.length === 0) {
        warnings.push(
          `[${layer.name || layer.id}] Tool Ø${toolD.toFixed(2)} mm is too large for inside contour offset.`,
        );
        continue;
      }

      // Prefer exact Line + Arc offset via applyRadiusCompensation whenever the offset
      // remains a single, non-self-intersecting closed loop matching Clipper2 topology.
      // Automatically falls back to Clipper2 on split loops, pinched notches, or tight inner arcs.
      let usedExactArcs = false;
      if (inflated.length === 1) {
        const stampedForComp = ch.segments.map((s) => stampSegment(s, compForExact));
        const tempLayers: IgmLayer[] = [{ ...layer, segments: stampedForComp }];
        const tempDoc: IgmDocument = {
          version: 1,
          units: 'mm',
          executable: false,
          layers: tempLayers,
          bounds: computeBounds(tempLayers),
        };
        const compRes = applyRadiusCompensation(tempDoc, {
          defaultToolDiameterMm: toolD,
          includeProgrammedContourLayer: false,
          includeLeadInOut: false,
        });
        const exactSegs = compRes.document.layers[0]?.segments ?? [];
        const isClosedExact =
          exactSegs.length >= 2 &&
          Math.hypot(
            exactSegs[0]!.start.x - exactSegs[exactSegs.length - 1]!.end.x,
            exactSegs[0]!.start.y - exactSegs[exactSegs.length - 1]!.end.y,
          ) <= 0.05;

        if (compRes.warnings.length === 0 && isClosedExact) {
          const exactPts = sampleClosedChainPolygon(exactSegs, 0.05);
          const exactArea = signedPolygonArea(exactPts);
          const clipperPts = fromClipperPath(inflated[0]!);
          const clipperArea = Math.abs(Clipper.areaD(inflated[0]!));
          const areaTol = Math.max(0.5, clipperArea * 0.02);

          if (
            exactPts.length >= 3 &&
            Math.abs(exactArea) > 1e-3 &&
            (exactArea > 0) === wantCCW &&
            Math.abs(Math.abs(exactArea) - clipperArea) <= areaTol &&
            !hasPolygonSelfIntersection(exactPts)
          ) {
            const eb = computePointsBBox(exactPts);
            const cb = computePointsBBox(clipperPts);
            const bboxMatch =
              Math.abs(eb.minX - cb.minX) <= 0.25 &&
              Math.abs(eb.maxX - cb.maxX) <= 0.25 &&
              Math.abs(eb.minY - cb.minY) <= 0.25 &&
              Math.abs(eb.maxY - cb.maxY) <= 0.25;
            if (bboxMatch) {
              for (const s of exactSegs) {
                outSegs.push(stampSegment({ ...s, kind: 'geometry' }, 'none'));
              }
              usedExactArcs = true;
            }
          }
        }
      }

      if (!usedExactArcs) {
        for (const p of inflated) {
          const isCCW = Clipper.areaD(p) > 0;
          const pts = fromClipperPath(isCCW === wantCCW ? p : [...p].reverse());
          if (pts.length < 3) continue;
          for (let i = 0; i < pts.length; i++) {
            const a = pts[i]!;
            const b = pts[(i + 1) % pts.length]!;
            outSegs.push(
              stampSegment(
                {
                  type: 'line',
                  kind: 'geometry',
                  start: { x: a.x, y: a.y, z: 0 },
                  end: { x: b.x, y: b.y, z: 0 },
                  layer: layer.id,
                },
                'none',
              ),
            );
          }
        }
      }
    }
  }

  return finalize(outSegs, 'none', sideSign);
}

export interface DrillHoleCenter {
  x: number;
  y: number;
  diameter: number;
}

export interface GenerateDrillResult {
  segments: IgmSegment[];
  holes: DrillHoleCenter[];
  warnings: string[];
}

/**
 * Extracts drill hole centers from CAD target segments (full circles and closed multi-arc circles),
 * optionally filtering by `minHoleDiameter` / `maxHoleDiameter`.
 */
export function extractDrillCenters(
  segments: readonly IgmSegment[],
  filter?: { minHoleDiameter?: number; maxHoleDiameter?: number },
): DrillHoleCenter[] {
  const raw: DrillHoleCenter[] = [];
  const nonCircleSegs: IgmSegment[] = [];

  for (const seg of segments) {
    if (seg.type === 'point') {
      raw.push({
        x: seg.start.x,
        y: seg.start.y,
        diameter: seg.diameter ?? 0,
      });
    } else if (isFullCircleArc(seg)) {
      const r = Math.hypot(seg.start.x - seg.center.x, seg.start.y - seg.center.y);
      if (r > 1e-4) {
        raw.push({ x: seg.center.x, y: seg.center.y, diameter: r * 2 });
      }
    } else {
      nonCircleSegs.push(seg);
    }
  }

  // Also detect closed multi-arc circles (e.g. two 180-degree arcs exported from DXF/SVG)
  if (nonCircleSegs.length > 0) {
    const chains = chainContourSegments(nonCircleSegs);
    for (const ch of chains) {
      if (!ch.closed || ch.segments.length === 0) continue;
      if (ch.segments.every((s) => s.type === 'arc')) {
        const first = ch.segments[0] as ArcSegment;
        const r = Math.hypot(first.start.x - first.center.x, first.start.y - first.center.y);
        const sameCenter = ch.segments.every(
          (s) =>
            s.type === 'arc' &&
            Math.hypot(s.center.x - first.center.x, s.center.y - first.center.y) <= 0.05 &&
            Math.abs(Math.hypot(s.start.x - s.center.x, s.start.y - s.center.y) - r) <= 0.05,
        );
        if (sameCenter && r > 1e-4) {
          raw.push({ x: first.center.x, y: first.center.y, diameter: r * 2 });
        }
      }
    }
  }

  // Deduplicate centers within 0.05 mm and apply optional diameter filter
  // (pure CAD points with diameter === 0 always pass the diameter filter so they can be drilled directly).
  const unique: DrillHoleCenter[] = [];
  for (const h of raw) {
    if (h.diameter > 0) {
      if (
        filter?.minHoleDiameter !== undefined &&
        Number.isFinite(filter.minHoleDiameter) &&
        h.diameter < filter.minHoleDiameter - 0.01
      ) {
        continue;
      }
      if (
        filter?.maxHoleDiameter !== undefined &&
        Number.isFinite(filter.maxHoleDiameter) &&
        h.diameter > filter.maxHoleDiameter + 0.01
      ) {
        continue;
      }
    }
    if (!unique.some((u) => Math.hypot(u.x - h.x, u.y - h.y) <= 0.05)) {
      unique.push(h);
    }
  }

  return unique;
}

/**
 * Generates an executable 3D drilling toolpath (simple plunge or chip-breaking peck cycle)
 * for all detected hole centers in `targetSegments`.
 */
export function generateDrillToolpath(
  targetSegments: readonly IgmSegment[],
  params: CamOperationDrillParams,
  layerId: string,
  jobDefaults?: CamJobDefaults,
  initialPos?: { x: number; y: number; z: number },
): GenerateDrillResult {
  const warnings: string[] = [];
  const holes = extractDrillCenters(targetSegments, {
    minHoleDiameter: params.minHoleDiameter,
    maxHoleDiameter: params.maxHoleDiameter,
  });

  if (holes.length === 0) {
    warnings.push('No circular holes matched the Drill operation target/diameter filter.');
    return { segments: [], holes: [], warnings };
  }

  const surfaceZ = params.surfaceZ ?? 0;
  const totalDepth = Math.max(0.05, Math.abs(params.depth));
  const targetZ = surfaceZ - totalDepth;
  const rawClearance = params.clearanceZ ?? jobDefaults?.clearanceZ ?? Math.max(surfaceZ + 5, 5);
  const defaultRetract =
    rawClearance > surfaceZ + 0.5 ? Math.min(rawClearance, surfaceZ + 2) : surfaceZ + 2;
  const retractZ = params.retractZ ?? defaultRetract;
  const clearanceZ =
    params.clearanceZ !== undefined ? params.clearanceZ : Math.max(rawClearance, retractZ);
  const cycle = params.cycle ?? 'peck';
  const peckDepth = Math.max(0.1, params.peckDepth ?? 2);
  const plungeFeed =
    params.plungeFeed && params.plungeFeed > 0
      ? params.plungeFeed
      : (jobDefaults?.plungeFeedRate ?? 120);
  const toolNumber = params.toolNumber;

  const out: IgmSegment[] = [];
  let curPos = initialPos ? { ...initialPos } : { x: holes[0]!.x, y: holes[0]!.y, z: clearanceZ };
  let hasStarted = Boolean(initialPos);

  for (const hole of holes) {
    if (!hasStarted) {
      out.push(
        makeLine(
          { x: hole.x, y: hole.y, z: clearanceZ },
          { x: hole.x, y: hole.y, z: clearanceZ },
          'rapid',
          layerId,
          undefined,
          toolNumber,
        ),
      );
      curPos = { x: hole.x, y: hole.y, z: clearanceZ };
      if (Math.abs(curPos.z - retractZ) > EPS) {
        out.push(
          makeLine(
            curPos,
            { x: hole.x, y: hole.y, z: retractZ },
            'rapid',
            layerId,
            undefined,
            toolNumber,
          ),
        );
        curPos = { x: hole.x, y: hole.y, z: retractZ };
      }
      hasStarted = true;
    } else {
      const travelZ = Math.max(curPos.z, clearanceZ);
      if (curPos.z < travelZ - EPS) {
        out.push(
          makeLine(
            curPos,
            { x: curPos.x, y: curPos.y, z: travelZ },
            'rapid',
            layerId,
            undefined,
            toolNumber,
          ),
        );
        curPos = { x: curPos.x, y: curPos.y, z: travelZ };
      }
      if (Math.hypot(hole.x - curPos.x, hole.y - curPos.y) > EPS) {
        out.push(
          makeLine(
            curPos,
            { x: hole.x, y: hole.y, z: travelZ },
            'rapid',
            layerId,
            undefined,
            toolNumber,
          ),
        );
        curPos = { x: hole.x, y: hole.y, z: travelZ };
      }
      if (Math.abs(curPos.z - retractZ) > EPS) {
        out.push(
          makeLine(
            curPos,
            { x: hole.x, y: hole.y, z: retractZ },
            'rapid',
            layerId,
            undefined,
            toolNumber,
          ),
        );
        curPos = { x: hole.x, y: hole.y, z: retractZ };
      }
    }

    if (cycle === 'peck' && peckDepth < totalDepth - EPS) {
      const peckCount = Math.max(1, Math.ceil(totalDepth / peckDepth - 1e-9));
      for (let i = 1; i <= peckCount; i++) {
        const z = surfaceZ - Math.min(totalDepth, i * peckDepth);
        out.push(
          makeLine(curPos, { x: hole.x, y: hole.y, z }, 'cut', layerId, plungeFeed, toolNumber),
        );
        curPos = { x: hole.x, y: hole.y, z };
        out.push(
          makeLine(curPos, { x: hole.x, y: hole.y, z: retractZ }, 'rapid', layerId, undefined, toolNumber),
        );
        curPos = { x: hole.x, y: hole.y, z: retractZ };
      }
    } else {
      out.push(
        makeLine(curPos, { x: hole.x, y: hole.y, z: targetZ }, 'cut', layerId, plungeFeed, toolNumber),
      );
      curPos = { x: hole.x, y: hole.y, z: targetZ };
      out.push(
        makeLine(curPos, { x: hole.x, y: hole.y, z: retractZ }, 'rapid', layerId, undefined, toolNumber),
      );
      curPos = { x: hole.x, y: hole.y, z: retractZ };
    }
    if (Math.abs(curPos.z - clearanceZ) > EPS) {
      out.push(
        makeLine(curPos, { x: hole.x, y: hole.y, z: clearanceZ }, 'rapid', layerId, undefined, toolNumber),
      );
      curPos = { x: hole.x, y: hole.y, z: clearanceZ };
    }
  }

  return { segments: out, holes, warnings };
}

export interface CamJobDefaults {
  clearanceZ?: number;
  cutZ?: number;
  passCount?: number;
  feedRate?: number;
  plungeFeedRate?: number;
  spindleSpeed?: number;
}

export interface CompileCamOperationsResult {
  document: IgmDocument;
  warnings: string[];
  warningsByOpId: Record<string, string[]>;
  previewsByOpId: Record<string, ContourLeadPreview[]>;
}

/**
 * Compiles an ordered list of `CamOperation`s against a CAD `IgmDocument`,
 * emitting one evaluated `IgmLayer` per enabled operation in exact execution order.
 *
 * The resulting `IgmDocument` is directly consumable by all postprocessors
 * (RS274, Heidenhain, ProtoTRAK, Laser), 3D Toolpath Preview, and Cut Sim.
 */
export function compileCamOperations(
  doc: IgmDocument,
  operations: readonly CamOperation[],
  jobDefaults?: CamJobDefaults,
  toolTable?: readonly IgmTool[],
): CompileCamOperationsResult {
  const warnings: string[] = [];
  const warningsByOpId: Record<string, string[]> = {};
  const previewsByOpId: Record<string, ContourLeadPreview[]> = {};
  let anyExecutable = false;
  const outLayers: IgmLayer[] = [];
  let hasPrevOp = false;
  let lastPos: { x: number; y: number; z: number } = {
    x: 0,
    y: 0,
    z: jobDefaults?.clearanceZ ?? 5,
  };

  const trackLastPos = (segs: readonly IgmSegment[], overrideZ?: number) => {
    const last = segs[segs.length - 1];
    if (last) {
      lastPos = {
        x: last.end.x,
        y: last.end.y,
        z: overrideZ !== undefined ? overrideZ : last.end.z,
      };
      hasPrevOp = true;
    }
  };

  const pushWarning = (opId: string, opName: string, msg: string) => {
    const formatted = `[${opName}] ${msg}`;
    warnings.push(formatted);
    (warningsByOpId[opId] ??= []).push(msg);
  };

  // --- Per-operation tool resolution (Alternativ B) ---
  // 1. Validate explicit T<n> assignments & warn on conflicting diameters for the same T<n>.
  // 2. Auto-assign distinct free T<n> numbers for `Default tool` ops whenever controller comp
  //    is used or multiple distinct diameters exist across enabled operations, deduplicating
  //    identical diameters onto the same T<n>.
  const tableByNum = new Map<number, IgmTool>();
  for (const t of doc.tools ?? []) tableByNum.set(t.number, t);
  for (const t of toolTable ?? []) tableByNum.set(t.number, t);

  const resolvedToolsMap = new Map<number, IgmTool>();
  const usedToolNums = new Set<number>();
  const explicitSeen = new Map<number, { diameter: number; opName: string }>();
  const distinctDiaKeys = new Set<string>();

  for (const op of operations) {
    if (!op.enabled || op.kind === 'move') continue;
    const rawNum =
      op.kind === 'pocket'
        ? op.pocket?.toolNumber
        : op.kind === 'drill'
          ? op.drill?.toolNumber
          : op.contour?.toolNumber;
    const rawDia =
      op.kind === 'pocket'
        ? op.pocket?.toolDiameter
        : op.kind === 'drill'
          ? op.drill?.toolDiameter
          : op.contour?.toolDiameter;
    const explicitNum =
      rawNum !== undefined && Number.isFinite(rawNum) && rawNum > 0
        ? Math.floor(rawNum)
        : undefined;
    const opDia =
      rawDia !== undefined && Number.isFinite(rawDia) && rawDia > 0 ? rawDia : undefined;
    const tableTool = explicitNum !== undefined ? tableByNum.get(explicitNum) : undefined;
    const effectiveDia = opDia ?? (tableTool && tableTool.diameter > 0 ? tableTool.diameter : undefined);

    if (effectiveDia !== undefined) {
      distinctDiaKeys.add(effectiveDia.toFixed(3));
    }

    if (explicitNum !== undefined) {
      usedToolNums.add(explicitNum);
      if (effectiveDia !== undefined) {
        const prev = explicitSeen.get(explicitNum);
        if (prev && Math.abs(prev.diameter - effectiveDia) > 0.01) {
          pushWarning(
            op.id,
            op.name || op.id,
            `Tool T${explicitNum} has conflicting diameters (${prev.diameter} mm on "${prev.opName}" vs ${effectiveDia} mm) — select a distinct tool number for each diameter.`,
          );
        } else if (!prev) {
          explicitSeen.set(explicitNum, { diameter: effectiveDia, opName: op.name || op.id });
          resolvedToolsMap.set(
            explicitNum,
            tableTool
              ? { ...tableTool, number: explicitNum, diameter: effectiveDia }
              : {
                  number: explicitNum,
                  type: 'flat',
                  diameter: effectiveDia,
                  length: 0,
                  name: `T${explicitNum}`,
                },
          );
        }
      } else if (tableTool) {
        resolvedToolsMap.set(explicitNum, { ...tableTool });
      }
    }
  }

  const hasMultipleDiameters = distinctDiaKeys.size >= 2;
  const autoToolByDiaKey = new Map<string, number>();
  const resolvedToolNumByOpId = new Map<string, number>();

  const allocateFreeToolNum = (): number => {
    let n = 1;
    while (usedToolNums.has(n)) n++;
    usedToolNums.add(n);
    return n;
  };

  for (const op of operations) {
    if (!op.enabled || op.kind === 'move') continue;
    const rawNum =
      op.kind === 'pocket'
        ? op.pocket?.toolNumber
        : op.kind === 'drill'
          ? op.drill?.toolNumber
          : op.contour?.toolNumber;
    const explicitNum =
      rawNum !== undefined && Number.isFinite(rawNum) && rawNum > 0
        ? Math.floor(rawNum)
        : undefined;
    if (explicitNum !== undefined) continue;

    const rawDia =
      op.kind === 'pocket'
        ? op.pocket?.toolDiameter
        : op.kind === 'drill'
          ? op.drill?.toolDiameter
          : op.contour?.toolDiameter;
    const opDia =
      rawDia !== undefined && Number.isFinite(rawDia) && rawDia > 0 ? rawDia : undefined;
    const isControllerComp =
      op.kind === 'contour' &&
      (op.contour?.cutSide ?? 'on') !== 'on' &&
      (op.contour?.compMode ?? 'cam') === 'controller';

    if (opDia !== undefined && (isControllerComp || hasMultipleDiameters)) {
      const key = opDia.toFixed(3);
      let assigned = autoToolByDiaKey.get(key);
      if (assigned === undefined) {
        assigned = allocateFreeToolNum();
        autoToolByDiaKey.set(key, assigned);
        resolvedToolsMap.set(assigned, {
          number: assigned,
          type: 'flat',
          diameter: opDia,
          length: 0,
          name: `T${assigned}`,
        });
      }
      resolvedToolNumByOpId.set(op.id, assigned);
    }
  }

  for (const op of operations) {
    if (!op.enabled) continue;
    const opName = op.name || op.id;
    const opLayerMeta: Partial<Pick<CompiledCamLayer, 'spindleSpeed' | 'coolant'>> = {
      ...(op.spindleSpeed !== undefined && Number.isFinite(op.spindleSpeed) && op.spindleSpeed > 0
        ? { spindleSpeed: op.spindleSpeed }
        : {}),
      ...(op.coolant !== undefined ? { coolant: op.coolant } : {}),
    };

    // Explicit Move / Safe Transfer operation (does not require CAD target geometry)
    if (op.kind === 'move') {
      const waypoints = op.move?.waypoints ?? [];
      if (waypoints.length === 0) {
        pushWarning(op.id, opName, 'Move operation has no waypoints.');
        continue;
      }
      const moveSegs: IgmSegment[] = [];
      let cur = { ...lastPos };
      for (const wp of waypoints) {
        const next = {
          x: wp.x !== undefined && Number.isFinite(wp.x) ? wp.x : cur.x,
          y: wp.y !== undefined && Number.isFinite(wp.y) ? wp.y : cur.y,
          z: wp.z !== undefined && Number.isFinite(wp.z) ? wp.z : cur.z,
        };
        const feedRate = !wp.rapid
          ? wp.feed && wp.feed > 0
            ? wp.feed
            : jobDefaults?.feedRate
          : undefined;
        moveSegs.push({
          type: 'line',
          kind: wp.rapid ? 'rapid' : 'cut',
          start: { ...cur },
          end: { ...next },
          comp: 'none',
          layer: op.id,
          ...(feedRate !== undefined ? { feedRate } : {}),
        });
        cur = next;
      }
      if (moveSegs.length > 0) {
        anyExecutable = true;
        trackLastPos(moveSegs);
        outLayers.push({
          id: op.id,
          name: opName,
          visible: true,
          segments: moveSegs,
        });
      }
      continue;
    }

    const targetSegments = resolveOperationSegments(doc, op.target);

    if (targetSegments.length === 0) {
      pushWarning(op.id, opName, 'Target has no visible geometry.');
      continue;
    }

    const autoToolNum = resolvedToolNumByOpId.get(op.id);

    if (op.kind === 'pocket' && op.pocket) {
      const pocketOpts: ContourPocketOptions = {
        ...op.pocket,
        ...(autoToolNum !== undefined && !op.pocket.toolNumber ? { toolNumber: autoToolNum } : {}),
        ...(op.pocket.clearanceZ === undefined && jobDefaults?.clearanceZ !== undefined
          ? { clearanceZ: jobDefaults.clearanceZ }
          : {}),
        ...(hasPrevOp ? { initialPos: { ...lastPos } } : {}),
      };
      const res = generateContourPocket(targetSegments, pocketOpts, op.id);
      for (const w of res.warnings) {
        pushWarning(op.id, opName, w);
      }
      if (res.segments.length > 0) {
        anyExecutable = true;
        trackLastPos(res.segments);
        const detectedCycle =
          res.islandCount === 0 && res.loopCount === 1
            ? detectSemanticPocketCycle(targetSegments, pocketOpts)
            : undefined;
        outLayers.push({
          id: op.id,
          name: opName,
          visible: true,
          ...opLayerMeta,
          ...(op.pocket.clearanceZ !== undefined ? { clearanceZ: op.pocket.clearanceZ } : {}),
          ...(detectedCycle ? { semanticCycle: detectedCycle } : {}),
          segments: res.segments,
        });
      }
      continue;
    }

    if (op.kind === 'drill') {
      const drillParams: CamOperationDrillParams = {
        depth: 6,
        cycle: 'peck',
        peckDepth: 2,
        ...op.drill,
        ...(autoToolNum !== undefined && !op.drill?.toolNumber ? { toolNumber: autoToolNum } : {}),
      };
      const res = generateDrillToolpath(
        targetSegments,
        drillParams,
        op.id,
        jobDefaults,
        hasPrevOp ? { ...lastPos } : undefined,
      );
      for (const w of res.warnings) {
        pushWarning(op.id, opName, w);
      }
      if (res.segments.length > 0) {
        anyExecutable = true;
        trackLastPos(res.segments);
        const surfZ = drillParams.surfaceZ ?? 0;
        const depthAbs = Math.max(0.05, Math.abs(drillParams.depth));
        const rawClrZ =
          drillParams.clearanceZ ?? jobDefaults?.clearanceZ ?? Math.max(surfZ + 5, 5);
        const defRetZ = rawClrZ > surfZ + 0.5 ? Math.min(rawClrZ, surfZ + 2) : surfZ + 2;
        const retZ = drillParams.retractZ ?? defRetZ;
        const feed =
          drillParams.plungeFeed && drillParams.plungeFeed > 0
            ? drillParams.plungeFeed
            : (jobDefaults?.plungeFeedRate ?? 120);
        const cycleMode = drillParams.cycle ?? 'peck';
        const peckStep = Math.max(0.1, Math.abs(drillParams.peckDepth ?? 2));
        const dwellSec = Math.max(0, drillParams.dwellSec ?? 0);
        const drillSemanticCycle: IgmCycleSpec =
          cycleMode === 'peck' && peckStep < depthAbs - EPS
            ? {
                kind: 'peck_drill',
                surfaceZ: { type: 'number', value: surfZ },
                depth: { type: 'number', value: -depthAbs },
                retractZ: { type: 'number', value: retZ },
                peckDepth: { type: 'number', value: peckStep },
                feed: { type: 'number', value: feed },
                retractMode: 'initial',
              }
            : {
                kind: 'drill',
                surfaceZ: { type: 'number', value: surfZ },
                depth: { type: 'number', value: -depthAbs },
                retractZ: { type: 'number', value: retZ },
                feed: { type: 'number', value: feed },
                ...(dwellSec > 0
                  ? { dwellSec: { type: 'number', value: dwellSec } }
                  : {}),
                retractMode: 'initial',
              };
        outLayers.push({
          id: op.id,
          name: opName,
          visible: true,
          ...opLayerMeta,
          ...(drillParams.clearanceZ !== undefined ? { clearanceZ: drillParams.clearanceZ } : {}),
          ...(res.holes.length > 0
            ? {
                semanticCycle: drillSemanticCycle,
                semanticCyclePositions: res.holes.map((h) => ({ x: h.x, y: h.y })),
              }
            : {}),
          segments: res.segments,
        });
      }
      continue;
    }

    // Contour
    const baseLayer: IgmLayer = {
      id: op.id,
      name: opName,
      visible: true,
      ...opLayerMeta,
      segments: targetSegments.map((s) => ({ ...s, layer: op.id })),
    };

    if (op.contour) {
      const effectiveContour: CamOperationContourParams =
        autoToolNum !== undefined && !op.contour.toolNumber
          ? { ...op.contour, toolNumber: autoToolNum }
          : op.contour;
      const res = applyContourLayerOp(
        baseLayer,
        effectiveContour,
        jobDefaults,
        hasPrevOp ? { ...lastPos } : undefined,
      );
      for (const w of res.warnings) {
        pushWarning(op.id, opName, w);
      }
      if (res.executable) anyExecutable = true;
      if (res.previews.length > 0) {
        previewsByOpId[op.id] = res.previews;
      }
      trackLastPos(
        res.layer.segments,
        res.executable ? undefined : (jobDefaults?.clearanceZ ?? 5),
      );
      outLayers.push(res.layer);
      continue;
    }

    trackLastPos(baseLayer.segments, jobDefaults?.clearanceZ ?? 5);
    outLayers.push(baseLayer);
  }

  const finalToolsMap = new Map<number, IgmTool>();
  for (const t of doc.tools ?? []) finalToolsMap.set(t.number, t);
  for (const [num, tool] of resolvedToolsMap) finalToolsMap.set(num, tool);
  const compiledTools = Array.from(finalToolsMap.values()).sort((a, b) => a.number - b.number);

  const nextDoc: IgmDocument = {
    ...doc,
    executable: doc.executable || anyExecutable,
    layers: outLayers,
    bounds: computeBounds(outLayers),
    ...(compiledTools.length > 0 ? { tools: compiledTools } : {}),
  };

  return {
    document: ensureSegmentIds(nextDoc),
    warnings,
    warningsByOpId,
    previewsByOpId,
  };
}

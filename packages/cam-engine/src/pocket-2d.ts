import {
  Clipper,
  EndType,
  FillRule,
  JoinType,
  type PathD,
  type PathsD,
} from 'clipper2-ts';
import {
  getArcGeometry,
  sampleBezier,
  sampleSpline,
  type IgmSegment,
  type LineSegment,
} from '@kmxcnc/igm';
import type { Pt2 } from './contour-lead';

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

export function toClipperPath(pts: readonly Pt2[]): PathD {
  return pts.map((p) => ({ x: p.x, y: p.y }));
}

export function fromClipperPath(path: PathD): Pt2[] {
  return path.map((p) => ({ x: p.x, y: p.y }));
}

export function sampleSegmentPoints(seg: IgmSegment, arcTolMm: number): Pt2[] {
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

export function inflateRegion(region: PathsD, deltaMm: number): PathsD {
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

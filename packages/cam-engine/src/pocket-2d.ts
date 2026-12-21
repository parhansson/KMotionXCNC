import {
  getArcGeometry,
  sampleBezier,
  sampleSpline,
  type IgmSegment,
  type LineSegment,
} from '@kmxcnc/igm';
import {
  Shape,
  Vector2,
  ensurePolylineWinding,
  polylineToSegments,
  samplePolylineToPoints,
  segmentsToPolyline,
  type Polyline,
} from './cavalier-utils';
import { chainContourSegments, type Pt2 } from './contour-lead';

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

const EPS = 1e-6;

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

/**
 * Generates horizontal zig-zag scanline spans clipped strictly inside `shape` (respecting all islands).
 */
function buildZigZagSpans(shape: Shape, stepOverMm: number): Array<[Pt2, Pt2]> {
  const allPlines = [
    ...shape.ccwPlines.map((p) => p.polyline),
    ...shape.cwPlines.map((p) => p.polyline),
  ];
  const polys = allPlines
    .map((pl) => samplePolylineToPoints(pl, 0.05))
    .filter((p) => p.length >= 3);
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

  const nonRapid = inputSegments.filter((s) => s.kind !== 'rapid');
  const chains = chainContourSegments(nonRapid, options.closeToleranceMm ?? 0.05);
  const openCount = chains.filter((ch) => !ch.closed).length;
  const closedChains = chains.filter((ch) => ch.closed);

  if (openCount > 0) {
    warnings.push(
      `Skipped ${openCount} open contour(s) — 2.5D pocketing requires closed loops.`,
    );
  }

  const rawPlines: Polyline[] = [];
  for (const ch of closedChains) {
    const pl = segmentsToPolyline(ch.segments, true, options.arcToleranceMm ?? 0.025);
    if (pl.vertexCount >= 2 && Math.abs(pl.area()) > 1e-4) {
      rawPlines.push(ensurePolylineWinding(pl, true));
    }
  }

  if (rawPlines.length === 0) {
    warnings.push('No closed contours found for 2.5D pocketing.');
    return { segments: [], warnings, loopCount: 0, islandCount: 0 };
  }

  // Classify outer contours vs islands via even-odd nesting depth:
  // even nesting depth (0, 2, ...) => CCW outer pocket, odd nesting depth (1, 3, ...) => CW island!
  const sortedByArea = [...rawPlines].sort((a, b) => Math.abs(b.area()) - Math.abs(a.area()));
  const normalizedPlines: Polyline[] = [];
  let loopCount = 0;
  let islandCount = 0;
  for (let i = 0; i < sortedByArea.length; i++) {
    const pl = sortedByArea[i]!;
    const probe = pl.at(0);
    let depth = 0;
    for (let j = 0; j < i; j++) {
      if (sortedByArea[j]!.windingNumber(new Vector2(probe.x, probe.y)) !== 0) {
        depth++;
      }
    }
    const isOuter = depth % 2 === 0;
    if (isOuter) {
      loopCount++;
      normalizedPlines.push(ensurePolylineWinding(pl, true));
    } else {
      islandCount++;
      normalizedPlines.push(ensurePolylineWinding(pl, false));
    }
  }

  const baseShape = Shape.fromPlines(normalizedPlines);

  const shapeLoopCount = (sh: Shape) => sh.ccwPlines.length + sh.cwPlines.length;
  const collectOrientedLoops = (sh: Shape): Polyline[] => {
    const result: Polyline[] = [];
    for (const p of sh.ccwPlines) {
      if (p.polyline.vertexCount >= 2 && Math.abs(p.polyline.area()) > 1e-4) {
        // Outer rings: CCW for climb (!clockwise), CW for conventional (clockwise)
        result.push(ensurePolylineWinding(p.polyline, !clockwise));
      }
    }
    for (const p of sh.cwPlines) {
      if (p.polyline.vertexCount >= 2 && Math.abs(p.polyline.area()) > 1e-4) {
        // Island rings naturally have opposite winding to keep climb/conventional consistent!
        result.push(ensurePolylineWinding(p.polyline, clockwise));
      }
    }
    return result;
  };

  // Compute tool-center boundary for finish wall and roughing area (positive offset = inward on CCW / outward on CW islands)
  const finishShape = baseShape.parallelOffset(toolR);
  if (shapeLoopCount(finishShape) === 0) {
    warnings.push(
      `Tool diameter (${toolD.toFixed(2)} mm) is too large to fit inside the selected pocket contour.`,
    );
    return { segments: [], warnings, loopCount, islandCount };
  }

  const roughShape =
    finishAllowance > 1e-4 ? baseShape.parallelOffset(toolR + finishAllowance) : finishShape;

  // Build 2D clearing paths (either concentric offset rings or zig-zag spans + wall pass)
  const closedRingLoops: Polyline[] = [];
  let zigZagSpans: Array<[Pt2, Pt2]> = [];

  if (strategy === 'offset') {
    const levels: Shape[] = [];
    let current = roughShape;
    let guard = 0;
    while (shapeLoopCount(current) > 0 && guard < 200) {
      levels.push(current);
      current = current.parallelOffset(stepOverMm);
      guard++;
    }
    // Cut inside-out (deepest inner rings first, expanding toward wall)
    levels.reverse();
    for (const lvl of levels) {
      closedRingLoops.push(...collectOrientedLoops(lvl));
    }
  } else {
    zigZagSpans = buildZigZagSpans(roughShape, stepOverMm);
    // Add perimeter cleanup pass around roughShape if no separate finish pass
    if (finishAllowance <= 1e-4) {
      closedRingLoops.push(...collectOrientedLoops(roughShape));
    }
  }

  // Optional wall finishing pass
  const finishLoops: Polyline[] =
    finishAllowance > 1e-4 ? collectOrientedLoops(finishShape) : [];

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

  const emitFlatPolylineAtZ = (pl: Polyline, z: number) => {
    const segs = polylineToSegments(pl, {
      z,
      kind: 'cut',
      layer: layerId,
      feedRate: feed,
      toolNumber,
    });
    for (const s of segs) {
      out.push(s);
      curPos = { x: s.end.x, y: s.end.y, z };
    }
  };

  const emitClosedLoopAtZ = (pl: Polyline, z: number, prevZ: number) => {
    const p0 = { x: pl.at(0).x, y: pl.at(0).y };
    rapidToXY(p0.x, p0.y);

    if (entry === 'helix') {
      const helixStartZ = Math.min(retractZ, prevZ + 0.5);
      if (Math.abs(curPos.z - helixStartZ) > EPS) {
        out.push(makeLine(curPos, { x: p0.x, y: p0.y, z: helixStartZ }, 'rapid', layerId, undefined, toolNumber));
        curPos = { x: p0.x, y: p0.y, z: helixStartZ };
      }
      // 360-degree helical ramp preserving exact helical arcs (G2/G3 Z / Heidenhain helical C/CP),
      // followed by an exact arc-preserving flat cleanup pass at target Z.
      const flatSegs = polylineToSegments(pl, {
        z,
        kind: 'cut',
        layer: layerId,
        feedRate: plungeFeed,
        toolNumber,
      });
      const segLen = (s: IgmSegment): number => {
        if (s.type === 'arc') {
          const g = getArcGeometry(s);
          return g.radius * Math.abs(g.sweep);
        }
        return Math.hypot(s.end.x - s.start.x, s.end.y - s.start.y);
      };
      const perim = flatSegs.reduce((acc, s) => acc + segLen(s), 0);
      if (perim > EPS && flatSegs.length >= 1) {
        let accum = 0;
        for (const s of flatSegs) {
          const z0 = curPos.z;
          accum += segLen(s);
          const z1 = helixStartZ + (z - helixStartZ) * (accum / perim);
          if (s.type === 'arc') {
            out.push({
              ...s,
              start: { x: s.start.x, y: s.start.y, z: z0 },
              end: { x: s.end.x, y: s.end.y, z: z1 },
              center: { x: s.center.x, y: s.center.y, z: z0 },
            });
          } else {
            out.push(makeLine(curPos, { x: s.end.x, y: s.end.y, z: z1 }, 'cut', layerId, plungeFeed, toolNumber));
          }
          curPos = { x: s.end.x, y: s.end.y, z: z1 };
        }
      } else {
        out.push(makeLine(curPos, { x: p0.x, y: p0.y, z }, 'cut', layerId, plungeFeed, toolNumber));
        curPos = { x: p0.x, y: p0.y, z };
      }
      // Exact arc-preserving flat full-depth cleanup loop at target Z
      emitFlatPolylineAtZ(pl, z);
    } else if (entry === 'ramp') {
      const rampStartZ = Math.min(retractZ, prevZ + 0.5);
      if (Math.abs(curPos.z - rampStartZ) > EPS) {
        out.push(makeLine(curPos, { x: p0.x, y: p0.y, z: rampStartZ }, 'rapid', layerId, undefined, toolNumber));
        curPos = { x: p0.x, y: p0.y, z: rampStartZ };
      }
      const segs = polylineToSegments(pl, {
        z,
        kind: 'cut',
        layer: layerId,
        feedRate: feed,
        toolNumber,
      });
      if (segs.length >= 1) {
        const firstSeg = segs[0]!;
        // Linear ramp along first segment down to target Z, then emit exact arc-preserving loop
        out.push(
          makeLine(
            curPos,
            { x: firstSeg.end.x, y: firstSeg.end.y, z },
            'cut',
            layerId,
            plungeFeed,
            toolNumber,
          ),
        );
        curPos = { x: firstSeg.end.x, y: firstSeg.end.y, z };
        for (let idx = 1; idx < segs.length; idx++) {
          const s = segs[idx]!;
          out.push(s);
          curPos = { x: s.end.x, y: s.end.y, z };
        }
        // Re-cut first segment flat at full Z to remove the ramp wedge
        out.push(firstSeg);
        curPos = { x: firstSeg.end.x, y: firstSeg.end.y, z };
      } else {
        out.push(makeLine(curPos, { x: p0.x, y: p0.y, z }, 'cut', layerId, plungeFeed, toolNumber));
        curPos = { x: p0.x, y: p0.y, z };
      }
    } else {
      // Plunge directly to Z, then emit exact arc-preserving loop
      out.push(makeLine(curPos, { x: p0.x, y: p0.y, z }, 'cut', layerId, plungeFeed, toolNumber));
      curPos = { x: p0.x, y: p0.y, z };
      emitFlatPolylineAtZ(pl, z);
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

import {
  PlineVertex,
  Polyline,
  Shape,
  Vector2,
  plineClosed,
  plineOpen,
  segArcRadiusAndCenter,
} from 'cavalier-contours-js';
import {
  getArcGeometry,
  sampleBezier,
  sampleSpline,
  type ArcSegment,
  type IgmSegment,
  type LineSegment,
  type MoveKind,
  type RadiusCompMode,
} from '@kmxcnc/igm';
import type { Pt2 } from './contour-lead';

export interface BulgeVertex2D {
  x: number;
  y: number;
  bulge?: number;
}

/** Computes exact Cavalier bulge `tan(sweep / 4)` for an XY arc segment. */
export function bulgeFromArc(
  start: Pt2,
  end: Pt2,
  center: Pt2,
  clockwise: boolean,
): number {
  const a0 = Math.atan2(start.y - center.y, start.x - center.x);
  const a1 = Math.atan2(end.y - center.y, end.x - center.x);
  let sweep = a1 - a0;
  if (clockwise) {
    while (sweep >= -1e-9) sweep -= 2 * Math.PI;
  } else {
    while (sweep <= 1e-9) sweep += 2 * Math.PI;
  }
  return Math.tan(sweep / 4);
}

/** Converts a chained sequence of `IgmSegment`s into an exact arc-preserving Cavalier `Polyline`. */
export function segmentsToPolyline(
  segments: readonly IgmSegment[],
  isClosed: boolean,
  curveTolMm = 0.025,
): Polyline {
  const pl = new Polyline({ isClosed });
  const pushVert = (x: number, y: number, bulge: number) => {
    if (pl.vertexCount > 0) {
      const prev = pl.at(pl.vertexCount - 1);
      if (Math.hypot(x - prev.x, y - prev.y) < 1e-6) {
        // Update bulge on existing vertex if it coincides with start of next segment
        pl.setVertex(pl.vertexCount - 1, new PlineVertex(prev.x, prev.y, bulge));
        return;
      }
    }
    pl.add(x, y, bulge);
  };

  for (const seg of segments) {
    if (seg.type === 'line') {
      if (Math.hypot(seg.end.x - seg.start.x, seg.end.y - seg.start.y) < 1e-6) continue;
      pushVert(seg.start.x, seg.start.y, 0);
    } else if (seg.type === 'arc') {
      const g = getArcGeometry(seg);
      if (g.radius < 1e-5) continue;
      // Split > 270° / full-circle arcs into two halves so bulge stays well-conditioned (|bulge| <= 1)
      if (Math.abs(g.sweep) > Math.PI * 1.5) {
        const midAngle = g.startAngle + g.sweep * 0.5;
        const midX = g.cu + Math.cos(midAngle) * g.radius;
        const midY = g.cv + Math.sin(midAngle) * g.radius;
        const halfBulge = Math.tan(g.sweep / 8);
        pushVert(seg.start.x, seg.start.y, halfBulge);
        pushVert(midX, midY, halfBulge);
      } else {
        const b = Math.tan(g.sweep / 4);
        pushVert(seg.start.x, seg.start.y, b);
      }
    } else if (seg.type === 'bezier') {
      const pts = sampleBezier(seg, curveTolMm);
      for (let i = 0; i < pts.length - 1; i++) {
        pushVert(pts[i]!.x, pts[i]!.y, 0);
      }
    } else if (seg.type === 'spline') {
      const pts = sampleSpline(seg, curveTolMm);
      for (let i = 0; i < pts.length - 1; i++) {
        pushVert(pts[i]!.x, pts[i]!.y, 0);
      }
    }
  }

  if (!isClosed && segments.length > 0) {
    const lastEnd = segments[segments.length - 1]!.end;
    pushVert(lastEnd.x, lastEnd.y, 0);
  } else if (isClosed && pl.vertexCount > 1) {
    // Remove redundant closing vertex if it coincides with vertex 0
    const first = pl.at(0);
    const last = pl.at(pl.vertexCount - 1);
    if (Math.hypot(first.x - last.x, first.y - last.y) < 1e-6) {
      pl.removeLast();
    }
  }

  return pl;
}

export interface PolylineToSegmentsOptions {
  z?: number;
  kind: MoveKind;
  layer: string;
  feedRate?: number;
  toolNumber?: number;
  radiusComp?: RadiusCompMode;
}

/** Converts a Cavalier `Polyline` into exact `LineSegment` and `ArcSegment` IGM segments. */
export function polylineToSegments(
  pl: Polyline,
  opts: PolylineToSegmentsOptions,
): IgmSegment[] {
  const n = pl.vertexCount;
  if (n < 2) return [];
  const z = opts.z ?? 0;
  const segCount = pl.isClosed ? n : n - 1;
  const out: IgmSegment[] = [];

  for (let i = 0; i < segCount; i++) {
    const v1: PlineVertex = pl.at(i);
    const v2: PlineVertex = pl.at((i + 1) % n);
    const dist = Math.hypot(v2.x - v1.x, v2.y - v1.y);
    if (dist < 1e-5) continue;

    if (Math.abs(v1.bulge) > 1e-6) {
      const [radius, center] = segArcRadiusAndCenter(v1, v2);
      if (Number.isFinite(radius) && radius > 1e-4 && radius < 1e6) {
        const arcSeg: ArcSegment = {
          type: 'arc',
          kind: opts.kind,
          start: { x: v1.x, y: v1.y, z },
          end: { x: v2.x, y: v2.y, z },
          center: { x: center.x, y: center.y, z },
          clockwise: v1.bulge < 0,
          plane: 'XY',
          layer: opts.layer,
          ...(opts.feedRate !== undefined ? { feedRate: opts.feedRate } : {}),
          ...(opts.toolNumber !== undefined ? { toolNumber: opts.toolNumber } : {}),
          ...(opts.radiusComp !== undefined ? { radiusComp: opts.radiusComp } : {}),
        };
        out.push(arcSeg);
        continue;
      }
    }

    const lineSeg: LineSegment = {
      type: 'line',
      kind: opts.kind,
      start: { x: v1.x, y: v1.y, z },
      end: { x: v2.x, y: v2.y, z },
      layer: opts.layer,
      ...(opts.feedRate !== undefined ? { feedRate: opts.feedRate } : {}),
      ...(opts.toolNumber !== undefined ? { toolNumber: opts.toolNumber } : {}),
      ...(opts.radiusComp !== undefined ? { radiusComp: opts.radiusComp } : {}),
    };
    out.push(lineSeg);
  }

  return out;
}

/** Extracts compact `{ x, y, bulge? }` vertices from a Cavalier `Polyline` (e.g. for `region2d`). */
export function polylineToBulgeVerts(pl: Polyline): BulgeVertex2D[] {
  const out: BulgeVertex2D[] = [];
  for (let i = 0; i < pl.vertexCount; i++) {
    const v = pl.at(i);
    if (Math.abs(v.bulge) > 1e-7) {
      out.push({ x: v.x, y: v.y, bulge: v.bulge });
    } else {
      out.push({ x: v.x, y: v.y });
    }
  }
  return out;
}

/** Samples a Cavalier `Polyline` (including arcs) into a 2D point array for scanlines / bbox. */
export function samplePolylineToPoints(pl: Polyline, arcTolMm = 0.05): Pt2[] {
  const n = pl.vertexCount;
  if (n === 0) return [];
  const segCount = pl.isClosed ? n : n - 1;
  const pts: Pt2[] = [];

  for (let i = 0; i < segCount; i++) {
    const v1 = pl.at(i);
    const v2 = pl.at((i + 1) % n);
    if (i === 0) pts.push({ x: v1.x, y: v1.y });
    if (Math.abs(v1.bulge) > 1e-6) {
      const [radius, center] = segArcRadiusAndCenter(v1, v2);
      if (Number.isFinite(radius) && radius > 1e-4) {
        const a0 = Math.atan2(v1.y - center.y, v1.x - center.x);
        const sweep = 4 * Math.atan(v1.bulge);
        const maxAng = 2 * Math.acos(Math.max(-1, Math.min(1, 1 - Math.min(arcTolMm, radius * 0.5) / radius)));
        const steps = Math.max(2, Math.min(96, Math.ceil(Math.abs(sweep) / Math.max(0.05, maxAng))));
        for (let k = 1; k <= steps; k++) {
          const ang = a0 + (sweep * k) / steps;
          pts.push({
            x: center.x + Math.cos(ang) * radius,
            y: center.y + Math.sin(ang) * radius,
          });
        }
        continue;
      }
    }
    pts.push({ x: v2.x, y: v2.y });
  }

  if (pl.isClosed && pts.length > 1) {
    const first = pts[0]!;
    const last = pts[pts.length - 1]!;
    if (Math.hypot(first.x - last.x, first.y - last.y) < 1e-6) {
      pts.pop();
    }
  }
  return pts;
}

/** Ensures a closed `Polyline` has the desired winding (`wantCcw = true` => positive area). */
export function ensurePolylineWinding(pl: Polyline, wantCcw: boolean): Polyline {
  const isCcw = pl.area() >= 0;
  if (isCcw === wantCcw) return pl;
  const copy = pl.clone();
  copy.invertDirectionMut();
  return copy;
}

/** Creates an exact 2-arc CCW (or CW) circle `Polyline`. */
export function makeCirclePolyline(cx: number, cy: number, r: number, ccw = true): Polyline {
  const b = ccw ? 1 : -1;
  return plineClosed([
    [cx - r, cy, b],
    [cx + r, cy, b],
  ]);
}

/** Creates an exact 4-vertex CCW stadium `Polyline` (2 lines + 2 semicircles) for a linear tool move. */
export function makeStadiumPolyline(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  r: number,
): Polyline {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len = Math.hypot(dx, dy);
  if (len < 1e-5) return makeCirclePolyline(x0, y0, r, true);
  const nx = (dy / len) * r;
  const ny = (-dx / len) * r;
  return plineClosed([
    [x0 + nx, y0 + ny, 0],
    [x1 + nx, y1 + ny, 1],
    [x1 - nx, y1 - ny, 0],
    [x0 - nx, y0 - ny, 1],
  ]);
}

/** Creates an exact CCW swept annular slot `Polyline` (4 exact arcs!) for a planar XY arc cut. */
export function makeArcSlotPolylines(
  p0: Pt2,
  p1: Pt2,
  center: Pt2,
  clockwise: boolean,
  r: number,
): { outer: Polyline; hole?: Polyline } {
  const arcR = Math.hypot(p0.x - center.x, p0.y - center.y);
  if (arcR < 1e-4) {
    return { outer: makeCirclePolyline(p0.x, p0.y, r, true) };
  }

  const isFull = Math.hypot(p1.x - p0.x, p1.y - p0.y) < 1e-3;
  if (isFull) {
    const outer = makeCirclePolyline(center.x, center.y, arcR + r, true);
    if (arcR > r + 1e-3) {
      return { outer, hole: makeCirclePolyline(center.x, center.y, arcR - r, false) };
    }
    return { outer };
  }

  const aStart = Math.atan2(p0.y - center.y, p0.x - center.x);
  const aEnd = Math.atan2(p1.y - center.y, p1.x - center.x);
  let sAngle = clockwise ? aEnd : aStart;
  let eAngle = clockwise ? aStart : aEnd;
  while (eAngle <= sAngle + 1e-6) eAngle += 2 * Math.PI;
  const sweep = eAngle - sAngle;

  if (arcR > r + 0.02 && sweep < 2 * Math.PI - 0.02) {
    const rOut = arcR + r;
    const rIn = arcR - r;
    const outerBulge = Math.tan(sweep / 4);
    const innerBulge = -Math.tan(sweep / 4);
    // Split > 180° sweeps into two arcs so |bulge| <= 1
    if (sweep > Math.PI * 1.1) {
      const mAngle = sAngle + sweep * 0.5;
      const halfOutB = Math.tan(sweep / 8);
      const halfInB = -Math.tan(sweep / 8);
      const pl = plineClosed([
        [center.x + Math.cos(sAngle) * rOut, center.y + Math.sin(sAngle) * rOut, halfOutB],
        [center.x + Math.cos(mAngle) * rOut, center.y + Math.sin(mAngle) * rOut, halfOutB],
        [center.x + Math.cos(eAngle) * rOut, center.y + Math.sin(eAngle) * rOut, 1],
        [center.x + Math.cos(eAngle) * rIn, center.y + Math.sin(eAngle) * rIn, halfInB],
        [center.x + Math.cos(mAngle) * rIn, center.y + Math.sin(mAngle) * rIn, halfInB],
        [center.x + Math.cos(sAngle) * rIn, center.y + Math.sin(sAngle) * rIn, 1],
      ]);
      return { outer: pl };
    }
    const pl = plineClosed([
      [center.x + Math.cos(sAngle) * rOut, center.y + Math.sin(sAngle) * rOut, outerBulge],
      [center.x + Math.cos(eAngle) * rOut, center.y + Math.sin(eAngle) * rOut, 1],
      [center.x + Math.cos(eAngle) * rIn, center.y + Math.sin(eAngle) * rIn, innerBulge],
      [center.x + Math.cos(sAngle) * rIn, center.y + Math.sin(sAngle) * rIn, 1],
    ]);
    return { outer: pl };
  }

  // Tiny inner radius or near-full arc: use Cavalier open-polyline parallelOffset!
  const openArc = plineOpen([
    [p0.x, p0.y, bulgeFromArc(p0, p1, center, clockwise)],
    [p1.x, p1.y, 0],
  ]);
  const off = openArc.parallelOffset(r);
  if (off.length > 0 && off[0]!.isClosed) {
    return { outer: ensurePolylineWinding(off[0]!, true) };
  }
  return { outer: makeCirclePolyline(center.x, center.y, arcR + r, true) };
}

export interface CavalierRegion2D {
  /** CCW outer boundary polylines. */
  outers: Polyline[];
  /** CW inner hole/island polylines. */
  holes: Polyline[];
}

function extentsOverlap(a: Polyline, b: Polyline, pad = 1e-4): boolean {
  const ea = a.extents();
  const eb = b.extents();
  if (!ea || !eb) return false;
  return !(
    ea.maxX < eb.minX - pad ||
    eb.maxX < ea.minX - pad ||
    ea.maxY < eb.minY - pad ||
    eb.maxY < ea.minY - pad
  );
}

/**
 * Unions an array of CCW closed `Polyline`s (preserving both exact circular arcs and any
 * enclosed island holes) using a balanced binary merge tree with AABB culling.
 */
export function unionCavalierPolylines(
  plines: readonly Polyline[],
  initialHoles: readonly Polyline[] = [],
): CavalierRegion2D {
  if (plines.length === 0) return { outers: [], holes: [] };

  let groups: CavalierRegion2D[] = plines.map((p) => ({
    outers: [ensurePolylineWinding(p, true)],
    holes: [],
  }));
  if (initialHoles.length > 0 && groups.length > 0) {
    groups[0]!.holes.push(...initialHoles.map((h) => ensurePolylineWinding(h, false)));
  }

  const mergeTwo = (a: CavalierRegion2D, b: CavalierRegion2D): CavalierRegion2D => {
    let posList = [...a.outers];
    const negList: Polyline[] = [...a.holes, ...b.holes];

    for (const bp of b.outers) {
      let cur = bp;
      let remaining = posList;
      let mergedAny = true;
      while (mergedAny) {
        mergedAny = false;
        const stillDisjoint: Polyline[] = [];
        for (const ap of remaining) {
          if (!extentsOverlap(ap, cur)) {
            stillDisjoint.push(ap);
            continue;
          }
          const res = ap.boolean(cur, 'or');
          if (res.posPlines.length === 1) {
            cur = ensurePolylineWinding(res.posPlines[0]!.pline, true);
            for (const nh of res.negPlines) {
              negList.push(ensurePolylineWinding(nh.pline, false));
            }
            mergedAny = true;
          } else if (res.posPlines.length === 2) {
            stillDisjoint.push(ap);
          } else if (res.posPlines.length > 2) {
            cur = ensurePolylineWinding(res.posPlines[0]!.pline, true);
            for (let k = 1; k < res.posPlines.length; k++) {
              stillDisjoint.push(ensurePolylineWinding(res.posPlines[k]!.pline, true));
            }
            for (const nh of res.negPlines) {
              negList.push(ensurePolylineWinding(nh.pline, false));
            }
            mergedAny = true;
          }
        }
        remaining = stillDisjoint;
      }
      posList = [...remaining, cur];
    }

    // Subtract all merged outer solids from any candidate holes so filled-in islands disappear
    const survivingHoles: Polyline[] = [];
    for (const h of negList) {
      let hCcwList: Polyline[] = [ensurePolylineWinding(h, true)];
      for (const bp of b.outers) {
        const nextH: Polyline[] = [];
        for (const hc of hCcwList) {
          if (!extentsOverlap(hc, bp)) {
            nextH.push(hc);
            continue;
          }
          const diff = hc.boolean(bp, 'not');
          for (const p of diff.posPlines) {
            if (Math.abs(p.pline.area()) > 0.05) {
              nextH.push(ensurePolylineWinding(p.pline, true));
            }
          }
        }
        hCcwList = nextH;
        if (hCcwList.length === 0) break;
      }
      for (const aP of a.outers) {
        // Also ensure holes from b that are covered by a.outers are cleared
        if (a.holes.includes(h)) continue;
        const nextH: Polyline[] = [];
        for (const hc of hCcwList) {
          if (!extentsOverlap(hc, aP)) {
            nextH.push(hc);
            continue;
          }
          const diff = hc.boolean(aP, 'not');
          for (const p of diff.posPlines) {
            if (Math.abs(p.pline.area()) > 0.05) {
              nextH.push(ensurePolylineWinding(p.pline, true));
            }
          }
        }
        hCcwList = nextH;
        if (hCcwList.length === 0) break;
      }
      for (const hc of hCcwList) {
        survivingHoles.push(ensurePolylineWinding(hc, false));
      }
    }

    return { outers: posList, holes: survivingHoles };
  };

  while (groups.length > 1) {
    const next: CavalierRegion2D[] = [];
    for (let i = 0; i < groups.length; i += 2) {
      if (i + 1 < groups.length) {
        next.push(mergeTwo(groups[i]!, groups[i + 1]!));
      } else {
        next.push(groups[i]!);
      }
    }
    groups = next;
  }

  return groups[0]!;
}

/**
 * Tests whether `candidate` (CCW polylines) has any area outside `mask` (CCW polylines)
 * exceeding `minAreaMm2` (with optional outward mask dilation to ignore tiny chordal slivers).
 */
export function hasAreaOutsideMask(
  candidate: readonly Polyline[],
  mask: readonly Polyline[],
  minAreaMm2 = 0.1,
  maskDilateMm = 0.05,
): boolean {
  if (candidate.length === 0) return false;
  if (mask.length === 0) {
    return candidate.reduce((acc, p) => acc + Math.abs(p.area()), 0) >= minAreaMm2;
  }

  const dilatedMask: Polyline[] = [];
  for (const m of mask) {
    if (maskDilateMm > 1e-5) {
      const off = m.parallelOffset(-maskDilateMm); // negative = outward for CCW
      if (off.length > 0) {
        for (const o of off) dilatedMask.push(ensurePolylineWinding(o, true));
      } else {
        dilatedMask.push(m);
      }
    } else {
      dilatedMask.push(m);
    }
  }

  let totalRemainingArea = 0;
  for (const cand of candidate) {
    let pieces: Polyline[] = [ensurePolylineWinding(cand, true)];
    for (const m of dilatedMask) {
      const nextPieces: Polyline[] = [];
      for (const pc of pieces) {
        if (!extentsOverlap(pc, m)) {
          nextPieces.push(pc);
          continue;
        }
        const diff = pc.boolean(m, 'not');
        for (const pos of diff.posPlines) {
          if (Math.abs(pos.pline.area()) > 1e-3) {
            nextPieces.push(ensurePolylineWinding(pos.pline, true));
          }
        }
      }
      pieces = nextPieces;
      if (pieces.length === 0) break;
    }
    for (const pc of pieces) {
      totalRemainingArea += Math.abs(pc.area());
      if (totalRemainingArea >= minAreaMm2) return true;
    }
  }
  return totalRemainingArea >= minAreaMm2;
}

export { Polyline, Shape, Vector2, plineClosed, plineOpen };

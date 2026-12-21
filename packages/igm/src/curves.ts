import type {
  ArcSegment,
  BezierSegment,
  IgmDocument,
  IgmLayer,
  IgmSegment,
  LineSegment,
  SplineSegment,
  Vec3,
  Vec8,
} from './types';
import { cloneVec8 } from './types';

export interface FlattenCurvesOptions {
  /** Maximum chord deviation in mm when flattening curves to line segments (default: 0.02 mm). */
  toleranceMm?: number;
  /** Maximum recursive subdivision depth for Bezier curves (default: 10). */
  maxBezierDepth?: number;
  /** Maximum output segments per spline (default: 512). */
  maxSplineSegments?: number;
}

export function evaluateBezierPoint(
  p0: Vec3,
  p1: Vec3,
  p2: Vec3,
  p3: Vec3,
  t: number,
): Vec3 {
  const mt = 1 - t;
  const mt2 = mt * mt;
  const mt3 = mt2 * mt;
  const t2 = t * t;
  const t3 = t2 * t;
  return {
    x: mt3 * p0.x + 3 * mt2 * t * p1.x + 3 * mt * t2 * p2.x + t3 * p3.x,
    y: mt3 * p0.y + 3 * mt2 * t * p1.y + 3 * mt * t2 * p2.y + t3 * p3.y,
    z: mt3 * p0.z + 3 * mt2 * t * p1.z + 3 * mt * t2 * p2.z + t3 * p3.z,
  };
}

function pointToSegmentDistSq(p: Vec3, a: Vec3, b: Vec3): number {
  const vx = b.x - a.x;
  const vy = b.y - a.y;
  const vz = b.z - a.z;
  const wx = p.x - a.x;
  const wy = p.y - a.y;
  const wz = p.z - a.z;
  const lenSq = vx * vx + vy * vy + vz * vz;
  if (lenSq <= 1e-12) {
    return wx * wx + wy * wy + wz * wz;
  }
  const t = Math.max(0, Math.min(1, (wx * vx + wy * vy + wz * vz) / lenSq));
  const dx = wx - t * vx;
  const dy = wy - t * vy;
  const dz = wz - t * vz;
  return dx * dx + dy * dy + dz * dz;
}

function subdivideBezier(
  p0: Vec3,
  p1: Vec3,
  p2: Vec3,
  p3: Vec3,
  tolSq: number,
  depth: number,
  maxDepth: number,
  out: Vec3[],
): void {
  const d1 = pointToSegmentDistSq(p1, p0, p3);
  const d2 = pointToSegmentDistSq(p2, p0, p3);
  if ((d1 <= tolSq && d2 <= tolSq) || depth >= maxDepth) {
    out.push(p3);
    return;
  }

  // De Casteljau split at t = 0.5
  const m01: Vec3 = { x: (p0.x + p1.x) * 0.5, y: (p0.y + p1.y) * 0.5, z: (p0.z + p1.z) * 0.5 };
  const m12: Vec3 = { x: (p1.x + p2.x) * 0.5, y: (p1.y + p2.y) * 0.5, z: (p1.z + p2.z) * 0.5 };
  const m23: Vec3 = { x: (p2.x + p3.x) * 0.5, y: (p2.y + p3.y) * 0.5, z: (p2.z + p3.z) * 0.5 };
  const m012: Vec3 = { x: (m01.x + m12.x) * 0.5, y: (m01.y + m12.y) * 0.5, z: (m01.z + m12.z) * 0.5 };
  const m123: Vec3 = { x: (m12.x + m23.x) * 0.5, y: (m12.y + m23.y) * 0.5, z: (m12.z + m23.z) * 0.5 };
  const mid: Vec3 = { x: (m012.x + m123.x) * 0.5, y: (m012.y + m123.y) * 0.5, z: (m012.z + m123.z) * 0.5 };

  subdivideBezier(p0, m01, m012, mid, tolSq, depth + 1, maxDepth, out);
  subdivideBezier(mid, m123, m23, p3, tolSq, depth + 1, maxDepth, out);
}

/**
 * Adaptively samples a cubic Bezier segment into a polyline whose chord error
 * does not exceed `toleranceMm`.
 */
export function sampleBezier(
  seg: BezierSegment,
  toleranceMm = 0.02,
  maxDepth = 10,
): Vec3[] {
  const tol = Math.max(1e-4, toleranceMm);
  const p0: Vec3 = { x: seg.start.x, y: seg.start.y, z: seg.start.z };
  const p3: Vec3 = { x: seg.end.x, y: seg.end.y, z: seg.end.z };
  const out: Vec3[] = [p0];
  subdivideBezier(p0, seg.cp1, seg.cp2, p3, tol * tol, 0, maxDepth, out);
  return out;
}

/**
 * Builds a clamped uniform knot vector for `numCtrl` control points and `degree`.
 */
export function buildClampedUniformKnots(numCtrl: number, degree: number): number[] {
  const m = numCtrl + degree + 1;
  const knots: number[] = [];
  for (let i = 0; i < m; i++) {
    if (i <= degree) knots.push(0);
    else if (i >= numCtrl) knots.push(1);
    else knots.push((i - degree) / (numCtrl - degree));
  }
  return knots;
}

export function getEffectiveSplineKnots(seg: SplineSegment): { degree: number; knots: number[] } {
  const n = seg.controlPoints.length;
  const degree = Math.max(1, Math.min(seg.degree || 3, n - 1));
  const expectedLen = n + degree + 1;
  const knots =
    seg.knots && seg.knots.length === expectedLen
      ? seg.knots
      : buildClampedUniformKnots(n, degree);
  return { degree, knots };
}

/**
 * Evaluates a B-spline / rational NURBS curve at parameter `u` using Cox-de Boor.
 */
export function evaluateSplinePoint(seg: SplineSegment, u: number): Vec3 {
  const ctrl = seg.controlPoints;
  const n = ctrl.length;
  if (n === 0) return { x: seg.start.x, y: seg.start.y, z: seg.start.z };
  if (n === 1) return { ...ctrl[0]! };

  const { degree, knots } = getEffectiveSplineKnots(seg);
  const weights = seg.weights && seg.weights.length === n ? seg.weights : undefined;

  const uMin = knots[degree]!;
  const uMax = knots[n]!;
  if (u >= uMax) {
    return { ...ctrl[n - 1]! };
  }
  if (u <= uMin) {
    return { ...ctrl[0]! };
  }

  // Compute degree-0 basis functions
  const N = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i++) {
    N[i] = u >= knots[i]! && u < knots[i + 1]! ? 1 : 0;
  }

  // Elevate degree 1..degree
  for (let k = 1; k <= degree; k++) {
    for (let i = 0; i < n; i++) {
      const d1 = knots[i + k]! - knots[i]!;
      const d2 = knots[i + k + 1]! - knots[i + 1]!;
      const left = d1 > 1e-12 ? ((u - knots[i]!) / d1) * N[i]! : 0;
      const right =
        i + 1 < n && d2 > 1e-12 ? ((knots[i + k + 1]! - u) / d2) * N[i + 1]! : 0;
      N[i] = left + right;
    }
  }

  let x = 0;
  let y = 0;
  let z = 0;
  let wSum = 0;
  for (let i = 0; i < n; i++) {
    const basis = N[i]!;
    if (basis === 0) continue;
    const w = weights ? weights[i]! * basis : basis;
    const cp = ctrl[i]!;
    x += cp.x * w;
    y += cp.y * w;
    z += cp.z * w;
    wSum += w;
  }

  if (wSum > 1e-12) {
    return { x: x / wSum, y: y / wSum, z: z / wSum };
  }
  return { ...ctrl[n - 1]! };
}

/**
 * Adaptively samples a B-spline / NURBS segment into a polyline whose midpoint
 * chord error does not exceed `toleranceMm`.
 */
export function sampleSpline(
  seg: SplineSegment,
  toleranceMm = 0.02,
  maxSegments = 512,
): Vec3[] {
  const ctrl = seg.controlPoints;
  const n = ctrl.length;
  if (n < 2) {
    return [
      { x: seg.start.x, y: seg.start.y, z: seg.start.z },
      { x: seg.end.x, y: seg.end.y, z: seg.end.z },
    ];
  }

  const tol = Math.max(1e-4, toleranceMm);
  const tolSq = tol * tol;
  const { degree, knots } = getEffectiveSplineKnots(seg);
  const uMin = knots[degree]!;
  const uMax = knots[n]!;
  if (uMax - uMin <= 1e-12) {
    return ctrl.map((c) => ({ ...c }));
  }

  // Seed initial parameter samples at distinct knot values (or at least 4 spans)
  const uniqueKnots: number[] = [uMin];
  for (let i = degree + 1; i <= n; i++) {
    const kv = knots[i]!;
    if (kv > uniqueKnots[uniqueKnots.length - 1]! + 1e-9 && kv <= uMax + 1e-9) {
      uniqueKnots.push(Math.min(uMax, kv));
    }
  }
  if (uniqueKnots.length < 5) {
    uniqueKnots.length = 0;
    const seedCount = Math.max(4, Math.min(16, n * 2));
    for (let i = 0; i <= seedCount; i++) {
      uniqueKnots.push(uMin + ((uMax - uMin) * i) / seedCount);
    }
  }

  const out: Vec3[] = [evaluateSplinePoint(seg, uniqueKnots[0]!)];
  let budget = Math.max(8, maxSegments);

  const refine = (u0: number, p0: Vec3, u1: number, p1: Vec3, depth: number): void => {
    const uMid = (u0 + u1) * 0.5;
    const pMid = evaluateSplinePoint(seg, uMid);
    const errSq = pointToSegmentDistSq(pMid, p0, p1);
    if (errSq > tolSq && depth < 10 && budget > 0) {
      budget--;
      refine(u0, p0, uMid, pMid, depth + 1);
      refine(uMid, pMid, u1, p1, depth + 1);
    } else {
      out.push(p1);
    }
  };

  let prevU = uniqueKnots[0]!;
  let prevP = out[0]!;
  for (let i = 1; i < uniqueKnots.length; i++) {
    const nextU = uniqueKnots[i]!;
    const nextP = evaluateSplinePoint(seg, nextU);
    refine(prevU, prevP, nextU, nextP, 0);
    prevU = nextU;
    prevP = nextP;
  }

  if (seg.closed && out.length >= 2) {
    const first = out[0]!;
    const last = out[out.length - 1]!;
    if (Math.hypot(first.x - last.x, first.y - last.y, first.z - last.z) > 1e-6) {
      out.push({ ...first });
    }
  }

  return out;
}

/**
 * Computes approximate polyline length in mm for a Bezier or Spline segment.
 */
export function computeCurveLength(
  seg: BezierSegment | SplineSegment,
  toleranceMm = 0.02,
): number {
  const pts =
    seg.type === 'bezier'
      ? sampleBezier(seg, toleranceMm)
      : sampleSpline(seg, toleranceMm);
  let len = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    len += Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
  }
  return len;
}

/**
 * Flattens a single IgmSegment into one or more LineSegment / ArcSegment primitives.
 * Lines and arcs are returned untouched.
 */
export function flattenSegment(
  seg: IgmSegment,
  options?: FlattenCurvesOptions,
): (LineSegment | ArcSegment)[] {
  if (seg.type === 'point') {
    return [];
  }
  if (seg.type === 'line' || seg.type === 'arc') {
    return [seg];
  }

  const tol = options?.toleranceMm ?? 0.02;
  const pts =
    seg.type === 'bezier'
      ? sampleBezier(seg, tol, options?.maxBezierDepth ?? 10)
      : sampleSpline(seg, tol, options?.maxSplineSegments ?? 512);

  if (pts.length < 2) return [];

  const result: LineSegment[] = [];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    const start: Vec8 = i === 1 ? cloneVec8(seg.start) : { x: a.x, y: a.y, z: a.z };
    const end: Vec8 = i === pts.length - 1 ? cloneVec8(seg.end) : { x: b.x, y: b.y, z: b.z };
    // Ensure intermediate coordinates stay faithful to sampled curve
    start.x = a.x;
    start.y = a.y;
    start.z = a.z;
    end.x = b.x;
    end.y = b.y;
    end.z = b.z;

    result.push({
      ...(seg.id ? { id: `${seg.id}:${i - 1}` } : {}),
      type: 'line',
      kind: seg.kind,
      start,
      end,
      ...(seg.feedRate !== undefined ? { feedRate: seg.feedRate } : {}),
      ...(seg.toolNumber !== undefined ? { toolNumber: seg.toolNumber } : {}),
      ...(seg.comp !== undefined ? { comp: seg.comp } : {}),
      ...(seg.compToolNumber !== undefined ? { compToolNumber: seg.compToolNumber } : {}),
      layer: seg.layer,
      ...(seg.shapeId !== undefined ? { shapeId: seg.shapeId } : {}),
      ...(seg.sourceRef ? { sourceRef: seg.sourceRef } : {}),
    });
  }

  return result;
}

/**
 * Returns true if any layer in the document contains a Bezier or Spline segment.
 */
export function hasCurveSegments(doc: IgmDocument): boolean {
  for (const layer of doc.layers) {
    for (const seg of layer.segments) {
      if (seg.type === 'bezier' || seg.type === 'spline') return true;
    }
  }
  return false;
}

/**
 * Flattens all Bezier and Spline segments in an IgmDocument into LineSegments
 * using adaptive chord tolerance. Returns the original document unchanged if no
 * curve segments are present.
 */
export function flattenCurves(
  doc: IgmDocument,
  options?: FlattenCurvesOptions,
): IgmDocument {
  if (!hasCurveSegments(doc)) return doc;

  const layers: IgmLayer[] = doc.layers.map((layer) => {
    const flat: IgmSegment[] = [];
    for (const seg of layer.segments) {
      if (seg.type === 'bezier' || seg.type === 'spline') {
        flat.push(...flattenSegment(seg, options));
      } else {
        flat.push(seg);
      }
    }
    return {
      ...layer,
      segments: flat,
    };
  });

  return {
    ...doc,
    layers,
  };
}

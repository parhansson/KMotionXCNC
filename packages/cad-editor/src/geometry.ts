import {
  computeCurveLength,
  computeSegmentBounds,
  createSegmentId,
  evaluateBezierPoint,
  getArcGeometry,
  sampleBezier,
  sampleSpline,
  type ArcSegment,
  type BezierSegment,
  type IgmDocument,
  type IgmSegment,
  type LineSegment,
  type PointSegment,
  type SplineSegment,
} from '@kmxcnc/igm';
import { intersectLineLine } from './intersections';
import type {
  ArcMetrics,
  CurveMetrics,
  HitTestResult,
  LineMetrics,
  Point2D,
  PointMetrics,
  SegmentMetrics,
} from './types';

const RAD_TO_DEG = 180 / Math.PI;
const TWO_PI = Math.PI * 2;
const EPS = 1e-9;

function normalizeAngleRad(a: number): number {
  let out = a % TWO_PI;
  if (out < 0) out += TWO_PI;
  return out;
}

export function getLineMetrics(seg: LineSegment): LineMetrics {
  const dx = seg.end.x - seg.start.x;
  const dy = seg.end.y - seg.start.y;
  const dz = seg.end.z - seg.start.z;
  const length2d = Math.hypot(dx, dy);
  const length3d = Math.sqrt(dx * dx + dy * dy + dz * dz);
  const angleDeg = Math.atan2(dy, dx) * RAD_TO_DEG;
  return {
    type: 'line',
    length2d,
    length3d,
    dx,
    dy,
    angleDeg,
    midpoint: {
      x: (seg.start.x + seg.end.x) / 2,
      y: (seg.start.y + seg.end.y) / 2,
    },
  };
}

export function getArcMetrics(seg: ArcSegment): ArcMetrics {
  const { cu, cv, radius, startAngle, endAngle, sweep } = getArcGeometry(seg);
  const isFullCircle = Math.abs(sweep) >= TWO_PI - 1e-6;
  const midAngle = startAngle + sweep / 2;
  return {
    type: 'arc',
    center: { x: cu, y: cv },
    radius,
    diameter: radius * 2,
    startAngleDeg: startAngle * RAD_TO_DEG,
    endAngleDeg: endAngle * RAD_TO_DEG,
    sweepDeg: Math.abs(sweep) * RAD_TO_DEG,
    arcLength: radius * Math.abs(sweep),
    isFullCircle,
    clockwise: seg.clockwise,
    midpoint: {
      x: cu + radius * Math.cos(midAngle),
      y: cv + radius * Math.sin(midAngle),
    },
  };
}

export function getCurveMetrics(seg: BezierSegment | SplineSegment): CurveMetrics {
  const length = computeCurveLength(seg, 0.05);
  if (seg.type === 'bezier') {
    const mid = evaluateBezierPoint(seg.start, seg.cp1, seg.cp2, seg.end, 0.5);
    return {
      type: 'bezier',
      length,
      midpoint: { x: mid.x, y: mid.y },
      controlPointCount: 4,
      degree: 3,
    };
  }
  const pts = sampleSpline(seg, 0.05);
  const midPt = pts[Math.floor(pts.length / 2)] ?? seg.start;
  return {
    type: 'spline',
    length,
    midpoint: { x: midPt.x, y: midPt.y },
    controlPointCount: seg.controlPoints.length,
    degree: seg.degree,
  };
}

export function getPointMetrics(seg: PointSegment): PointMetrics {
  return {
    type: 'point',
    position: { x: seg.start.x, y: seg.start.y },
    z: seg.start.z,
    ...(seg.diameter !== undefined ? { diameter: seg.diameter } : {}),
    ...(seg.label !== undefined ? { label: seg.label } : {}),
  };
}

export function getSegmentMetrics(seg: IgmSegment): SegmentMetrics {
  if (seg.type === 'point') return getPointMetrics(seg);
  if (seg.type === 'line') return getLineMetrics(seg);
  if (seg.type === 'arc') return getArcMetrics(seg);
  return getCurveMetrics(seg);
}

export function distancePointToLine2D(p: Point2D, a: Point2D, b: Point2D): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= EPS) return Math.hypot(p.x - a.x, p.y - a.y);
  let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  const projX = a.x + t * dx;
  const projY = a.y + t * dy;
  return Math.hypot(p.x - projX, p.y - projY);
}

function isAngleWithinSweep(angle: number, startAngle: number, sweep: number): boolean {
  if (Math.abs(sweep) >= TWO_PI - 1e-6) return true;
  if (sweep > 0) {
    const delta = normalizeAngleRad(angle - startAngle);
    return delta <= sweep + 1e-6;
  }
  const delta = normalizeAngleRad(startAngle - angle);
  return delta <= -sweep + 1e-6;
}

export function distancePointToArc2D(p: Point2D, seg: ArcSegment): number {
  const { cu, cv, radius, startAngle, sweep } = getArcGeometry(seg);
  if (radius <= EPS) {
    return Math.hypot(p.x - cu, p.y - cv);
  }
  const dx = p.x - cu;
  const dy = p.y - cv;
  const distToCenter = Math.hypot(dx, dy);
  const angle = Math.atan2(dy, dx);

  if (isAngleWithinSweep(angle, startAngle, sweep)) {
    return Math.abs(distToCenter - radius);
  }
  const dStart = Math.hypot(p.x - seg.start.x, p.y - seg.start.y);
  const dEnd = Math.hypot(p.x - seg.end.x, p.y - seg.end.y);
  return Math.min(dStart, dEnd);
}

export function distancePointToSegment2D(p: Point2D, seg: IgmSegment): number {
  if (seg.type === 'point') {
    return Math.hypot(p.x - seg.start.x, p.y - seg.start.y);
  }
  if (seg.type === 'line') {
    return distancePointToLine2D(p, seg.start, seg.end);
  }
  if (seg.type === 'arc') {
    return distancePointToArc2D(p, seg);
  }
  const pts = seg.type === 'bezier' ? sampleBezier(seg, 0.05) : sampleSpline(seg, 0.05);
  let best = Number.POSITIVE_INFINITY;
  for (let i = 1; i < pts.length; i++) {
    const d = distancePointToLine2D(p, pts[i - 1]!, pts[i]!);
    if (d < best) best = d;
  }
  return Number.isFinite(best) ? best : Math.hypot(p.x - seg.start.x, p.y - seg.start.y);
}

export function hitTestDocument(
  doc: IgmDocument,
  point: Point2D,
  toleranceMm: number,
): HitTestResult | null {
  let best: HitTestResult | null = null;

  for (const layer of doc.layers) {
    if (!layer.visible) continue;
    for (const seg of layer.segments) {
      if (!seg.id) continue;
      const dist = distancePointToSegment2D(point, seg);
      if (dist <= toleranceMm && (!best || dist < best.distanceMm)) {
        best = {
          layerId: layer.id,
          segmentId: seg.id,
          segment: seg,
          distanceMm: dist,
        };
      }
    }
  }
  return best;
}

export type MarqueeMode = 'window' | 'crossing';

function lineIntersectsBox(
  a: Point2D,
  b: Point2D,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
): boolean {
  const inside = (p: Point2D) =>
    p.x >= minX && p.x <= maxX && p.y >= minY && p.y <= maxY;
  if (inside(a) || inside(b)) return true;

  const tl = { x: minX, y: maxY };
  const tr = { x: maxX, y: maxY };
  const br = { x: maxX, y: minY };
  const bl = { x: minX, y: minY };
  return (
    intersectLineLine(a, b, bl, br).length > 0 ||
    intersectLineLine(a, b, br, tr).length > 0 ||
    intersectLineLine(a, b, tr, tl).length > 0 ||
    intersectLineLine(a, b, tl, bl).length > 0
  );
}

/**
 * CAD marquee hit-test supporting both Window (left-to-right: completely enclosed)
 * and Crossing (right-to-left: intersecting or enclosed) selection modes,
 * respecting `shapeId` object groups.
 */
export function hitTestMarquee(
  doc: IgmDocument,
  p1: Point2D,
  p2: Point2D,
  mode?: MarqueeMode,
): string[] {
  const effectiveMode: MarqueeMode = mode ?? (p2.x < p1.x ? 'crossing' : 'window');
  const minX = Math.min(p1.x, p2.x);
  const maxX = Math.max(p1.x, p2.x);
  const minY = Math.min(p1.y, p2.y);
  const maxY = Math.max(p1.y, p2.y);

  const isSegEnclosed = (seg: IgmSegment): boolean => {
    const b = computeSegmentBounds(seg);
    if (b.empty) return false;
    return b.min.x >= minX && b.max.x <= maxX && b.min.y >= minY && b.max.y <= maxY;
  };

  const isSegCrossing = (seg: IgmSegment): boolean => {
    const b = computeSegmentBounds(seg);
    if (b.empty) return false;
    if (b.max.x < minX || b.min.x > maxX || b.max.y < minY || b.min.y > maxY) {
      return false;
    }
    if (seg.type === 'line') {
      return lineIntersectsBox(seg.start, seg.end, minX, minY, maxX, maxY);
    }
    return true;
  };

  const ids: string[] = [];
  for (const layer of doc.layers) {
    if (!layer.visible) continue;

    // Partition segments into ungrouped vs grouped by shapeId
    const groups = new Map<string, IgmSegment[]>();
    for (const seg of layer.segments) {
      if (!seg.id) continue;
      if (seg.shapeId) {
        const list = groups.get(seg.shapeId) ?? [];
        list.push(seg);
        groups.set(seg.shapeId, list);
      } else {
        const hit = effectiveMode === 'window' ? isSegEnclosed(seg) : isSegCrossing(seg);
        if (hit) ids.push(seg.id);
      }
    }

    for (const segs of groups.values()) {
      const hit =
        effectiveMode === 'window'
          ? segs.every(isSegEnclosed)
          : segs.some(isSegCrossing);
      if (hit) {
        for (const s of segs) {
          if (s.id) ids.push(s.id);
        }
      }
    }
  }
  return ids;
}

/**
 * Finds all segment IDs on the same layer that are transitively connected by endpoints
 * to `seedSegmentId` (e.g. double-clicking one edge of a rectangle or closed DXF contour).
 */
export function findConnectedContourIds(
  doc: IgmDocument,
  seedSegmentId: string,
  toleranceMm = 0.05,
): string[] {
  let targetLayer = null;
  let seedSeg: IgmSegment | null = null;
  for (const layer of doc.layers) {
    if (!layer.visible) continue;
    const found = layer.segments.find((s) => s.id === seedSegmentId);
    if (found) {
      targetLayer = layer;
      seedSeg = found;
      break;
    }
  }
  if (!targetLayer || !seedSeg || !seedSeg.id) return [];

  const visited = new Set<string>([seedSeg.id]);
  const queue: IgmSegment[] = [seedSeg];
  const near = (a: { x: number; y: number }, b: { x: number; y: number }) =>
    Math.hypot(a.x - b.x, a.y - b.y) <= toleranceMm;

  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const cand of targetLayer.segments) {
      if (!cand.id || visited.has(cand.id)) continue;
      if (
        near(cur.start, cand.start) ||
        near(cur.start, cand.end) ||
        near(cur.end, cand.start) ||
        near(cur.end, cand.end)
      ) {
        visited.add(cand.id);
        queue.push(cand);
      }
    }
  }

  return Array.from(visited);
}

// --- Primitive constructors ---

export function createLineSegment(
  start: Point2D,
  end: Point2D,
  layerId: string,
  z = 0,
): LineSegment {
  const id = createSegmentId('line');
  return {
    id,
    type: 'line',
    kind: 'geometry',
    start: { x: start.x, y: start.y, z },
    end: { x: end.x, y: end.y, z },
    layer: layerId,
    sourceRef: { source: 'cad', key: id, label: `CAD #${id}` },
  };
}

export function createCircleSegment(
  center: Point2D,
  radius: number,
  layerId: string,
  z = 0,
): ArcSegment {
  const r = Math.max(0.01, radius);
  const id = createSegmentId('circle');
  const startPt = { x: center.x + r, y: center.y, z };
  return {
    id,
    type: 'arc',
    kind: 'geometry',
    start: { ...startPt },
    end: { ...startPt },
    center: { x: center.x, y: center.y },
    clockwise: false,
    plane: 'XY',
    layer: layerId,
    sourceRef: { source: 'cad', key: id, label: `CAD #${id}` },
  };
}

export function createBezierSegment(
  start: Point2D,
  cp1: Point2D,
  cp2: Point2D,
  end: Point2D,
  layerId: string,
  z = 0,
): BezierSegment {
  const id = createSegmentId('bezier');
  return {
    id,
    type: 'bezier',
    kind: 'geometry',
    start: { x: start.x, y: start.y, z },
    cp1: { x: cp1.x, y: cp1.y, z },
    cp2: { x: cp2.x, y: cp2.y, z },
    end: { x: end.x, y: end.y, z },
    layer: layerId,
    sourceRef: { source: 'cad', key: id, label: `CAD #${id}` },
  };
}

export function createPointSegment(
  point: Point2D,
  layerId: string,
  options?: { z?: number; diameter?: number; label?: string },
): PointSegment {
  const id = createSegmentId('point');
  const z = options?.z ?? 0;
  return {
    id,
    type: 'point',
    kind: 'geometry',
    start: { x: point.x, y: point.y, z },
    end: { x: point.x, y: point.y, z },
    ...(options?.diameter !== undefined && Number.isFinite(options.diameter) && options.diameter > 0
      ? { diameter: options.diameter }
      : {}),
    ...(options?.label ? { label: options.label } : {}),
    layer: layerId,
    sourceRef: { source: 'cad', key: id, label: `CAD #${id}` },
  };
}

export function createSplineSegment(
  controlPoints: readonly Point2D[],
  layerId: string,
  degree = 3,
  closed = false,
  z = 0,
): SplineSegment {
  const id = createSegmentId('spline');
  const pts = controlPoints.map((p) => ({ x: p.x, y: p.y, z }));
  const first = pts[0] ?? { x: 0, y: 0, z };
  const last = pts[pts.length - 1] ?? first;
  const effDegree = Math.max(1, Math.min(degree, Math.max(1, pts.length - 1)));
  return {
    id,
    type: 'spline',
    kind: 'geometry',
    start: { ...first },
    end: { ...(closed ? first : last) },
    degree: effDegree,
    controlPoints: pts,
    ...(closed ? { closed: true } : {}),
    layer: layerId,
    sourceRef: { source: 'cad', key: id, label: `CAD #${id}` },
  };
}

/**
 * Creates a circular arc passing from `start` through `mid` to `end`.
 * Falls back to a straight line if the 3 points are collinear.
 */
export function createArcFrom3Points(
  start: Point2D,
  mid: Point2D,
  end: Point2D,
  layerId: string,
  z = 0,
): IgmSegment {
  const ax = start.x;
  const ay = start.y;
  const bx = mid.x;
  const by = mid.y;
  const cx = end.x;
  const cy = end.y;

  const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
  if (Math.abs(d) < 1e-7) {
    return createLineSegment(start, end, layerId, z);
  }

  const aSq = ax * ax + ay * ay;
  const bSq = bx * bx + by * by;
  const cSq = cx * cx + cy * cy;

  const ux = (aSq * (by - cy) + bSq * (cy - ay) + cSq * (ay - by)) / d;
  const uy = (aSq * (cx - bx) + bSq * (ax - cx) + cSq * (bx - ax)) / d;

  // Cross product (mid - start) x (end - start) determines orientation:
  // > 0 means CCW from start -> mid -> end; < 0 means CW.
  const cross = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  const clockwise = cross < 0;

  const id = createSegmentId('arc');
  return {
    id,
    type: 'arc',
    kind: 'geometry',
    start: { x: start.x, y: start.y, z },
    end: { x: end.x, y: end.y, z },
    center: { x: ux, y: uy },
    clockwise,
    plane: 'XY',
    layer: layerId,
    sourceRef: { source: 'cad', key: id, label: `CAD #${id}` },
  };
}

export function createRectSegments(
  p1: Point2D,
  p2: Point2D,
  layerId: string,
  z = 0,
): LineSegment[] {
  const minX = Math.min(p1.x, p2.x);
  const maxX = Math.max(p1.x, p2.x);
  const minY = Math.min(p1.y, p2.y);
  const maxY = Math.max(p1.y, p2.y);
  if (maxX - minX < 1e-6 || maxY - minY < 1e-6) return [];

  const bl = { x: minX, y: minY };
  const br = { x: maxX, y: minY };
  const tr = { x: maxX, y: maxY };
  const tl = { x: minX, y: maxY };
  return [
    createLineSegment(bl, br, layerId, z),
    createLineSegment(br, tr, layerId, z),
    createLineSegment(tr, tl, layerId, z),
    createLineSegment(tl, bl, layerId, z),
  ];
}

/**
 * Constrains `target` relative to `anchor` to the nearest 45-degree increment (0°, 45°, 90°, ...).
 */
export function applyOrthoConstraint(anchor: Point2D, target: Point2D): Point2D {
  const dx = target.x - anchor.x;
  const dy = target.y - anchor.y;
  const dist = Math.hypot(dx, dy);
  if (dist < EPS) return target;
  const angle = Math.atan2(dy, dx);
  const snappedAngle = Math.round(angle / (Math.PI / 4)) * (Math.PI / 4);
  return {
    x: anchor.x + dist * Math.cos(snappedAngle),
    y: anchor.y + dist * Math.sin(snappedAngle),
  };
}

/**
 * Computes an endpoint at an exact distance from `anchor` in the direction of `towards`.
 */
export function pointAtDistance(anchor: Point2D, towards: Point2D, distanceMm: number): Point2D {
  const dx = towards.x - anchor.x;
  const dy = towards.y - anchor.y;
  const len = Math.hypot(dx, dy);
  if (len < EPS) {
    return { x: anchor.x + distanceMm, y: anchor.y };
  }
  return {
    x: anchor.x + (dx / len) * distanceMm,
    y: anchor.y + (dy / len) * distanceMm,
  };
}

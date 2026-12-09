import {
  getArcGeometry,
  type ArcSegment,
  type IgmSegment,
  type LineSegment,
} from '@kmxcnc/igm';
import type { Point2D } from './types';

const TWO_PI = Math.PI * 2;
const EPS = 1e-9;

function mod2Pi(a: number): number {
  let out = a % TWO_PI;
  if (out < 0) out += TWO_PI;
  return out;
}

/**
 * Returns the angular progress `delta` in [0, |sweep|] along `arc` for point `pt`,
 * or `null` if `pt` does not lie within the arc's angular sweep.
 */
export function arcProgressForPoint(
  arc: ArcSegment,
  pt: Point2D,
  tolRad = 1e-5,
): { delta: number; absSweep: number } | null {
  const { cu, cv, startAngle, sweep } = getArcGeometry(arc);
  const absSweep = Math.abs(sweep);
  const aPt = Math.atan2(pt.y - cv, pt.x - cu);
  if (absSweep >= TWO_PI - 1e-5) {
    const delta = sweep < 0 ? mod2Pi(startAngle - aPt) : mod2Pi(aPt - startAngle);
    return { delta, absSweep: TWO_PI };
  }
  const delta = sweep < 0 ? mod2Pi(startAngle - aPt) : mod2Pi(aPt - startAngle);
  if (delta <= absSweep + tolRad) {
    return { delta: Math.min(delta, absSweep), absSweep };
  }
  if (TWO_PI - delta <= tolRad) {
    return { delta: 0, absSweep };
  }
  return null;
}

export function intersectLineLine(
  a0: Point2D,
  a1: Point2D,
  b0: Point2D,
  b1: Point2D,
  clampA = true,
  clampB = true,
): Array<{ point: Point2D; tA: number; tB: number }> {
  const dax = a1.x - a0.x;
  const day = a1.y - a0.y;
  const dbx = b1.x - b0.x;
  const dby = b1.y - b0.y;
  const denom = dax * dby - day * dbx;
  if (Math.abs(denom) < EPS) return [];

  const qx = b0.x - a0.x;
  const qy = b0.y - a0.y;
  const tA = (qx * dby - qy * dbx) / denom;
  const tB = (qx * day - qy * dax) / denom;

  if (clampA && (tA < -1e-6 || tA > 1 + 1e-6)) return [];
  if (clampB && (tB < -1e-6 || tB > 1 + 1e-6)) return [];

  return [
    {
      point: { x: a0.x + tA * dax, y: a0.y + tA * day },
      tA,
      tB,
    },
  ];
}

export function intersectLineArc(
  a0: Point2D,
  a1: Point2D,
  arc: ArcSegment,
  clampLine = true,
): Array<{ point: Point2D; tLine: number }> {
  const { cu, cv, radius } = getArcGeometry(arc);
  if (radius < EPS) return [];
  const dx = a1.x - a0.x;
  const dy = a1.y - a0.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < EPS) return [];

  const fx = a0.x - cu;
  const fy = a0.y - cv;
  const b = 2 * (fx * dx + fy * dy);
  const c = fx * fx + fy * fy - radius * radius;
  let disc = b * b - 4 * lenSq * c;
  if (disc < -1e-6) return [];
  if (disc < 0) disc = 0;

  const sqrtD = Math.sqrt(disc);
  const ts =
    sqrtD < 1e-9
      ? [-b / (2 * lenSq)]
      : [(-b - sqrtD) / (2 * lenSq), (-b + sqrtD) / (2 * lenSq)];

  const results: Array<{ point: Point2D; tLine: number }> = [];
  for (const t of ts) {
    if (clampLine && (t < -1e-6 || t > 1 + 1e-6)) continue;
    const pt = { x: a0.x + t * dx, y: a0.y + t * dy };
    if (arcProgressForPoint(arc, pt)) {
      results.push({ point: pt, tLine: t });
    }
  }
  return results;
}

export function intersectArcArc(a: ArcSegment, b: ArcSegment): Point2D[] {
  const ga = getArcGeometry(a);
  const gb = getArcGeometry(b);
  if (ga.radius < EPS || gb.radius < EPS) return [];

  const dx = gb.cu - ga.cu;
  const dy = gb.cv - ga.cv;
  const d = Math.hypot(dx, dy);
  if (d < EPS || d > ga.radius + gb.radius + 1e-5 || d < Math.abs(ga.radius - gb.radius) - 1e-5) {
    return [];
  }

  const distA = (ga.radius * ga.radius - gb.radius * gb.radius + d * d) / (2 * d);
  const hSq = Math.max(0, ga.radius * ga.radius - distA * distA);
  const h = Math.sqrt(hSq);
  const mx = ga.cu + (distA * dx) / d;
  const my = ga.cv + (distA * dy) / d;
  const rx = (-dy * h) / d;
  const ry = (dx * h) / d;

  const candidates =
    h < 1e-8
      ? [{ x: mx, y: my }]
      : [
          { x: mx + rx, y: my + ry },
          { x: mx - rx, y: my - ry },
        ];

  return candidates.filter((pt) => arcProgressForPoint(a, pt) && arcProgressForPoint(b, pt));
}

/**
 * Returns all 2D intersection points between two IGM line/arc segments.
 */
export function intersectSegments2D(a: IgmSegment, b: IgmSegment): Point2D[] {
  if (a.type === 'line' && b.type === 'line') {
    return intersectLineLine(a.start, a.end, b.start, b.end, true, true).map((r) => r.point);
  }
  if (a.type === 'line' && b.type === 'arc') {
    return intersectLineArc(a.start, a.end, b, true).map((r) => r.point);
  }
  if (a.type === 'arc' && b.type === 'line') {
    return intersectLineArc(b.start, b.end, a, true).map((r) => r.point);
  }
  if (a.type === 'arc' && b.type === 'arc') {
    return intersectArcArc(a, b);
  }
  return [];
}

/**
 * Casts a ray from `origin` in unit direction `(ux, uy)` and returns all positive-distance
 * intersections (`dist > 1e-4`) with segment `target` (line or arc).
 */
export function intersectRaySegment2D(
  origin: Point2D,
  ux: number,
  uy: number,
  target: IgmSegment,
): Array<{ point: Point2D; dist: number }> {
  const rayEnd = { x: origin.x + ux, y: origin.y + uy };
  if (target.type === 'line') {
    return intersectLineLine(origin, rayEnd, target.start, target.end, false, true)
      .filter((r) => r.tA > 1e-4)
      .map((r) => ({ point: r.point, dist: r.tA }));
  }
  if (target.type === 'arc') {
    return intersectLineArc(origin, rayEnd, target, false)
      .filter((r) => r.tLine > 1e-4)
      .map((r) => ({ point: r.point, dist: r.tLine }));
  }
  return [];
}

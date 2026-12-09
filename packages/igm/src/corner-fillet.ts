export interface LineElement2D {
  kind: 'line';
  startX: number;
  startY: number;
  endX: number;
  endY: number;
}

export interface ArcElement2D {
  kind: 'arc';
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  centerX: number;
  centerY: number;
  clockwise: boolean;
}

export type ContourElement2D = LineElement2D | ArcElement2D;

export interface CornerFilletSolution {
  /** Tangent point on the incoming (first) element where it should be trimmed to end. */
  trimEndX: number;
  trimEndY: number;
  /** Tangent point on the outgoing (second) element where the rounding arc ends. */
  trimStartX: number;
  trimStartY: number;
  /** Center of the tangential rounding arc. */
  centerX: number;
  centerY: number;
  /** Direction of the rounding arc. */
  clockwise: boolean;
  /** Effective rounding radius used. */
  radius: number;
}

export interface CornerChamferSolution {
  /** Trim point on the incoming (first) line where it should end. */
  trimEndX: number;
  trimEndY: number;
  /** Trim point on the outgoing (second) line where the chamfer ends. */
  trimStartX: number;
  trimStartY: number;
  /** Effective symmetric chamfer setback distance used. */
  size: number;
}

const TWO_PI = Math.PI * 2;
const EPS = 1e-9;

function mod2Pi(a: number): number {
  let out = a % TWO_PI;
  if (out < 0) out += TWO_PI;
  return out;
}

function getArcRadius(arc: ArcElement2D): number {
  return Math.hypot(arc.startX - arc.centerX, arc.startY - arc.centerY);
}

function getElementTangentAt(
  el: ContourElement2D,
  px: number,
  py: number,
): { dx: number; dy: number } | null {
  if (el.kind === 'line') {
    const dx = el.endX - el.startX;
    const dy = el.endY - el.startY;
    const len = Math.hypot(dx, dy);
    if (len < EPS) return null;
    return { dx: dx / len, dy: dy / len };
  }
  const rx = px - el.centerX;
  const ry = py - el.centerY;
  const r = Math.hypot(rx, ry);
  if (r < EPS) return null;
  return el.clockwise ? { dx: ry / r, dy: -rx / r } : { dx: -ry / r, dy: rx / r };
}

function isPointStrictlyOnElement(el: ContourElement2D, px: number, py: number): boolean {
  if (el.kind === 'line') {
    const dx = el.endX - el.startX;
    const dy = el.endY - el.startY;
    const lenSq = dx * dx + dy * dy;
    if (lenSq < EPS) return false;
    const t = ((px - el.startX) * dx + (py - el.startY) * dy) / lenSq;
    return t > 1e-6 && t < 1 - 1e-6;
  }

  const aStart = Math.atan2(el.startY - el.centerY, el.startX - el.centerX);
  const aEnd = Math.atan2(el.endY - el.centerY, el.endX - el.centerX);
  const aPt = Math.atan2(py - el.centerY, px - el.centerX);
  const isFullCircle = Math.hypot(el.endX - el.startX, el.endY - el.startY) < 1e-6;

  let sweep: number;
  let delta: number;
  if (el.clockwise) {
    sweep = isFullCircle ? TWO_PI : mod2Pi(aStart - aEnd);
    delta = mod2Pi(aStart - aPt);
  } else {
    sweep = isFullCircle ? TWO_PI : mod2Pi(aEnd - aStart);
    delta = mod2Pi(aPt - aStart);
  }
  return delta > 1e-6 && delta < sweep - 1e-6;
}

function intersectLineCircle(
  ox: number,
  oy: number,
  ux: number,
  uy: number,
  cx: number,
  cy: number,
  r: number,
): Array<{ x: number; y: number }> {
  if (r <= EPS) return [];
  const fx = ox - cx;
  const fy = oy - cy;
  const b = fx * ux + fy * uy;
  const c = fx * fx + fy * fy - r * r;
  let disc = b * b - c;
  if (disc < -1e-7) return [];
  if (disc < 0) disc = 0;
  const s = Math.sqrt(disc);
  const t1 = -b - s;
  const t2 = -b + s;
  if (Math.abs(t2 - t1) < 1e-9) {
    return [{ x: ox + t1 * ux, y: oy + t1 * uy }];
  }
  return [
    { x: ox + t1 * ux, y: oy + t1 * uy },
    { x: ox + t2 * ux, y: oy + t2 * uy },
  ];
}

function intersectCircleCircle(
  c1x: number,
  c1y: number,
  r1: number,
  c2x: number,
  c2y: number,
  r2: number,
): Array<{ x: number; y: number }> {
  if (r1 <= EPS || r2 <= EPS) return [];
  const dx = c2x - c1x;
  const dy = c2y - c1y;
  const d = Math.hypot(dx, dy);
  if (d < EPS || d > r1 + r2 + 1e-6 || d < Math.abs(r1 - r2) - 1e-6) return [];

  const a = (r1 * r1 - r2 * r2 + d * d) / (2 * d);
  const hSq = Math.max(0, r1 * r1 - a * a);
  const h = Math.sqrt(hSq);
  const mx = c1x + (a * dx) / d;
  const my = c1y + (a * dy) / d;
  const rx = (-dy * h) / d;
  const ry = (dx * h) / d;

  if (h < 1e-9) {
    return [{ x: mx, y: my }];
  }
  return [
    { x: mx + rx, y: my + ry },
    { x: mx - rx, y: my - ry },
  ];
}

function tangentPointOnElement(
  el: ContourElement2D,
  centerX: number,
  centerY: number,
  filletRadius: number,
  sideSign: 1 | -1,
): { x: number; y: number } | null {
  if (el.kind === 'line') {
    const dx = el.endX - el.startX;
    const dy = el.endY - el.startY;
    const len = Math.hypot(dx, dy);
    if (len < EPS) return null;
    const ux = dx / len;
    const uy = dy / len;
    const nx = -sideSign * uy;
    const ny = sideSign * ux;
    return {
      x: centerX - filletRadius * nx,
      y: centerY - filletRadius * ny,
    };
  }
  const r = getArcRadius(el);
  const vx = centerX - el.centerX;
  const vy = centerY - el.centerY;
  const vLen = Math.hypot(vx, vy);
  if (vLen < EPS || r < EPS) return null;
  return {
    x: el.centerX + (vx / vLen) * r,
    y: el.centerY + (vy / vLen) * r,
  };
}

/**
 * Computes an exact tangential corner rounding arc (`RND` / Fillet) of radius `requestedRadius`
 * between any two consecutive 2D contour elements meeting at `(el1.endX, el1.endY)`:
 * Line→Line, Arc→Line, Line→Arc, or Arc→Arc.
 *
 * Returns `null` if the elements are already tangent (no sharp corner) or if the
 * rounding radius does not fit on the elements.
 */
export function solveCornerFillet(
  el1: ContourElement2D,
  el2: ContourElement2D,
  requestedRadius: number,
): CornerFilletSolution | null {
  const r = Math.abs(requestedRadius);
  if (r < EPS) return null;

  const cornerX = el1.endX;
  const cornerY = el1.endY;

  const t1 = getElementTangentAt(el1, cornerX, cornerY);
  const t2 = getElementTangentAt(el2, cornerX, cornerY);
  if (!t1 || !t2) return null;

  const cross = t1.dx * t2.dy - t1.dy * t2.dx;
  if (Math.abs(cross) < 1e-7) {
    // Already tangent or collinear — no corner to round.
    return null;
  }

  const clockwise = cross < 0;
  const sideSign: 1 | -1 = clockwise ? -1 : 1;

  // Fast closed-form path for Line → Line (with automatic radius clamping if needed)
  if (el1.kind === 'line' && el2.kind === 'line') {
    const L1 = Math.hypot(el1.endX - el1.startX, el1.endY - el1.startY);
    const L2 = Math.hypot(el2.endX - el2.startX, el2.endY - el2.startY);
    const dot = t1.dx * t2.dx + t1.dy * t2.dy;
    const alpha = Math.atan2(Math.abs(cross), dot);
    const tanHalf = Math.tan(alpha / 2);
    if (tanHalf < EPS) return null;

    let effR = r;
    let dist = effR * tanHalf;
    const maxDist = Math.min(L1, L2) * 0.999;
    if (dist > maxDist) {
      dist = maxDist;
      effR = dist / tanHalf;
    }
    if (effR < EPS) return null;

    const trimEndX = cornerX - t1.dx * dist;
    const trimEndY = cornerY - t1.dy * dist;
    const trimStartX = cornerX + t2.dx * dist;
    const trimStartY = cornerY + t2.dy * dist;
    const nx = -sideSign * t1.dy;
    const ny = sideSign * t1.dx;
    return {
      trimEndX,
      trimEndY,
      trimStartX,
      trimStartY,
      centerX: trimEndX + nx * effR,
      centerY: trimEndY + ny * effR,
      clockwise,
      radius: effR,
    };
  }

  // General offset-intersection solver for Arc→Line, Line→Arc, and Arc→Arc
  let candidates: Array<{ x: number; y: number }> = [];

  if (el1.kind === 'arc' && el2.kind === 'line') {
    const r1 = getArcRadius(el1);
    const rOff1 = el1.clockwise === clockwise ? r1 - r : r1 + r;
    const nx2 = -sideSign * t2.dy;
    const ny2 = sideSign * t2.dx;
    candidates = intersectLineCircle(
      cornerX + r * nx2,
      cornerY + r * ny2,
      t2.dx,
      t2.dy,
      el1.centerX,
      el1.centerY,
      rOff1,
    );
  } else if (el1.kind === 'line' && el2.kind === 'arc') {
    const r2 = getArcRadius(el2);
    const rOff2 = el2.clockwise === clockwise ? r2 - r : r2 + r;
    const nx1 = -sideSign * t1.dy;
    const ny1 = sideSign * t1.dx;
    candidates = intersectLineCircle(
      cornerX + r * nx1,
      cornerY + r * ny1,
      t1.dx,
      t1.dy,
      el2.centerX,
      el2.centerY,
      rOff2,
    );
  } else if (el1.kind === 'arc' && el2.kind === 'arc') {
    const r1 = getArcRadius(el1);
    const r2 = getArcRadius(el2);
    const rOff1 = el1.clockwise === clockwise ? r1 - r : r1 + r;
    const rOff2 = el2.clockwise === clockwise ? r2 - r : r2 + r;
    candidates = intersectCircleCircle(
      el1.centerX,
      el1.centerY,
      rOff1,
      el2.centerX,
      el2.centerY,
      rOff2,
    );
  }

  let best: CornerFilletSolution | null = null;
  let bestDistToCorner = Infinity;

  for (const cand of candidates) {
    const pt1 = tangentPointOnElement(el1, cand.x, cand.y, r, sideSign);
    const pt2 = tangentPointOnElement(el2, cand.x, cand.y, r, sideSign);
    if (!pt1 || !pt2) continue;
    if (!isPointStrictlyOnElement(el1, pt1.x, pt1.y)) continue;
    if (!isPointStrictlyOnElement(el2, pt2.x, pt2.y)) continue;

    const dCorner = Math.hypot(cand.x - cornerX, cand.y - cornerY);
    if (dCorner < bestDistToCorner) {
      bestDistToCorner = dCorner;
      best = {
        trimEndX: pt1.x,
        trimEndY: pt1.y,
        trimStartX: pt2.x,
        trimStartY: pt2.y,
        centerX: cand.x,
        centerY: cand.y,
        clockwise,
        radius: r,
      };
    }
  }

  return best;
}

/**
 * Computes a symmetric corner chamfer (`CHF`) of setback distance `requestedSize`
 * between two consecutive 2D lines meeting at `(el1.endX, el1.endY)`.
 * Automatically clamps the setback to 99.9% of the shorter line if needed.
 */
export function solveCornerChamfer(
  el1: LineElement2D,
  el2: LineElement2D,
  requestedSize: number,
): CornerChamferSolution | null {
  const s = Math.abs(requestedSize);
  if (s < EPS) return null;

  const cornerX = el1.endX;
  const cornerY = el1.endY;

  const L1 = Math.hypot(el1.endX - el1.startX, el1.endY - el1.startY);
  const L2 = Math.hypot(el2.endX - el2.startX, el2.endY - el2.startY);
  if (L1 < EPS || L2 < EPS) return null;

  const t1x = (el1.endX - el1.startX) / L1;
  const t1y = (el1.endY - el1.startY) / L1;
  const t2x = (el2.endX - el2.startX) / L2;
  const t2y = (el2.endY - el2.startY) / L2;

  const cross = t1x * t2y - t1y * t2x;
  if (Math.abs(cross) < 1e-7) {
    // Collinear — no corner to chamfer.
    return null;
  }

  const effSize = Math.min(s, Math.min(L1, L2) * 0.999);
  if (effSize < EPS) return null;

  return {
    trimEndX: cornerX - t1x * effSize,
    trimEndY: cornerY - t1y * effSize,
    trimStartX: cornerX + t2x * effSize,
    trimStartY: cornerY + t2y * effSize,
    size: effSize,
  };
}

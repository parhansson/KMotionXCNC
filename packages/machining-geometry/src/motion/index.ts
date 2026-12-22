import {
  evaluateBezierPoint, evaluateSplinePoint, getArcGeometry, getEffectiveSplineKnots,
  type ArcSegment, type IgmSegment, type Vec8,
} from '@kmxcnc/igm';

type PathSegment = Exclude<IgmSegment, { type: 'point' }>;

/** Cylindrical display/stock coordinates, not a table kinematics model. */
export function cylindricalPose(p: Vec8, radiusMm: number) {
  const theta = (p.a ?? 0) * Math.PI / 180;
  const r = radiusMm + p.z;
  const cos = Math.cos(theta), sin = Math.sin(theta);
  return {
    tip: { x: p.x, y: p.y * cos - r * sin, z: p.y * sin + r * cos },
    axis: { x: 0, y: -sin, z: cos },
  };
}

/** Slider units are visible cut blocks, not distance or time. At a boundary
 * the marker belongs to the preceding cut, not the next tool after a rapid. */
export function cutProgress(count: number, progress = 1) {
  if (!Number.isSafeInteger(count) || count < 0 || !Number.isFinite(progress)) {
    throw new RangeError('Invalid cut progress');
  }
  const exact = count * Math.max(0, Math.min(1, progress));
  const fullCount = Math.floor(exact);
  const partial = exact - fullCount > 1e-6 ? exact - fullCount : 0;
  const cutLimit = fullCount + (partial ? 1 : 0);
  return { fullCount, partial, cutLimit, index: Math.max(0, cutLimit - 1), fraction: partial || (cutLimit ? 1 : 0) };
}

/** Unwrapped travel, in degrees. Bound each joint independently; this is
 * not a bound on the resulting spatial displacement of the holder. */
export function rotarySpan(a: Vec8, b: Vec8) {
  const span = Math.max(
    Math.abs((b.a ?? a.a ?? 0) - (a.a ?? 0)),
    Math.abs((b.b ?? a.b ?? 0) - (a.b ?? 0)),
    Math.abs((b.c ?? a.c ?? 0) - (a.c ?? 0)),
  );
  if (!Number.isFinite(span)) throw new RangeError('Invalid rotary travel');
  return span;
}

/** Structured-cloneable view of an original segment, not a trimmed CAD curve.
 * Parameters are fractions of the native curve parameter, not time or distance. */
export interface Motion {
  readonly segment: PathSegment;
  readonly from: number;
  readonly to: number;
  readonly arc?: ReturnType<typeof getArcGeometry> & { endRadius: number };
  readonly splineDomain?: readonly [number, number];
}

/** Only supply extra turns from explicit program data. A closed arc already
 * includes one turn; never add turns again to evaluator-expanded segments. */
export function prepareMotion(segment: PathSegment, extraTurns = 0): Motion {
  if (!Number.isSafeInteger(extraTurns) || extraTurns < 0 || (extraTurns && segment.type !== 'arc')) {
    throw new RangeError('Expected a non-negative number of extra arc turns');
  }
  const base = { segment, from: 0, to: 1 };
  if (segment.type === 'arc') {
    const arc = getArcGeometry(segment);
    const { u, v } = arc.axes;
    const endRadius = Math.hypot(segment.end[u] - arc.cu, segment.end[v] - arc.cv);
    arc.sweep += (segment.clockwise ? -1 : 1) * extraTurns * 2 * Math.PI;
    return { ...base, arc: { ...arc, endRadius } };
  }
  if (segment.type === 'spline') {
    const n = segment.controlPoints.length;
    if (n < 2) throw new RangeError('Spline motion requires at least two control points');
    const { degree, knots } = getEffectiveSplineKnots(segment);
    const lo = knots[degree]!, hi = knots[n]!;
    if (!(hi > lo)) throw new RangeError('Empty spline domain');
    return { ...base, splineDomain: [lo, hi] };
  }
  return base;
}

function parameter(m: Motion, t: number) {
  if (!(t >= 0 && t <= 1)) throw new RangeError('Motion fraction outside [0,1]');
  return t === 1 ? m.to : m.from + (m.to - m.from) * t;
}

export function sliceMotion(m: Motion, from: number, to: number): Motion {
  if (from > to) throw new RangeError('Reversed motion interval');
  return { ...m, from: parameter(m, from), to: parameter(m, to) };
}

function axis(a: number | undefined, b: number | undefined, t: number) {
  if (a === undefined && b === undefined) return undefined;
  return (a ?? 0) + ((b ?? a ?? 0) - (a ?? 0)) * t;
}

/** Omitted end axes hold their last value. Explicit zero is a move. */
export function interpolateAxes(start: Vec8, end: Vec8, t: number): Vec8 {
  if (!(t >= 0 && t <= 1)) throw new RangeError('Motion fraction outside [0,1]');
  if (t === 0) return { ...start };
  if (t === 1) {
    const p = { ...end };
    for (const key of ['a', 'b', 'c', 'u', 'v'] as const) {
      if (p[key] === undefined && start[key] !== undefined) p[key] = start[key];
    }
    return p;
  }
  return {
    x: start.x + (end.x - start.x) * t,
    y: start.y + (end.y - start.y) * t,
    z: start.z + (end.z - start.z) * t,
    a: axis(start.a, end.a, t), b: axis(start.b, end.b, t), c: axis(start.c, end.c, t),
    u: axis(start.u, end.u, t), v: axis(start.v, end.v, t),
  };
}

/** Raw programmed axes, before kinematics. Never wrap rotary angles. */
export function evaluateMotion(m: Motion, fraction: number): Vec8 {
  const t = parameter(m, fraction);
  const s = m.segment;
  const { start, end } = s;
  const p = interpolateAxes(start, end, t);
  if (t === 0 || t === 1) return p;
  if (m.arc) {
    const { axes, cu, cv, radius, endRadius, startAngle, sweep } = m.arc;
    const r = radius + (endRadius - radius) * t;
    const angle = startAngle + sweep * t;
    p[axes.u] = cu + r * Math.cos(angle);
    p[axes.v] = cv + r * Math.sin(angle);
  } else if (s.type === 'bezier' || s.type === 'spline') {
    const q = s.type === 'bezier'
      ? evaluateBezierPoint(start, s.cp1, s.cp2, end, t)
      : evaluateSplinePoint(s, m.splineDomain![0] + (m.splineDomain![1] - m.splineDomain![0]) * t);
    p.x = q.x;
    p.y = q.y;
    p.z = q.z;
  }
  return p;
}

/** Constant-radius XY helix. The linear Z interpolation is exact; the
 * maximum XY displacement from each chord is R*(1-cos(delta/2)).
 * Unlike preview, never clamp the count and silently lose accuracy. */
export function sampleHelix(m: Motion, toleranceMm: number, budget = 1024): Vec8[] {
  const arc = m.arc;
  if (!arc || arc.axes.u !== 'x' || arc.axes.v !== 'y' ||
      !(arc.radius > 0 && Math.abs(arc.endRadius - arc.radius) < 1e-8) ||
      !(toleranceMm > 0 && Number.isFinite(toleranceMm))) {
    throw new RangeError('Expected constant-radius XY helix and positive tolerance');
  }
  const angle = Math.min(Math.PI / 4, 4 * Math.asin(Math.sqrt(Math.min(1, toleranceMm / (2 * arc.radius)))));
  const count = Math.max(1, Math.ceil(Math.abs(arc.sweep * (m.to - m.from)) / angle));
  if (!Number.isSafeInteger(count) || count > budget) throw new RangeError('Helix exceeds STEP subdivision budget');
  return Array.from({ length: count + 1 }, (_, i) => evaluateMotion(m, i / count));
}

/** Bounded preview subdivision, not an exact machining tolerance guarantee. */
export function previewChordSteps(radius: number, sweep: number, toleranceMm: number, maxAngle = Math.PI / 36) {
  if (Math.abs(sweep) < 1e-9) return 1;
  const tol = Math.max(toleranceMm, 1e-3);
  if (radius > tol) {
    const step = 2 * Math.acos(1 - tol / radius);
    if (step > 1e-6) maxAngle = Math.min(maxAngle, step);
  }
  return Math.max(2, Math.min(4096, Math.ceil(Math.abs(sweep) / maxAngle)));
}

/** Preserve the legacy preview convention for incomplete non-XY centres. */
export function preparePreviewArc(segment: ArcSegment): Motion {
  return prepareMotion(segment.plane !== 'XY' && segment.center.z === undefined
    ? { ...segment, center: { ...segment.center, z: segment.start.z } } : segment);
}

export function samplePreviewArc(segment: ArcSegment, toleranceMm: number, maxAngle?: number, fraction = 1, maxSteps = 4096): Vec8[] {
  const m = preparePreviewArc(segment);
  const end = evaluateMotion(m, fraction);
  const { radius, endRadius, sweep } = m.arc!;
  const r = Math.max(radius, endRadius);
  const steps = r < 1e-9 ? 1 : Math.min(maxSteps, previewChordSteps(r, sweep * fraction, toleranceMm, maxAngle));
  const points = [segment.start];
  for (let i = 1; i < steps; i++) points.push(evaluateMotion(m, fraction * i / steps));
  points.push(end);
  return points;
}

/** Adaptive preview in the original parameter domain. Seed each knot span;
 * quarter probes catch inflections whose midpoint lies on the chord. */
export function samplePreviewCurve(
  segment: Extract<PathSegment, { type: 'bezier' | 'spline' }>, toleranceMm: number, fraction = 1,
): Vec8[] {
  const motion = prepareMotion(segment);
  const last = evaluateMotion(motion, fraction);
  const points = [segment.start];
  if (!fraction) return points;
  const tol = Math.max(1e-4, toleranceMm);
  function append(lo: number, hi: number, a: Vec8, b: Vec8, depth: number) {
    if (points.length > 16384) throw new RangeError('Curve exceeds preview subdivision budget');
    if (depth < 12) {
      for (const f of [0.5, 0.25, 0.75]) {
        const p = evaluateMotion(motion, lo + (hi - lo) * f);
        const error = Math.hypot(p.x - a.x - (b.x - a.x) * f, p.y - a.y - (b.y - a.y) * f,
          p.z - a.z - (b.z - a.z) * f);
        if (error <= tol) continue;
        const mid = (lo + hi) / 2;
        const q = f === 0.5 ? p : evaluateMotion(motion, mid);
        append(lo, mid, a, q, depth + 1);
        append(mid, hi, q, b, depth + 1);
        return;
      }
    }
    points.push(b);
  }
  let prev = 0;
  if (segment.type === 'spline') {
    const [min, max] = motion.splineDomain!;
    for (const knot of getEffectiveSplineKnots(segment).knots) {
      const t = (knot - min) / (max - min);
      if (t <= prev || t >= fraction) continue;
      append(prev, t, points.at(-1)!, evaluateMotion(motion, t), 0);
      prev = t;
    }
  }
  append(prev, fraction, points.at(-1)!, last, 0);
  return points;
}

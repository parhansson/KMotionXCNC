import {
  evaluateBezierPoint, evaluateSplinePoint, getArcGeometry, getEffectiveSplineKnots,
  type ArcSegment, type IgmSegment, type Vec8,
} from '@kmxcnc/igm';

type PathSegment = Exclude<IgmSegment, { type: 'point' }>;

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
  return (a ?? 0) + ((b ?? 0) - (a ?? 0)) * t;
}

/** Raw programmed axes, before kinematics. Never wrap rotary angles. */
export function evaluateMotion(m: Motion, fraction: number): Vec8 {
  const t = parameter(m, fraction);
  const s = m.segment;
  const { start, end } = s;
  if (t === 0 || t === 1) return { ...(t === 0 ? start : end) };
  const p: Vec8 = {
    x: start.x + (end.x - start.x) * t,
    y: start.y + (end.y - start.y) * t,
    z: start.z + (end.z - start.z) * t,
    a: axis(start.a, end.a, t), b: axis(start.b, end.b, t), c: axis(start.c, end.c, t),
    u: axis(start.u, end.u, t), v: axis(start.v, end.v, t),
  };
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

export function samplePreviewArc(segment: ArcSegment, toleranceMm: number, maxAngle?: number, fraction = 1): Vec8[] {
  const m = preparePreviewArc(segment);
  const end = fraction === 1 ? segment.end : evaluateMotion(m, fraction);
  const { radius, endRadius, sweep } = m.arc!;
  const r = Math.max(radius, endRadius);
  const steps = r < 1e-9 ? 1 : previewChordSteps(r, sweep * fraction, toleranceMm, maxAngle);
  const points = [segment.start];
  for (let i = 1; i < steps; i++) points.push(evaluateMotion(m, fraction * i / steps));
  points.push(end);
  return points;
}

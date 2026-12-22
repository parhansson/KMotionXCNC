import { expect, it } from 'vitest';
import type { ArcSegment } from '@kmxcnc/igm';
import { cutProgress, cylindricalPose, evaluateMotion, interpolateAxes, prepareMotion, rotarySpan, sampleHelix, samplePreviewCurve, sliceMotion } from './index';

const start = { x: 2, y: 0, z: 0, a: 0, b: -10, u: 1 };
const end = { ...start, z: -6, a: 1080, b: 10, c: -720, u: 5, v: 8 };
const arc: ArcSegment = {
  type: 'arc', kind: 'cut', layer: 'ops', plane: 'XY', clockwise: false,
  start, end, center: { x: 0, y: 0, z: 0 }, toolNumber: 3,
  sourceRef: { source: 'heidenhain', key: 'CP', line: 42 },
};

it('retains the original block and unwrapped axes through nested slices and worker transfer', () => {
  const motion = prepareMotion(arc, 2);
  const part = sliceMotion(sliceMotion(motion, 0, 0.5), 0.5, 1);
  expect(part.segment).toBe(arc);
  const copy = structuredClone(part);
  expect(copy.segment.sourceRef).toEqual(arc.sourceRef);
  expect(evaluateMotion(copy, 0).y).toBeCloseTo(-2);
  expect(evaluateMotion(copy, 1)).toMatchObject({ x: -2, z: -3, a: 540, b: 0, c: -360, u: 3, v: 4 });
  expect(evaluateMotion(motion, 1)).toEqual(end);
});

it.each([true, false])('keeps pitch and direction through a partial three-turn helix (CW=%s)', clockwise => {
  const m = prepareMotion({ ...arc, clockwise }, 2);
  const points = sampleHelix(sliceMotion(m, 0, 0.75), 0.004);
  expect(points.at(-1)!.y).toBeCloseTo(clockwise ? -2 : 2);
  expect(points.at(-1)!.z).toBeCloseTo(-4.5);
  for (const p of points) {
    const angle = (clockwise ? 1 : -1) * Math.PI * p.z;
    expect(p.x).toBeCloseTo(2 * Math.cos(angle), 9);
    expect(p.y).toBeCloseTo(2 * Math.sin(angle), 9);
  }
  expect(() => sampleHelix(m, 0.004, 3)).toThrow(/budget/);
});

it('keeps a pure rotary line and rejects invalid intervals', () => {
  const line = prepareMotion({ ...arc, type: 'line', end: { ...start, a: 1080 } });
  expect(evaluateMotion(line, 0.5).a).toBe(540);
  expect(() => sliceMotion(line, 0.8, 0.1)).toThrow();
  expect(() => evaluateMotion(line, NaN)).toThrow();
  expect(() => prepareMotion(arc, -1)).toThrow();
});

it.each(['ZX', 'YZ'] as const)('uses right-handed %s axes with clockwise motion', plane => {
  const p = { x: 0, y: 0, z: 2 };
  const m = prepareMotion({ ...arc, plane, clockwise: true, start: p, end: p });
  expect(evaluateMotion(m, 0.25)[plane === 'ZX' ? 'x' : 'y']).toBeCloseTo(plane === 'ZX' ? -2 : 2);
});

it('evaluates a cubic and a weighted spline on a non-unit knot interval', () => {
  const p = { x: 0, y: 0, z: 0 };
  const q = { x: 1, y: 2, z: 0 };
  const last = { ...start, a: 360 };
  const bezier = prepareMotion({ ...arc, type: 'bezier', start: p, end: last, cp1: q, cp2: q });
  expect(evaluateMotion(bezier, 0.5)).toMatchObject({ x: 1, y: 1.5, a: 180 });
  const spline = prepareMotion({ ...arc, type: 'spline', start: p, end: last, degree: 2,
    knots: [5, 5, 5, 9, 9, 9], weights: [1, 2, 1], controlPoints: [p, q, last] });
  expect(evaluateMotion(spline, 0.5).y).toBeCloseTo(4 / 3);
  for (const motion of [bezier, spline]) {
    const seg = motion.segment;
    if (seg.type !== 'bezier' && seg.type !== 'spline') throw new Error('test fixture');
    const pts = samplePreviewCurve(seg, 0.01, 0.37);
    expect(pts.length).toBeGreaterThan(2);
    expect(pts.at(-1)).toEqual(evaluateMotion(motion, 0.37));
    expect(pts.every(p => (p.a ?? 0) <= 360 * 0.37)).toBe(true);
  }
});

it('counts only completed blocks at boundaries and retains the preceding tool', () => {
  expect(cutProgress(4, 0)).toMatchObject({ cutLimit: 0, index: 0, fraction: 0 });
  expect(cutProgress(4, 0.5)).toMatchObject({ cutLimit: 2, index: 1, fraction: 1 });
  expect(cutProgress(4, 0.625)).toEqual({ fullCount: 2, partial: 0.5, cutLimit: 3, index: 2, fraction: 0.5 });
  expect(cutProgress(4, 1)).toMatchObject({ cutLimit: 4, index: 3, fraction: 1 });
  expect(() => cutProgress(4, NaN)).toThrow();
});

it('distinguishes omitted axes from programmed zero through the endpoint', () => {
  const q = { x: 0, y: 1, z: 2, a: 450, b: -30 };
  const r = { x: 0, y: 1, z: 2, a: 0, b: undefined };
  expect(rotarySpan(q, r)).toBe(450);
  expect(interpolateAxes(q, r, 1)).toMatchObject({ a: 0, b: -30 });
  expect(interpolateAxes(q, r, 0.5)).toMatchObject({ a: 225, b: -30 });
  expect(cylindricalPose(q, 10).tip.y).toBeCloseTo(-12);
});

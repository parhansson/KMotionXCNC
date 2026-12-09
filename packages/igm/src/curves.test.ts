import { describe, expect, it } from 'vitest';
import {
  cloneIgmDocument,
  computeBounds,
  computeSegmentLength,
  evaluateBezierPoint,
  flattenCurves,
  hasCurveSegments,
  igmToSvg,
  sampleBezier,
  sampleSpline,
  type BezierSegment,
  type IgmDocument,
  type SplineSegment,
} from './index';

describe('IGM first-class Bezier & Spline curves', () => {
  const bezier: BezierSegment = {
    id: 'b1',
    type: 'bezier',
    kind: 'geometry',
    start: { x: 0, y: 0, z: 0 },
    cp1: { x: 10, y: 20, z: 0 },
    cp2: { x: 30, y: 20, z: 0 },
    end: { x: 40, y: 0, z: 0 },
    layer: 'curves',
  };

  const spline: SplineSegment = {
    id: 's1',
    type: 'spline',
    kind: 'geometry',
    start: { x: 0, y: 0, z: 0 },
    end: { x: 30, y: 0, z: 0 },
    degree: 3,
    controlPoints: [
      { x: 0, y: 0, z: 0 },
      { x: 10, y: 15, z: 0 },
      { x: 20, y: -15, z: 0 },
      { x: 30, y: 0, z: 0 },
    ],
    layer: 'curves',
  };

  it('evaluates and adaptively samples cubic Bezier segments', () => {
    const mid = evaluateBezierPoint(bezier.start, bezier.cp1, bezier.cp2, bezier.end, 0.5);
    expect(mid.x).toBeCloseTo(20, 6);
    expect(mid.y).toBeCloseTo(15, 6);

    const coarse = sampleBezier(bezier, 0.5);
    const fine = sampleBezier(bezier, 0.01);
    expect(fine.length).toBeGreaterThan(coarse.length);
    expect(coarse[0]).toEqual({ x: 0, y: 0, z: 0 });
    expect(coarse[coarse.length - 1]).toEqual({ x: 40, y: 0, z: 0 });

    const len = computeSegmentLength(bezier);
    expect(len).toBeGreaterThan(40);
    expect(len).toBeLessThan(65);
  });

  it('computes accurate bounds, clones, and flattens Bezier and Spline documents', () => {
    const doc: IgmDocument = {
      version: 1,
      units: 'mm',
      executable: false,
      layers: [{ id: 'curves', name: 'Curves', visible: true, segments: [bezier, spline] }],
      bounds: computeBounds([bezier, spline]),
    };

    expect(hasCurveSegments(doc)).toBe(true);
    expect(doc.bounds.min.x).toBeCloseTo(0, 3);
    expect(doc.bounds.max.x).toBeCloseTo(40, 3);
    expect(doc.bounds.max.y).toBeCloseTo(15, 1);
    expect(doc.bounds.min.y).toBeLessThan(-3);

    const cloned = cloneIgmDocument(doc);
    expect(cloned.layers[0]!.segments).toHaveLength(2);
    expect(cloned.layers[0]!.segments[0]!.type).toBe('bezier');
    expect(cloned.layers[0]!.segments[1]!.type).toBe('spline');

    const flat = flattenCurves(doc, { toleranceMm: 0.05 });
    expect(hasCurveSegments(flat)).toBe(false);
    expect(flat.layers[0]!.segments.length).toBeGreaterThan(10);
    expect(flat.layers[0]!.segments.every((s) => s.type === 'line')).toBe(true);
    // Flattening an already-flat document returns the exact same reference
    expect(flattenCurves(flat)).toBe(flat);
  });

  it('samples B-splines and exports curves to 1:1 mm SVG via igmToSvg', () => {
    const pts = sampleSpline(spline, 0.05);
    expect(pts.length).toBeGreaterThan(6);
    expect(pts[0]!.x).toBeCloseTo(0, 6);
    expect(pts[pts.length - 1]!.x).toBeCloseTo(30, 6);

    const doc: IgmDocument = {
      version: 1,
      units: 'mm',
      executable: false,
      layers: [{ id: 'curves', name: 'Curves', visible: true, segments: [bezier, spline] }],
      bounds: computeBounds([bezier, spline]),
    };

    const svg = igmToSvg(doc, { padding: 4 });
    expect(svg).toMatch(/^<svg\s[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    expect(svg).toContain('id="curves"');
    // Native cubic Bezier command in SVG output
    expect(svg).toContain('C');
    expect(svg).not.toContain('NaN');
  });
});

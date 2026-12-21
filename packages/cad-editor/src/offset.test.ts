import { describe, expect, it } from 'vitest';
import {
  createEmptyDocument,
  type ArcSegment,
  type IgmDocument,
  type LineSegment,
} from '@kmxcnc/igm';
import { offsetSegments } from './offset.js';

function makeRectDoc(): { doc: IgmDocument; ids: Set<string> } {
  const doc = createEmptyDocument(false);
  const segs: LineSegment[] = [
    { id: 'r1', type: 'line', kind: 'geometry', layer: 'default', start: { x: 0, y: 0, z: 0 }, end: { x: 40, y: 0, z: 0 } },
    { id: 'r2', type: 'line', kind: 'geometry', layer: 'default', start: { x: 40, y: 0, z: 0 }, end: { x: 40, y: 20, z: 0 } },
    { id: 'r3', type: 'line', kind: 'geometry', layer: 'default', start: { x: 40, y: 20, z: 0 }, end: { x: 0, y: 20, z: 0 } },
    { id: 'r4', type: 'line', kind: 'geometry', layer: 'default', start: { x: 0, y: 20, z: 0 }, end: { x: 0, y: 0, z: 0 } },
  ];
  doc.layers.push({ id: 'default', name: 'Default', visible: true, segments: segs });
  return { doc, ids: new Set(['r1', 'r2', 'r3', 'r4']) };
}

describe('offsetSegments (2D CAD Parallel Offset)', () => {
  it('offsets a closed rectangle outward (+dist) and inward (-dist)', () => {
    const { doc, ids } = makeRectDoc();

    const out = offsetSegments(doc, ids, { distanceMm: 2, keepOriginal: true });
    expect(out.error).toBeUndefined();
    expect(out.createdIds.length).toBeGreaterThanOrEqual(4);
    const outSegs = out.doc.layers[0]!.segments.filter((s) => s.id !== undefined && out.createdIds.includes(s.id));
    // Original 4 segments preserved
    expect(out.doc.layers[0]!.segments.length).toBe(4 + outSegs.length);
    // Outward offset of 40x20 rect by +2 mm -> [-2, 42] x [-2, 22] with round corners (exact arcs!)
    const xs = outSegs.flatMap((s) => [s.start.x, s.end.x]);
    const ys = outSegs.flatMap((s) => [s.start.y, s.end.y]);
    expect(Math.min(...xs)).toBeCloseTo(-2, 2);
    expect(Math.max(...xs)).toBeCloseTo(42, 2);
    expect(Math.min(...ys)).toBeCloseTo(-2, 2);
    expect(Math.max(...ys)).toBeCloseTo(22, 2);
    // Outward offset of sharp corners produces exact corner arcs
    expect(outSegs.some((s) => s.type === 'arc')).toBe(true);

    const inward = offsetSegments(doc, ids, { distanceMm: -3, keepOriginal: false });
    expect(inward.error).toBeUndefined();
    expect(inward.createdIds.length).toBe(4);
    // Originals removed when keepOriginal is false
    expect(inward.doc.layers[0]!.segments.length).toBe(4);
    const inSegs = inward.doc.layers[0]!.segments;
    const inXs = inSegs.flatMap((s) => [s.start.x, s.end.x]);
    const inYs = inSegs.flatMap((s) => [s.start.y, s.end.y]);
    expect(Math.min(...inXs)).toBeCloseTo(3, 2);
    expect(Math.max(...inXs)).toBeCloseTo(37, 2);
    expect(Math.min(...inYs)).toBeCloseTo(3, 2);
    expect(Math.max(...inYs)).toBeCloseTo(17, 2);
  });

  it('preserves exact ArcSegments when offsetting a filleted contour inward', () => {
    const doc = createEmptyDocument(false);
    // 40x20 rectangle with an R5 fillet at (40, 20) -> center (35, 15)
    doc.layers.push({
      id: 'default',
      name: 'Default',
      visible: true,
      segments: [
        { id: 'f1', type: 'line', kind: 'geometry', layer: 'default', start: { x: 0, y: 0, z: 0 }, end: { x: 40, y: 0, z: 0 } },
        { id: 'f2', type: 'line', kind: 'geometry', layer: 'default', start: { x: 40, y: 0, z: 0 }, end: { x: 40, y: 15, z: 0 } },
        {
          id: 'f3',
          type: 'arc',
          kind: 'geometry',
          layer: 'default',
          start: { x: 40, y: 15, z: 0 },
          end: { x: 35, y: 20, z: 0 },
          center: { x: 35, y: 15, z: 0 },
          clockwise: false,
          plane: 'XY',
        } as ArcSegment,
        { id: 'f4', type: 'line', kind: 'geometry', layer: 'default', start: { x: 35, y: 20, z: 0 }, end: { x: 0, y: 20, z: 0 } },
        { id: 'f5', type: 'line', kind: 'geometry', layer: 'default', start: { x: 0, y: 20, z: 0 }, end: { x: 0, y: 0, z: 0 } },
      ],
    });

    const res = offsetSegments(doc, new Set(['f1', 'f2', 'f3', 'f4', 'f5']), { distanceMm: -2, keepOriginal: false });
    expect(res.error).toBeUndefined();
    const arcs = res.doc.layers[0]!.segments.filter((s): s is ArcSegment => s.type === 'arc');
    expect(arcs.length).toBe(1);
    // R5 fillet offset inward by 2 mm -> exact R3 arc centered at (35, 15)
    const arc = arcs[0]!;
    expect(arc.center.x).toBeCloseTo(35, 2);
    expect(arc.center.y).toBeCloseTo(15, 2);
    const r = Math.hypot(arc.start.x - arc.center.x, arc.start.y - arc.center.y);
    expect(r).toBeCloseTo(3, 2);
  });

  it('offsets a full circle analytically', () => {
    const doc = createEmptyDocument(false);
    const circle: ArcSegment = {
      id: 'c1',
      type: 'arc',
      kind: 'geometry',
      layer: 'default',
      start: { x: 20, y: 10, z: 0 },
      end: { x: 20, y: 10, z: 0 },
      center: { x: 10, y: 10, z: 0 },
      clockwise: false,
      plane: 'XY',
    };
    doc.layers.push({ id: 'default', name: 'Default', visible: true, segments: [circle] });

    const out = offsetSegments(doc, new Set(['c1']), { distanceMm: 2.5, keepOriginal: false });
    expect(out.error).toBeUndefined();
    expect(out.createdIds.length).toBe(1);
    const newCircle = out.doc.layers[0]!.segments[0] as ArcSegment;
    expect(newCircle.type).toBe('arc');
    expect(newCircle.center.x).toBeCloseTo(10, 3);
    expect(newCircle.center.y).toBeCloseTo(10, 3);
    const newR = Math.hypot(newCircle.start.x - newCircle.center.x, newCircle.start.y - newCircle.center.y);
    expect(newR).toBeCloseTo(12.5, 3);
  });

  it('offsets an open chain left (+dist) and right (-dist)', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push({
      id: 'default',
      name: 'Default',
      visible: true,
      segments: [
        { id: 'l1', type: 'line', kind: 'geometry', layer: 'default', start: { x: 0, y: 0, z: 0 }, end: { x: 20, y: 0, z: 0 } },
      ],
    });

    // Travel from (0,0) -> (20,0) is +X: left is +Y, right is -Y
    const left = offsetSegments(doc, new Set(['l1']), { distanceMm: 5, keepOriginal: false });
    expect(left.error).toBeUndefined();
    expect(left.createdIds.length).toBe(1);
    const leftSeg = left.doc.layers[0]!.segments[0] as LineSegment;
    expect(leftSeg.start.y).toBeCloseTo(5, 2);
    expect(leftSeg.end.y).toBeCloseTo(5, 2);

    const right = offsetSegments(doc, new Set(['l1']), { distanceMm: -5, keepOriginal: false });
    expect(right.error).toBeUndefined();
    expect(right.createdIds.length).toBe(1);
    const rightSeg = right.doc.layers[0]!.segments[0] as LineSegment;
    expect(rightSeg.start.y).toBeCloseTo(-5, 2);
    expect(rightSeg.end.y).toBeCloseTo(-5, 2);
  });
});

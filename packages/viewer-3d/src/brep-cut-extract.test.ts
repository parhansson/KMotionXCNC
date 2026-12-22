import { describe, expect, it } from 'vitest';
import { createEmptyDocument } from '@kmxcnc/igm';
import { extractBRepToolVolumesFromIgm } from './brep-cut-extract';
import { buildParametricAxialProfile, evaluateToolProfileZ } from '@kmxcnc/machining-geometry/tools';

describe('extractBRepToolVolumesFromIgm', () => {
  it.each(['tslot', 'dovetail'] as const)('extracts the %s head on lines and partial arcs but rejects ramps and tight arcs', type => {
    const doc = createEmptyDocument(true);
    doc.stock = { type: 'box', min: { x: -10, y: -10, z: -10 }, max: { x: 10, y: 10, z: 0 } };
    doc.tools = [{ number: 1, type, diameter: 8, length: 30, headHeight: 3, neckDiameter: 4 }];
    const line = { type: 'line' as const, kind: 'cut' as const, layer: 'cut', toolNumber: 1,
      start: { x: -4, y: 0, z: -6 }, end: { x: 4, y: 0, z: -6 } };
    doc.layers = [{ id: 'cut', name: 'cut', visible: true, segments: [line] }];
    const run = () => extractBRepToolVolumesFromIgm(doc, { strict: true, progress: 0.5 });
    expect(run().cuts[0]).toMatchObject({ toolType: type, radiusMm: 4, headHeightMm: 3,
      topRadiusMm: type === 'tslot' ? 4 : 2, p1: { x: 0, y: 0, z: -6 } });
    doc.layers[0]!.segments = [{ ...line, end: { ...line.end, z: -4 } }];
    expect(run).toThrow(/Unsupported/);
    doc.layers[0]!.segments = [{ ...line, type: 'arc', plane: 'XY', center: { x: 0, y: 0 }, clockwise: true }];
    expect(run).toThrow(/Unsupported/);
    const start = { x: 7, y: 0, z: -6 };
    const circle = { ...line, type: 'arc' as const, plane: 'XY' as const, center: { x: 0, y: 0 },
      clockwise: true, start, end: start };
    doc.layers[0]!.segments = [circle];
    expect(run().cuts[0]).toMatchObject({ p1: { x: -7, z: -6 }, arc: { clockwise: true },
      headHeightMm: 3, lengthMm: 3, topRadiusMm: type === 'tslot' ? 4 : 2 });
    doc.layers[0]!.segments = [{ ...circle, end: { ...start, z: -5 } }];
    expect(run).toThrow(/Unsupported/);
  });
  it('stops Standard at the native cubic parameter and rejects unsupported orientations', () => {
    const doc = createEmptyDocument(true);
    doc.stock = { type: 'box', min: { x: -10, y: -10, z: -10 }, max: { x: 10, y: 10, z: 0 } };
    doc.tools = [{ number: 1, type: 'flat', diameter: 2, length: 20 }];
    const curve = {
      type: 'bezier' as const, kind: 'cut' as const, layer: 'cut', toolNumber: 1,
      start: { x: 0, y: 0, z: -1 }, cp1: { x: 0, y: 8, z: -1 },
      cp2: { x: 0, y: 8, z: -1 }, end: { x: 8, y: 0, z: -1 },
    };
    doc.layers = [{ id: 'cut', name: 'cut', visible: true, segments: [curve] }];
    const run = (strict: boolean) => extractBRepToolVolumesFromIgm(doc, { progress: 0.5, strict });
    expect(run(false).cuts.at(-1)!.p1).toMatchObject({ x: 1, y: 6, z: -1 });
    expect(() => run(true)).toThrow(/inside this curve/);
    doc.layers[0]!.segments = [{ ...curve, type: 'line', end: { ...curve.end, b: 90 } }];
    for (const strict of [false, true]) expect(() => run(strict)).toThrow(/Rotary/);
  });
  it('never sends a changing-radius XY sweep to the circular STEP builder', () => {
    const doc = createEmptyDocument(true);
    doc.stock = { type: 'box', min: { x: -10, y: -10, z: -10 }, max: { x: 10, y: 10, z: 0 } };
    doc.tools = [{ number: 1, type: 'flat', diameter: 2, length: 20 }];
    doc.layers.push({ id: 'ops', name: 'Ops', visible: true, segments: [{
      type: 'arc', kind: 'cut', layer: 'ops', toolNumber: 1, plane: 'XY', clockwise: false,
      start: { x: 2, y: 0, z: -1 }, end: { x: -6, y: 0, z: -1 }, center: { x: 0, y: 0 },
    }] });
    expect(() => extractBRepToolVolumesFromIgm(doc, { strict: true })).toThrow(/constant radius/);
    const { cuts } = extractBRepToolVolumesFromIgm(doc, { progress: 0.5 });
    expect(cuts.every(c => !c.arc)).toBe(true);
    expect(cuts.at(-1)!.p1.y).toBeCloseTo(4);
  });
  it('linearizes a helix around its centre, never as an axial plunge', () => {
    const doc = createEmptyDocument(true);
    doc.stock = { type: 'box', min: { x: -10, y: -10, z: -10 }, max: { x: 10, y: 10, z: 0 } };
    doc.tools = [{ number: 1, type: 'flat', diameter: 2, length: 20 }];
    doc.layers.push({ id: 'ops', name: 'Ops', visible: true, segments: [{
      type: 'arc', kind: 'cut', layer: 'ops', toolNumber: 1, plane: 'XY', clockwise: false,
      start: { x: 5, y: 0, z: -1 }, end: { x: 5, y: 0, z: -5 }, center: { x: 0, y: 0 },
    }] });
    const full = extractBRepToolVolumesFromIgm(doc);
    expect(full.cuts.some(c => c.p1.x < -4.9)).toBe(true);
    expect(full.cuts.at(-1)!.p1.z).toBe(-5);
    const part = extractBRepToolVolumesFromIgm(doc, { progress: 0.25 });
    expect(part.cuts.at(-1)!.p1.y).toBeCloseTo(5);
    expect(part.cuts.at(-1)!.p1.z).toBeCloseTo(-2);
    const strict = extractBRepToolVolumesFromIgm(doc, { strict: true, progress: 0.25 });
    expect(strict.cuts.at(-1)!.p1).toEqual(part.cuts.at(-1)!.p1);
    for (const { p0, p1 } of strict.cuts) {
      expect(5 - Math.hypot(p0.x + p1.x, p0.y + p1.y) / 2).toBeLessThanOrEqual(0.004);
    }
  });

  it('retains the included angle through a partial V-cut and matches both simulation profiles', () => {
    const doc = createEmptyDocument(true);
    const tool = { number: 1, type: 'vbit' as const, diameter: 6, length: 30, tipAngleDeg: 60 };
    doc.tools = [tool];
    doc.stock = { type: 'box', min: { x: 0, y: 0, z: -10 }, max: { x: 30, y: 30, z: 0 } };
    doc.layers.push({ id: 'ops', name: 'Ops', visible: true, segments: [{
      id: 'v', type: 'line', kind: 'cut', layer: 'ops', toolNumber: 1,
      start: { x: 5, y: 5, z: -2 }, end: { x: 25, y: 5, z: -2 },
    }] });
    for (const strict of [false, true]) {
      expect(extractBRepToolVolumesFromIgm(doc, { strict, progress: 0.5 }).cuts)
        .toMatchObject([{ toolType: 'vbit', tipAngleDeg: 60, tipHeightMm: expect.closeTo(3 * Math.sqrt(3), 9), p1: { x: 15 } }]);
    }
    expect(evaluateToolProfileZ(tool, 1)).toBeCloseTo(Math.sqrt(3));
    expect(buildParametricAxialProfile(tool, 3, 6, 7)![1]).toBeCloseTo(1 / Math.sqrt(3));
  });

  it('culls air cuts, merges consecutive collinear cuts, and preserves planar XY arcs', () => {
    const doc = createEmptyDocument(true);
    doc.stock = {
      type: 'box',
      min: { x: 0, y: 0, z: -10 },
      max: { x: 50, y: 50, z: 0 },
    };
    doc.tools = [
      { number: 1, type: 'flat', diameter: 6, length: 30 },
    ];
    doc.layers.push({
      id: 'ops',
      name: 'Ops',
      visible: true,
      segments: [
        // Air cut above stock -> culled
        {
          id: 'air',
          type: 'line',
          kind: 'cut',
          layer: 'ops',
          toolNumber: 1,
          start: { x: 5, y: 5, z: 2 },
          end: { x: 25, y: 5, z: 2 },
        },
        // Two consecutive collinear horizontal cuts -> merged into one
        {
          id: 'c1',
          type: 'line',
          kind: 'cut',
          layer: 'ops',
          toolNumber: 1,
          start: { x: 5, y: 10, z: -3 },
          end: { x: 15, y: 10, z: -3 },
        },
        {
          id: 'c2',
          type: 'line',
          kind: 'cut',
          layer: 'ops',
          toolNumber: 1,
          start: { x: 15, y: 10, z: -3 },
          end: { x: 30, y: 10, z: -3 },
        },
        // Planar XY arc -> preserved with exact arc descriptor
        {
          id: 'a1',
          type: 'arc',
          kind: 'cut',
          layer: 'ops',
          plane: 'XY',
          toolNumber: 1,
          start: { x: 30, y: 10, z: -3 },
          end: { x: 20, y: 20, z: -3 },
          center: { x: 20, y: 10, z: -3 },
          clockwise: false,
        },
      ],
    });

    const job = extractBRepToolVolumesFromIgm(doc);
    expect(job.stock.type).toBe('box');
    expect(job.rawCutCount).toBe(4);
    expect(job.cuts).toHaveLength(2);
    expect(job.cuts[0]!.p0).toEqual({ x: 5, y: 10, z: -3 });
    expect(job.cuts[0]!.p1).toEqual({ x: 30, y: 10, z: -3 });
    expect(job.cuts[0]!.radiusMm).toBe(3);
    expect(job.cuts[1]!.arc).toEqual({
      center: { x: 20, y: 10, z: -3 },
      clockwise: false,
    });
    doc.tools = [{ number: 1, type: 'bullnose', diameter: 6, cornerRadius: 2.95, length: 30 }];
    const exact = extractBRepToolVolumesFromIgm(doc, { strict: true });
    expect(exact.cuts).toHaveLength(3);
    expect(exact.cuts.every(c => c.cornerRadiusMm === 2.95)).toBe(true);
    expect(extractBRepToolVolumesFromIgm(doc, { progress: 0 }).cuts).toEqual([]);
    const midLine = extractBRepToolVolumesFromIgm(doc, { progress: 0.375 });
    expect(midLine.cuts).toHaveLength(1);
    expect(midLine.cuts[0]!.p1).toEqual({ x: 10, y: 10, z: -3 });
    const midArc = extractBRepToolVolumesFromIgm(doc, { strict: true, progress: 0.875 });
    expect(midArc.cuts[2]!.arc).toEqual(job.cuts[1]!.arc);
    expect(midArc.cuts[2]!.p1.x).toBeCloseTo(20 + 10 * Math.SQRT1_2);
    expect(midArc.cuts[2]!.p1.y).toBeCloseTo(10 + 10 * Math.SQRT1_2);
    expect(extractBRepToolVolumesFromIgm(doc, { strict: true, progress: 1 })).toEqual(exact);
  });
});

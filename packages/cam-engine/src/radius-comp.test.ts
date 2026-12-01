import { describe, expect, it } from 'vitest';
import type { IgmTool } from '@kmxcnc/igm';
import {
  PROGRAMMED_CONTOUR_LAYER_ID,
  applyRadiusCompensation,
  hasRadiusCompensation,
  parseGcodeToIgm,
  parseHeidenhainToIgm,
} from './index';

describe('2D Cutter Radius Compensation (G41/G42/G40 & Heidenhain RL/RR/R0)', () => {
  it('offsets G41/G42 G-code square contour with outside rolling arcs and preserves original contour layer', () => {
    // Clockwise square (0,0)->(40,0)->(40,-40)->(0,-40)->(0,0) with G41 (left = outside)
    const gcode = [
      'G21 G90',
      'T1 M6',
      'G0 X0 Y0 Z5',
      'G1 Z-2 F300',
      'G41 G1 X40 Y0 F500',
      'G1 X40 Y-40',
      'G1 X0 Y-40',
      'G1 X0 Y0',
      'G40 G1 X-10 Y10',
      'M30',
    ].join('\n');

    const raw = parseGcodeToIgm(gcode);
    expect(hasRadiusCompensation(raw)).toBe(true);

    const tools: IgmTool[] = [{ number: 1, type: 'flat', diameter: 10, length: 40 }]; // radius = 5mm
    const res = applyRadiusCompensation(raw, { tools });

    expect(res.compensated).toBe(true);
    expect(res.warnings).toHaveLength(0);

    // Original contour layer preserved as 'geometry'
    const contourLayer = res.document.layers.find((l) => l.id === PROGRAMMED_CONTOUR_LAYER_ID);
    expect(contourLayer).toBeDefined();
    expect(contourLayer!.segments.length).toBe(4);
    expect(contourLayer!.segments.every((s) => s.kind === 'geometry')).toBe(true);

    // Compensated bounds should expand outward by tool radius (5mm): Y up to +5, X up to +45, Y down to -45, X down to -5
    const cutLayer = res.document.layers[0]!;
    const cutArcs = cutLayer.segments.filter((s) => s.type === 'arc');
    // 3 outside 90-degree corners rolled with G17 arcs
    expect(cutArcs.length).toBe(3);
    expect(res.document.bounds.max.x).toBeCloseTo(45, 2);
    expect(res.document.bounds.min.y).toBeCloseTo(-45, 2);
  });

  it('offsets Heidenhain Klartext RL/RR arcs and warns on inner-arc gouge', () => {
    const klartext = [
      '0 BEGIN PGM CIRCLE MM',
      '1 TOOL CALL 1 Z S6000',
      '2 CC X0 Y0',
      '3 L X20 Y0 RL F400',
      '4 C X20 Y0 DR+ RL', // CCW circle R=20, RL = inward -> offset R = 20 - 5 = 15
      '5 L X0 Y0 R0',
      '6 END PGM CIRCLE MM',
    ].join('\n');

    const raw = parseHeidenhainToIgm(klartext, { toolDiameter: 10 }).document;
    expect(hasRadiusCompensation(raw)).toBe(true);

    const res = applyRadiusCompensation(raw, {
      tools: [{ number: 1, type: 'flat', diameter: 10, length: 40 }],
    });
    expect(res.compensated).toBe(true);
    expect(res.warnings).toHaveLength(0);

    const compArc = res.document.layers[0]!.segments.find((s) => s.type === 'arc');
    expect(compArc).toBeDefined();
    if (compArc && compArc.type === 'arc') {
      const rOff = Math.hypot(compArc.start.x - compArc.center.x, compArc.start.y - compArc.center.y);
      expect(rOff).toBeCloseTo(15, 2);
    }

    // Now test with a huge 50mm tool (radius 25 > arc radius 20) -> gouge warning
    const gougeRes = applyRadiusCompensation(raw, {
      tools: [{ number: 1, type: 'flat', diameter: 50, length: 40 }],
    });
    expect(gougeRes.warnings.length).toBeGreaterThan(0);
    expect(gougeRes.warnings[0]).toMatch(/exceeds inner arc radius/i);
  });

  it('trims inside line-line corners to their exact offset intersection', () => {
    // CCW L-shape (inside corner at (20,0)) with G41 (left = inside)
    const gcode = [
      'G21 G90',
      'T1 M6',
      'G0 X0 Y0',
      'G41 G1 X20 Y0 F500',
      'G1 X20 Y20',
      'G40 G1 X10 Y20',
      'M30',
    ].join('\n');

    const raw = parseGcodeToIgm(gcode);
    const res = applyRadiusCompensation(raw, {
      tools: [{ number: 1, type: 'flat', diameter: 8, length: 30 }], // r = 4mm
    });
    expect(res.compensated).toBe(true);

    const cutSegs = res.document.layers[0]!.segments;
    // The trimmed corner intersection of y=+4 and x=16 is (16, 4)
    const hasCornerIntersection = cutSegs.some(
      (s) => Math.abs(s.end.x - 16) < 1e-3 && Math.abs(s.end.y - 4) < 1e-3,
    );
    expect(hasCornerIntersection).toBe(true);
  });
});

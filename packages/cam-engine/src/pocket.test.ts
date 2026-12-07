import { describe, expect, it } from 'vitest';
import {
  buildPocketProgram,
  generatePocketIgm,
  validateParametricPocket,
  type CircPocketSpec,
  type RectPocketSpec,
  type SlotPocketSpec,
} from './pocket';

describe('Level 1 Parametric Pocketing (cam-engine)', () => {
  it('validates tool fit, corner radius, and depth constraints', () => {
    const tooSmall: RectPocketSpec = {
      kind: 'rect_pocket',
      centerX: 25,
      centerY: 25,
      lengthX: 5,
      widthY: 20,
      cornerRadius: 2,
      toolDiameter: 6,
      surfaceZ: 0,
      depth: 4,
      retractZ: 5,
      stepDown: 2,
      stepOverPct: 50,
      feed: 400,
      plungeFeed: 150,
      clockwise: false,
    };
    const v1 = validateParametricPocket(tooSmall);
    expect(v1.valid).toBe(false);
    expect(v1.errors.some((e) => e.includes('does not fit'))).toBe(true);

    const tightCorner: RectPocketSpec = {
      ...tooSmall,
      lengthX: 30,
      cornerRadius: 2, // < tool radius 3mm -> warning, still valid
    };
    const v2 = validateParametricPocket(tightCorner);
    expect(v2.valid).toBe(true);
    expect(v2.warnings.some((w) => w.includes('smaller than tool radius'))).toBe(true);
  });

  it('generates executable 3D IGM toolpath for rectangular pocket with multiple Z passes', () => {
    const spec: RectPocketSpec = {
      kind: 'rect_pocket',
      centerX: 40,
      centerY: 30,
      lengthX: 30,
      widthY: 20,
      cornerRadius: 4,
      toolDiameter: 6,
      surfaceZ: 0,
      depth: 6,
      retractZ: 5,
      stepDown: 3,
      stepOverPct: 50,
      feed: 500,
      plungeFeed: 150,
      clockwise: false,
    };

    const doc = generatePocketIgm(spec);
    expect(doc.executable).toBe(true);
    expect(doc.layers).toHaveLength(1);
    const cutSegs = doc.layers[0]!.segments.filter((s) => s.kind === 'cut');
    expect(cutSegs.length).toBeGreaterThan(10);
    // 30x20 centered at (40,30) with D=6 (R=3) => tool center in X:[28,52], Y:[23,37], Z down to -6
    expect(doc.bounds.min.x).toBeCloseTo(28, 3);
    expect(doc.bounds.max.x).toBeCloseTo(52, 3);
    expect(doc.bounds.min.y).toBeCloseTo(23, 3);
    expect(doc.bounds.max.y).toBeCloseTo(37, 3);
    expect(doc.bounds.min.z).toBeCloseTo(-6, 3);
    expect(doc.layers[0]!.segments.every((s) => Boolean(s.id))).toBe(true);
  });

  it('generates executable 3D IGM toolpath for circular pocket and slot', () => {
    const circSpec: CircPocketSpec = {
      kind: 'circ_pocket',
      centerX: 50,
      centerY: 50,
      diameter: 24,
      toolDiameter: 6,
      surfaceZ: 0,
      depth: 4,
      retractZ: 5,
      stepDown: 2,
      stepOverPct: 50,
      feed: 400,
      plungeFeed: 120,
      clockwise: false,
    };
    const circDoc = generatePocketIgm(circSpec);
    expect(circDoc.executable).toBe(true);
    expect(circDoc.bounds.min.z).toBeCloseTo(-4, 3);
    // Outer radius 12 - tool radius 3 = 9mm around (50,50) => [41, 59]
    expect(circDoc.bounds.min.x).toBeCloseTo(41, 2);
    expect(circDoc.bounds.max.x).toBeCloseTo(59, 2);

    const slotSpec: SlotPocketSpec = {
      kind: 'slot',
      centerX: 20,
      centerY: 10,
      length: 30,
      width: 8,
      angleDeg: 0,
      toolDiameter: 6,
      surfaceZ: 0,
      depth: 3,
      retractZ: 5,
      stepDown: 1.5,
      stepOverPct: 50,
      feed: 350,
      plungeFeed: 100,
      clockwise: false,
    };
    const slotDoc = generatePocketIgm(slotSpec);
    expect(slotDoc.executable).toBe(true);
    expect(slotDoc.bounds.min.z).toBeCloseTo(-3, 3);

    // Semantic IgmProgram retains the native cycle op for dialect emitters
    const prog = buildPocketProgram(circSpec, 'MY_POCKET');
    expect(prog.main.some((op) => op.type === 'cycle' && op.cycle.kind === 'circ_pocket')).toBe(true);
  });
});

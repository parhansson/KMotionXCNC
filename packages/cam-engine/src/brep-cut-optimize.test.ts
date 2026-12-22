import { describe, expect, it } from 'vitest';
import { optimizeBRepCuts25D, type OptimizableBRepToolVolume } from './brep-cut-optimize';

describe('optimizeBRepCuts25D', () => {
  it('only subsumes contained ramps after the entire flat cleanup disk has been cut', () => {
    const p0 = { x: 2.5, y: 0, z: -2 }, p1 = { ...p0, x: -2.5 };
    const arc = { center: { x: 0, y: 0, z: -2 }, clockwise: false };
    const a = { p0, p1, arc, toolType: 'flat' as const, radiusMm: 3, lengthMm: 10 };
    const b = { ...a, p0: p1, p1: p0 };
    const ramp = { ...a, arc: undefined, p0: { ...p0, z: -1 } };
    const run = (...cuts: OptimizableBRepToolVolume[]) =>
      optimizeBRepCuts25D(cuts, { fidelity: 'exact', stockMaxZ: 0 }).cuts;
    expect(run(ramp, a)).toEqual([ramp, a]);
    expect(run(ramp, a, b)).toMatchObject([{ radiusMm: 5.5, p0: arc.center, p1: arc.center }]);
    for (const other of [{ ...b, arc: { ...arc, clockwise: true } }, { ...b, lengthMm: 1 },
      { ...b, radiusMm: 2 }, { ...b, p1: { ...p0, z: -3 } }]) {
      expect(run(ramp, a, other)).toEqual([ramp, a, other]);
    }
    for (const left of [{ ...ramp, p0: { ...ramp.p0, x: 2.51 } }, { ...ramp, p1: { ...p1, z: -2.01 } }]) {
      expect(run(left, a, b)).toMatchObject([left, { radiusMm: 5.5 }]);
    }
  });

  const slot: OptimizableBRepToolVolume = {
    p0: { x: 10, y: 10, z: -2 }, p1: { x: 30, y: 10, z: -2 },
    radiusMm: 3, lengthMm: 20, toolType: 'bullnose', cornerRadiusMm: 1.234,
  };

  it('keeps distinct corner radii and never masks a flat pass with a rounded bottom', () => {
    const flat = { ...slot, toolType: 'flat' as const, cornerRadiusMm: undefined,
      p0: { ...slot.p0, z: -1.99 }, p1: { ...slot.p1, z: -1.99 } };
    const cuts = [slot, { ...slot, cornerRadiusMm: 1.235 }, flat];
    const result = optimizeBRepCuts25D(cuts, { stockMaxZ: 0 });
    expect(result.cuts.map(c => c.region2d?.cornerRadiusMm)).toEqual([1.234, 1.235, undefined]);
    expect(result.cuts[0]?.region2d?.maxFilletEdges).toBe(250);
    expect(optimizeBRepCuts25D(cuts, { stockMaxZ: 0, fidelity: 'fast' })
      .cuts[0]?.region2d?.maxFilletEdges).toBe(12);
  });

  it('preserves individual overlapping passes, plunges and order in exact mode', () => {
    const cuts = [slot, { ...slot, p0: { ...slot.p1, z: 1 } }, { ...slot, toolType: 'ball' as const }];
    expect(optimizeBRepCuts25D(cuts, { stockMaxZ: 0, fidelity: 'exact' }).cuts).toEqual(cuts);
  });

  it.each(['fast', 'standard', 'exact'] as const)('preserves distinct cone angles and V grooves in %s', fidelity => {
    const drill = { ...slot, toolType: 'drill' as const, cornerRadiusMm: undefined,
      p0: { ...slot.p1, z: 1 }, tipAngleDeg: 118 };
    const groove = { ...drill, toolType: 'vbit' as const, p0: slot.p0, tipAngleDeg: 60 };
    const cuts = [drill, { ...drill, tipAngleDeg: 90 }, groove];
    const result = optimizeBRepCuts25D(cuts, { stockMaxZ: 0, fidelity });
    expect(result.cuts.map(c => c.tipAngleDeg)).toEqual([118, 90, 60]);
    expect(result.cuts).toContainEqual(groove);
  });

  it('collapses a 6-pass pocket and 5-peck drill hole into 1 region2d + 1 pointed hole', () => {
    const cuts: OptimizableBRepToolVolume[] = [];

    // 6 identical Z-passes of a 20x10 mm pocket (6 * 4 = 24 moves)
    for (const z of [-2, -4, -6, -8, -10, -12]) {
      cuts.push(
        { p0: { x: 10, y: 10, z }, p1: { x: 30, y: 10, z }, radiusMm: 3, lengthMm: 30, toolType: 'flat' },
        { p0: { x: 30, y: 10, z }, p1: { x: 30, y: 20, z }, radiusMm: 3, lengthMm: 30, toolType: 'flat' },
        { p0: { x: 30, y: 20, z }, p1: { x: 10, y: 20, z }, radiusMm: 3, lengthMm: 30, toolType: 'flat' },
        { p0: { x: 10, y: 20, z }, p1: { x: 10, y: 10, z }, radiusMm: 3, lengthMm: 30, toolType: 'flat' },
      );
    }

    // 5-peck drill cycle at (45, 15) down to Z = -15
    for (const z of [-3, -6, -9, -12, -15]) {
      cuts.push({
        p0: { x: 45, y: 15, z: 2 },
        p1: { x: 45, y: 15, z },
        radiusMm: 2.5,
        lengthMm: 30,
        toolType: 'drill',
      });
    }

    const res = optimizeBRepCuts25D(cuts, { stockMaxZ: 0 });
    expect(res.inputCount).toBe(29);
    // 5 shallower pocket passes completely subsumed by Z = -12
    expect(res.subsumedZLevels).toBe(5);
    // Only 1 pointed hole and 1 merged 2D pocket region remain.
    expect(res.cuts).toHaveLength(2);
    expect(res.cuts.filter((c) => !c.region2d)).toHaveLength(1);
    expect(res.cuts.filter((c) => Boolean(c.region2d))).toHaveLength(1);
    const pocket = res.cuts.find((c) => c.region2d)!;
    expect(pocket.region2d!.zBottom).toBe(-12);
  });

  it('preserves stepped shelves as clean un-fragmented regions (avoiding coplanar ring slivers)', () => {
    const cuts: OptimizableBRepToolVolume[] = [
      // Shallow wide shelf at Z = -4 (from X=10..40, Y=10..40)
      { p0: { x: 15, y: 25, z: -4 }, p1: { x: 35, y: 25, z: -4 }, radiusMm: 10, lengthMm: 30, toolType: 'flat' },
      // Deeper narrow pocket at Z = -10 inside the shelf
      { p0: { x: 20, y: 25, z: -10 }, p1: { x: 30, y: 25, z: -10 }, radiusMm: 4, lengthMm: 30, toolType: 'flat' },
    ];

    const res = optimizeBRepCuts25D(cuts, { stockMaxZ: 0 });
    expect(res.subsumedZLevels).toBe(0);
    expect(res.cuts).toHaveLength(2);
    const deep = res.cuts.find((c) => c.region2d?.zBottom === -10);
    const shelf = res.cuts.find((c) => c.region2d?.zBottom === -4);
    expect(deep?.region2d).toBeDefined();
    expect(shelf?.region2d).toBeDefined();
    // Shelf is emitted as a clean solid region (no coplanar inner hole) since (S \ A) \ B === (S \ A) \ (B \ A)
    expect(shelf!.region2d!.holes).toBeUndefined();
  });
});

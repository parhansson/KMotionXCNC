import { describe, expect, it } from 'vitest';
import { optimizeBRepCuts25D, type OptimizableBRepToolVolume } from './brep-cut-optimize';

describe('optimizeBRepCuts25D', () => {
  it('collapses a 6-pass pocket and 5-peck drill hole into 1 region2d + 1 analytical cylinder', () => {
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
    // Only 1 analytical cylinder (drill) + 1 merged 2D pocket region remain!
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

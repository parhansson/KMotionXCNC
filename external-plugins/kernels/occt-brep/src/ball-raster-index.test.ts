import { describe, expect, it } from 'vitest';
import type { BRepToolVolumeSpec } from '@kmxcnc/plugin-sdk';
import { createBallRasterIndex } from './ball-raster.js';

describe('ball sweep neighbourhood', () => {
  const first: BRepToolVolumeSpec = {
    p0: { x: 8, y: 0, z: -2 }, p1: { x: 16, y: 0, z: -2 },
    radiusMm: 3, lengthMm: 60, toolType: 'ball',
  };
  const second = {
    ...first, p0: { x: 20, y: 5, z: -3 }, p1: { x: 10, y: 5, z: -4.1 },
  };

  it('bounds local replay to the nearest three compatible prior overlaps in cut order', () => {
    const shift = (dy: number) => ({
      ...first, p0: { ...first.p0, y: first.p0.y + dy }, p1: { ...first.p1, y: first.p1.y + dy },
    });
    const index = createBallRasterIndex([
      shift(5), shift(-3), shift(100), shift(1), shift(-2), { ...first, radiusMm: 1 },
      { ...first, lengthMm: 10 }, first, shift(0.1),
    ]);
    expect(index.localGroup(7)).toEqual([1, 3, 4, 7]);
    expect(index.localGroup(2)).toEqual([2]);
  });

  it('only considers previously cut lines with the same ball profile', () => {
    for (const other of [
      { ...first, radiusMm: 2 },
      { ...first, toolType: 'flat' as const },
      { ...first, arc: { center: { x: 0, y: 0, z: 0 }, clockwise: true } },
    ]) {
      expect(createBallRasterIndex([other, second, first])(1, 1)).toEqual([]);
    }
  });

  it('finds the same side pole after rotating the raster and adding distant cuts', () => {
    const far = Array.from({ length: 60 }, (_, i) => ({
      ...first, p0: { ...first.p0, x: 100 + i }, p1: { ...first.p1, x: 101 + i },
    }));
    for (const angle of [0, Math.PI / 2, Math.PI / 3]) {
      const rotate = ({ x, y, z }: BRepToolVolumeSpec['p0']) => ({
        x: x * Math.cos(angle) - y * Math.sin(angle), y: x * Math.sin(angle) + y * Math.cos(angle), z,
      });
      const cuts = [first, ...far, second].map(m => ({ ...m, p0: rotate(m.p0), p1: rotate(m.p1) }));
      const last = cuts.length - 1;
      expect(createBallRasterIndex(cuts)(last, last)).toEqual([cuts[last]!.p1]);
    }
  });
});

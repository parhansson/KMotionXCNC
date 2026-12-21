import { describe, expect, it } from 'vitest';
import type { BRepToolVolumeSpec } from '@kmxcnc/plugin-sdk';
import { createBallRasterIndex } from './ball-raster.js';

describe('ball sweep neighbourhood', () => {
  const first: BRepToolVolumeSpec = {
    p0: { x: 37.648, y: -53.713, z: -2.898 }, p1: { x: 38.246, y: -53.713, z: -3.515 },
    radiusMm: 3, lengthMm: 60, toolType: 'ball',
  };
  const second = {
    ...first, p0: { x: 54.397, y: -48.713, z: -23.948 }, p1: { x: 36.451, y: -48.713, z: -4.774 },
  };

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

import { expect, it } from 'vitest';
import type { BRepToolVolumeSpec } from '@kmxcnc/plugin-sdk';
import { ballMoveEnvelopeZ } from './ball-raster-verify.js';
import { referenceCutZ } from './sweep-reference.js';

const slot: BRepToolVolumeSpec = {
  toolType: 'flat', radiusMm: 3, lengthMm: 20,
  p0: { x: 5, y: 10, z: -6 }, p1: { x: 35, y: 10, z: -6 },
};

it.each([
  ['flat', 0],
  ['ball', 3 - Math.sqrt(9 - 2.5 ** 2)],
  ['bullnose', 1 - Math.sqrt(0.75)],
  ['vbit', 2.5 * Math.sqrt(3)],
  ['drill', 2.5 / Math.tan(59 * Math.PI / 180)],
] as const)('checks the %s slot and plunge against a known cross section', (toolType, height) => {
  const move = { ...slot, toolType, cornerRadiusMm: 1, tipAngleDeg: toolType === 'vbit' ? 60 : undefined };
  expect(referenceCutZ(move, 20, 12.5)).toBeCloseTo(-6 + height, 9);
  expect(referenceCutZ(move, 20, 13.01)).toBe(Infinity);
  expect(referenceCutZ(move, 1, 10)).toBe(Infinity);
  const plunge = { ...move, p0: { ...move.p1, z: 2 } };
  expect(referenceCutZ(plunge, 35, 12.5)).toBeCloseTo(-6 + height, 9);
});

it.each([10, 25, 50, 75, 95, 100])('checks the R3 ridge at %i%% stepover', percent => {
  const step = 6 * percent / 100;
  const a = { ...slot, toolType: 'ball' as const };
  const b = { ...a, p0: { ...a.p1, y: 10 + step }, p1: { ...a.p0, y: 10 + step } };
  const ridge = Math.min(...[a, b].map(m => referenceCutZ(m, 20, 10 + step / 2)));
  expect(ridge).toBeCloseTo(-3 - Math.sqrt(9 - (step / 2) ** 2), 8);
});

it('matches a closed-form tilted ball envelope in both travel directions', () => {
  const p1 = { x: 11, y: 18, z: -1 };
  for (const [a, b] of [[slot.p0, p1], [p1, slot.p0]] as const) {
    const move = { ...slot, toolType: 'ball' as const, p0: a, p1: b };
    for (const x of [4, 6, 8, 10, 12]) {
      const y = 10 + (x - 5) * 4 / 3;
      expect(referenceCutZ(move, x, y)).toBeCloseTo(ballMoveEnvelopeZ(move, x, y), 8);
    }
  }
});

it('clips a steep V-ramp at the shoulder and accounts for earlier overlapping cuts', () => {
  const ramp = { ...slot, toolType: 'vbit' as const, p1: { x: 10, y: 10, z: 4 } };
  // At x=9 the lowest reachable tip is at x=6, z=-4. The shoulder adds 3 mm.
  expect(referenceCutZ(ramp, 9, 10)).toBeCloseTo(-1, 9);
  const adjacent = { ...ramp, p0: { x: 5, y: 12, z: -5 }, p1: { x: 10, y: 12, z: -5 } };
  expect(Math.min(...[ramp, adjacent].map(m => referenceCutZ(m, 9, 10)))).toBeCloseTo(-3, 9);
});

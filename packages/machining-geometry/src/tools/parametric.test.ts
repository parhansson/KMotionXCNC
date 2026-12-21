import { expect, it } from 'vitest';
import { buildToolProfile, type IgmTool } from '@kmxcnc/igm';
import { buildParametricAxialProfile, evaluateToolProfileZ } from './index';

const tool: IgmTool = { number: 1, type: 'bullnose', diameter: 8, length: 20 };

it('rejects unusable sample grids before producing NaN bins', () => {
  expect(() => buildParametricAxialProfile(tool, 4, 8, 1)).toThrow(RangeError);
  expect(() => buildParametricAxialProfile(tool, 4, 0)).toThrow(RangeError);
  expect(() => buildParametricAxialProfile(tool, NaN, 8)).toThrow(RangeError);
});

it('keeps a zero-radius bullnose flat even at the first bin', () => {
  const flat = { ...tool, cornerRadius: 0 };
  expect(buildParametricAxialProfile(flat, 4, 8, 3)).toEqual(new Float32Array([4, 4, 4]));
});

it('samples the actual axial interval even when shorter than the diameter', () => {
  const v = { ...tool, type: 'vbit' as const };
  expect(buildParametricAxialProfile(v, 4, 4, 5)).toEqual(new Float32Array([0, 1, 2, 3, 4]));
});

it.each(['bullnose', 'vbit', 'drill'] as const)('matches analytical %s endpoints and inverse heights', type => {
  const cutter = { ...tool, type };
  const edges = buildToolProfile(cutter, 10)[0]!.edges;
  const tip = edges[type === 'bullnose' ? 1 : 0]!;
  const bins = buildParametricAxialProfile(cutter, 4, 10)!;
  expect(bins).toHaveLength(64);
  expect(bins[0]).toBe(tip.from.r);
  expect(bins[63]).toBe(tip.to.r);
  for (const [i, r] of bins.entries()) {
    expect(evaluateToolProfileZ(cutter, r)).toBeCloseTo(Math.min(10 * i / 63, tip.to.z), 5);
  }
});

it('keeps native ball and flat paths and mesh overrides', () => {
  for (const type of ['flat', 'ball'] as const) {
    expect(buildParametricAxialProfile({ ...tool, type }, 4, 8)).toBeNull();
  }
  expect(evaluateToolProfileZ(tool, 4, { radius: 4, samples: new Float32Array([0, 2]) })).toBe(2);
});

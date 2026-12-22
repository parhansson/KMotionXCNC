import { expect, it } from 'vitest';
import { evaluateAxialProfileRadius, evaluateRadialProfileZ, holderEnvelope, scaledAxialProfile,
  simulationTools, toolDimensions, type RadialToolProfile } from '../index';
import { createToolHolderFromPreset } from '@kmxcnc/igm';

const profile: RadialToolProfile = {
  radius: 4, height: 10,
  samples: new Float32Array([0, 1, 3]),
  axialRadiusSamples: new Float32Array([4, 1, 3]),
};

it('interpolates an undercut and scales radius without moving the neck', () => {
  const scaled = scaledAxialProfile(profile, 8);
  expect(scaled.height).toBe(20);
  expect(evaluateAxialProfileRadius(scaled, 10, 8)).toBe(2);
  expect(profile.height).toBe(10);
  expect(evaluateAxialProfileRadius(profile, 2.5)).toBe(2.5);
  expect(evaluateAxialProfileRadius(profile, 5, 8)).toBe(2);
  expect(evaluateAxialProfileRadius(profile, 10)).toBe(3);
  expect(evaluateAxialProfileRadius(profile, 11)).toBe(0);
  expect(evaluateAxialProfileRadius(profile, -1)).toBe(0);
});

it('merges tools by number and clips flute length at the first holder section', () => {
  const tool = { type: 'flat' as const, number: 7, diameter: 4, length: 40 };
  const active = { ...tool, holder: createToolHolderFromPreset('er25', 10)! };
  const { toolMap, fallbackTool } = simulationTools([tool], [{ ...tool, diameter: 6 }], active);
  expect(fallbackTool).toBe(active);
  expect(toolDimensions(toolMap.get(7)!)).toMatchObject({ radius: 3, fluteLength: 10, stickout: 10 });
  expect(holderEnvelope(active.holder.segments[0]!).radius).toBeGreaterThan(3);
  expect(tool).not.toHaveProperty('holder');
});

it('preserves the cylindrical fallback for radial-only meshes', () => {
  const radial = { radius: 4, samples: profile.samples };
  expect(evaluateAxialProfileRadius(radial, 1)).toBe(4);
  expect(evaluateAxialProfileRadius(radial, 1, 6)).toBe(6);
});

it('scales both axes of a radial height profile and clamps to the sampled range', () => {
  expect(evaluateRadialProfileZ(profile, -1, 8)).toBe(0);
  expect(evaluateRadialProfileZ(profile, 6, 8)).toBe(4);
  expect(evaluateRadialProfileZ(profile, 10, 8)).toBe(6);
  expect(evaluateRadialProfileZ(profile, 1, 0)).toBe(0);
});

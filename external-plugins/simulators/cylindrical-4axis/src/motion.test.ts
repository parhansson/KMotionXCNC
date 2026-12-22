import { expect, it, vi } from 'vitest';
import { createExternalPluginSdk, type IgmDocument } from '@kmxcnc/plugin-sdk';
import { simulateCylindricalStockRemoval } from './index';

it('holds A through a partial arc and scales profile heights like the shared heightmap', () => {
  const doc: IgmDocument = {
    version: 1, units: 'mm', executable: true,
    stock: { type: 'cylinder', axis: 'X', center: { x: 0, y: 0, z: 0 }, radius: 10, height: 20 },
    bounds: { min: { x: -10, y: -10, z: -10 }, max: { x: 10, y: 10, z: 10 }, empty: false },
    layers: [{ id: 'cut', name: 'cut', visible: true, segments: [{
      type: 'arc', kind: 'cut', layer: 'cut', plane: 'XY', clockwise: false,
      start: { x: 4, y: 0, z: -3, a: 90 }, end: { x: -4, y: 0, z: -3 },
      center: { x: 0, y: 0 },
    }] }],
  };
  const geometry = createExternalPluginSdk().machiningGeometry!;
  const evaluateToolProfileZ = vi.fn(geometry.evaluateToolProfileZ);
  const interpolateAxes = vi.fn(geometry.interpolateAxes);
  const profile = { radius: 6, samples: new Float32Array([0, 2]) };
  simulateCylindricalStockRemoval(doc, {
    resolution: 48, progress: 0.5, defaultToolProfile: profile,
  }, { machiningGeometry: { ...geometry, evaluateToolProfileZ, interpolateAxes } });
  expect(interpolateAxes.mock.results.at(-1)?.value).toMatchObject({ y: 4, a: 90 });
  expect(evaluateToolProfileZ).toHaveBeenCalled();
  const i = evaluateToolProfileZ.mock.calls.findIndex(([, dist]) => dist > 1);
  expect(evaluateToolProfileZ.mock.results[i]?.value).toBeCloseTo(evaluateToolProfileZ.mock.calls[i]![1] / 3);
  expect(profile.radius).toBe(6);
});

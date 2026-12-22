import { expect, it } from 'vitest';
import { createExternalPluginSdk, type IgmSegment, type Vec8 } from '@kmxcnc/plugin-sdk';
import { simulateVoxelStockRemoval } from './index';

function halfway(segment: IgmSegment) {
  const poses: Vec8[] = [];
  simulateVoxelStockRemoval({
    version: 1, units: 'mm', executable: true,
    layers: [{ id: 'cut', name: 'cut', visible: true, segments: [segment] }],
    bounds: { min: { x: -5, y: -5, z: -5 }, max: { x: 5, y: 5, z: 0 }, empty: false },
  }, {
    resolution: 16, progress: 0.5,
    evaluatePose(pt) {
      poses.push(pt);
      return { tip: pt, axis: { x: 0, y: 0, z: 1 } };
    },
  }, createExternalPluginSdk());
  return poses.at(-1);
}

const cut = {
  kind: 'cut', layer: 'cut',
  start: { x: 4, y: 0, z: -2, a: 10, b: 12 },
  end: { x: 0, y: 4, z: -4, a: 370 },
} as const;

it('holds omitted rotary axes and preserves unwrapped line travel', () => {
  expect(halfway({ ...cut, type: 'line' })).toMatchObject({ x: 2, y: 2, z: -3, a: 190, b: 12 });
});

it('stops halfway through a helical arc and a cubic at their native parameters', () => {
  const arc = halfway({ ...cut, type: 'arc', plane: 'XY', clockwise: false, center: { x: 0, y: 0 } });
  expect(arc?.x).toBeCloseTo(Math.sqrt(8));
  expect(arc?.y).toBeCloseTo(Math.sqrt(8));
  expect(arc).toMatchObject({ z: -3, a: 190, b: 12 });
  expect(halfway({
    ...cut, type: 'bezier', cp1: { x: 4, y: 4, z: -2 }, cp2: { x: 4, y: 4, z: -4 },
  })).toMatchObject({ x: 3.5, y: 3.5, z: -3, a: 190 });
});

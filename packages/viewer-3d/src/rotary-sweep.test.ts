import type { IgmDocument } from '@kmxcnc/igm';
import { expect, it } from 'vitest';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createStockSimWorkerClient, rotaryCutAxes, rotaryModelError } from './index';

/** Deliberately synthetic cutter sweep, not an NC program or a feasible machine setup. */
const sweep: IgmDocument = {
  version: 1, units: 'mm', executable: false,
  stock: { type: 'box', min: { x: -18, y: -14, z: -16 }, max: { x: 18, y: 14, z: 0 } },
  bounds: { empty: false, min: { x: -18, y: -14, z: -16 }, max: { x: 18, y: 14, z: 0 } },
  tools: [{ number: 1, type: 'flat', diameter: 6, length: 32 }],
  layers: [{
    id: 'sweep', name: 'B 0° → 90°', visible: true,
    segments: [{
      type: 'line', kind: 'cut', layer: 'sweep', toolNumber: 1,
      start: { x: 0, y: -6, z: -8, b: 0 }, end: { x: 0, y: 6, z: -8, b: 90 },
    }],
  }],
};

it('cuts opposite sides of the stock for head and table B, but rejects XYZ', async () => {
  const axes = rotaryCutAxes(sweep);
  expect(rotaryModelError(axes)).toMatch(/rotary B/);
  const client = createStockSimWorkerClient();
  const url = (file: string) => pathToFileURL(resolve('apps/web/public/plugins', file)).href;
  const simulate = (id: string) => client.simulate(sweep, {
    resolution: 48, poseModel: { pluginId: 'generic-kinematics', id, entryUrl: url('kinematics/generic/generic.mjs') },
  }, 'voxel-sdf-3d', url('simulators/voxel-sdf-3d/voxel-sdf-3d.mjs'));
  try {
    await expect(simulate('xyz')).rejects.toThrow(/rotary B/);
    for (const [model, sign] of [['head-ab', 1], ['table-b', -1]] as const) {
      const { positions } = await simulate(model);
      // Interior vertices near Z=-8, far from the original stock boundaries.
      const xs: number[] = [];
      for (let i = 0; i < positions.length; i += 3) {
        if (Math.abs(positions[i + 2]! + 8) < 1 && Math.abs(positions[i + 1]!) < 11 &&
            Math.abs(positions[i]!) < 16) xs.push(sign * positions[i]!);
      }
      expect(Math.max(...xs)).toBeGreaterThan(12);
      expect(Math.min(...xs)).toBeGreaterThan(-4);
    }
  } finally { client.dispose(); }
});

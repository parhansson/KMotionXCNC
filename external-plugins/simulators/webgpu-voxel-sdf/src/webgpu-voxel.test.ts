import { describe, expect, it } from 'vitest';
import type { IgmDocument } from '@kmxcnc/igm';
import { CARVE_VOXEL_SDF_WGSL, INIT_VOXEL_STOCK_WGSL } from './compute-shader.js';
import createWebGpuVoxelPlugin, { simulateWebGpuVoxelStockRemoval } from './index.js';

describe('external-plugins/simulators/webgpu-voxel-sdf', () => {
  it('exposes valid WGSL compute shaders and plugin metadata', () => {
    expect(INIT_VOXEL_STOCK_WGSL).toContain('fn cs_init');
    expect(CARVE_VOXEL_SDF_WGSL).toContain('fn cs_carve');
    expect(CARVE_VOXEL_SDF_WGSL).toContain('atomicMax');

    const plugin = createWebGpuVoxelPlugin();
    expect(plugin.id).toBe('sim-webgpu-voxel-sdf');
    expect(plugin.stockSimEngines?.[0]?.id).toBe('webgpu-voxel-sdf-3d');
    expect(plugin.stockSimEngines?.[0]?.capabilities).toContain('undercuts');
  });

  it('carves a 5-axis tilted side bore (undercut) preserving the intact roof above', async () => {
    const doc: IgmDocument = {
      version: 1,
      units: 'mm',
      executable: true,
      stock: {
        type: 'box',
        min: { x: -15, y: -15, z: -20 },
        max: { x: 15, y: 15, z: 0 },
      },
      tools: [{ number: 1, type: 'flat', diameter: 8, length: 30 }],
      layers: [
        {
          id: 'side',
          name: 'Side Bore',
          visible: true,
          segments: [
            {
              id: 's1',
              type: 'line',
              kind: 'cut',
              start: { x: 20, y: 0, z: -10, b: 90 },
              end: { x: 0, y: 0, z: -10, b: 90 },
              layer: 'side',
              toolNumber: 1,
            },
          ],
        },
      ],
      bounds: { empty: false, min: { x: -15, y: -15, z: -20 }, max: { x: 20, y: 15, z: 0 } },
    };

    const mesh = await simulateWebGpuVoxelStockRemoval(doc, { resolution: 36 });
    expect(mesh.positions.length).toBeGreaterThan(300);
    expect(mesh.normals.length).toBe(mesh.positions.length);
    expect(mesh.indices!.length % 3).toBe(0);

    let hasIntactRoof = false;
    let hasCavityWall = false;
    for (let i = 0; i < mesh.positions.length; i += 3) {
      const x = mesh.positions[i]!;
      const y = mesh.positions[i + 1]!;
      const z = mesh.positions[i + 2]!;
      if (Math.abs(x - 6) < 2.5 && Math.abs(y) < 2.5) {
        if (z > -1.5) hasIntactRoof = true;
        if (z < -5 && z > -15) hasCavityWall = true;
      }
    }
    expect(hasIntactRoof).toBe(true);
    expect(hasCavityWall).toBe(true);
  });

  it('snaps Dual Contouring vertices sharply onto 90° stock corners without fillet rounding', async () => {
    const doc: IgmDocument = {
      version: 1,
      units: 'mm',
      executable: true,
      stock: {
        type: 'box',
        min: { x: 0, y: 0, z: -10 },
        max: { x: 20, y: 20, z: 0 },
      },
      layers: [],
      bounds: { empty: false, min: { x: 0, y: 0, z: -10 }, max: { x: 20, y: 20, z: 0 } },
    };

    const mesh = await simulateWebGpuVoxelStockRemoval(doc, { resolution: 32 });
    let minCornerDist = Infinity;
    for (let i = 0; i < mesh.positions.length; i += 3) {
      const d = Math.hypot(
        mesh.positions[i]! - 20,
        mesh.positions[i + 1]! - 20,
        mesh.positions[i + 2]! - 0,
      );
      if (d < minCornerDist) minCornerDist = d;
    }
    // With QEF Dual Contouring, the vertex snaps tightly to the exact (20, 20, 0) 90° corner
    expect(minCornerDist).toBeLessThan(0.35);
  });
});

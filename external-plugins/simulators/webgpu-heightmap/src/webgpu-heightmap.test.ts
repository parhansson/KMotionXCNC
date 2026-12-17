import { describe, expect, it } from 'vitest';
import type { IgmDocument } from '@kmxcnc/igm';
import { HEIGHTMAP_CARVE_WGSL } from './compute-shader.js';
import createWebGpuHeightmapPlugin, { simulateWebGpuHeightmapStockRemoval } from './index.js';

describe('external-plugins/simulators/webgpu-heightmap', () => {
  it('exposes valid WGSL compute shader entry point and plugin metadata', () => {
    expect(HEIGHTMAP_CARVE_WGSL).toContain('@compute @workgroup_size(64)');
    expect(HEIGHTMAP_CARVE_WGSL).toContain('fn cs_main');
    expect(HEIGHTMAP_CARVE_WGSL).toContain('atomicMin');

    const plugin = createWebGpuHeightmapPlugin();
    expect(plugin.id).toBe('sim-webgpu-heightmap');
    expect(plugin.stockSimEngines?.[0]?.id).toBe('webgpu-heightmap-25d');
    expect(plugin.stockSimEngines?.[0]?.qualityResolutions.ultra).toBe(1024);
  });

  it('carves a slot accurately in CPU fallback mode when navigator.gpu is absent', async () => {
    const doc: IgmDocument = {
      version: 1,
      units: 'mm',
      executable: true,
      stock: {
        type: 'box',
        min: { x: 0, y: 0, z: -10 },
        max: { x: 40, y: 20, z: 0 },
      },
      tools: [{ number: 1, type: 'flat', diameter: 6, length: 40 }],
      layers: [
        {
          id: 'cut',
          name: 'Slot',
          visible: true,
          segments: [
            {
              id: 's1',
              type: 'line',
              kind: 'cut',
              start: { x: 5, y: 10, z: -4 },
              end: { x: 35, y: 10, z: -4 },
              layer: 'cut',
              toolNumber: 1,
            },
          ],
        },
      ],
      bounds: { empty: false, min: { x: 0, y: 0, z: -10 }, max: { x: 40, y: 20, z: 0 } },
    };

    const mesh = await simulateWebGpuHeightmapStockRemoval(doc, { resolution: 64 });
    expect(mesh.positions.length).toBeGreaterThan(1000);
    expect(mesh.normals.length).toBe(mesh.positions.length);
    expect(mesh.indices!.length % 3).toBe(0);

    // Verify carved floor at (x≈20, y≈10) is near z = -4 while uncut edge (y≈1) stays at z = 0
    let carvedZ = 0;
    let uncutZ = -10;
    for (let i = 0; i < mesh.positions.length; i += 3) {
      const x = mesh.positions[i]!;
      const y = mesh.positions[i + 1]!;
      const z = mesh.positions[i + 2]!;
      if (Math.abs(x - 20) < 1 && Math.abs(y - 10) < 1 && z > -9) {
        carvedZ = Math.min(carvedZ, z);
      }
      if (Math.abs(x - 20) < 1 && Math.abs(y - 1) < 1 && z > -9) {
        uncutZ = Math.max(uncutZ, z);
      }
    }
    expect(carvedZ).toBeCloseTo(-4, 1);
    expect(uncutZ).toBeCloseTo(0, 1);
  });
});

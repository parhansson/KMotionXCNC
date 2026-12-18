import { describe, expect, it } from 'vitest';
import type { IgmDocument } from '@kmxcnc/igm';
import type { RadialToolProfile } from '@kmxcnc/viewer-3d';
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

  it('carves a T-slot undercut from a revolved R(z) custom tool profile while preserving the overhanging lip', async () => {
    // T-slot cutter: R = 8 mm head for z in [0, 5], narrow R = 3 mm neck for z in (5, 25]
    const bins = 64;
    const height = 25;
    const axialRadiusSamples = new Float32Array(bins);
    for (let i = 0; i < bins; i++) {
      const z = (i / (bins - 1)) * height;
      axialRadiusSamples[i] = z <= 5 ? 8 : 3;
    }
    const tSlotProfile: RadialToolProfile = {
      radius: 8,
      height,
      samples: new Float32Array(96),
      axialRadiusSamples,
    };

    const doc: IgmDocument = {
      version: 1,
      units: 'mm',
      executable: true,
      stock: {
        type: 'box',
        min: { x: -15, y: -15, z: -20 },
        max: { x: 15, y: 15, z: 0 },
      },
      tools: [{ number: 5, type: 'custom', diameter: 16, length: 25 }],
      layers: [
        {
          id: 'tslot',
          name: 'T-Slot',
          visible: true,
          segments: [
            {
              id: 't1',
              type: 'line',
              kind: 'cut',
              start: { x: -18, y: 0, z: -12 },
              end: { x: 18, y: 0, z: -12 },
              layer: 'tslot',
              toolNumber: 5,
            },
          ],
        },
      ],
      bounds: { empty: false, min: { x: -18, y: -15, z: -20 }, max: { x: 18, y: 15, z: 0 } },
    };

    const mesh = await simulateWebGpuVoxelStockRemoval(doc, {
      resolution: 40,
      toolProfiles: { 5: tSlotProfile },
    });

    let hasOverhangRoof = false;
    let hasUndercutCavity = false;
    let hasCenterRoof = false;
    for (let i = 0; i < mesh.positions.length; i += 3) {
      const x = mesh.positions[i]!;
      const y = mesh.positions[i + 1]!;
      const z = mesh.positions[i + 2]!;
      if (Math.abs(x) < 5) {
        // Above the wide T-slot head (|y| in [4.5, 7.2]) the top roof at z ≈ 0 must remain intact
        if (Math.abs(y) >= 4.5 && Math.abs(y) <= 7.2 && z > -1.0) {
          hasOverhangRoof = true;
        }
        // Inside the wide T-slot head (z in [-12.5, -6.5]) the undercut wall/ceiling must be carved
        if (Math.abs(y) >= 5.0 && Math.abs(y) <= 8.5 && z >= -12.5 && z <= -6.5) {
          hasUndercutCavity = true;
        }
        // Directly in the narrow neck channel (|y| < 1.5) the top roof must be carved away
        if (Math.abs(y) < 1.5 && z > -1.0) {
          hasCenterRoof = true;
        }
      }
    }
    expect(hasOverhangRoof).toBe(true);
    expect(hasUndercutCavity).toBe(true);
    expect(hasCenterRoof).toBe(false);
  });

  it('carves full drill body diameter during a pure vertical drill plunge', async () => {
    const doc: IgmDocument = {
      version: 1,
      units: 'mm',
      executable: true,
      stock: { type: 'box', min: { x: 0, y: 0, z: -15 }, max: { x: 20, y: 20, z: 0 } },
      tools: [{ number: 1, type: 'drill', diameter: 8, length: 40, tipAngleDeg: 118 }],
      layers: [
        {
          id: 'drill',
          name: 'Drill',
          visible: true,
          segments: [
            {
              id: 'd1',
              type: 'line',
              kind: 'cut',
              start: { x: 10, y: 10, z: 4 },
              end: { x: 10, y: 10, z: -10 },
              layer: 'drill',
              toolNumber: 1,
            },
          ],
        },
      ],
      bounds: { empty: false, min: { x: 0, y: 0, z: -15 }, max: { x: 20, y: 20, z: 4 } },
    };

    const mesh = await simulateWebGpuVoxelStockRemoval(doc, { resolution: 40 });
    let maxBoreRadius = 0;
    for (let i = 0; i < mesh.positions.length; i += 3) {
      const x = mesh.positions[i]!;
      const y = mesh.positions[i + 1]!;
      const z = mesh.positions[i + 2]!;
      if (z <= -1 && z >= -5) {
        const d = Math.hypot(x - 10, y - 10);
        if (d < 6 && d > maxBoreRadius) maxBoreRadius = d;
      }
    }
    expect(maxBoreRadius).toBeGreaterThan(3.5);
    expect(maxBoreRadius).toBeLessThan(4.5);
  });
});

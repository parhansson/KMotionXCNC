import { describe, expect, it } from 'vitest';
import type { IgmDocument } from '@kmxcnc/igm';
import type { RadialToolProfile } from '@kmxcnc/viewer-3d';
import { TRIDEXEL_CARVE_WGSL } from './compute-shader.js';
import createWebGpuTriDexelPlugin, { simulateWebGpuTriDexelStockRemoval } from './index.js';

describe('external-plugins/simulators/webgpu-tridexel', () => {
  it('exposes lock-free WGSL compute shader and plugin metadata up to 384³', () => {
    expect(TRIDEXEL_CARVE_WGSL).toContain('@compute @workgroup_size(8, 8)');
    expect(TRIDEXEL_CARVE_WGSL).toContain('fn cs_tridexel');
    expect(TRIDEXEL_CARVE_WGSL).not.toContain('atomic');

    const plugin = createWebGpuTriDexelPlugin();
    expect(plugin.id).toBe('sim-webgpu-tridexel');
    expect(plugin.stockSimEngines?.[0]?.id).toBe('webgpu-tridexel-3d');
    expect(plugin.stockSimEngines?.[0]?.qualityResolutions.ultra).toBe(384);
  });

  it('produces exact 90° stock corners and carves a 3-axis slot accurately', async () => {
    const doc: IgmDocument = {
      version: 1,
      units: 'mm',
      executable: true,
      stock: {
        type: 'box',
        min: { x: 0, y: 0, z: -10 },
        max: { x: 30, y: 20, z: 0 },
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
              start: { x: 6, y: 10, z: -4 },
              end: { x: 24, y: 10, z: -4 },
              layer: 'cut',
              toolNumber: 1,
            },
          ],
        },
      ],
      bounds: { empty: false, min: { x: 0, y: 0, z: -10 }, max: { x: 30, y: 20, z: 0 } },
    };

    const mesh = await simulateWebGpuTriDexelStockRemoval(doc, { resolution: 48 });
    expect(mesh.positions.length).toBeGreaterThan(500);
    expect(mesh.normals.length).toBe(mesh.positions.length);
    expect(mesh.indices!.length % 3).toBe(0);

    // Exact 90° corner at (30, 20, 0) must be snapped tightly (zero fillet!)
    let minCornerDist = Infinity;
    let carvedZ = 0;
    for (let i = 0; i < mesh.positions.length; i += 3) {
      const x = mesh.positions[i]!;
      const y = mesh.positions[i + 1]!;
      const z = mesh.positions[i + 2]!;
      const d = Math.hypot(x - 30, y - 20, z - 0);
      if (d < minCornerDist) minCornerDist = d;
      if (Math.abs(x - 15) < 1 && Math.abs(y - 10) < 1 && z > -9) {
        carvedZ = Math.min(carvedZ, z);
      }
    }
    expect(minCornerDist).toBeLessThan(0.05);
    expect(carvedZ).toBeCloseTo(-4, 1);
  });

  it('supports 5-axis tilted side cuts (undercuts) via multi-span dexel splitting', async () => {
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

    const mesh = await simulateWebGpuTriDexelStockRemoval(doc, { resolution: 36 });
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

  it('keeps side walls completely watertight when 6+ slots/holes cross the same X-ray', async () => {
    const segs = Array.from({ length: 6 }, (_, i) => ({
      id: `s${i}`,
      type: 'line' as const,
      kind: 'cut' as const,
      start: { x: 10 + i * 16, y: 5, z: -4 },
      end: { x: 10 + i * 16, y: 35, z: -4 },
      layer: 'cut',
      toolNumber: 1,
    }));
    const doc: IgmDocument = {
      version: 1,
      units: 'mm',
      executable: true,
      stock: { type: 'box', min: { x: 0, y: 0, z: -10 }, max: { x: 110, y: 40, z: 0 } },
      tools: [{ number: 1, type: 'flat', diameter: 4, length: 40 }],
      layers: [{ id: 'cut', name: 'Slots', visible: true, segments: segs }],
      bounds: { empty: false, min: { x: 0, y: 0, z: -10 }, max: { x: 110, y: 40, z: 0 } },
    };

    const mesh = await simulateWebGpuTriDexelStockRemoval(doc, { resolution: 64 });
    // Verify the far right side wall (x ≈ 110, z ≈ -2) is intact and not dropped!
    let hasRightWallNearTop = false;
    for (let i = 0; i < mesh.positions.length; i += 3) {
      if (
        Math.abs(mesh.positions[i]! - 110) < 0.2 &&
        Math.abs(mesh.positions[i + 1]! - 20) < 3 &&
        mesh.positions[i + 2]! > -3
      ) {
        hasRightWallNearTop = true;
        break;
      }
    }
    expect(hasRightWallNearTop).toBe(true);
  });

  it('carves a dovetail (laxstjärt) undercut from a revolved R(z) profile while preserving the overhanging roof', async () => {
    // Dovetail cutter: wide R = 8 mm bottom at z = 0, tapering to R = 3 mm at z = 8, shank R = 3 mm up to z = 25
    const bins = 64;
    const height = 25;
    const axialRadiusSamples = new Float32Array(bins);
    for (let i = 0; i < bins; i++) {
      const z = (i / (bins - 1)) * height;
      axialRadiusSamples[i] = z <= 8 ? 8 - (z / 8) * 5 : 3;
    }
    const dovetailProfile: RadialToolProfile = {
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
      tools: [{ number: 7, type: 'custom', diameter: 16, length: 25 }],
      layers: [
        {
          id: 'dovetail',
          name: 'Dovetail',
          visible: true,
          segments: [
            {
              id: 'd1',
              type: 'line',
              kind: 'cut',
              start: { x: -18, y: 0, z: -10 },
              end: { x: 18, y: 0, z: -10 },
              layer: 'dovetail',
              toolNumber: 7,
            },
          ],
        },
      ],
      bounds: { empty: false, min: { x: -18, y: -15, z: -20 }, max: { x: 18, y: 15, z: 0 } },
    };

    const mesh = await simulateWebGpuTriDexelStockRemoval(doc, {
      resolution: 48,
      toolProfiles: { 7: dovetailProfile },
    });

    let hasOverhangRoof = false;
    let hasDovetailWall = false;
    let hasCenterRoof = false;
    for (let i = 0; i < mesh.positions.length; i += 3) {
      const x = mesh.positions[i]!;
      const y = mesh.positions[i + 1]!;
      const z = mesh.positions[i + 2]!;
      if (Math.abs(x) < 5) {
        if (Math.abs(y) >= 4.5 && Math.abs(y) <= 7.2 && z > -0.5) {
          hasOverhangRoof = true;
        }
        if (Math.abs(y) >= 4.5 && Math.abs(y) <= 7.8 && z >= -10.5 && z <= -3.5) {
          hasDovetailWall = true;
        }
        if (Math.abs(y) < 1.5 && z > -0.5) {
          hasCenterRoof = true;
        }
      }
    }
    expect(hasOverhangRoof).toBe(true);
    expect(hasDovetailWall).toBe(true);
    expect(hasCenterRoof).toBe(false);
  });

  it('carves a pure vertical plunge down into stock (with partial progress interpolation)', async () => {
    const doc: IgmDocument = {
      version: 1,
      units: 'mm',
      executable: true,
      stock: { type: 'box', min: { x: 0, y: 0, z: -12 }, max: { x: 20, y: 20, z: 0 } },
      tools: [{ number: 1, type: 'flat', diameter: 6, length: 40 }],
      layers: [
        {
          id: 'plunge',
          name: 'Plunge',
          visible: true,
          segments: [
            {
              id: 'p1',
              type: 'line',
              kind: 'cut',
              start: { x: 10, y: 10, z: 4 },
              end: { x: 10, y: 10, z: -8 },
              layer: 'plunge',
              toolNumber: 1,
            },
          ],
        },
      ],
      bounds: { empty: false, min: { x: 0, y: 0, z: -12 }, max: { x: 20, y: 20, z: 4 } },
    };

    const fullMesh = await simulateWebGpuTriDexelStockRemoval(doc, { resolution: 40, progress: 1 });
    let fullMinZ = 0;
    for (let i = 0; i < fullMesh.positions.length; i += 3) {
      const x = fullMesh.positions[i]!;
      const y = fullMesh.positions[i + 1]!;
      const z = fullMesh.positions[i + 2]!;
      if (Math.hypot(x - 10, y - 10) < 1.5 && z > -11) fullMinZ = Math.min(fullMinZ, z);
    }
    expect(fullMinZ).toBeCloseTo(-8, 1);

    const midMesh = await simulateWebGpuTriDexelStockRemoval(doc, { resolution: 40, progress: 0.5 });
    let midMinZ = 0;
    for (let i = 0; i < midMesh.positions.length; i += 3) {
      const x = midMesh.positions[i]!;
      const y = midMesh.positions[i + 1]!;
      const z = midMesh.positions[i + 2]!;
      if (Math.hypot(x - 10, y - 10) < 1.5 && z > -11) midMinZ = Math.min(midMinZ, z);
    }
    expect(midMinZ).toBeCloseTo(-2, 1);
  });

  it('carves full drill body diameter (not a thin tip needle) during a pure vertical drill plunge', async () => {
    // Ø8 mm 118° drill plunging from z = +4 down to z = -10 at (10, 10)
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

    const mesh = await simulateWebGpuTriDexelStockRemoval(doc, { resolution: 44 });
    // At z in [-5, -1] (well above the 2.4 mm conical tip at z = -10), bore wall must sit at radius ≈ 4 mm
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
    expect(maxBoreRadius).toBeGreaterThan(3.6);
    expect(maxBoreRadius).toBeLessThan(4.4);
  });
});

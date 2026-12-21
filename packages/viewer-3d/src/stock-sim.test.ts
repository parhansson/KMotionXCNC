import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { IgmDocument, IgmSegment, IgmStock, IgmTool } from '@kmxcnc/igm';
import { load3dMeshFile } from './mesh-loaders';
import {
  evaluateRadialProfileZ,
  evaluateToolProfileZ,
  extractRadialToolProfile,
} from '@kmxcnc/machining-geometry/tools';
import { simulateStockRemoval } from './builtin/heightmap-25d/stock-sim-heightmap';
import { createStockSimWorkerClient } from './stock-sim.worker';
import type { MeshGeometryData } from './types';

function makeDoc(
  segments: IgmSegment[],
  stock?: IgmStock,
  tools?: IgmTool[],
): IgmDocument {
  return {
    version: 1,
    units: 'mm',
    executable: true,
    layers: [
      {
        id: 'default',
        name: 'Default',
        visible: true,
        segments,
      },
    ],
    bounds: {
      min: { x: 0, y: 0, z: -10 },
      max: { x: 60, y: 40, z: 0 },
      empty: segments.length === 0,
    },
    ...(stock ? { stock } : {}),
    ...(tools ? { tools } : {}),
  };
}

/**
 * Samples the minimum Z height of all top-surface vertices within a small
 * radius of `(targetX, targetY)` from the emitted mesh positions.
 */
function sampleSurfaceZAt(
  mesh: MeshGeometryData,
  targetX: number,
  targetY: number,
  tolerance = 1.5,
  minZFilter = -19.5,
): number {
  let minZ = Number.POSITIVE_INFINITY;
  const pos = mesh.positions;
  for (let i = 0; i < pos.length; i += 3) {
    const x = pos[i]!;
    const y = pos[i + 1]!;
    const z = pos[i + 2]!;
    // Ignore bottom cap / skirt floor vertices at stock.min.z
    if (z <= minZFilter) continue;
    if (Math.abs(x - targetX) <= tolerance && Math.abs(y - targetY) <= tolerance) {
      if (z < minZ) minZ = z;
    }
  }
  return minZ;
}

describe('simulateStockRemoval', () => {
  it('carves a flat endmill slot to the exact cut depth while leaving uncut regions at stock top', () => {
    const stock: IgmStock = {
      type: 'box',
      min: { x: 0, y: 0, z: -20 },
      max: { x: 60, y: 40, z: 0 },
    };
    const flatTool: IgmTool = {
      number: 1,
      type: 'flat',
      diameter: 10,
      length: 40,
    };

    const doc = makeDoc(
      [
        {
          type: 'line',
          kind: 'cut',
          start: { x: 10, y: 20, z: -5 },
          end: { x: 50, y: 20, z: -5 },
          layer: 'default',
          toolNumber: 1,
        },
      ],
      stock,
      [flatTool],
    );

    const mesh = simulateStockRemoval(doc, { resolution: 60 });

    expect(mesh.positions.length).toBeGreaterThan(0);
    expect(mesh.normals.length).toBe(mesh.positions.length);
    expect(mesh.positions.length % 9).toBe(0);

    // Along the slot centerline (x=30, y=20) -> carved to z = -5
    expect(sampleSurfaceZAt(mesh, 30, 20)).toBeCloseTo(-5, 3);
    // Inside the 10mm flat endmill radius (y=23 -> dist=3 <= 5) -> also z = -5
    expect(sampleSurfaceZAt(mesh, 30, 23)).toBeCloseTo(-5, 3);
    // Far from the slot (x=30, y=5 -> dist=15 > 5) -> untouched at z = 0
    expect(sampleSurfaceZAt(mesh, 30, 5)).toBeCloseTo(0, 3);
  });

  it('applies ballnose and vbit 3D tool profiles accurately', () => {
    const ballTool: IgmTool = {
      number: 2,
      type: 'ball',
      diameter: 10, // radius 5
      length: 40,
    };
    const vbitTool: IgmTool = {
      number: 3,
      type: 'vbit',
      diameter: 10,
      length: 40,
      tipAngleDeg: 90,
    };

    // Direct profile checks
    expect(evaluateToolProfileZ(ballTool, 0)).toBeCloseTo(0, 5);
    expect(evaluateToolProfileZ(ballTool, 3)).toBeCloseTo(1, 5); // 5 - sqrt(25 - 9) = 1
    expect(evaluateToolProfileZ(ballTool, 5)).toBeCloseTo(5, 5);

    expect(evaluateToolProfileZ(vbitTool, 0)).toBeCloseTo(0, 5);
    expect(evaluateToolProfileZ(vbitTool, 3)).toBeCloseTo(3, 5); // 90 deg -> 45 deg half-angle

    const stock: IgmStock = {
      type: 'box',
      min: { x: 0, y: 0, z: -20 },
      max: { x: 40, y: 40, z: 0 },
    };

    // Plunge ballnose at (20, 20, -6)
    const ballDoc = makeDoc(
      [
        {
          type: 'line',
          kind: 'cut',
          start: { x: 20, y: 20, z: 0 },
          end: { x: 20, y: 20, z: -6 },
          layer: 'default',
          toolNumber: 2,
        },
      ],
      stock,
      [ballTool],
    );
    const ballMesh = simulateStockRemoval(ballDoc, { resolution: 80 });
    const centerZ = sampleSurfaceZAt(ballMesh, 20, 20, 0.6);
    const edgeZ = sampleSurfaceZAt(ballMesh, 23, 20, 0.6);
    expect(centerZ).toBeCloseTo(-6, 1);
    // At dist = 3 from center, ball profile rises by ~1mm -> z ≈ -5
    expect(edgeZ).toBeGreaterThan(centerZ + 0.5);
    expect(edgeZ).toBeLessThan(-3.5);

    // Plunge 90° vbit at (20, 20, -6)
    const vbitDoc = makeDoc(
      [
        {
          type: 'line',
          kind: 'cut',
          start: { x: 20, y: 20, z: 0 },
          end: { x: 20, y: 20, z: -6 },
          layer: 'default',
          toolNumber: 3,
        },
      ],
      stock,
      [vbitTool],
    );
    const vbitMesh = simulateStockRemoval(vbitDoc, { resolution: 80 });
    const vCenterZ = sampleSurfaceZAt(vbitMesh, 20, 20, 0.6);
    const vSlopeZ = sampleSurfaceZAt(vbitMesh, 23, 20, 0.6);
    expect(vCenterZ).toBeCloseTo(-6, 1);
    // At dist = 3 from center, 90° vbit rises by ~3mm -> z ≈ -3
    expect(vSlopeZ).toBeGreaterThan(vCenterZ + 2);
    expect(vSlopeZ).toBeLessThan(-1.5);
  });

  it('respects progress fraction 0 vs 0.5 vs 1.0 along cut segments', () => {
    const stock: IgmStock = {
      type: 'box',
      min: { x: 0, y: 0, z: -20 },
      max: { x: 100, y: 40, z: 0 },
    };
    const doc = makeDoc(
      [
        {
          type: 'line',
          kind: 'cut',
          start: { x: 10, y: 20, z: -4 },
          end: { x: 90, y: 20, z: -4 },
          layer: 'default',
        },
      ],
      stock,
      [{ number: 1, type: 'flat', diameter: 8, length: 40 }],
    );

    const mesh0 = simulateStockRemoval(doc, { resolution: 50, progress: 0 });
    const meshHalf = simulateStockRemoval(doc, { resolution: 50, progress: 0.5 });
    const meshFull = simulateStockRemoval(doc, { resolution: 50, progress: 1 });

    // progress = 0: nothing cut anywhere
    expect(sampleSurfaceZAt(mesh0, 25, 20)).toBeCloseTo(0, 3);
    expect(sampleSurfaceZAt(mesh0, 75, 20)).toBeCloseTo(0, 3);

    // progress = 0.5: first half (x=10..50) cut, second half (x=75) untouched
    expect(sampleSurfaceZAt(meshHalf, 25, 20)).toBeCloseTo(-4, 3);
    expect(sampleSurfaceZAt(meshHalf, 75, 20)).toBeCloseTo(0, 3);

    // progress = 1.0: entire slot cut
    expect(sampleSurfaceZAt(meshFull, 25, 20)).toBeCloseTo(-4, 3);
    expect(sampleSurfaceZAt(meshFull, 75, 20)).toBeCloseTo(-4, 3);
  });

  it('carves tessellated arc segments and produces normalized finite normals', () => {
    const stock: IgmStock = {
      type: 'box',
      min: { x: -30, y: -30, z: -20 },
      max: { x: 30, y: 30, z: 0 },
    };
    const doc = makeDoc(
      [
        {
          type: 'arc',
          kind: 'cut',
          start: { x: 15, y: 0, z: -3 },
          end: { x: -15, y: 0, z: -3 },
          center: { x: 0, y: 0 },
          clockwise: false,
          plane: 'XY',
          layer: 'default',
        },
      ],
      stock,
      [{ number: 1, type: 'flat', diameter: 6, length: 40 }],
    );

    const mesh = simulateStockRemoval(doc, { resolution: 60 });
    // Top of semicircular CCW arc passes through (0, 15, -3)
    expect(sampleSurfaceZAt(mesh, 0, 15)).toBeCloseTo(-3, 3);
    // Center (0, 0) is untouched
    expect(sampleSurfaceZAt(mesh, 0, 0)).toBeCloseTo(0, 3);

    // Every normal must be finite and unit-length
    for (let i = 0; i < mesh.normals.length; i += 3) {
      const nx = mesh.normals[i]!;
      const ny = mesh.normals[i + 1]!;
      const nz = mesh.normals[i + 2]!;
      const len = Math.hypot(nx, ny, nz);
      expect(Number.isFinite(len)).toBe(true);
      expect(len).toBeCloseTo(1, 4);
    }
  });

  it('falls back cleanly to main-thread simulation via createStockSimWorkerClient', async () => {
    const client = createStockSimWorkerClient();
    const doc = makeDoc([
      {
        type: 'line',
        kind: 'cut',
        start: { x: 5, y: 10, z: -2 },
        end: { x: 25, y: 10, z: -2 },
        layer: 'default',
      },
    ]);

    const mesh = await client.simulate(doc, { resolution: 32 });
    expect(mesh.positions.length).toBeGreaterThan(0);
    expect(mesh.normals.length).toBe(mesh.positions.length);
    client.dispose();
  });

  it('loads KMotionX VRML (.wrl) tool models without the giant Background skybox sphere', async () => {
    const wrlBuf = fs.readFileSync(
      path.resolve(__dirname, '__fixtures__/EndMill-z.wrl'),
    );
    const arrayBuffer = wrlBuf.buffer.slice(
      wrlBuf.byteOffset,
      wrlBuf.byteOffset + wrlBuf.byteLength,
    );

    const mesh = await load3dMeshFile(arrayBuffer, 'EndMill-z.wrl');
    expect(mesh.positions.length).toBeGreaterThan(9);

    let maxAbs = 0;
    for (let i = 0; i < mesh.positions.length; i++) {
      const v = Math.abs(mesh.positions[i]!);
      if (v > maxAbs) maxAbs = v;
    }
    // Real EndMill-z.wrl is ~2.5 inches tall; if the 10000-radius Background sphere leaked in, maxAbs would be ~10000
    expect(maxAbs).toBeLessThan(10);
    expect(maxAbs).toBeGreaterThan(0.5);
  });

  it('extracts a radial cutting profile from a 3D tapered cone mesh and carves with it', () => {
    // Build a simple 90-degree cone mesh: tip at (0,0,0), top rim radius=5 at z=5
    const segs = 24;
    const positions = new Float32Array(segs * 9);
    const normals = new Float32Array(segs * 9);
    for (let i = 0; i < segs; i++) {
      const a0 = (i / segs) * Math.PI * 2;
      const a1 = ((i + 1) / segs) * Math.PI * 2;
      const base = i * 9;
      positions[base] = 0;
      positions[base + 1] = 0;
      positions[base + 2] = 0;
      positions[base + 3] = 5 * Math.cos(a0);
      positions[base + 4] = 5 * Math.sin(a0);
      positions[base + 5] = 5;
      positions[base + 6] = 5 * Math.cos(a1);
      positions[base + 7] = 5 * Math.sin(a1);
      positions[base + 8] = 5;
    }

    const profile = extractRadialToolProfile({ positions, normals }, 64);
    expect(profile).not.toBeNull();
    expect(profile!.radius).toBeCloseTo(5, 2);
    expect(evaluateRadialProfileZ(profile!, 0, 5)).toBeCloseTo(0, 2);
    expect(evaluateRadialProfileZ(profile!, 2.5, 5)).toBeCloseTo(2.5, 1);
    expect(evaluateRadialProfileZ(profile!, 5, 5)).toBeCloseTo(5, 1);

    const stock: IgmStock = {
      type: 'box',
      min: { x: 0, y: 0, z: -20 },
      max: { x: 40, y: 40, z: 0 },
    };
    const customTool: IgmTool = { number: 9, type: 'custom', diameter: 10, length: 30 };
    const doc = makeDoc(
      [
        {
          type: 'line',
          kind: 'cut',
          start: { x: 20, y: 20, z: 0 },
          end: { x: 20, y: 20, z: -6 },
          layer: 'default',
          toolNumber: 9,
        },
      ],
      stock,
      [customTool],
    );

    const mesh = simulateStockRemoval(doc, {
      resolution: 120,
      toolProfiles: { 9: profile! },
    });
    const centerZ = sampleSurfaceZAt(mesh, 20, 20, 0.25);
    const midZ = sampleSurfaceZAt(mesh, 22.5, 20, 0.2);
    expect(centerZ).toBeCloseTo(-6, 1);
    expect(midZ).toBeCloseTo(-3.5, 0);
  });

  it('carves G17 G2/G3 circular arcs analytically with uniform radial symmetry', () => {
    const stock: IgmStock = {
      type: 'box',
      min: { x: -25, y: -25, z: -15 },
      max: { x: 25, y: 25, z: 0 },
    };
    const flatTool: IgmTool = { number: 1, type: 'flat', diameter: 4, length: 30 };
    // Full CCW circle (G3) of radius 10 centered at (0,0) at z = -4
    const doc = makeDoc(
      [
        {
          type: 'arc',
          kind: 'cut',
          start: { x: 10, y: 0, z: -4 },
          end: { x: 10, y: 0, z: -4 },
          center: { x: 0, y: 0 },
          clockwise: false,
          plane: 'XY',
          layer: 'default',
          toolNumber: 1,
        },
      ],
      stock,
      [flatTool],
    );

    const mesh = simulateStockRemoval(doc, { resolution: 160 });
    // Center island at (0,0) untouched
    expect(sampleSurfaceZAt(mesh, 0, 0, 0.5)).toBeCloseTo(0, 2);
    // Cardinal and 45-degree points along radius 10 are all cleanly carved to -4
    expect(sampleSurfaceZAt(mesh, 10, 0, 0.5)).toBeCloseTo(-4, 2);
    expect(sampleSurfaceZAt(mesh, 0, 10, 0.5)).toBeCloseTo(-4, 2);
    expect(sampleSurfaceZAt(mesh, -10, 0, 0.5)).toBeCloseTo(-4, 2);
    expect(sampleSurfaceZAt(mesh, 7.07, 7.07, 0.5)).toBeCloseTo(-4, 2);
    // Outside the cut ring (radius 15) untouched
    expect(sampleSurfaceZAt(mesh, 15, 0, 0.5)).toBeCloseTo(0, 2);
  });
});

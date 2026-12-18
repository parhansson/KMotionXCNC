import { describe, expect, it } from 'vitest';
import { extractRadialToolProfile } from './stock-sim-tool-profile';
import { normalizeToolMesh } from './tool-mesh-normalize';
import type { MeshGeometryData } from './types';

/** Helper to build a simple non-indexed box mesh covering [x0..x1, y0..y1, z0..z1]. */
function makeBoxMesh(
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  z0: number,
  z1: number,
): MeshGeometryData {
  const verts: number[] = [];
  const norms: number[] = [];
  const pushTri = (a: [number, number, number], b: [number, number, number], c: [number, number, number], n: [number, number, number]) => {
    verts.push(...a, ...b, ...c);
    norms.push(...n, ...n, ...n);
  };
  const pushQuad = (a: [number, number, number], b: [number, number, number], c: [number, number, number], d: [number, number, number], n: [number, number, number]) => {
    pushTri(a, b, c, n);
    pushTri(a, c, d, n);
  };
  // Bottom & top
  pushQuad([x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [0, 0, -1]);
  pushQuad([x0, y0, z1], [x0, y1, z1], [x1, y1, z1], [x1, y0, z1], [0, 0, 1]);
  // 4 sides
  pushQuad([x0, y0, z0], [x0, y0, z1], [x1, y0, z1], [x1, y0, z0], [0, -1, 0]);
  pushQuad([x1, y1, z0], [x1, y1, z1], [x0, y1, z1], [x0, y1, z0], [0, 1, 0]);
  pushQuad([x0, y1, z0], [x0, y1, z1], [x0, y0, z1], [x0, y0, z0], [-1, 0, 0]);
  pushQuad([x1, y0, z0], [x1, y0, z1], [x1, y1, z1], [x1, y1, z0], [1, 0, 0]);
  return { positions: new Float32Array(verts), normals: new Float32Array(norms) };
}

function mergeMeshes(a: MeshGeometryData, b: MeshGeometryData): MeshGeometryData {
  const positions = new Float32Array(a.positions.length + b.positions.length);
  positions.set(a.positions, 0);
  positions.set(b.positions, a.positions.length);
  const normals = new Float32Array(a.normals.length + b.normals.length);
  normals.set(a.normals, 0);
  normals.set(b.normals, a.normals.length);
  return { positions, normals };
}

describe('normalizeToolMesh', () => {
  it('auto-detects a Y-up tool mesh and rotates it cleanly to +Z with tip at z = 0', () => {
    // 10x10x50 mm tool lying along Y (y in [5..55])
    const yUp = makeBoxMesh(-5, 5, 5, 55, -5, 5);
    const res = normalizeToolMesh(yUp, { diameter: 10, length: 50, shapeTransform: { scaleMode: 'raw-mm' } });
    expect(res.resolvedAxis).toBe('Y');
    expect(res.measuredLengthMm).toBeCloseTo(50, 3);

    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < res.mesh.positions.length; i += 3) {
      const z = res.mesh.positions[i + 2]!;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    expect(minZ).toBeCloseTo(0, 4);
    expect(maxZ).toBeCloseTo(50, 4);
  });

  it('centers asymmetric fly-cutter / 1-flute tools on the shank cylinder instead of bbox midpoint', () => {
    // Shank centered at (10, 5), radius ~3 mm (x in [7..13], y in [2..8], z in [10..50])
    const shank = makeBoxMesh(7, 13, 2, 8, 10, 50);
    // Single asymmetric cutting blade sticking out to +X: x in [10..22], y in [4..6], z in [0..10]
    const blade = makeBoxMesh(10, 22, 4, 6, 0, 10);
    const flyCutter = mergeMeshes(shank, blade);

    const shankRes = normalizeToolMesh(flyCutter, {
      diameter: 24,
      length: 50,
      shapeTransform: { axis: 'Z', centerMode: 'shank', scaleMode: 'raw-mm' },
    });
    // Distance from true shank center (10, 5) to blade corner (22, 6) is hypot(12, 1) ≈ 12.04 mm
    expect(shankRes.measuredDiameterMm).toBeCloseTo(Math.hypot(12, 1) * 2, 2);

    // Extracting profile with assumeCentered: true preserves the true shank-centered radius!
    const prof = extractRadialToolProfile(shankRes.mesh, 96, { assumeCentered: true });
    expect(prof).not.toBeNull();
    expect(prof!.radius).toBeCloseTo(Math.hypot(12, 1), 2);

    // Compare with bbox centering, which shifts center to x = 14.5 and shrinks max radius to ~7.5
    const bboxRes = normalizeToolMesh(flyCutter, {
      diameter: 24,
      length: 50,
      shapeTransform: { axis: 'Z', centerMode: 'bbox', scaleMode: 'raw-mm' },
    });
    expect(bboxRes.measuredDiameterMm).toBeLessThan(18);
  });

  it('ignores wide tool holders above fluteLengthMm when calibrating diameter and extracting cut profile', () => {
    // 10 mm square-profile flute (half-width 5 -> corner r = sqrt(50) ≈ 7.071) for z in [0..20]
    // plus huge 50 mm holder (half-width 25) for z in [25..60]
    const flutes = makeBoxMesh(-3.5355, 3.5355, -3.5355, 3.5355, 0, 20); // corner R = 5.0 mm (Ø10)
    const holder = makeBoxMesh(-25, 25, -25, 25, 25, 60);
    const withHolder = mergeMeshes(flutes, holder);

    const res = normalizeToolMesh(withHolder, {
      diameter: 12,
      length: 60,
      shapeTransform: {
        axis: 'Z',
        centerMode: 'origin',
        scaleMode: 'match-diameter',
        fluteLengthMm: 20,
      },
    });
    // Measured cutting Ø before scaling is 10 mm (ignoring the Ø70 holder!)
    expect(res.measuredDiameterMm).toBeCloseTo(10, 2);
    // Scaled by 12 / 10 = 1.2 so flutes become exact Ø12 mm
    expect(res.scaleFactor).toBeCloseTo(1.2, 3);

    const prof = extractRadialToolProfile(res.mesh, 96, {
      assumeCentered: true,
      maxHeightMm: 20 * res.scaleFactor,
    });
    expect(prof).not.toBeNull();
    expect(prof!.radius).toBeCloseTo(6, 2); // exact 12 / 2 = 6 mm!
  });

  it('supports raw-inch scaling (×25.4) and 180° flip', () => {
    // 0.5 inch diameter (R = 0.25 in), 2 inch tall tool
    const inchTool = makeBoxMesh(-0.25, 0.25, 0, 0, 0, 2);
    const res = normalizeToolMesh(inchTool, {
      diameter: 12.7,
      length: 50.8,
      shapeTransform: { axis: 'Z', flip: true, centerMode: 'origin', scaleMode: 'raw-inch' },
    });
    expect(res.measuredDiameterMm).toBeCloseTo(12.7, 2);
    expect(res.measuredLengthMm).toBeCloseTo(50.8, 2);
  });
});

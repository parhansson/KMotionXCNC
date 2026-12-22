import { describe, expect, it } from 'vitest';
import { computeMeshBounds, extractFaceSubmesh, pickReferenceMeshFace } from './face-picking';
import type { MeshGeometryData } from './types';
import { transformMeshGeometry } from './model-setup-transform';

describe('face-picking utilities', () => {
  // Two stacked triangles: face 1 at z=0, face 2 at z=10
  const mesh: MeshGeometryData = {
    positions: new Float32Array([
      // Face 1 (z = 0)
      0, 0, 0, 10, 0, 0, 0, 10, 0,
      // Face 2 (z = 10)
      0, 0, 10, 10, 0, 10, 0, 10, 10,
    ]),
    normals: new Float32Array([
      0, 0, 1, 0, 0, 1, 0, 0, 1,
      0, 0, 1, 0, 0, 1, 0, 0, 1,
    ]),
    indices: new Uint32Array([0, 1, 2, 3, 4, 5]),
    faceIds: new Uint32Array([1, 2]),
  };

  it('picks the closest intersected B-Rep face along a ray', () => {
    const hitTop = pickReferenceMeshFace(mesh, { x: 2, y: 2, z: 20 }, { x: 0, y: 0, z: -1 });
    expect(hitTop?.faceId).toBe(2);
    expect(hitTop?.distance).toBeCloseTo(10, 5);
    expect(hitTop?.point.z).toBeCloseTo(10, 5);

    const hitBottom = pickReferenceMeshFace(mesh, { x: 2, y: 2, z: -5 }, { x: 0, y: 0, z: 1 });
    expect(hitBottom?.faceId).toBe(1);
    expect(hitBottom?.distance).toBeCloseTo(5, 5);

    const miss = pickReferenceMeshFace(mesh, { x: 50, y: 50, z: 20 }, { x: 0, y: 0, z: -1 });
    expect(miss).toBeNull();
  });

  it('extracts a standalone submesh for a selected faceId', () => {
    const sub = extractFaceSubmesh(mesh, 2);
    expect(sub).not.toBeNull();
    expect(sub!.positions.length).toBe(9);
    expect(sub!.positions[2]).toBe(10);
    expect(extractFaceSubmesh(mesh, 99)).toBeNull();
  });

  it('computes exact mesh bounding box', () => {
    const bounds = computeMeshBounds(mesh);
    expect(bounds).toEqual({
      min: { x: 0, y: 0, z: 0 },
      max: { x: 10, y: 10, z: 10 },
    });
  });

  it('rotates smooth corner normals once and preserves them in the selection overlay', () => {
    const normals = mesh.normals.slice();
    normals.set([1, 0, 0, 0.6, 0.8, 0, 0, 1, 0], 9);
    const placed = transformMeshGeometry({ ...mesh, normals }, {
      rot: [0, -1, 0, 1, 0, 0, 0, 0, 1], trans: { x: 10, y: 20, z: 30 },
    });
    expect(placed.indices).toEqual(mesh.indices);
    expect(placed.faceIds).toEqual(mesh.faceIds);
    const sub = extractFaceSubmesh(placed, 2)!;
    expect(sub.positions.slice(0, 3)).toEqual(new Float32Array([10, 20, 40]));
    expect(sub.normals).toEqual(new Float32Array([0, 1, 0, -0.8, 0.6, 0, -1, 0, 0]));
  });
});

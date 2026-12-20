import { describe, expect, it } from 'vitest';
import type { BRepFaceInfo } from '@kmxcnc/plugin-sdk';
import type { MeshGeometryData } from '@kmxcnc/viewer-3d';
import {
  IDENTITY_MODEL_TRANSFORM,
  applyDatumPreset,
  applyMat3,
  applyRotationAroundBounds,
  computeTransformedMeshBounds,
  rotationAlignVectorToPlusZ,
  rotationMatrixAxisDeg,
  transformBRepFaces,
  transformIgmSegments,
  transformMeshGeometry,
} from './model-setup-transform';

function makeBoxMesh(): MeshGeometryData {
  // Simple 2-triangle box top & bottom corners covering X[10..50], Y[20..40], Z[0..10]
  return {
    positions: new Float32Array([
      10, 20, 0,
      50, 20, 0,
      50, 40, 10,
      10, 40, 10,
    ]),
    normals: new Float32Array([
      0, 0, 1,
      0, 0, 1,
      1, 0, 0,
      1, 0, 0,
    ]),
    indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
    faceIds: new Uint32Array([0, 1]),
  };
}

describe('model-setup-transform', () => {
  it('aligns any planar normal (including +X, -Z, and angled) onto +Z with det=+1', () => {
    for (const n of [
      { x: 1, y: 0, z: 0 },
      { x: 0, y: -1, z: 0 },
      { x: 0, y: 0, z: -1 },
      { x: 0.6, y: 0.8, z: 0 },
      { x: 0.3, y: -0.4, z: 0.866 },
    ]) {
      const rot = rotationAlignVectorToPlusZ(n);
      const mapped = applyMat3(rot, n);
      const len = Math.hypot(n.x, n.y, n.z);
      expect(mapped.x).toBeCloseTo(0, 5);
      expect(mapped.y).toBeCloseTo(0, 5);
      expect(mapped.z).toBeCloseTo(len, 5);
    }
  });

  it('places top at Z=0 after aligning a vertical +X face to +Z and updates BRep face metadata', () => {
    const raw = makeBoxMesh();
    const rot = rotationAlignVectorToPlusZ({ x: 1, y: 0, z: 0 });
    const tr = applyRotationAroundBounds(IDENTITY_MODEL_TRANSFORM, raw, rot);
    const bounds = computeTransformedMeshBounds(raw, tr)!;
    expect(bounds.max.z).toBeCloseTo(0, 5);
    // Original X span (40 mm) is now Z depth (-40..0)
    expect(bounds.min.z).toBeCloseTo(-40, 5);

    const tMesh = transformMeshGeometry(raw, tr);
    const faces: BRepFaceInfo[] = [
      {
        faceId: 1,
        surfaceType: 'cylinder',
        axis: { x: 1, y: 0, z: 0 },
        center: { x: 30, y: 30, z: 5 },
        radius: 3,
        minZ: 0,
        maxZ: 10,
      },
    ];
    const tFaces = transformBRepFaces(faces, tMesh, tr)!;
    expect(Math.abs(tFaces[0]!.axis!.z)).toBeCloseTo(1, 5);
  });

  it('applies datum presets (top-center, front-left, back-left) with Z=0 at top', () => {
    const raw = makeBoxMesh();
    const centerTr = applyDatumPreset(IDENTITY_MODEL_TRANSFORM, raw, 'top-center');
    const cb = computeTransformedMeshBounds(raw, centerTr)!;
    expect((cb.min.x + cb.max.x) * 0.5).toBeCloseTo(0, 5);
    expect((cb.min.y + cb.max.y) * 0.5).toBeCloseTo(0, 5);
    expect(cb.max.z).toBeCloseTo(0, 5);

    const flTr = applyDatumPreset(IDENTITY_MODEL_TRANSFORM, raw, 'front-left');
    const flb = computeTransformedMeshBounds(raw, flTr)!;
    expect(flb.min.x).toBeCloseTo(0, 5);
    expect(flb.min.y).toBeCloseTo(0, 5);
    expect(flb.max.z).toBeCloseTo(0, 5);

    const blTr = applyDatumPreset(IDENTITY_MODEL_TRANSFORM, raw, 'back-left');
    const blb = computeTransformedMeshBounds(raw, blTr)!;
    expect(blb.min.x).toBeCloseTo(0, 5);
    expect(blb.max.y).toBeCloseTo(0, 5);
    expect(blb.max.z).toBeCloseTo(0, 5);
  });

  it('transforms extracted STEP contour segments into the oriented coordinate frame', () => {
    const rotZ90 = rotationMatrixAxisDeg('Z', 90);
    const tr = { rot: rotZ90, trans: { x: 10, y: 0, z: -5 } };
    const out = transformIgmSegments(
      [
        {
          id: 's1',
          type: 'line',
          kind: 'geometry',
          layer: 'l1',
          start: { x: 5, y: 0, z: 0 },
          end: { x: 5, y: 10, z: 0 },
        },
      ],
      tr,
    );
    expect(out[0]!.start).toEqual({ x: 10, y: 5, z: -5 });
    expect(out[0]!.end).toEqual({ x: 0, y: 5, z: -5 });
  });
});

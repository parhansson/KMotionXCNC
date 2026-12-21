import { expect, it } from 'vitest';
import { extractRadialToolProfile, normalizeToolMesh } from './index';

const positions = new Float32Array([0, 0, 0, 3, 0, 3, 0, 3, 3, -3, 0, 3]);
const indices = new Uint32Array([0, 1, 2, 0, 2, 3]);

it('extracts the same axial and radial envelopes with or without indexing and normals', () => {
  const expanded = new Float32Array(Array.from(indices).flatMap(i =>
    Array.from(positions.subarray(3 * i, 3 * i + 3))));
  const options = { assumeCentered: true };
  const profile = extractRadialToolProfile({ positions, indices }, 96, options);
  expect(profile?.radius).toBe(3);
  expect(profile?.height).toBe(3);
  expect(profile?.axialRadiusSamples?.at(-1)).toBe(3);
  expect(profile).toEqual(extractRadialToolProfile({ positions: expanded }, 96, options));
});

it('keeps triangle source IDs aligned and independent after axis rotation', () => {
  const faceIds = new Uint32Array([17, 8]);
  const { mesh } = normalizeToolMesh({
    positions, normals: new Float32Array(positions.length), indices, faceIds,
  }, null, { axis: 'X', scaleMode: 'raw-mm' });
  expect(mesh.indices).toEqual(indices);
  expect(mesh.faceIds).toEqual(faceIds);
  expect(mesh.faceIds).not.toBe(faceIds);
});

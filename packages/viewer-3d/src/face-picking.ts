import type { MeshGeometryData, Vec3 } from './types';

export interface FacePickHit {
  faceId: number;
  distance: number;
  point: Vec3;
}

/**
 * Pure Möller–Trumbore ray-triangle intersection against a `MeshGeometryData` carrying `faceIds`.
 * Returns the closest hit face along the ray `(origin + t * dir, t > 0)` in work coordinates.
 */
export function pickReferenceMeshFace(
  mesh: MeshGeometryData | null | undefined,
  origin: Vec3,
  dir: Vec3,
): FacePickHit | null {
  if (!mesh?.faceIds || mesh.faceIds.length === 0 || mesh.positions.length < 9) {
    return null;
  }

  const pos = mesh.positions;
  const idx = mesh.indices;
  const faceIds = mesh.faceIds;
  const triCount = idx ? Math.floor(idx.length / 3) : Math.floor(pos.length / 9);
  const count = Math.min(triCount, faceIds.length);

  const ox = origin.x;
  const oy = origin.y;
  const oz = origin.z;
  const dx = dir.x;
  const dy = dir.y;
  const dz = dir.z;

  let bestT = Infinity;
  let bestFace = -1;
  const EPS = 1e-7;

  for (let t = 0; t < count; t++) {
    const i0 = (idx ? idx[t * 3]! : t * 3) * 3;
    const i1 = (idx ? idx[t * 3 + 1]! : t * 3 + 1) * 3;
    const i2 = (idx ? idx[t * 3 + 2]! : t * 3 + 2) * 3;

    const v0x = pos[i0]!;
    const v0y = pos[i0 + 1]!;
    const v0z = pos[i0 + 2]!;
    const e1x = pos[i1]! - v0x;
    const e1y = pos[i1 + 1]! - v0y;
    const e1z = pos[i1 + 2]! - v0z;
    const e2x = pos[i2]! - v0x;
    const e2y = pos[i2 + 1]! - v0y;
    const e2z = pos[i2 + 2]! - v0z;

    // pvec = dir × e2
    const px = dy * e2z - dz * e2y;
    const py = dz * e2x - dx * e2z;
    const pz = dx * e2y - dy * e2x;

    const det = e1x * px + e1y * py + e1z * pz;
    if (det > -EPS && det < EPS) continue;
    const invDet = 1 / det;

    const tx = ox - v0x;
    const ty = oy - v0y;
    const tz = oz - v0z;
    const u = (tx * px + ty * py + tz * pz) * invDet;
    if (u < 0 || u > 1) continue;

    // qvec = tvec × e1
    const qx = ty * e1z - tz * e1y;
    const qy = tz * e1x - tx * e1z;
    const qz = tx * e1y - ty * e1x;
    const v = (dx * qx + dy * qy + dz * qz) * invDet;
    if (v < 0 || u + v > 1) continue;

    const dist = (e2x * qx + e2y * qy + e2z * qz) * invDet;
    if (dist > EPS && dist < bestT) {
      bestT = dist;
      bestFace = faceIds[t]!;
    }
  }

  if (bestFace < 0) return null;
  return {
    faceId: bestFace,
    distance: bestT,
    point: {
      x: ox + dx * bestT,
      y: oy + dy * bestT,
      z: oz + dz * bestT,
    },
  };
}

/**
 * Extracts all triangles belonging to `targetFaceId` into a standalone `MeshGeometryData`
 * so both WebGPU and WebGL renderers can highlight a clicked B-Rep face identically.
 */
export function extractFaceSubmesh(
  mesh: MeshGeometryData | null | undefined,
  targetFaceId: number | null | undefined,
): MeshGeometryData | null {
  if (
    !mesh?.faceIds ||
    targetFaceId === null ||
    targetFaceId === undefined ||
    targetFaceId < 0
  ) {
    return null;
  }

  const pos = mesh.positions;
  const norm = mesh.normals;
  const idx = mesh.indices;
  const faceIds = mesh.faceIds;
  const triCount = idx ? Math.floor(idx.length / 3) : Math.floor(pos.length / 9);
  const count = Math.min(triCount, faceIds.length);

  let matchTris = 0;
  for (let t = 0; t < count; t++) {
    if (faceIds[t] === targetFaceId) matchTris++;
  }
  if (matchTris === 0) return null;

  const outPos = new Float32Array(matchTris * 9);
  const outNorm = new Float32Array(matchTris * 9);
  let w = 0;

  for (let t = 0; t < count; t++) {
    if (faceIds[t] !== targetFaceId) continue;
    for (let k = 0; k < 3; k++) {
      const vi = (idx ? idx[t * 3 + k]! : t * 3 + k) * 3;
      outPos[w] = pos[vi]!;
      outPos[w + 1] = pos[vi + 1]!;
      outPos[w + 2] = pos[vi + 2]!;
      if (vi + 2 < norm.length) {
        outNorm[w] = norm[vi]!;
        outNorm[w + 1] = norm[vi + 1]!;
        outNorm[w + 2] = norm[vi + 2]!;
      } else {
        outNorm[w] = 0;
        outNorm[w + 1] = 0;
        outNorm[w + 2] = 1;
      }
      w += 3;
    }
  }

  return { positions: outPos, normals: outNorm };
}

/** Computes the axis-aligned bounding box of a `MeshGeometryData` in mm. */
export function computeMeshBounds(
  mesh: MeshGeometryData | null | undefined,
): { min: Vec3; max: Vec3 } | null {
  if (!mesh || mesh.positions.length < 3) return null;
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  const p = mesh.positions;
  for (let i = 0; i < p.length; i += 3) {
    const x = p[i]!;
    const y = p[i + 1]!;
    const z = p[i + 2]!;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  if (!Number.isFinite(minX)) return null;
  return {
    min: { x: minX, y: minY, z: minZ },
    max: { x: maxX, y: maxY, z: maxZ },
  };
}

import type { IgmSegment, Vec3, Vec8 } from '@kmxcnc/igm';
import type { MeshGeometryData } from './types';

/** Structural B-Rep face descriptor compatible with `@kmxcnc/plugin-sdk`'s `BRepFaceInfo`. */
export interface SetupBRepFaceInfo {
  faceId: number;
  surfaceType: 'plane' | 'cylinder' | 'cone' | 'sphere' | 'torus' | 'freeform' | (string & {});
  normal?: Vec3;
  axis?: Vec3;
  center?: Vec3;
  radius?: number;
  minZ: number;
  maxZ: number;
}

type BRepFaceInfo = SetupBRepFaceInfo;

/**
 * Proper 3D rigid transformation (`p' = R · p + t`, `det(R) = +1`) stored as a row-major 3×3
 * orthonormal rotation matrix `rot` plus translation `trans` in mm.
 */
export interface ModelRigidTransform {
  /** Row-major 3×3 rotation matrix `[r00, r01, r02, r10, r11, r12, r20, r21, r22]`. */
  rot: readonly [number, number, number, number, number, number, number, number, number];
  /** Translation vector (mm). */
  trans: Vec3;
}

export type ModelDatumPreset = 'top-center' | 'front-left' | 'back-left' | 'front-right' | 'back-right';

export const IDENTITY_MODEL_TRANSFORM: ModelRigidTransform = {
  rot: [1, 0, 0, 0, 1, 0, 0, 0, 1],
  trans: { x: 0, y: 0, z: 0 },
};

export function isIdentityTransform(tr: ModelRigidTransform): boolean {
  const r = tr.rot;
  return (
    Math.abs(r[0] - 1) < 1e-6 &&
    Math.abs(r[4] - 1) < 1e-6 &&
    Math.abs(r[8] - 1) < 1e-6 &&
    Math.abs(r[1]) < 1e-6 &&
    Math.abs(r[2]) < 1e-6 &&
    Math.abs(r[3]) < 1e-6 &&
    Math.abs(r[5]) < 1e-6 &&
    Math.abs(r[6]) < 1e-6 &&
    Math.abs(r[7]) < 1e-6 &&
    Math.abs(tr.trans.x) < 1e-6 &&
    Math.abs(tr.trans.y) < 1e-6 &&
    Math.abs(tr.trans.z) < 1e-6
  );
}

export function applyMat3(
  r: ModelRigidTransform['rot'],
  v: Vec3,
): Vec3 {
  return {
    x: r[0] * v.x + r[1] * v.y + r[2] * v.z,
    y: r[3] * v.x + r[4] * v.y + r[5] * v.z,
    z: r[6] * v.x + r[7] * v.y + r[8] * v.z,
  };
}

export function applyRigidPoint(tr: ModelRigidTransform, p: Vec3): Vec3 {
  const rp = applyMat3(tr.rot, p);
  return {
    x: rp.x + tr.trans.x,
    y: rp.y + tr.trans.y,
    z: rp.z + tr.trans.z,
  };
}

function mulMat3(
  a: ModelRigidTransform['rot'],
  b: ModelRigidTransform['rot'],
): ModelRigidTransform['rot'] {
  return [
    a[0] * b[0] + a[1] * b[3] + a[2] * b[6],
    a[0] * b[1] + a[1] * b[4] + a[2] * b[7],
    a[0] * b[2] + a[1] * b[5] + a[2] * b[8],
    a[3] * b[0] + a[4] * b[3] + a[5] * b[6],
    a[3] * b[1] + a[4] * b[4] + a[5] * b[7],
    a[3] * b[2] + a[4] * b[5] + a[5] * b[8],
    a[6] * b[0] + a[7] * b[3] + a[8] * b[6],
    a[6] * b[1] + a[7] * b[4] + a[8] * b[7],
    a[6] * b[2] + a[7] * b[5] + a[8] * b[8],
  ];
}

/** Composes `next` AFTER `prev`: `p'' = next(prev(p))`. */
export function composeRigidTransforms(
  next: ModelRigidTransform,
  prev: ModelRigidTransform,
): ModelRigidTransform {
  const rot = mulMat3(next.rot, prev.rot);
  const rt = applyMat3(next.rot, prev.trans);
  return {
    rot,
    trans: {
      x: rt.x + next.trans.x,
      y: rt.y + next.trans.y,
      z: rt.z + next.trans.z,
    },
  };
}

/** Creates a 3×3 rotation matrix around a principal axis (`'X' | 'Y' | 'Z'`) by `angleDeg`. */
export function rotationMatrixAxisDeg(
  axis: 'X' | 'Y' | 'Z',
  angleDeg: number,
): ModelRigidTransform['rot'] {
  const rad = (angleDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  if (axis === 'X') return [1, 0, 0, 0, c, -s, 0, s, c];
  if (axis === 'Y') return [c, 0, s, 0, 1, 0, -s, 0, c];
  return [c, -s, 0, s, c, 0, 0, 0, 1];
}

/**
 * Computes the shortest 3D proper rotation matrix (`det = +1`) that maps unit vector `fromNormal`
 * onto `+Z = (0, 0, 1)`. Handles `fromNormal ≈ -Z` cleanly via a 180° flip around the X axis.
 */
export function rotationAlignVectorToPlusZ(fromNormal: Vec3): ModelRigidTransform['rot'] {
  const len = Math.hypot(fromNormal.x, fromNormal.y, fromNormal.z);
  if (len < 1e-8) return IDENTITY_MODEL_TRANSFORM.rot;
  const nx = fromNormal.x / len;
  const ny = fromNormal.y / len;
  const nz = fromNormal.z / len;

  if (nz > 0.999999) {
    return IDENTITY_MODEL_TRANSFORM.rot;
  }
  if (nz < -0.999999) {
    // 180° rotation around X: (x, y, z) -> (x, -y, -z)
    return [1, 0, 0, 0, -1, 0, 0, 0, -1];
  }

  // Axis = normalize(n × +Z) = (ny, -nx, 0) / sin(theta)
  const vx = ny;
  const vy = -nx;
  const sSq = vx * vx + vy * vy;
  const k = (1 - nz) / sSq; // (1 - cos) / sin^2 = 1 / (1 + cos)
  // Rodrigues: R = I + [v]_x + k * [v]_x^2, with v = (vx, vy, 0)
  return [
    1 - k * vy * vy,
    k * vx * vy,
    vy,
    k * vx * vy,
    1 - k * vx * vx,
    -vx,
    -vy,
    vx,
    1 - k * (vx * vx + vy * vy),
  ];
}

/**
 * Returns a new `ModelRigidTransform` rotated around the current bounding-box center
 * by `rotDelta`, then snapped so `max.z === 0`.
 */
export function applyRotationAroundBounds(
  current: ModelRigidTransform,
  rawMesh: MeshGeometryData,
  rotDelta: ModelRigidTransform['rot'],
): ModelRigidTransform {
  const rotatedOnly: ModelRigidTransform = {
    rot: mulMat3(rotDelta, current.rot),
    trans: { x: 0, y: 0, z: 0 },
  };
  const b = computeTransformedMeshBounds(rawMesh, rotatedOnly);
  if (!b) return rotatedOnly;
  // Preserve current XY datum center while placing top of part cleanly at Z = 0
  const prevB = computeTransformedMeshBounds(rawMesh, current);
  const targetCx = prevB ? (prevB.min.x + prevB.max.x) * 0.5 : (b.min.x + b.max.x) * 0.5;
  const targetCy = prevB ? (prevB.min.y + prevB.max.y) * 0.5 : (b.min.y + b.max.y) * 0.5;
  return {
    rot: rotatedOnly.rot,
    trans: {
      x: targetCx - (b.min.x + b.max.x) * 0.5,
      y: targetCy - (b.min.y + b.max.y) * 0.5,
      z: -b.max.z,
    },
  };
}

/**
 * Shifts `current` in XYZ so the chosen workshop datum sits at `(0, 0, 0)` (with top at `Z = 0`).
 */
export function applyDatumPreset(
  current: ModelRigidTransform,
  rawMesh: MeshGeometryData,
  preset: ModelDatumPreset,
): ModelRigidTransform {
  const b = computeTransformedMeshBounds(rawMesh, current);
  if (!b) return current;
  let dx = 0;
  let dy = 0;
  switch (preset) {
    case 'top-center':
      dx = -(b.min.x + b.max.x) * 0.5;
      dy = -(b.min.y + b.max.y) * 0.5;
      break;
    case 'front-left':
      dx = -b.min.x;
      dy = -b.min.y;
      break;
    case 'back-left':
      dx = -b.min.x;
      dy = -b.max.y;
      break;
    case 'front-right':
      dx = -b.max.x;
      dy = -b.min.y;
      break;
    case 'back-right':
      dx = -b.max.x;
      dy = -b.max.y;
      break;
  }
  const dz = -b.max.z;
  return {
    rot: current.rot,
    trans: {
      x: current.trans.x + dx,
      y: current.trans.y + dy,
      z: current.trans.z + dz,
    },
  };
}

export function computeTransformedMeshBounds(
  mesh: MeshGeometryData,
  tr: ModelRigidTransform,
): { min: Vec3; max: Vec3 } | null {
  const pos = mesh.positions;
  if (pos.length < 3) return null;
  const r = tr.rot;
  const tx = tr.trans.x;
  const ty = tr.trans.y;
  const tz = tr.trans.z;
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < pos.length; i += 3) {
    const x0 = pos[i]!;
    const y0 = pos[i + 1]!;
    const z0 = pos[i + 2]!;
    const x = r[0] * x0 + r[1] * y0 + r[2] * z0 + tx;
    const y = r[3] * x0 + r[4] * y0 + r[5] * z0 + ty;
    const z = r[6] * x0 + r[7] * y0 + r[8] * z0 + tz;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  return {
    min: { x: minX, y: minY, z: minZ },
    max: { x: maxX, y: maxY, z: maxZ },
  };
}

/**
 * Applies a rigid transform to `MeshGeometryData` (positions + normals), preserving `indices` and `faceIds`.
 */
export function transformMeshGeometry(
  mesh: MeshGeometryData,
  tr: ModelRigidTransform,
): MeshGeometryData {
  if (isIdentityTransform(tr)) return mesh;
  const positions = transformModelPositions(mesh.positions, tr);
  const srcNorm = mesh.normals;
  const normals = new Float32Array(srcNorm.length);
  const r = tr.rot;
  for (let i = 0; i < srcNorm.length; i += 3) {
    const nx = srcNorm[i]!;
    const ny = srcNorm[i + 1]!;
    const nz = srcNorm[i + 2]!;
    normals[i] = r[0] * nx + r[1] * ny + r[2] * nz;
    normals[i + 1] = r[3] * nx + r[4] * ny + r[5] * nz;
    normals[i + 2] = r[6] * nx + r[7] * ny + r[8] * nz;
  }
  return {
    positions,
    normals,
    ...(mesh.indices ? { indices: mesh.indices } : {}),
    ...(mesh.faceIds ? { faceIds: mesh.faceIds } : {}),
  };
}

/** Place packed XYZ vertices and CAD line endpoints in exactly the same frame. */
export function transformModelPositions(src: Float32Array, tr: ModelRigidTransform): Float32Array {
  if (isIdentityTransform(tr)) return src;
  const positions = new Float32Array(src.length);
  const { rot: r, trans } = tr;
  for (let i = 0; i < src.length; i += 3) {
    const x = src[i]!, y = src[i + 1]!, z = src[i + 2]!;
    positions[i] = r[0] * x + r[1] * y + r[2] * z + trans.x;
    positions[i + 1] = r[3] * x + r[4] * y + r[5] * z + trans.y;
    positions[i + 2] = r[6] * x + r[7] * y + r[8] * z + trans.z;
  }
  return positions;
}

/**
 * Transforms B-Rep face metadata (`normal`, `axis`, `center`) and recomputes exact `minZ`/`maxZ`
 * per face directly from the transformed mesh triangles.
 */
export function transformBRepFaces<T extends BRepFaceInfo>(
  faces: readonly T[] | undefined,
  transformedMesh: MeshGeometryData,
  tr: ModelRigidTransform,
): T[] | undefined {
  if (!faces) return undefined;
  if (isIdentityTransform(tr)) return [...faces];

  // Recompute exact minZ/maxZ per faceId from transformedMesh triangles
  const zMinByFace = new Map<number, number>();
  const zMaxByFace = new Map<number, number>();
  const faceIds = transformedMesh.faceIds;
  const pos = transformedMesh.positions;
  const indices = transformedMesh.indices;
  if (faceIds) {
    const triCount = faceIds.length;
    for (let t = 0; t < triCount; t++) {
      const fid = faceIds[t]!;
      const i0 = indices ? indices[t * 3]! : t * 3;
      const i1 = indices ? indices[t * 3 + 1]! : t * 3 + 1;
      const i2 = indices ? indices[t * 3 + 2]! : t * 3 + 2;
      const z0 = pos[i0 * 3 + 2]!;
      const z1 = pos[i1 * 3 + 2]!;
      const z2 = pos[i2 * 3 + 2]!;
      const tMin = Math.min(z0, z1, z2);
      const tMax = Math.max(z0, z1, z2);
      const prevMin = zMinByFace.get(fid);
      const prevMax = zMaxByFace.get(fid);
      if (prevMin === undefined || tMin < prevMin) zMinByFace.set(fid, tMin);
      if (prevMax === undefined || tMax > prevMax) zMaxByFace.set(fid, tMax);
    }
  }

  return faces.map((f) => {
    const normal = f.normal ? applyMat3(tr.rot, f.normal) : undefined;
    const axis = f.axis ? applyMat3(tr.rot, f.axis) : undefined;
    const center = f.center ? applyRigidPoint(tr, f.center) : undefined;
    const minZ = zMinByFace.get(f.faceId) ?? f.minZ;
    const maxZ = zMaxByFace.get(f.faceId) ?? f.maxZ;
    return {
      ...f,
      ...(normal ? { normal } : {}),
      ...(axis ? { axis } : {}),
      ...(center ? { center } : {}),
      minZ,
      maxZ,
    };
  });
}

function transformVec8(tr: ModelRigidTransform, p: Vec8): Vec8 {
  const tp = applyRigidPoint(tr, p);
  return {
    ...p,
    x: Number(tp.x.toFixed(5)),
    y: Number(tp.y.toFixed(5)),
    z: Number(tp.z.toFixed(5)),
  };
}

/**
 * Transforms extracted STEP B-Rep contour `IgmSegment[]` into the active Setup coordinate frame.
 */
export function transformIgmSegments(
  segments: readonly IgmSegment[],
  tr: ModelRigidTransform,
): IgmSegment[] {
  if (isIdentityTransform(tr)) return [...segments];
  return segments.map((seg) => {
    if (seg.type === 'line' || seg.type === 'point') {
      return {
        ...seg,
        start: transformVec8(tr, seg.start),
        end: transformVec8(tr, seg.end),
      };
    }
    if (seg.type === 'arc') {
      const start = transformVec8(tr, seg.start);
      const end = transformVec8(tr, seg.end);
      const centerRaw = applyRigidPoint(tr, {
        x: seg.center.x,
        y: seg.center.y,
        z: seg.center.z ?? seg.start.z,
      });
      return {
        ...seg,
        start,
        end,
        center: {
          x: Number(centerRaw.x.toFixed(5)),
          y: Number(centerRaw.y.toFixed(5)),
          z: Number(centerRaw.z.toFixed(5)),
        },
        plane: 'XY',
      };
    }
    if (seg.type === 'bezier') {
      const cp1 = applyRigidPoint(tr, seg.cp1);
      const cp2 = applyRigidPoint(tr, seg.cp2);
      return {
        ...seg,
        start: transformVec8(tr, seg.start),
        end: transformVec8(tr, seg.end),
        cp1: {
          x: Number(cp1.x.toFixed(5)),
          y: Number(cp1.y.toFixed(5)),
          z: Number(cp1.z.toFixed(5)),
        },
        cp2: {
          x: Number(cp2.x.toFixed(5)),
          y: Number(cp2.y.toFixed(5)),
          z: Number(cp2.z.toFixed(5)),
        },
      };
    }
    return {
      ...seg,
      start: transformVec8(tr, seg.start),
      end: transformVec8(tr, seg.end),
      controlPoints: seg.controlPoints.map((cp) => transformVec8(tr, cp)),
    };
  });
}

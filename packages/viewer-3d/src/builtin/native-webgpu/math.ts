import type { Vec3 } from '@kmxcnc/viewer-3d';

/** Column-major 4x4 matrix (WebGPU / WGSL clip-space Z in [0, 1]). */
export type Mat4 = Float32Array;

export function mat4Identity(): Mat4 {
  const m = new Float32Array(16);
  m[0] = 1;
  m[5] = 1;
  m[10] = 1;
  m[15] = 1;
  return m;
}

export function mat4Multiply(a: Mat4, b: Mat4): Mat4 {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4 + 0]!;
    const b1 = b[col * 4 + 1]!;
    const b2 = b[col * 4 + 2]!;
    const b3 = b[col * 4 + 3]!;
    out[col * 4 + 0] = a[0]! * b0 + a[4]! * b1 + a[8]! * b2 + a[12]! * b3;
    out[col * 4 + 1] = a[1]! * b0 + a[5]! * b1 + a[9]! * b2 + a[13]! * b3;
    out[col * 4 + 2] = a[2]! * b0 + a[6]! * b1 + a[10]! * b2 + a[14]! * b3;
    out[col * 4 + 3] = a[3]! * b0 + a[7]! * b1 + a[11]! * b2 + a[15]! * b3;
  }
  return out;
}

/** Right-handed perspective projection with WebGPU NDC depth [0, 1]. */
export function mat4PerspectiveZO(
  fovYRad: number,
  aspect: number,
  near: number,
  far: number,
): Mat4 {
  const f = 1 / Math.tan(fovYRad / 2);
  const nf = 1 / (near - far);
  const m = new Float32Array(16);
  m[0] = f / Math.max(aspect, 1e-4);
  m[5] = f;
  m[10] = far * nf;
  m[11] = -1;
  m[14] = far * near * nf;
  return m;
}

/** Right-handed lookAt matrix (Z-up CNC coordinates). */
export function mat4LookAt(eye: Vec3, target: Vec3, up: Vec3): Mat4 {
  let zx = eye.x - target.x;
  let zy = eye.y - target.y;
  let zz = eye.z - target.z;
  let zLen = Math.hypot(zx, zy, zz);
  if (zLen < 1e-8) {
    zz = 1;
    zLen = 1;
  }
  zx /= zLen;
  zy /= zLen;
  zz /= zLen;

  let xx = up.y * zz - up.z * zy;
  let xy = up.z * zx - up.x * zz;
  let xz = up.x * zy - up.y * zx;
  let xLen = Math.hypot(xx, xy, xz);
  if (xLen < 1e-8) {
    // Fallback when looking straight down Z
    xx = 1;
    xy = 0;
    xz = 0;
    xLen = 1;
  }
  xx /= xLen;
  xy /= xLen;
  xz /= xLen;

  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;

  const m = new Float32Array(16);
  m[0] = xx;
  m[1] = yx;
  m[2] = zx;
  m[3] = 0;
  m[4] = xy;
  m[5] = yy;
  m[6] = zy;
  m[7] = 0;
  m[8] = xz;
  m[9] = yz;
  m[10] = zz;
  m[11] = 0;
  m[12] = -(xx * eye.x + xy * eye.y + xz * eye.z);
  m[13] = -(yx * eye.x + yy * eye.y + yz * eye.z);
  m[14] = -(zx * eye.x + zy * eye.y + zz * eye.z);
  m[15] = 1;
  return m;
}

export function mat4Scale(sx: number, sy: number, sz: number): Mat4 {
  const m = mat4Identity();
  m[0] = sx;
  m[5] = sy;
  m[10] = sz;
  return m;
}

/** Inverts a 4x4 column-major matrix (returns identity if singular). */
export function mat4Invert(m: Mat4): Mat4 {
  const a00 = m[0]!, a01 = m[1]!, a02 = m[2]!, a03 = m[3]!;
  const a10 = m[4]!, a11 = m[5]!, a12 = m[6]!, a13 = m[7]!;
  const a20 = m[8]!, a21 = m[9]!, a22 = m[10]!, a23 = m[11]!;
  const a30 = m[12]!, a31 = m[13]!, a32 = m[14]!, a33 = m[15]!;

  const b00 = a00 * a11 - a01 * a10;
  const b01 = a00 * a12 - a02 * a10;
  const b02 = a00 * a13 - a03 * a10;
  const b03 = a01 * a12 - a02 * a11;
  const b04 = a01 * a13 - a03 * a11;
  const b05 = a02 * a13 - a03 * a12;
  const b06 = a20 * a31 - a21 * a30;
  const b07 = a20 * a32 - a22 * a30;
  const b08 = a20 * a33 - a23 * a30;
  const b09 = a21 * a32 - a22 * a31;
  const b10 = a21 * a33 - a23 * a31;
  const b11 = a22 * a33 - a23 * a32;

  const det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (Math.abs(det) < 1e-12) return mat4Identity();
  const invDet = 1 / det;

  const out = new Float32Array(16);
  out[0] = (a11 * b11 - a12 * b10 + a13 * b09) * invDet;
  out[1] = (a02 * b10 - a01 * b11 - a03 * b09) * invDet;
  out[2] = (a31 * b05 - a32 * b04 + a33 * b03) * invDet;
  out[3] = (a22 * b04 - a21 * b05 - a23 * b03) * invDet;
  out[4] = (a12 * b08 - a10 * b11 - a13 * b07) * invDet;
  out[5] = (a00 * b11 - a02 * b08 + a03 * b07) * invDet;
  out[6] = (a32 * b02 - a30 * b05 - a33 * b01) * invDet;
  out[7] = (a20 * b05 - a22 * b02 + a23 * b01) * invDet;
  out[8] = (a10 * b10 - a11 * b08 + a13 * b06) * invDet;
  out[9] = (a01 * b08 - a00 * b10 - a03 * b06) * invDet;
  out[10] = (a30 * b04 - a31 * b02 + a33 * b00) * invDet;
  out[11] = (a21 * b02 - a20 * b04 - a23 * b00) * invDet;
  out[12] = (a11 * b07 - a10 * b09 - a12 * b06) * invDet;
  out[13] = (a00 * b09 - a01 * b07 + a02 * b06) * invDet;
  out[14] = (a31 * b01 - a30 * b03 - a32 * b00) * invDet;
  out[15] = (a20 * b03 - a21 * b01 + a22 * b00) * invDet;
  return out;
}

/** Builds a rigid transform placing +Z along `axis` at `origin`. */
export function mat4FromPositionAndZAxis(origin: Vec3, axis: Vec3): Mat4 {
  let zx = axis.x;
  let zy = axis.y;
  let zz = axis.z;
  const zLen = Math.hypot(zx, zy, zz);
  if (zLen < 1e-6) {
    zx = 0;
    zy = 0;
    zz = 1;
  } else {
    zx /= zLen;
    zy /= zLen;
    zz /= zLen;
  }
  const refX = Math.abs(zz) < 0.9 ? 0 : 1;
  const refY = Math.abs(zz) < 0.9 ? 0 : 0;
  const refZ = Math.abs(zz) < 0.9 ? 1 : 0;
  let xx = refY * zz - refZ * zy;
  let xy = refZ * zx - refX * zz;
  let xz = refX * zy - refY * zx;
  const xLen = Math.hypot(xx, xy, xz) || 1;
  xx /= xLen;
  xy /= xLen;
  xz /= xLen;

  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;

  const m = new Float32Array(16);
  m[0] = xx;
  m[1] = xy;
  m[2] = xz;
  m[3] = 0;
  m[4] = yx;
  m[5] = yy;
  m[6] = yz;
  m[7] = 0;
  m[8] = zx;
  m[9] = zy;
  m[10] = zz;
  m[11] = 0;
  m[12] = origin.x;
  m[13] = origin.y;
  m[14] = origin.z;
  m[15] = 1;
  return m;
}

export interface OrbitCameraState {
  target: Vec3;
  /** Azimuth angle in radians around +Z (0 = +X, -PI/2 = -Y). */
  azimuth: number;
  /** Polar angle from +Z in radians (0.01 = top-down, PI/2 = horizon). */
  polar: number;
  distance: number;
  fovYRad: number;
}

export function getOrbitCameraEye(cam: OrbitCameraState): Vec3 {
  const sinP = Math.sin(cam.polar);
  const cosP = Math.cos(cam.polar);
  return {
    x: cam.target.x + cam.distance * sinP * Math.cos(cam.azimuth),
    y: cam.target.y + cam.distance * sinP * Math.sin(cam.azimuth),
    z: cam.target.z + cam.distance * cosP,
  };
}

export function computeOrbitViewProj(cam: OrbitCameraState, aspect: number): {
  viewProj: Mat4;
  eye: Vec3;
} {
  const eye = getOrbitCameraEye(cam);
  const up: Vec3 = cam.polar < 0.02 ? { x: 0, y: 1, z: 0 } : { x: 0, y: 0, z: 1 };
  const view = mat4LookAt(eye, cam.target, up);
  const near = Math.max(0.1, cam.distance * 0.002);
  const far = Math.max(50000, cam.distance * 50);
  const proj = mat4PerspectiveZO(cam.fovYRad, aspect, near, far);
  return { viewProj: mat4Multiply(proj, view), eye };
}

/** Projects a 3D world point to 2D pixel coordinates (returns null if behind camera). */
export function projectWorldToScreen(
  vp: Mat4,
  x: number,
  y: number,
  z: number,
  width: number,
  height: number,
): { x: number; y: number; depth: number } | null {
  const cx = vp[0]! * x + vp[4]! * y + vp[8]! * z + vp[12]!;
  const cy = vp[1]! * x + vp[5]! * y + vp[9]! * z + vp[13]!;
  const cz = vp[2]! * x + vp[6]! * y + vp[10]! * z + vp[14]!;
  const cw = vp[3]! * x + vp[7]! * y + vp[11]! * z + vp[15]!;
  if (cw <= 1e-5) return null;
  const ndcX = cx / cw;
  const ndcY = cy / cw;
  const ndcZ = cz / cw;
  if (ndcZ < 0 || ndcZ > 1) return null;
  return {
    x: (ndcX * 0.5 + 0.5) * width,
    y: (0.5 - ndcY * 0.5) * height,
    depth: ndcZ,
  };
}

/** Squared 2D distance from point P to segment AB, plus parameter t in [0, 1]. */
export function distSqPointToSegment2D(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): { distSq: number; t: number } {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-8) {
    const ex = px - ax;
    const ey = py - ay;
    return { distSq: ex * ex + ey * ey, t: 0 };
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  const qx = ax + dx * t;
  const qy = ay + dy * t;
  const ex = px - qx;
  const ey = py - qy;
  return { distSq: ex * ex + ey * ey, t };
}

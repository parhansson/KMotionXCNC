import type { MeshGeometryData } from './types';

/**
 * Zero-dependency binary & ASCII STL codec for simulator-agnostic 3D mesh export/import
 * (works with Cut Sim stock meshes, reference models, Setup 2 / Rest Machining, and 3D tools).
 */

/**
 * Encodes a `MeshGeometryData` (indexed or non-indexed triangles) into a standard
 * little-endian Binary STL (`Uint8Array`) with per-facet outward normals.
 */
export function meshToBinaryStl(mesh: MeshGeometryData, headerText = 'KMotionXCNC Cut Sim STL'): Uint8Array {
  const { positions, indices } = mesh;
  const triCount = indices && indices.length > 0
    ? Math.floor(indices.length / 3)
    : Math.floor(positions.length / 9);

  const byteLength = 84 + triCount * 50;
  const buffer = new ArrayBuffer(byteLength);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  // 80-byte ASCII header (zero-padded)
  const encLen = Math.min(headerText.length, 80);
  for (let i = 0; i < encLen; i++) {
    bytes[i] = headerText.charCodeAt(i) & 0x7f;
  }

  // 4-byte uint32 triangle count
  view.setUint32(80, triCount, true);

  let offset = 84;
  for (let t = 0; t < triCount; t++) {
    const i0 = indices && indices.length > 0 ? indices[t * 3]! * 3 : t * 9;
    const i1 = indices && indices.length > 0 ? indices[t * 3 + 1]! * 3 : t * 9 + 3;
    const i2 = indices && indices.length > 0 ? indices[t * 3 + 2]! * 3 : t * 9 + 6;

    const ax = positions[i0] ?? 0;
    const ay = positions[i0 + 1] ?? 0;
    const az = positions[i0 + 2] ?? 0;
    const bx = positions[i1] ?? 0;
    const by = positions[i1 + 1] ?? 0;
    const bz = positions[i1 + 2] ?? 0;
    const cx = positions[i2] ?? 0;
    const cy = positions[i2 + 1] ?? 0;
    const cz = positions[i2 + 2] ?? 0;

    // Facet normal = normalize((B - A) × (C - A))
    const ux = bx - ax;
    const uy = by - ay;
    const uz = bz - az;
    const vx = cx - ax;
    const vy = cy - ay;
    const vz = cz - az;
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const nLen = Math.hypot(nx, ny, nz);
    if (nLen > 1e-12) {
      nx /= nLen;
      ny /= nLen;
      nz /= nLen;
    } else {
      nx = 0;
      ny = 0;
      nz = 1;
    }

    view.setFloat32(offset + 0, nx, true);
    view.setFloat32(offset + 4, ny, true);
    view.setFloat32(offset + 8, nz, true);
    view.setFloat32(offset + 12, ax, true);
    view.setFloat32(offset + 16, ay, true);
    view.setFloat32(offset + 20, az, true);
    view.setFloat32(offset + 24, bx, true);
    view.setFloat32(offset + 28, by, true);
    view.setFloat32(offset + 32, bz, true);
    view.setFloat32(offset + 36, cx, true);
    view.setFloat32(offset + 40, cy, true);
    view.setFloat32(offset + 44, cz, true);
    view.setUint16(offset + 48, 0, true); // attribute byte count
    offset += 50;
  }

  return bytes;
}

function isBinaryStl(buffer: ArrayBuffer): boolean {
  if (buffer.byteLength < 84) return false;
  const view = new DataView(buffer);
  const triCount = view.getUint32(80, true);
  if (84 + triCount * 50 === buffer.byteLength) return true;
  // Also check if header doesn't start with "solid"
  const head = new Uint8Array(buffer, 0, Math.min(80, buffer.byteLength));
  const prefix = String.fromCharCode(...head.slice(0, 5)).toLowerCase();
  return prefix !== 'solid';
}

/**
 * Parses either a Binary or ASCII STL `ArrayBuffer` into `MeshGeometryData`
 * with zero external dependencies.
 */
export function parseStlBuffer(buffer: ArrayBuffer): MeshGeometryData {
  if (isBinaryStl(buffer)) {
    const view = new DataView(buffer);
    const maxTris = Math.floor((buffer.byteLength - 84) / 50);
    const triCount = Math.min(view.getUint32(80, true), maxTris);
    const positions = new Float32Array(triCount * 9);
    const normals = new Float32Array(triCount * 9);

    let offset = 84;
    for (let t = 0; t < triCount; t++) {
      let nx = view.getFloat32(offset + 0, true);
      let ny = view.getFloat32(offset + 4, true);
      let nz = view.getFloat32(offset + 8, true);
      const ax = view.getFloat32(offset + 12, true);
      const ay = view.getFloat32(offset + 16, true);
      const az = view.getFloat32(offset + 20, true);
      const bx = view.getFloat32(offset + 24, true);
      const by = view.getFloat32(offset + 28, true);
      const bz = view.getFloat32(offset + 32, true);
      const cx = view.getFloat32(offset + 36, true);
      const cy = view.getFloat32(offset + 40, true);
      const cz = view.getFloat32(offset + 44, true);

      if (Math.hypot(nx, ny, nz) < 1e-6) {
        const ux = bx - ax;
        const uy = by - ay;
        const uz = bz - az;
        const vx = cx - ax;
        const vy = cy - ay;
        const vz = cz - az;
        nx = uy * vz - uz * vy;
        ny = uz * vx - ux * vz;
        nz = ux * vy - uy * vx;
        const len = Math.hypot(nx, ny, nz) || 1;
        nx /= len;
        ny /= len;
        nz /= len;
      }

      const o = t * 9;
      positions[o + 0] = ax;
      positions[o + 1] = ay;
      positions[o + 2] = az;
      positions[o + 3] = bx;
      positions[o + 4] = by;
      positions[o + 5] = bz;
      positions[o + 6] = cx;
      positions[o + 7] = cy;
      positions[o + 8] = cz;
      for (let v = 0; v < 3; v++) {
        normals[o + v * 3 + 0] = nx;
        normals[o + v * 3 + 1] = ny;
        normals[o + v * 3 + 2] = nz;
      }
      offset += 50;
    }

    return { positions, normals };
  }

  // ASCII STL parser
  const text = new TextDecoder('utf-8').decode(buffer);
  const posList: number[] = [];
  const normList: number[] = [];
  const vertexRe =
    /vertex\s+([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s+([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s+([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)/g;

  const verts: number[] = [];
  let match: RegExpExecArray | null;
  while ((match = vertexRe.exec(text)) !== null) {
    verts.push(Number(match[1]), Number(match[2]), Number(match[3]));
    if (verts.length === 9) {
      const [ax, ay, az, bx, by, bz, cx, cy, cz] = verts as [
        number, number, number, number, number, number, number, number, number,
      ];
      posList.push(ax, ay, az, bx, by, bz, cx, cy, cz);
      const ux = bx - ax;
      const uy = by - ay;
      const uz = bz - az;
      const vx = cx - ax;
      const vy = cy - ay;
      const vz = cz - az;
      let nx = uy * vz - uz * vy;
      let ny = uz * vx - ux * vz;
      let nz = ux * vy - uy * vx;
      const len = Math.hypot(nx, ny, nz) || 1;
      nx /= len;
      ny /= len;
      nz /= len;
      normList.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
      verts.length = 0;
    }
  }

  return {
    positions: new Float32Array(posList),
    normals: new Float32Array(normList),
  };
}

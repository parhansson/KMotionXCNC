import type {
  IgmStock,
  IgmTool,
  MachineBounds,
  MeshGeometryData,
  Vec3,
  ViewerCoordinateSystem,
  ViewerDatumInfo,
  ViewerThemePalette,
} from '@kmxcnc/viewer-3d';
import { computeViewerGridSpec, hexToRgba } from '@kmxcnc/viewer-3d/theme';

/** Builds an interleaved [x, y, z, nx, ny, nz] vertex array from MeshGeometryData. */
export function packMeshVertices(mesh: MeshGeometryData): {
  vertices: Float32Array;
  indices?: Uint32Array;
  vertexCount: number;
} {
  const count = Math.floor(mesh.positions.length / 3);
  const vertices = new Float32Array(count * 6);
  for (let i = 0; i < count; i++) {
    const p3 = i * 3;
    const v6 = i * 6;
    vertices[v6 + 0] = mesh.positions[p3 + 0]!;
    vertices[v6 + 1] = mesh.positions[p3 + 1]!;
    vertices[v6 + 2] = mesh.positions[p3 + 2]!;
    vertices[v6 + 3] = mesh.normals[p3 + 0] ?? 0;
    vertices[v6 + 4] = mesh.normals[p3 + 1] ?? 0;
    vertices[v6 + 5] = mesh.normals[p3 + 2] ?? 1;
  }
  return {
    vertices,
    ...(mesh.indices ? { indices: mesh.indices } : {}),
    vertexCount: count,
  };
}

/** Builds a clean indexed box mesh for `IgmStock` (type === 'box'). */
export function buildBoxMesh(
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
): MeshGeometryData {
  const x0 = Math.min(minX, maxX);
  const x1 = Math.max(minX, maxX);
  const y0 = Math.min(minY, maxY);
  const y1 = Math.max(minY, maxY);
  const z0 = Math.min(minZ, maxZ);
  const z1 = Math.max(minZ, maxZ);

  const faces: Array<{ n: [number, number, number]; v: Array<[number, number, number]> }> = [
    { n: [0, 0, 1], v: [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]] },
    { n: [0, 0, -1], v: [[x0, y1, z0], [x1, y1, z0], [x1, y0, z0], [x0, y0, z0]] },
    { n: [0, -1, 0], v: [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]] },
    { n: [0, 1, 0], v: [[x1, y1, z0], [x0, y1, z0], [x0, y1, z1], [x1, y1, z1]] },
    { n: [1, 0, 0], v: [[x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]] },
    { n: [-1, 0, 0], v: [[x0, y1, z0], [x0, y0, z0], [x0, y0, z1], [x0, y1, z1]] },
  ];

  const positions = new Float32Array(24 * 3);
  const normals = new Float32Array(24 * 3);
  const indices = new Uint32Array(36);
  let vOff = 0;
  let iOff = 0;

  for (let f = 0; f < faces.length; f++) {
    const face = faces[f]!;
    const base = f * 4;
    for (let k = 0; k < 4; k++) {
      const pt = face.v[k]!;
      positions[vOff] = pt[0];
      positions[vOff + 1] = pt[1];
      positions[vOff + 2] = pt[2];
      normals[vOff] = face.n[0];
      normals[vOff + 1] = face.n[1];
      normals[vOff + 2] = face.n[2];
      vOff += 3;
    }
    indices[iOff++] = base;
    indices[iOff++] = base + 1;
    indices[iOff++] = base + 2;
    indices[iOff++] = base;
    indices[iOff++] = base + 2;
    indices[iOff++] = base + 3;
  }

  return { positions, normals, indices };
}

/** Builds a cylinder mesh aligned along X, Y, or Z. */
export function buildCylinderMesh(
  center: Vec3,
  radius: number,
  height: number,
  axis: 'X' | 'Y' | 'Z',
  segments = 40,
): MeshGeometryData {
  const r = Math.max(0.1, radius);
  const halfH = Math.max(0.1, height) / 2;
  const pos: number[] = [];
  const norm: number[] = [];
  const idx: number[] = [];

  const toWorld = (u: number, v: number, w: number): [number, number, number] => {
    if (axis === 'X') return [center.x + w, center.y + u, center.z + v];
    if (axis === 'Y') return [center.x + u, center.y + w, center.z + v];
    return [center.x + u, center.y + v, center.z + w];
  };
  const toWorldN = (u: number, v: number, w: number): [number, number, number] => {
    if (axis === 'X') return [w, u, v];
    if (axis === 'Y') return [u, w, v];
    return [u, v, w];
  };

  // Side surface
  for (let i = 0; i <= segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    const p0 = toWorld(ca * r, sa * r, -halfH);
    const p1 = toWorld(ca * r, sa * r, halfH);
    const n = toWorldN(ca, sa, 0);
    pos.push(p0[0], p0[1], p0[2], p1[0], p1[1], p1[2]);
    norm.push(n[0], n[1], n[2], n[0], n[1], n[2]);
    if (i < segments) {
      const b = i * 2;
      idx.push(b, b + 2, b + 3, b, b + 3, b + 1);
    }
  }

  // Top & bottom caps
  for (const dir of [-1, 1] as const) {
    const capCenterIdx = pos.length / 3;
    const cPt = toWorld(0, 0, dir * halfH);
    const cN = toWorldN(0, 0, dir);
    pos.push(cPt[0], cPt[1], cPt[2]);
    norm.push(cN[0], cN[1], cN[2]);
    const ringStart = pos.length / 3;
    for (let i = 0; i <= segments; i++) {
      const a = (i / segments) * Math.PI * 2;
      const p = toWorld(Math.cos(a) * r, Math.sin(a) * r, dir * halfH);
      pos.push(p[0], p[1], p[2]);
      norm.push(cN[0], cN[1], cN[2]);
      if (i < segments) {
        if (dir > 0) idx.push(capCenterIdx, ringStart + i, ringStart + i + 1);
        else idx.push(capCenterIdx, ringStart + i + 1, ringStart + i);
      }
    }
  }

  return {
    positions: new Float32Array(pos),
    normals: new Float32Array(norm),
    indices: new Uint32Array(idx),
  };
}

export function buildStockPreviewMesh(stock: IgmStock): MeshGeometryData | null {
  if (stock.type === 'box') {
    return buildBoxMesh(
      stock.min.x,
      stock.min.y,
      stock.min.z,
      stock.max.x,
      stock.max.y,
      stock.max.z,
    );
  }
  if (stock.type === 'cylinder') {
    return buildCylinderMesh(stock.center, stock.radius, stock.height, stock.axis);
  }
  return null;
}

/** Builds a clean Z-up revolved 3D mesh for a parametric CNC tool (tip at Z = 0). */
export function buildParametricToolMesh(tool: IgmTool | null): MeshGeometryData {
  const diameter = tool?.diameter && tool.diameter > 0 ? tool.diameter : 6;
  const r = Math.max(0.25, diameter / 2);
  const length = tool?.length && tool.length > 0 ? Math.min(Math.max(tool.length, 10), 120) : 35;
  const type = tool?.type ?? 'flat';

  // Profile as [radius, z] pairs from tip (z=0) up to collet (z=length)
  const profile: Array<[number, number]> = [];
  if (type === 'ball') {
    const steps = 8;
    for (let i = 0; i <= steps; i++) {
      const a = (i / steps) * (Math.PI / 2);
      profile.push([Math.sin(a) * r, r - Math.cos(a) * r]);
    }
    profile.push([r, length]);
  } else if (type === 'vbit' || type === 'drill') {
    const angleDeg = tool?.tipAngleDeg ?? (type === 'drill' ? 118 : 90);
    const halfRad = (Math.max(10, Math.min(170, angleDeg)) * Math.PI) / 360;
    const tipH = Math.min(length * 0.7, r / Math.tan(halfRad));
    profile.push([0.02, 0], [r, tipH], [r, length]);
  } else if (type === 'laser') {
    profile.push([0.05, 0], [Math.max(r * 4, 2.5), length * 0.45], [Math.max(r * 4, 2.5), length]);
  } else {
    profile.push([0.02, 0], [r, 0], [r, length]);
  }
  profile.push([0.02, length]);

  const segs = 24;
  const pos: number[] = [];
  const norm: number[] = [];
  const idx: number[] = [];

  for (let p = 0; p < profile.length - 1; p++) {
    const [r0, z0] = profile[p]!;
    const [r1, z1] = profile[p + 1]!;
    const dr = r1 - r0;
    const dz = z1 - z0;
    const len = Math.hypot(dr, dz) || 1;
    // Outward normal in (r, z) plane is (dz, -dr)
    const nr = dz / len;
    const nz = -dr / len;
    const base = pos.length / 3;
    for (let i = 0; i <= segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      pos.push(ca * r0, sa * r0, z0, ca * r1, sa * r1, z1);
      norm.push(ca * nr, sa * nr, nz, ca * nr, sa * nr, nz);
      if (i < segs) {
        const b = base + i * 2;
        idx.push(b, b + 2, b + 3, b, b + 3, b + 1);
      }
    }
  }

  return {
    positions: new Float32Array(pos),
    normals: new Float32Array(norm),
    indices: new Uint32Array(idx),
  };
}

/** Builds interleaved [x, y, z, r, g, b, a] line vertices for grid + bounds + Z-up axes. */
export function buildHelperLines(
  bounds: MachineBounds | null,
  showAxes: boolean,
  palette: ViewerThemePalette,
  datum?: Pick<ViewerDatumInfo, 'machineZeroInWork'> | null,
  coordSys?: Pick<ViewerCoordinateSystem, 'primaryPlane'> | null,
): { vertices: Float32Array; vertexCount: number } {
  const out: number[] = [];
  const pushLine = (
    x0: number,
    y0: number,
    z0: number,
    x1: number,
    y1: number,
    z1: number,
    r: number,
    g: number,
    b: number,
    a: number,
  ) => {
    out.push(x0, y0, z0, r, g, b, a, x1, y1, z1, r, g, b, a);
  };

  const gridPrimary = hexToRgba(palette.gridPrimary, 0.8);
  const gridMinor = hexToRgba(palette.gridSecondary, 0.65);
  const boundsCol = hexToRgba(palette.bounds, 0.6);

  const spec = computeViewerGridSpec(bounds, datum, coordSys);
  const c1 = spec.centerX;
  const c2 = spec.plane === 'XZ' ? spec.centerZ : spec.centerY;
  const min1 = c1 - spec.halfExtent;
  const max1 = c1 + spec.halfExtent;
  const min2 = c2 - spec.halfExtent;
  const max2 = c2 + spec.halfExtent;

  const pushGridSeg = (a1: number, a2: number, b1: number, b2: number, c: [number, number, number, number]) => {
    if (spec.plane === 'XZ') {
      pushLine(a1, 0, a2, b1, 0, b2, c[0], c[1], c[2], c[3]);
    } else {
      pushLine(a1, a2, 0, b1, b2, 0, c[0], c[1], c[2], c[3]);
    }
  };

  for (let v = min1; v <= max1 + 1e-6; v += spec.step) {
    const rounded = Math.round(v);
    const c = Math.abs(rounded % spec.majorStep) < 1e-6 ? gridPrimary : gridMinor;
    pushGridSeg(rounded, min2, rounded, max2, c);
  }
  for (let v = min2; v <= max2 + 1e-6; v += spec.step) {
    const rounded = Math.round(v);
    const c = Math.abs(rounded % spec.majorStep) < 1e-6 ? gridPrimary : gridMinor;
    pushGridSeg(min1, rounded, max1, rounded, c);
  }

  if (bounds) {
    const m0 = datum?.machineZeroInWork ?? { x: 0, y: 0, z: 0 };
    const minX = bounds.minX + m0.x;
    const maxX = bounds.maxX + m0.x;
    const minY = bounds.minY + m0.y;
    const maxY = bounds.maxY + m0.y;
    const minZ = bounds.minZ + m0.z;
    const maxZ = bounds.maxZ + m0.z;
    const c = boundsCol;
    const edges: Array<[number, number, number, number, number, number]> = [
      [minX, minY, minZ, maxX, minY, minZ],
      [maxX, minY, minZ, maxX, maxY, minZ],
      [maxX, maxY, minZ, minX, maxY, minZ],
      [minX, maxY, minZ, minX, minY, minZ],
      [minX, minY, maxZ, maxX, minY, maxZ],
      [maxX, minY, maxZ, maxX, maxY, maxZ],
      [maxX, maxY, maxZ, minX, maxY, maxZ],
      [minX, maxY, maxZ, minX, minY, maxZ],
      [minX, minY, minZ, minX, minY, maxZ],
      [maxX, minY, minZ, maxX, minY, maxZ],
      [maxX, maxY, minZ, maxX, maxY, maxZ],
      [minX, maxY, minZ, minX, maxY, maxZ],
    ];
    for (const [x0, y0, z0, x1, y1, z1] of edges) {
      pushLine(x0, y0, z0, x1, y1, z1, c[0]!, c[1]!, c[2]!, c[3]!);
    }
  }

  if (showAxes) {
    const L = 40;
    pushLine(0, 0, 0, L, 0, 0, 0.94, 0.27, 0.27, 1); // +X Red
    pushLine(0, 0, 0, 0, L, 0, 0.13, 0.77, 0.37, 1); // +Y Green
    pushLine(0, 0, 0, 0, 0, L, 0.23, 0.51, 0.96, 1); // +Z Blue
  }

  return { vertices: new Float32Array(out), vertexCount: out.length / 7 };
}

/** Builds wireframe edge lines [x, y, z, r, g, b, a] for box or cylinder stock (matching WebGL EdgesGeometry). */
export function buildStockWireframeLines(
  stock: IgmStock | null,
  isPreview: boolean,
  palette: ViewerThemePalette,
): { vertices: Float32Array; vertexCount: number } {
  if (!stock || stock.type === 'mesh') {
    return { vertices: new Float32Array(0), vertexCount: 0 };
  }
  const col = isPreview
    ? hexToRgba(palette.stockTranslucent, 0.85)
    : hexToRgba(palette.stockWire, 0.45);
  const out: number[] = [];
  const pushLine = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number) => {
    out.push(x0, y0, z0, col[0], col[1], col[2], col[3], x1, y1, z1, col[0], col[1], col[2], col[3]);
  };

  if (stock.type === 'box') {
    const x0 = Math.min(stock.min.x, stock.max.x);
    const x1 = Math.max(stock.min.x, stock.max.x);
    const y0 = Math.min(stock.min.y, stock.max.y);
    const y1 = Math.max(stock.min.y, stock.max.y);
    const z0 = Math.min(stock.min.z, stock.max.z);
    const z1 = Math.max(stock.min.z, stock.max.z);
    pushLine(x0, y0, z0, x1, y0, z0);
    pushLine(x1, y0, z0, x1, y1, z0);
    pushLine(x1, y1, z0, x0, y1, z0);
    pushLine(x0, y1, z0, x0, y0, z0);
    pushLine(x0, y0, z1, x1, y0, z1);
    pushLine(x1, y0, z1, x1, y1, z1);
    pushLine(x1, y1, z1, x0, y1, z1);
    pushLine(x0, y1, z1, x0, y0, z1);
    pushLine(x0, y0, z0, x0, y0, z1);
    pushLine(x1, y0, z0, x1, y0, z1);
    pushLine(x1, y1, z0, x1, y1, z1);
    pushLine(x0, y1, z0, x0, y1, z1);
  } else if (stock.type === 'cylinder' && isPreview) {
    const r = Math.max(stock.radius, 0.5);
    const halfH = Math.max(stock.height, 0.5) * 0.5;
    const segs = 36;
    const toWorld = (u: number, v: number, w: number): [number, number, number] => {
      if (stock.axis === 'X') return [stock.center.x + w, stock.center.y + u, stock.center.z + v];
      if (stock.axis === 'Y') return [stock.center.x + u, stock.center.y + w, stock.center.z + v];
      return [stock.center.x + u, stock.center.y + v, stock.center.z + w];
    };
    for (let i = 0; i < segs; i++) {
      const a0 = (i / segs) * Math.PI * 2;
      const a1 = ((i + 1) / segs) * Math.PI * 2;
      const b0 = toWorld(Math.cos(a0) * r, Math.sin(a0) * r, -halfH);
      const b1 = toWorld(Math.cos(a1) * r, Math.sin(a1) * r, -halfH);
      const t0 = toWorld(Math.cos(a0) * r, Math.sin(a0) * r, halfH);
      const t1 = toWorld(Math.cos(a1) * r, Math.sin(a1) * r, halfH);
      pushLine(b0[0], b0[1], b0[2], b1[0], b1[1], b1[2]);
      pushLine(t0[0], t0[1], t0[2], t1[0], t1[1], t1[2]);
    }
  }

  return { vertices: new Float32Array(out), vertexCount: out.length / 7 };
}

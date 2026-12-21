import { coneRise, type IgmSegment, type Vec3 } from '@kmxcnc/igm';

export interface Surface3dMeshInput {
  positions: Float32Array;
  indices?: Uint32Array;
  faceIds?: Uint32Array;
}

export type Surface3dToolShape = 'ball' | 'flat' | 'bullnose' | 'vbit';
export type Surface3dStrategy = 'parallel' | 'waterline';

export const surfaceToolTypes: Record<Surface3dStrategy, readonly Surface3dToolShape[]> = {
  parallel: ['flat', 'ball', 'bullnose', 'vbit'],
  waterline: ['flat', 'ball', 'bullnose'],
};

export function supportsSurfaceTool(strategy: Surface3dStrategy, type: string): type is Surface3dToolShape {
  return surfaceToolTypes[strategy].some(shape => shape === type);
}

export interface Surface3dParams {
  strategy: Surface3dStrategy;
  toolShape: Surface3dToolShape;
  toolDiameterMm: number;
  /** Included angle of a parallel finishing V-bit. */
  tipAngleDeg?: number;
  /** Corner radius for `bullnose` tools (mm). Ignored for `ball` and `flat`. */
  cornerRadiusMm?: number;
  /** Stepover between parallel raster passes in mm (default: 0.25 * toolDiameter). */
  stepOverMm?: number;
  /** Sample spacing along each pass in mm (default: 0.5 mm). */
  sampleStepMm?: number;
  /** Raster angle in degrees (`0` = along X, `90` = along Y, `45` = diagonal). */
  angleDeg?: number;
  /** When true, runs a second perpendicular finishing pass (`angleDeg + 90°`). */
  crossPass?: boolean;
  /** Step-down between Z-levels for `waterline` roughing in mm (default: 2.0 mm). */
  stepDownMm?: number;
  /** Stock/allowance left on the 3D surface in mm (e.g. `0.3` for roughing, `0` for finishing). */
  finishAllowanceMm?: number;
  /** Safe rapid clearance Z in mm (default: `maxZ + 5`). */
  clearanceZ?: number;
  /** Top of raw stock Z in mm (used by `waterline` roughing, default: `meshMaxZ`). */
  stockTopZ?: number;
  /** Optional minimum Z floor clamp in mm (default: `meshMinZ`). */
  minZ?: number;
  /** Optional subset of B-Rep `faceIds` to machine (machines entire mesh if omitted/empty). */
  faceIds?: readonly number[];
  /** Optional 2D XY boundary box override in mm. */
  boundsXY?: { minX: number; maxX: number; minY: number; maxY: number };
  /** Target IGM layer id. */
  layerId?: string;
  /** Active tool number attached to emitted segments. */
  toolNumber?: number;
  /** Cutting feed rate in mm/min. */
  feedRate?: number;
  /** Plunge feed rate in mm/min for vertical Z entries (default: `min(feedRate * 0.4, 240)`). */
  plungeFeedRate?: number;
  /** Chord simplification tolerance in mm (default: 0.015). */
  simplifyTolMm?: number;
}

export interface Surface3dResult {
  segments: IgmSegment[];
  bounds: { min: Vec3; max: Vec3 };
  passCount: number;
  triangleCount: number;
}

interface Tri3D {
  ax: number; ay: number; az: number;
  bx: number; by: number; bz: number;
  cx: number; cy: number; cz: number;
  minX: number; maxX: number;
  minY: number; maxY: number;
  maxZ: number;
  nx: number; ny: number; nz: number;
}

interface SpatialGrid2D {
  tris: Tri3D[];
  minX: number;
  minY: number;
  cellSize: number;
  cols: number;
  rows: number;
  cells: number[][];
}

export function buildSpatialGrid(
  mesh: Surface3dMeshInput,
  faceFilter?: Set<number>,
  cellSizeHint = 4,
): { grid: SpatialGrid2D; min: Vec3; max: Vec3 } {
  const pos = mesh.positions;
  const idx = mesh.indices;
  const fids = mesh.faceIds;
  const totalTris = idx ? Math.floor(idx.length / 3) : Math.floor(pos.length / 9);

  const tris: Tri3D[] = [];
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

  for (let t = 0; t < totalTris; t++) {
    if (faceFilter && fids && t < fids.length && !faceFilter.has(fids[t]!)) {
      continue;
    }
    const i0 = (idx ? idx[t * 3]! : t * 3) * 3;
    const i1 = (idx ? idx[t * 3 + 1]! : t * 3 + 1) * 3;
    const i2 = (idx ? idx[t * 3 + 2]! : t * 3 + 2) * 3;

    const ax = pos[i0]!, ay = pos[i0 + 1]!, az = pos[i0 + 2]!;
    const bx = pos[i1]!, by = pos[i1 + 1]!, bz = pos[i1 + 2]!;
    const cx = pos[i2]!, cy = pos[i2 + 1]!, cz = pos[i2 + 2]!;

    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
    let nx = e1y * e2z - e1z * e2y;
    let ny = e1z * e2x - e1x * e2z;
    let nz = e1x * e2y - e1y * e2x;
    const nLen = Math.hypot(nx, ny, nz);
    if (nLen < 1e-10) continue;
    nx /= nLen; ny /= nLen; nz /= nLen;
    // Ensure upward-oriented normal for drop-cutter plane offset
    if (nz < 0) {
      nx = -nx; ny = -ny; nz = -nz;
    }

    const tMinX = Math.min(ax, bx, cx);
    const tMaxX = Math.max(ax, bx, cx);
    const tMinY = Math.min(ay, by, cy);
    const tMaxY = Math.max(ay, by, cy);
    const tMinZ = Math.min(az, bz, cz);
    const tMaxZ = Math.max(az, bz, cz);

    if (tMinX < minX) minX = tMinX;
    if (tMaxX > maxX) maxX = tMaxX;
    if (tMinY < minY) minY = tMinY;
    if (tMaxY > maxY) maxY = tMaxY;
    if (tMinZ < minZ) minZ = tMinZ;
    if (tMaxZ > maxZ) maxZ = tMaxZ;

    tris.push({
      ax, ay, az, bx, by, bz, cx, cy, cz,
      minX: tMinX, maxX: tMaxX, minY: tMinY, maxY: tMaxY, maxZ: tMaxZ,
      nx, ny, nz,
    });
  }

  if (tris.length === 0) {
    return {
      grid: { tris: [], minX: 0, minY: 0, cellSize: 1, cols: 1, rows: 1, cells: [[]] },
      min: { x: 0, y: 0, z: 0 },
      max: { x: 0, y: 0, z: 0 },
    };
  }

  const spanX = Math.max(1, maxX - minX);
  const spanY = Math.max(1, maxY - minY);
  const cellSize = Math.max(cellSizeHint, Math.max(spanX, spanY) / 64);
  const cols = Math.max(1, Math.ceil(spanX / cellSize));
  const rows = Math.max(1, Math.ceil(spanY / cellSize));
  const cells: number[][] = Array.from({ length: cols * rows }, () => []);

  for (let i = 0; i < tris.length; i++) {
    const tr = tris[i]!;
    const c0 = Math.max(0, Math.min(cols - 1, Math.floor((tr.minX - minX) / cellSize)));
    const c1 = Math.max(0, Math.min(cols - 1, Math.floor((tr.maxX - minX) / cellSize)));
    const r0 = Math.max(0, Math.min(rows - 1, Math.floor((tr.minY - minY) / cellSize)));
    const r1 = Math.max(0, Math.min(rows - 1, Math.floor((tr.maxY - minY) / cellSize)));
    for (let r = r0; r <= r1; r++) {
      const rowOff = r * cols;
      for (let c = c0; c <= c1; c++) {
        cells[rowOff + c]!.push(i);
      }
    }
  }

  return {
    grid: { tris, minX, minY, cellSize, cols, rows, cells },
    min: { x: minX, y: minY, z: minZ },
    max: { x: maxX, y: maxY, z: maxZ },
  };
}

function pointInTri2D(
  px: number, py: number,
  ax: number, ay: number,
  bx: number, by: number,
  cx: number, cy: number,
): boolean {
  const v0x = cx - ax, v0y = cy - ay;
  const v1x = bx - ax, v1y = by - ay;
  const v2x = px - ax, v2y = py - ay;
  const dot00 = v0x * v0x + v0y * v0y;
  const dot01 = v0x * v1x + v0y * v1y;
  const dot02 = v0x * v2x + v0y * v2y;
  const dot11 = v1x * v1x + v1y * v1y;
  const dot12 = v1x * v2x + v1y * v2y;
  const denom = dot00 * dot11 - dot01 * dot01;
  if (Math.abs(denom) < 1e-12) return false;
  const inv = 1 / denom;
  const u = (dot11 * dot02 - dot01 * dot12) * inv;
  const v = (dot00 * dot12 - dot01 * dot02) * inv;
  return u >= -1e-6 && v >= -1e-6 && u + v <= 1 + 1e-6;
}

/**
 * Evaluates the exact Drop-Cutter tool tip Z for a single point `(px, py)` against a triangle.
 * Returns `-Infinity` if the cutter cylinder `(px, py, radius)` does not contact the triangle.
 */
function dropCutterTriangleZ(
  px: number,
  py: number,
  tr: Tri3D,
  shape: Surface3dToolShape,
  radius: number,
  cornerRadius: number,
  rise: number,
): number {
  let bestZ = -Infinity;
  const rSq = radius * radius;

  // 1. Vertices
  const verts: ReadonlyArray<[number, number, number]> = [
    [tr.ax, tr.ay, tr.az],
    [tr.bx, tr.by, tr.bz],
    [tr.cx, tr.cy, tr.cz],
  ];
  for (let i = 0; i < 3; i++) {
    const [vx, vy, vz] = verts[i]!;
    const dSq = (px - vx) * (px - vx) + (py - vy) * (py - vy);
    if (dSq <= rSq) {
      let zTip = vz;
      if (shape === 'vbit') {
        zTip -= rise * Math.sqrt(dSq);
      } else if (shape === 'ball') {
        zTip = vz - radius + Math.sqrt(Math.max(0, rSq - dSq));
      } else if (shape === 'bullnose' && cornerRadius > 1e-4) {
        const d = Math.sqrt(dSq);
        const flatR = Math.max(0, radius - cornerRadius);
        if (d > flatR) {
          const dr = d - flatR;
          zTip = vz - cornerRadius + Math.sqrt(Math.max(0, cornerRadius * cornerRadius - dr * dr));
        }
      }
      if (zTip > bestZ) bestZ = zTip;
    }
  }

  // 2. Edges (project (px, py) onto 2D edge, test closest point)
  const edges: ReadonlyArray<[number, number, number, number, number, number]> = [
    [tr.ax, tr.ay, tr.az, tr.bx, tr.by, tr.bz],
    [tr.bx, tr.by, tr.bz, tr.cx, tr.cy, tr.cz],
    [tr.cx, tr.cy, tr.cz, tr.ax, tr.ay, tr.az],
  ];
  for (let i = 0; i < 3; i++) {
    const [x0, y0, z0, x1, y1, z1] = edges[i]!;
    const ex = x1 - x0;
    const ey = y1 - y0;
    const lenSq = ex * ex + ey * ey;
    if (shape === 'vbit') {
      if (!lenSq) continue; // Vertical edge: vertices suffice.
      // Along the edge, s is signed distance from the perpendicular foot.
      // Maximise slope*s - rise*hypot(h,s) on the disk-clipped segment.
      const len = Math.sqrt(lenSq);
      const foot = ((px - x0) * ex + (py - y0) * ey) / len;
      const h = Math.abs((px - x0) * ey - (py - y0) * ex) / len;
      if (h > radius) continue;
      const half = Math.sqrt(rSq - h * h);
      const lo = Math.max(-foot, -half);
      const hi = Math.min(len - foot, half);
      if (lo > hi) continue;
      const slope = (z1 - z0) / len;
      const s = slope >= rise ? hi : slope <= -rise ? lo :
        Math.max(lo, Math.min(hi, h * slope / Math.sqrt((rise - slope) * (rise + slope))));
      bestZ = Math.max(bestZ, z0 + slope * (foot + s) - rise * Math.hypot(h, s));
      continue;
    }
    if (lenSq < 1e-12) continue;
    const t = Math.max(0, Math.min(1, ((px - x0) * ex + (py - y0) * ey) / lenSq));
    const qx = x0 + ex * t;
    const qy = y0 + ey * t;
    const qz = z0 + (z1 - z0) * t;
    const dSq = (px - qx) * (px - qx) + (py - qy) * (py - qy);
    if (dSq <= rSq) {
      let zTip = qz;
      if (shape === 'ball') {
        zTip = qz - radius + Math.sqrt(Math.max(0, rSq - dSq));
      } else if (shape === 'bullnose' && cornerRadius > 1e-4) {
        const d = Math.sqrt(dSq);
        const flatR = Math.max(0, radius - cornerRadius);
        if (d > flatR) {
          const dr = d - flatR;
          zTip = qz - cornerRadius + Math.sqrt(Math.max(0, cornerRadius * cornerRadius - dr * dr));
        }
      }
      if (zTip > bestZ) bestZ = zTip;
    }
  }

  // 3. Triangle interior (exact tangent contact point for ball / bullnose / flat)
  if (tr.nz > (shape === 'vbit' ? 0 : 1e-5)) {
    let contactX = px;
    let contactY = py;
    let zOffset = 0;

    if (shape === 'vbit') {
      // A plane peaks at the apex unless it climbs faster than the cone.
      const nXY = Math.hypot(tr.nx, tr.ny);
      if (nXY > rise * tr.nz) {
        contactX -= radius * tr.nx / nXY;
        contactY -= radius * tr.ny / nXY;
        zOffset = -radius * rise;
      }
    } else if (shape === 'ball') {
      // Sphere center is at (px, py, zTip + r); tangent point on plane is center - r * n
      contactX = px - radius * tr.nx;
      contactY = py - radius * tr.ny;
      zOffset = radius * (tr.nz - 1);
    } else if (shape === 'bullnose' && cornerRadius > 1e-4) {
      const flatR = Math.max(0, radius - cornerRadius);
      const nXY = Math.hypot(tr.nx, tr.ny);
      if (nXY > 1e-5) {
        contactX = px - (flatR / nXY + cornerRadius) * tr.nx;
        contactY = py - (flatR / nXY + cornerRadius) * tr.ny;
        zOffset = cornerRadius * (tr.nz - 1);
      }
    } else {
      // Flat endmill: highest contact inside triangle is offset uphill along normal XY by radius
      const nXY = Math.hypot(tr.nx, tr.ny);
      if (nXY > 1e-5) {
        contactX = px - (radius / nXY) * tr.nx;
        contactY = py - (radius / nXY) * tr.ny;
      }
    }

    if (pointInTri2D(contactX, contactY, tr.ax, tr.ay, tr.bx, tr.by, tr.cx, tr.cy)) {
      const planeZ = tr.az - (tr.nx * (contactX - tr.ax) + tr.ny * (contactY - tr.ay)) / tr.nz;
      const zTip = planeZ + zOffset;
      if (zTip > bestZ) bestZ = zTip;
    } else if (pointInTri2D(px, py, tr.ax, tr.ay, tr.bx, tr.by, tr.cx, tr.cy)) {
      const planeZ = tr.az - (tr.nx * (px - tr.ax) + tr.ny * (py - tr.ay)) / tr.nz;
      if (planeZ > bestZ) bestZ = planeZ;
    }
  }

  return bestZ;
}

/** Computes the exact Drop-Cutter Z at `(px, py)` across all triangles in `grid`. */
export function computeDropCutterZ(
  grid: SpatialGrid2D,
  px: number,
  py: number,
  shape: Surface3dToolShape,
  radius: number,
  cornerRadius: number,
  allowance: number,
  visitedStamp: Int32Array,
  stamp: number,
  tipAngleDeg?: number,
): number {
  const rise = shape === 'vbit' ? coneRise(shape, tipAngleDeg) : 0;
  const r = radius + Math.max(0, allowance);
  const c0 = Math.max(0, Math.floor((px - r - grid.minX) / grid.cellSize));
  const c1 = Math.min(grid.cols - 1, Math.floor((px + r - grid.minX) / grid.cellSize));
  const r0 = Math.max(0, Math.floor((py - r - grid.minY) / grid.cellSize));
  const r1 = Math.min(grid.rows - 1, Math.floor((py + r - grid.minY) / grid.cellSize));

  let bestZ = -Infinity;
  for (let row = r0; row <= r1; row++) {
    const rowOff = row * grid.cols;
    for (let col = c0; col <= c1; col++) {
      const cell = grid.cells[rowOff + col];
      if (!cell) continue;
      for (let k = 0; k < cell.length; k++) {
        const ti = cell[k]!;
        if (visitedStamp[ti] === stamp) continue;
        visitedStamp[ti] = stamp;
        const tr = grid.tris[ti]!;
        if (
          tr.maxX + r < px ||
          tr.minX - r > px ||
          tr.maxY + r < py ||
          tr.minY - r > py ||
          tr.maxZ + allowance <= bestZ
        ) {
          continue;
        }
        const z = dropCutterTriangleZ(px, py, tr, shape, r, cornerRadius, rise);
        if (z > bestZ) bestZ = z;
      }
    }
  }
  return bestZ;
}

/** 3D Douglas–Peucker polyline simplification to keep generated G1 code compact & smooth. */
function simplifyPolyline3D(pts: readonly Vec3[], tolMm: number): Vec3[] {
  if (pts.length <= 2 || tolMm <= 0) return [...pts];
  const keep = new Uint8Array(pts.length);
  keep[0] = 1;
  keep[pts.length - 1] = 1;

  const stack: Array<[number, number]> = [[0, pts.length - 1]];
  const tolSq = tolMm * tolMm;

  while (stack.length > 0) {
    const [i0, i1] = stack.pop()!;
    if (i1 - i0 <= 1) continue;
    const a = pts[i0]!;
    const b = pts[i1]!;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dz = b.z - a.z;
    const lenSq = dx * dx + dy * dy + dz * dz;

    let maxDistSq = -1;
    let splitIdx = -1;
    for (let i = i0 + 1; i < i1; i++) {
      const p = pts[i]!;
      let distSq: number;
      if (lenSq < 1e-12) {
        distSq = (p.x - a.x) ** 2 + (p.y - a.y) ** 2 + (p.z - a.z) ** 2;
      } else {
        const t = Math.max(
          0,
          Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy + (p.z - a.z) * dz) / lenSq),
        );
        const qx = a.x + dx * t;
        const qy = a.y + dy * t;
        const qz = a.z + dz * t;
        distSq = (p.x - qx) ** 2 + (p.y - qy) ** 2 + (p.z - qz) ** 2;
      }
      if (distSq > maxDistSq) {
        maxDistSq = distSq;
        splitIdx = i;
      }
    }

    if (maxDistSq > tolSq && splitIdx > i0 && splitIdx < i1) {
      keep[splitIdx] = 1;
      stack.push([i0, splitIdx], [splitIdx, i1]);
    }
  }

  const out: Vec3[] = [];
  for (let i = 0; i < pts.length; i++) {
    if (keep[i]) out.push(pts[i]!);
  }
  return out;
}

/**
 * Generates 3D Surface CAM toolpaths (`parallel` Drop-Cutter finishing or `waterline` Z-Level roughing)
 * directly from a tessellated `.step` / `.stl` mesh.
 */
export function generateSurface3dIgm(
  mesh: Surface3dMeshInput,
  params: Surface3dParams,
): Surface3dResult {
  if (!supportsSurfaceTool(params.strategy, params.toolShape)) {
    throw new RangeError('V-bits require parallel finishing');
  }
  const radius = Math.max(0.25, params.toolDiameterMm * 0.5);
  const cornerRadius =
    params.toolShape === 'bullnose'
      ? Math.max(0, Math.min(radius, params.cornerRadiusMm ?? radius * 0.25))
      : 0;
  const allowance = Math.max(0, params.finishAllowanceMm ?? 0);
  const stepOver = Math.max(0.1, params.stepOverMm ?? params.toolDiameterMm * 0.25);
  const sampleStep = Math.max(0.15, params.sampleStepMm ?? Math.min(0.6, radius * 0.35));
  const simplifyTol = Math.max(0.002, params.simplifyTolMm ?? 0.015);
  const layerId = params.layerId ?? 'surface-3d';
  const feedRate = params.feedRate ?? 800;

  const faceSet = params.faceIds && params.faceIds.length > 0 ? new Set(params.faceIds) : undefined;
  const { grid, min, max } = buildSpatialGrid(mesh, faceSet, Math.max(2, radius * 1.5));

  if (grid.tris.length === 0) {
    return { segments: [], bounds: { min, max }, passCount: 0, triangleCount: 0 };
  }

  const minX = params.boundsXY?.minX ?? min.x;
  const maxX = params.boundsXY?.maxX ?? max.x;
  const minY = params.boundsXY?.minY ?? min.y;
  const maxY = params.boundsXY?.maxY ?? max.y;
  const floorZ = params.minZ ?? min.z;
  const stockTopZ = params.stockTopZ ?? max.z;
  const clearanceZ = params.clearanceZ ?? Math.max(stockTopZ, max.z) + 5;

  const visitedStamp = new Int32Array(grid.tris.length);
  let stamp = 0;

  const plungeFeedRate = params.plungeFeedRate ?? Math.min(feedRate * 0.4, 240);
  const segments: IgmSegment[] = [];
  let segCounter = 1;
  let totalPasses = 0;

  const pushSeg = (kind: 'rapid' | 'cut', start: Vec3, end: Vec3, customFeed?: number) => {
    if (
      Math.abs(start.x - end.x) < 1e-5 &&
      Math.abs(start.y - end.y) < 1e-5 &&
      Math.abs(start.z - end.z) < 1e-5
    ) {
      return;
    }
    segments.push({
      id: `${layerId}-s${segCounter++}`,
      type: 'line',
      kind,
      layer: layerId,
      start: {
        x: Number(start.x.toFixed(4)),
        y: Number(start.y.toFixed(4)),
        z: Number(start.z.toFixed(4)),
      },
      end: {
        x: Number(end.x.toFixed(4)),
        y: Number(end.y.toFixed(4)),
        z: Number(end.z.toFixed(4)),
      },
      ...(kind === 'cut' ? { feedRate: customFeed ?? feedRate } : {}),
      ...(params.toolNumber !== undefined ? { toolNumber: params.toolNumber } : {}),
    });
  };

  let curPos: Vec3 | null = null;

  const emitRetractAndPlunge = (first: Vec3, _prevLevelZ?: number) => {
    const safeTopZ = Math.max(stockTopZ + 1.0, first.z + 1.5);
    const retractZ = Math.min(clearanceZ, Math.max(safeTopZ, (curPos?.z ?? stockTopZ) + 2.0));
    const plungeStartZ = Math.min(retractZ, Math.max(stockTopZ + 0.5, first.z + 1.0));
    if (!curPos) {
      pushSeg('rapid', { x: first.x, y: first.y, z: clearanceZ }, { x: first.x, y: first.y, z: plungeStartZ });
      pushSeg('cut', { x: first.x, y: first.y, z: plungeStartZ }, first, plungeFeedRate);
      return;
    }
    pushSeg('rapid', curPos, { x: curPos.x, y: curPos.y, z: retractZ });
    pushSeg('rapid', { x: curPos.x, y: curPos.y, z: retractZ }, { x: first.x, y: first.y, z: retractZ });
    if (retractZ > plungeStartZ + 0.05) {
      pushSeg('rapid', { x: first.x, y: first.y, z: retractZ }, { x: first.x, y: first.y, z: plungeStartZ });
    }
    // Always feed-plunge (G1) into material — never G0 rapid plunge!
    pushSeg('cut', { x: first.x, y: first.y, z: plungeStartZ }, first, plungeFeedRate);
  };

  const emitPolyline = (rawPts: Vec3[], prevLevelZ?: number, forceDirectLink = false) => {
    if (rawPts.length < 2) return;
    const pts = simplifyPolyline3D(rawPts, simplifyTol);
    const first = pts[0]!;

    if (!curPos) {
      emitRetractAndPlunge(first, prevLevelZ);
    } else {
      const distXY = Math.hypot(first.x - curPos.x, first.y - curPos.y);
      const canDirectLink =
        (forceDirectLink && distXY <= stepOver * 3.0) ||
        (distXY <= stepOver * 1.6 && Math.abs(first.z - curPos.z) <= stepOver * 2);
      if (canDirectLink) {
        // Short stepover transition directly between adjacent zig-zag passes (pocket style)
        pushSeg('cut', curPos, first);
      } else {
        emitRetractAndPlunge(first, prevLevelZ);
      }
    }

    for (let i = 1; i < pts.length; i++) {
      pushSeg('cut', pts[i - 1]!, pts[i]!);
    }
    curPos = pts[pts.length - 1]!;
    totalPasses++;
  };

  const runRasterAtAngle = (angleDeg: number, zCap?: number, prevLevelZ?: number) => {
    const rad = (angleDeg * Math.PI) / 180;
    const cosA = Math.cos(rad);
    const sinA = Math.sin(rad);
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    const corners: ReadonlyArray<[number, number]> = [
      [minX - cx, minY - cy],
      [maxX - cx, minY - cy],
      [maxX - cx, maxY - cy],
      [minX - cx, maxY - cy],
    ];
    let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity;
    for (const [dx, dy] of corners) {
      const u = dx * cosA + dy * sinA;
      const v = -dx * sinA + dy * cosA;
      if (u < uMin) uMin = u;
      if (u > uMax) uMax = u;
      if (v < vMin) vMin = v;
      if (v > vMax) vMax = v;
    }

    const numLines = Math.max(1, Math.ceil((vMax - vMin) / stepOver) + 1);
    const numSamples = Math.max(2, Math.ceil((uMax - uMin) / sampleStep) + 1);

    if (zCap !== undefined) {
      // Z-Level Waterline Pocket Roughing: collect runs per scanline and group into contiguous
      // pocket regions so each region is cleared continuously with short G1 stepovers (minimal retracts!).
      interface ScanRun {
        lineIdx: number;
        u0: number;
        u1: number;
        pts: Vec3[];
        used: boolean;
      }
      const runsByLine: ScanRun[][] = [];

      for (let li = 0; li < numLines; li++) {
        const v = vMin + Math.min(vMax - vMin, li * stepOver);
        const lineRuns: ScanRun[] = [];
        let runPts: Vec3[] = [];
        let runU0 = 0;
        let runU1 = 0;

        const flushRun = () => {
          if (runPts.length >= 2) {
            lineRuns.push({
              lineIdx: li,
              u0: Math.min(runU0, runU1),
              u1: Math.max(runU0, runU1),
              pts: runPts,
              used: false,
            });
          }
          runPts = [];
        };

        for (let si = 0; si < numSamples; si++) {
          const u = uMin + ((uMax - uMin) * si) / (numSamples - 1);
          const x = cx + u * cosA - v * sinA;
          const y = cy + u * sinA + v * cosA;

          if (x < minX - 1e-4 || x > maxX + 1e-4 || y < minY - 1e-4 || y > maxY + 1e-4) {
            flushRun();
            continue;
          }

          stamp++;
          const rawZ = computeDropCutterZ(
            grid,
            x,
            y,
            params.toolShape,
            radius,
            cornerRadius,
            allowance,
            visitedStamp,
            stamp,
            params.tipAngleDeg,
          );
          if (!Number.isFinite(rawZ)) {
            flushRun();
            continue;
          }
          const clampedZ = Math.max(floorZ, rawZ);
          if (clampedZ < zCap - 0.02) {
            if (runPts.length === 0) runU0 = u;
            runU1 = u;
            runPts.push({ x, y, z: Math.max(clampedZ, zCap) });
          } else {
            flushRun();
          }
        }
        flushRun();
        runsByLine.push(lineRuns);
      }

      // Clear one contiguous pocket region completely before hopping to the next
      const overlapPad = stepOver * 0.75;
      for (let startLi = 0; startLi < runsByLine.length; startLi++) {
        for (const seed of runsByLine[startLi]!) {
          if (seed.used) continue;
          let active: ScanRun | null = seed;
          let linkedInsideRegion = false;

          while (active) {
            active.used = true;
            // Orient run so its start is closest to current tool position (zig-zag!)
            let pts = active.pts;
            if (curPos) {
              const pStart = pts[0]!;
              const pEnd = pts[pts.length - 1]!;
              const dStart = Math.hypot(pStart.x - curPos.x, pStart.y - curPos.y);
              const dEnd = Math.hypot(pEnd.x - curPos.x, pEnd.y - curPos.y);
              if (dEnd < dStart) {
                pts = [...pts].reverse();
              }
            }
            emitPolyline(pts, prevLevelZ, linkedInsideRegion);

            // Find closest overlapping unvisited run on the next scanline
            const nextLine: ScanRun[] | undefined = runsByLine[active.lineIdx + 1];
            let bestNext: ScanRun | null = null;
            let bestDist = Infinity;
            if (nextLine && curPos) {
              for (const cand of nextLine) {
                if (cand.used) continue;
                if (cand.u1 + overlapPad < active.u0 || cand.u0 - overlapPad > active.u1) {
                  continue;
                }
                const c0 = cand.pts[0]!;
                const c1 = cand.pts[cand.pts.length - 1]!;
                const d = Math.min(
                  Math.hypot(c0.x - curPos.x, c0.y - curPos.y),
                  Math.hypot(c1.x - curPos.x, c1.y - curPos.y),
                );
                if (d < bestDist) {
                  bestDist = d;
                  bestNext = cand;
                }
              }
            }
            active = bestNext;
            linkedInsideRegion = bestNext !== null;
          }
        }
      }
      return;
    }

    for (let li = 0; li < numLines; li++) {
      const v = vMin + Math.min(vMax - vMin, li * stepOver);
      const reverse = li % 2 === 1;
      let run: Vec3[] = [];

      for (let si = 0; si < numSamples; si++) {
        const idxS = reverse ? numSamples - 1 - si : si;
        const u = uMin + ((uMax - uMin) * idxS) / (numSamples - 1);
        const x = cx + u * cosA - v * sinA;
        const y = cy + u * sinA + v * cosA;

        if (x < minX - 1e-4 || x > maxX + 1e-4 || y < minY - 1e-4 || y > maxY + 1e-4) {
          if (run.length >= 2) emitPolyline(run, prevLevelZ);
          run = [];
          continue;
        }

        stamp++;
        const rawZ = computeDropCutterZ(
          grid,
          x,
          y,
          params.toolShape,
          radius,
          cornerRadius,
          allowance,
          visitedStamp,
          stamp,
          params.tipAngleDeg,
        );

        if (!Number.isFinite(rawZ)) {
          if (run.length >= 2) emitPolyline(run, prevLevelZ);
          run = [];
          continue;
        }

        const clampedZ = Math.max(floorZ, rawZ);
        run.push({ x, y, z: clampedZ });
      }

      if (run.length >= 2) emitPolyline(run, prevLevelZ);
    }
  };

  if (params.strategy === 'waterline') {
    const stepDown = Math.max(0.25, params.stepDownMm ?? 2.0);
    const levels: number[] = [];
    for (let z = stockTopZ - stepDown; z > floorZ + 0.05; z -= stepDown) {
      levels.push(Number(z.toFixed(4)));
    }
    levels.push(Number(floorZ.toFixed(4)));

    const baseAngle = params.angleDeg ?? 0;
    let prevZ = stockTopZ;
    for (let i = 0; i < levels.length; i++) {
      // Alternate 0° and 90° across Z-levels for clean chip evacuation
      runRasterAtAngle(i % 2 === 0 ? baseAngle : baseAngle + 90, levels[i], prevZ);
      prevZ = levels[i]!;
    }
  } else {
    const baseAngle = params.angleDeg ?? 0;
    runRasterAtAngle(baseAngle);
    if (params.crossPass) {
      runRasterAtAngle(baseAngle + 90);
    }
  }

  // Final safe retract to clearanceZ
  if (curPos) {
    const lastPos: Vec3 = curPos;
    pushSeg('rapid', lastPos, { x: lastPos.x, y: lastPos.y, z: clearanceZ });
  }

  return {
    segments,
    bounds: { min, max },
    passCount: totalPasses,
    triangleCount: grid.tris.length,
  };
}

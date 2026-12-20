import type {
  ArcSegment,
  IgmDocument,
  IgmExtrudedFixture,
  IgmFixture,
  IgmLayer,
  IgmSegment,
  IgmStock,
  IgmTool,
  IgmViseFixture,
  SourceRef,
  StockBounds,
  Vec3,
} from '@kmxcnc/igm';
import type { MeshGeometryData, StockSimCollision } from './types';

export type FixtureBoxPart = 'fixed-jaw' | 'movable-jaw' | 'base' | 'parallel';

export interface FixtureBox {
  label: string;
  part: FixtureBoxPart;
  min: Vec3;
  max: Vec3;
}

export interface FixtureExtrudedPrism {
  id: string;
  label: string;
  /** Closed CCW simple 2D polygon in work XY coordinates (mm). */
  poly: Array<[number, number]>;
  /** Ear-clipped triangle index triples into `poly`. */
  tris: number[];
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
  clearance: number;
}

const DEFAULT_TOOL: IgmTool = { number: 1, type: 'flat', diameter: 6, length: 30 };

/**
 * Resolves axis-aligned stock bounds from an explicit `IgmStock`, `doc.stock`, or `doc.bounds`.
 */
export function resolveFixtureStockBounds(
  doc: IgmDocument,
  stockOpt?: IgmStock | null,
): StockBounds {
  const stock = stockOpt ?? doc.stock;
  if (stock?.type === 'box') {
    return {
      min: {
        x: Math.min(stock.min.x, stock.max.x),
        y: Math.min(stock.min.y, stock.max.y),
        z: Math.min(stock.min.z, stock.max.z),
      },
      max: {
        x: Math.max(stock.min.x, stock.max.x),
        y: Math.max(stock.min.y, stock.max.y),
        z: Math.max(stock.min.z, stock.max.z),
      },
    };
  }
  if (stock?.type === 'cylinder') {
    const r = Math.max(0.5, stock.radius);
    const halfH = Math.max(0.5, stock.height * 0.5);
    const { x, y, z } = stock.center;
    if (stock.axis === 'X') {
      return {
        min: { x: x - halfH, y: y - r, z: z - r },
        max: { x: x + halfH, y: y + r, z: z + r },
      };
    }
    if (stock.axis === 'Y') {
      return {
        min: { x: x - r, y: y - halfH, z: z - r },
        max: { x: x + r, y: y + halfH, z: z + r },
      };
    }
    return {
      min: { x: x - r, y: y - r, z: z - halfH },
      max: { x: x + r, y: y + r, z: z + halfH },
    };
  }
  const b = doc.bounds;
  if (b && !b.empty) {
    return {
      min: { x: b.min.x - 5, y: b.min.y - 5, z: Math.min(b.min.z - 2, -10) },
      max: { x: b.max.x + 5, y: b.max.y + 5, z: Math.max(b.max.z, 0) },
    };
  }
  return {
    min: { x: -50, y: -50, z: -20 },
    max: { x: 50, y: 50, z: 0 },
  };
}

/**
 * Computes auto-clamped 3D boxes for a parametric machine vise (fixed jaw, movable jaw,
 * optional step-jaw ledges, parallels, and vise base) locked onto `stockBounds`.
 */
export function computeViseFixtureBoxes(
  vise: IgmViseFixture,
  stockBounds: StockBounds,
): FixtureBox[] {
  if (vise.enabled === false) return [];

  const jawWidth = Math.max(10, vise.jawWidthMm || 125);
  const jawHeight = Math.max(5, vise.jawHeightMm || 40);
  const jawThick = Math.max(4, vise.jawThicknessMm || 16);
  const stickOut = Math.max(0, vise.stickOutMm ?? 6);
  const baseHeight = Math.max(0, vise.baseHeightMm ?? 24);
  const stepDepth = Math.max(0, Math.min(jawHeight - 2, vise.stepDepthMm ?? 0));
  const stepWidth = Math.max(0, Math.min(jawThick, vise.stepWidthMm ?? 0));

  const cx = (stockBounds.min.x + stockBounds.max.x) * 0.5;
  const cy = (stockBounds.min.y + stockBounds.max.y) * 0.5;
  const halfW = jawWidth * 0.5;

  const jawTopZ = stockBounds.max.z - stickOut;
  const jawBotZ = jawTopZ - jawHeight;

  const boxes: FixtureBox[] = [];
  const makeBox = (
    label: string,
    part: FixtureBoxPart,
    clampMin: number,
    clampMax: number,
    perpMin: number,
    perpMax: number,
    zMin: number,
    zMax: number,
  ): FixtureBox =>
    vise.clampAxis === 'X'
      ? {
          label,
          part,
          min: { x: clampMin, y: perpMin, z: zMin },
          max: { x: clampMax, y: perpMax, z: zMax },
        }
      : {
          label,
          part,
          min: { x: perpMin, y: clampMin, z: zMin },
          max: { x: perpMax, y: clampMax, z: zMax },
        };

  const stockClampMin = vise.clampAxis === 'X' ? stockBounds.min.x : stockBounds.min.y;
  const stockClampMax = vise.clampAxis === 'X' ? stockBounds.max.x : stockBounds.max.y;
  const perpCenter = vise.clampAxis === 'X' ? cy : cx;
  const perpMin = perpCenter - halfW;
  const perpMax = perpCenter + halfW;

  // Fixed jaw sits at stockClampMax (+Y or +X); Movable jaw slides to stockClampMin (-Y or -X)
  if (stepDepth > 0.05 && stepWidth > 0.05) {
    const stepZ = jawTopZ - stepDepth;
    // Upper clamping lip
    boxes.push(
      makeBox(
        'Fixed Jaw',
        'fixed-jaw',
        stockClampMax,
        stockClampMax + jawThick,
        perpMin,
        perpMax,
        stepZ,
        jawTopZ,
      ),
    );
    boxes.push(
      makeBox(
        'Movable Jaw',
        'movable-jaw',
        stockClampMin - jawThick,
        stockClampMin,
        perpMin,
        perpMax,
        stepZ,
        jawTopZ,
      ),
    );
    // Lower jaw body with inward step shelf supporting the stock
    boxes.push(
      makeBox(
        'Fixed Jaw Step',
        'fixed-jaw',
        stockClampMax - stepWidth,
        stockClampMax + jawThick,
        perpMin,
        perpMax,
        jawBotZ,
        stepZ,
      ),
    );
    boxes.push(
      makeBox(
        'Movable Jaw Step',
        'movable-jaw',
        stockClampMin - jawThick,
        stockClampMin + stepWidth,
        perpMin,
        perpMax,
        jawBotZ,
        stepZ,
      ),
    );
  } else {
    boxes.push(
      makeBox(
        'Fixed Jaw',
        'fixed-jaw',
        stockClampMax,
        stockClampMax + jawThick,
        perpMin,
        perpMax,
        jawBotZ,
        jawTopZ,
      ),
    );
    boxes.push(
      makeBox(
        'Movable Jaw',
        'movable-jaw',
        stockClampMin - jawThick,
        stockClampMin,
        perpMin,
        perpMax,
        jawBotZ,
        jawTopZ,
      ),
    );
    // Parallels under the stock if the stock sits above jawBotZ
    if (stockBounds.min.z > jawBotZ + 0.5) {
      const parallelThick = Math.min(4, Math.max(1.5, (stockClampMax - stockClampMin) * 0.12));
      boxes.push(
        makeBox(
          'Rear Parallel',
          'parallel',
          stockClampMax - parallelThick,
          stockClampMax,
          perpMin + 4,
          perpMax - 4,
          jawBotZ,
          stockBounds.min.z,
        ),
      );
      boxes.push(
        makeBox(
          'Front Parallel',
          'parallel',
          stockClampMin,
          stockClampMin + parallelThick,
          perpMin + 4,
          perpMax - 4,
          jawBotZ,
          stockBounds.min.z,
        ),
      );
    }
  }

  // Vise bed / base under both jaws
  if (baseHeight > 0.5) {
    const baseOverhang = 18;
    boxes.push(
      makeBox(
        'Vise Base',
        'base',
        stockClampMin - jawThick - baseOverhang,
        stockClampMax + jawThick + baseOverhang,
        perpMin - 4,
        perpMax + 4,
        jawBotZ - baseHeight,
        jawBotZ,
      ),
    );
  }

  return boxes;
}

/**
 * Computes all active `FixtureBox` primitives across a list of `IgmFixture` definitions.
 */
export function computeAllFixtureBoxes(
  fixtures: readonly IgmFixture[] | undefined,
  stockBounds: StockBounds,
): FixtureBox[] {
  if (!fixtures || fixtures.length === 0) return [];
  const out: FixtureBox[] = [];
  for (const fx of fixtures) {
    if (fx.enabled === false) continue;
    if (fx.kind === 'vise') {
      out.push(...computeViseFixtureBoxes(fx, stockBounds));
    }
  }
  return out;
}

function signedPolygonArea2D(poly: readonly [number, number][]): number {
  let a = 0;
  const n = poly.length;
  for (let i = 0; i < n; i++) {
    const p = poly[i]!;
    const q = poly[(i + 1) % n]!;
    a += p[0] * q[1] - q[0] * p[1];
  }
  return a * 0.5;
}

function pointInTri2D(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
): boolean {
  const c1 = (bx - ax) * (py - ay) - (by - ay) * (px - ax);
  const c2 = (cx - bx) * (py - by) - (cy - by) * (px - bx);
  const c3 = (ax - cx) * (py - cy) - (ay - cy) * (px - cx);
  return c1 >= -1e-9 && c2 >= -1e-9 && c3 >= -1e-9;
}

/**
 * Simple zero-dependency ear-clipping triangulator for any simple CCW 2D polygon
 * (handles both convex rectangles/circles and concave L-/T-/C-shaped clamps).
 */
function triangulateSimplePolygon2D(poly: readonly [number, number][]): number[] {
  const n = poly.length;
  if (n < 3) return [];
  if (n === 3) return [0, 1, 2];

  const idx: number[] = [];
  for (let i = 0; i < n; i++) idx.push(i);

  const tris: number[] = [];
  let guard = n * n + 16;

  while (idx.length > 3 && guard-- > 0) {
    const m = idx.length;
    let clipped = false;
    for (let i = 0; i < m; i++) {
      const iPrev = idx[(i + m - 1) % m]!;
      const iCurr = idx[i]!;
      const iNext = idx[(i + 1) % m]!;
      const a = poly[iPrev]!;
      const b = poly[iCurr]!;
      const c = poly[iNext]!;
      const cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
      if (cross <= 1e-8) continue;

      let containsOther = false;
      for (let j = 0; j < m; j++) {
        const k = idx[j]!;
        if (k === iPrev || k === iCurr || k === iNext) continue;
        const p = poly[k]!;
        if (pointInTri2D(p[0], p[1], a[0], a[1], b[0], b[1], c[0], c[1])) {
          containsOther = true;
          break;
        }
      }
      if (containsOther) continue;

      tris.push(iPrev, iCurr, iNext);
      idx.splice(i, 1);
      clipped = true;
      break;
    }
    if (!clipped) {
      // Degenerate/collinear fallback: remove one vertex to guarantee termination
      idx.splice(0, 1);
    }
  }
  if (idx.length === 3) {
    tris.push(idx[0]!, idx[1]!, idx[2]!);
  }
  return tris;
}

function segmentToPolyline2D(seg: IgmSegment): Array<[number, number]> {
  if (seg.type === 'line') {
    return [
      [seg.start.x, seg.start.y],
      [seg.end.x, seg.end.y],
    ];
  }
  if (seg.type === 'arc') {
    return sampleArcPointsSimple(seg).map((p) => [p.x, p.y]);
  }
  if (seg.type === 'bezier') {
    const steps = 12;
    const pts: Array<[number, number]> = [];
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const mt = 1 - t;
      const x =
        mt * mt * mt * seg.start.x +
        3 * mt * mt * t * seg.cp1.x +
        3 * mt * t * t * seg.cp2.x +
        t * t * t * seg.end.x;
      const y =
        mt * mt * mt * seg.start.y +
        3 * mt * mt * t * seg.cp1.y +
        3 * mt * t * t * seg.cp2.y +
        t * t * t * seg.end.y;
      pts.push([x, y]);
    }
    return pts;
  }
  if (seg.type === 'spline' && seg.controlPoints.length >= 2) {
    return seg.controlPoints.map((p) => [p.x, p.y]);
  }
  return [];
}

/**
 * Chains closed 2D contours (lines, arcs, circles, beziers) from a CAD layer into
 * deduplicated CCW simple polygons suitable for 3D extrusion & fixture collision checks.
 */
function extractClosedPolygonsFromLayer(
  layer: IgmLayer,
  shapeIds?: readonly string[],
): Array<Array<[number, number]>> {
  const shapeSet = shapeIds && shapeIds.length > 0 ? new Set(shapeIds) : null;
  const chains: Array<Array<[number, number]>> = [];
  for (const seg of layer.segments) {
    if (shapeSet && (!seg.shapeId || !shapeSet.has(seg.shapeId))) continue;
    const pts = segmentToPolyline2D(seg);
    if (pts.length >= 2) chains.push(pts);
  }
  if (chains.length === 0) return [];

  const tolSq = 0.05 * 0.05;
  const samePt = (a: [number, number], b: [number, number]) => {
    const dx = a[0] - b[0];
    const dy = a[1] - b[1];
    return dx * dx + dy * dy <= tolSq;
  };

  const used = new Uint8Array(chains.length);
  const closedPolys: Array<Array<[number, number]>> = [];

  for (let i = 0; i < chains.length; i++) {
    if (used[i]) continue;
    used[i] = 1;
    const loop: Array<[number, number]> = [...chains[i]!];

    // Check if single segment already forms a closed loop (e.g. full circle arc)
    let isClosed = loop.length >= 4 && samePt(loop[0]!, loop[loop.length - 1]!);

    while (!isClosed) {
      const tail = loop[loop.length - 1]!;
      let extended = false;
      for (let j = 0; j < chains.length; j++) {
        if (used[j]) continue;
        const cand = chains[j]!;
        if (samePt(tail, cand[0]!)) {
          used[j] = 1;
          for (let k = 1; k < cand.length; k++) loop.push(cand[k]!);
          extended = true;
          break;
        }
        if (samePt(tail, cand[cand.length - 1]!)) {
          used[j] = 1;
          for (let k = cand.length - 2; k >= 0; k--) loop.push(cand[k]!);
          extended = true;
          break;
        }
      }
      if (!extended) break;
      if (loop.length >= 4 && samePt(loop[0]!, loop[loop.length - 1]!)) {
        isClosed = true;
      }
    }

    if (!isClosed) continue;
    // Remove duplicate closing point and tiny consecutive duplicates
    const clean: Array<[number, number]> = [];
    for (let k = 0; k < loop.length - 1; k++) {
      const pt = loop[k]!;
      const prev = clean[clean.length - 1];
      if (!prev || !samePt(prev, pt)) {
        clean.push(pt);
      }
    }
    if (clean.length > 2 && samePt(clean[0]!, clean[clean.length - 1]!)) {
      clean.pop();
    }
    if (clean.length < 3) continue;

    const area = signedPolygonArea2D(clean);
    if (Math.abs(area) < 1e-2) continue;
    if (area < 0) clean.reverse();
    closedPolys.push(clean);
  }

  return closedPolys;
}

/**
 * Computes extruded 3D prism primitives for all enabled `IgmExtrudedFixture` definitions
 * by reading live closed 2D contours from `cadLayers`.
 */
export function computeAllFixturePrisms(
  fixtures: readonly IgmFixture[] | undefined,
  cadLayers: readonly IgmLayer[] | undefined,
): FixtureExtrudedPrism[] {
  if (!fixtures || fixtures.length === 0 || !cadLayers || cadLayers.length === 0) return [];
  const layerMap = new Map<string, IgmLayer>();
  for (const l of cadLayers) layerMap.set(l.id, l);

  const out: FixtureExtrudedPrism[] = [];
  for (const fx of fixtures) {
    if (fx.enabled === false || fx.kind !== 'extrude') continue;
    const ext: IgmExtrudedFixture = fx;
    const layer = layerMap.get(ext.layerId);
    if (!layer || !layer.visible) continue;
    const baseZ = layer.elevationZ ?? 0;
    const zA = typeof ext.heightMm === 'number' ? baseZ : (ext.minZ ?? baseZ);
    const zB =
      typeof ext.heightMm === 'number' ? baseZ + ext.heightMm : (ext.maxZ ?? baseZ + 12);
    const minZ = Math.min(zA, zB);
    const maxZ = Math.max(zA, zB);
    if (maxZ - minZ < 0.05) continue;
    const clearance = Math.max(0, ext.clearanceMm ?? 0.5);
    const polys = extractClosedPolygonsFromLayer(layer, ext.shapeIds);
    for (let pi = 0; pi < polys.length; pi++) {
      const poly = polys[pi]!;
      const tris = triangulateSimplePolygon2D(poly);
      if (tris.length < 3) continue;
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const p of poly) {
        if (p[0] < minX) minX = p[0];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] < minY) minY = p[1];
        if (p[1] > maxY) maxY = p[1];
      }
      out.push({
        id: `${ext.id}:${pi}`,
        label: ext.name || layer.name || '2D Fixture',
        poly,
        tris,
        minX,
        maxX,
        minY,
        maxY,
        minZ,
        maxZ,
        clearance,
      });
    }
  }
  return out;
}

/**
 * Builds a clean outward-wound indexed `MeshGeometryData` from `FixtureBox[]` and optional
 * extruded 2D `FixtureExtrudedPrism[]` so both WebGPU and Three.js renderers display the
 * exact same combined fixture geometry.
 */
export function buildFixtureMeshGeometry(
  boxes: readonly FixtureBox[],
  prisms: readonly FixtureExtrudedPrism[] = [],
): MeshGeometryData | null {
  let vertCount = boxes.length * 24;
  let idxCount = boxes.length * 36;
  for (const pr of prisms) {
    const n = pr.poly.length;
    if (n < 3 || pr.tris.length < 3) continue;
    vertCount += n * 2 + n * 4;
    idxCount += pr.tris.length * 2 + n * 6;
  }
  if (vertCount === 0 || idxCount === 0) return null;

  const positions = new Float32Array(vertCount * 3);
  const normals = new Float32Array(vertCount * 3);
  const indices = new Uint32Array(idxCount);

  let vOff = 0;
  let iOff = 0;

  const pushVert = (x: number, y: number, z: number, nx: number, ny: number, nz: number): number => {
    const idx = vOff;
    const o = vOff * 3;
    positions[o] = x;
    positions[o + 1] = y;
    positions[o + 2] = z;
    normals[o] = nx;
    normals[o + 1] = ny;
    normals[o + 2] = nz;
    vOff++;
    return idx;
  };

  const pushFace = (
    p0: [number, number, number],
    p1: [number, number, number],
    p2: [number, number, number],
    p3: [number, number, number],
    n: [number, number, number],
  ) => {
    const base = vOff;
    const pts = [p0, p1, p2, p3];
    for (let k = 0; k < 4; k++) {
      pushVert(pts[k]![0], pts[k]![1], pts[k]![2], n[0], n[1], n[2]);
    }
    indices[iOff++] = base;
    indices[iOff++] = base + 1;
    indices[iOff++] = base + 2;
    indices[iOff++] = base;
    indices[iOff++] = base + 2;
    indices[iOff++] = base + 3;
  };

  for (const box of boxes) {
    const { x: x0, y: y0, z: z0 } = box.min;
    const { x: x1, y: y1, z: z1 } = box.max;
    // +Z (top)
    pushFace([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [0, 0, 1]);
    // -Z (bottom)
    pushFace([x0, y1, z0], [x1, y1, z0], [x1, y0, z0], [x0, y0, z0], [0, 0, -1]);
    // +Y (back)
    pushFace([x1, y1, z0], [x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [0, 1, 0]);
    // -Y (front)
    pushFace([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], [0, -1, 0]);
    // +X (right)
    pushFace([x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1], [1, 0, 0]);
    // -X (left)
    pushFace([x0, y1, z0], [x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [-1, 0, 0]);
  }

  for (const pr of prisms) {
    const { poly, tris, minZ, maxZ } = pr;
    const n = poly.length;
    if (n < 3 || tris.length < 3) continue;

    // +Z top cap
    const topBase = vOff;
    for (let i = 0; i < n; i++) {
      pushVert(poly[i]![0], poly[i]![1], maxZ, 0, 0, 1);
    }
    for (let i = 0; i < tris.length; i += 3) {
      indices[iOff++] = topBase + tris[i]!;
      indices[iOff++] = topBase + tris[i + 1]!;
      indices[iOff++] = topBase + tris[i + 2]!;
    }

    // -Z bottom cap (reversed winding)
    const botBase = vOff;
    for (let i = 0; i < n; i++) {
      pushVert(poly[i]![0], poly[i]![1], minZ, 0, 0, -1);
    }
    for (let i = 0; i < tris.length; i += 3) {
      indices[iOff++] = botBase + tris[i]!;
      indices[iOff++] = botBase + tris[i + 2]!;
      indices[iOff++] = botBase + tris[i + 1]!;
    }

    // Outward side quads (poly is CCW in XY)
    for (let i = 0; i < n; i++) {
      const a = poly[i]!;
      const b = poly[(i + 1) % n]!;
      const ex = b[0] - a[0];
      const ey = b[1] - a[1];
      const elen = Math.hypot(ex, ey) || 1;
      const nx = ey / elen;
      const ny = -ex / elen;
      const q0 = pushVert(a[0], a[1], minZ, nx, ny, 0);
      const q1 = pushVert(b[0], b[1], minZ, nx, ny, 0);
      const q2 = pushVert(b[0], b[1], maxZ, nx, ny, 0);
      const q3 = pushVert(a[0], a[1], maxZ, nx, ny, 0);
      indices[iOff++] = q0;
      indices[iOff++] = q1;
      indices[iOff++] = q2;
      indices[iOff++] = q0;
      indices[iOff++] = q2;
      indices[iOff++] = q3;
    }
  }

  return {
    positions: positions.subarray(0, vOff * 3),
    normals: normals.subarray(0, vOff * 3),
    indices: indices.subarray(0, iOff),
  };
}

/**
 * Exact squared distance in 2D between line segment `(ax, ay)-(bx, by)` and rectangle `[rx0, rx1] × [ry0, ry1]`.
 */
function seg2dToRectDistSq(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  rx0: number,
  rx1: number,
  ry0: number,
  ry1: number,
): number {
  // Fast check: segment intersects rectangle (Liang-Barsky slab test)
  const dx = bx - ax;
  const dy = by - ay;
  let tMin = 0;
  let tMax = 1;
  const clip = (p: number, q: number): boolean => {
    if (Math.abs(p) < 1e-12) return q >= 0;
    const t = q / p;
    if (p < 0) {
      if (t > tMax) return false;
      if (t > tMin) tMin = t;
    } else {
      if (t < tMin) return false;
      if (t < tMax) tMax = t;
    }
    return true;
  };
  if (
    clip(-dx, ax - rx0) &&
    clip(dx, rx1 - ax) &&
    clip(-dy, ay - ry0) &&
    clip(dy, ry1 - ay)
  ) {
    return 0;
  }

  // Otherwise minimum distance occurs either at segment endpoints vs rect, or rect corners vs segment
  const ptToRectSq = (px: number, py: number): number => {
    const cx = px < rx0 ? rx0 - px : px > rx1 ? px - rx1 : 0;
    const cy = py < ry0 ? ry0 - py : py > ry1 ? py - ry1 : 0;
    return cx * cx + cy * cy;
  };
  let best = Math.min(ptToRectSq(ax, ay), ptToRectSq(bx, by));
  const lenSq = dx * dx + dy * dy;
  if (lenSq > 1e-12) {
    const corners: ReadonlyArray<[number, number]> = [
      [rx0, ry0],
      [rx1, ry0],
      [rx1, ry1],
      [rx0, ry1],
    ];
    for (const [cx, cy] of corners) {
      const t = Math.max(0, Math.min(1, ((cx - ax) * dx + (cy - ay) * dy) / lenSq));
      const ex = ax + dx * t - cx;
      const ey = ay + dy * t - cy;
      const dSq = ex * ex + ey * ey;
      if (dSq < best) best = dSq;
    }
  }
  return best;
}

interface AxialZone {
  z0: number;
  z1: number;
  radius: number;
  isHolder: boolean;
  label: string;
}

function buildToolAxialZones(tool: IgmTool): AxialZone[] {
  const radius = Math.max(0.05, (tool.diameter || 6) * 0.5);
  const rawLen = Math.max(radius * 2, tool.shapeTransform?.fluteLengthMm ?? tool.length ?? 30);
  const stickout =
    tool.holder && tool.holder.segments.length > 0 && tool.holder.stickoutMm !== undefined
      ? Math.max(1, tool.holder.stickoutMm)
      : rawLen;
  const zones: AxialZone[] = [
    { z0: 0, z1: stickout, radius, isHolder: false, label: `T${tool.number}` },
  ];
  if (tool.holder && tool.holder.segments.length > 0) {
    let curZ = stickout;
    const holderName = tool.holder.preset ? tool.holder.preset.toUpperCase() : 'Holder';
    for (const seg of tool.holder.segments) {
      const h = Math.max(0.5, seg.height);
      const r = Math.max(0.5, Math.max(seg.bottomDiameter, seg.topDiameter) * 0.5);
      zones.push({
        z0: curZ,
        z1: curZ + h,
        radius: r,
        isHolder: true,
        label: holderName,
      });
      curZ += h;
    }
  }
  return zones;
}

function sampleArcPointsSimple(arc: ArcSegment): Vec3[] {
  const { start, end, center, clockwise, plane } = arc;
  if (plane !== 'XY') {
    return [
      { x: start.x, y: start.y, z: start.z },
      { x: end.x, y: end.y, z: end.z },
    ];
  }
  const r = Math.hypot(start.x - center.x, start.y - center.y);
  if (r < 1e-4) {
    return [
      { x: start.x, y: start.y, z: start.z },
      { x: end.x, y: end.y, z: end.z },
    ];
  }
  const a0 = Math.atan2(start.y - center.y, start.x - center.x);
  const a1 = Math.atan2(end.y - center.y, end.x - center.x);
  let sweep = a1 - a0;
  const full = Math.hypot(start.x - end.x, start.y - end.y) < 1e-4;
  if (full) sweep = clockwise ? -Math.PI * 2 : Math.PI * 2;
  else if (clockwise && sweep > 0) sweep -= Math.PI * 2;
  else if (!clockwise && sweep < 0) sweep += Math.PI * 2;
  const steps = Math.max(4, Math.min(32, Math.ceil(Math.abs(sweep) / (Math.PI / 8))));
  const pts: Vec3[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const ang = a0 + sweep * t;
    pts.push({
      x: center.x + Math.cos(ang) * r,
      y: center.y + Math.sin(ang) * r,
      z: start.z + (end.z - start.z) * t,
    });
  }
  return pts;
}

export interface DetectFixtureCollisionsOptions {
  stock?: IgmStock | null;
  fixtures?: readonly IgmFixture[];
  /** Optional source 2D CAD layers for `kind: 'extrude'` fixtures (defaults to `doc.layers`). */
  cadLayers?: readonly IgmLayer[];
  tools?: readonly IgmTool[];
  defaultTool?: IgmTool;
  /** Fraction of executable cut moves to check `[0, 1]` (default `1`). */
  progress?: number;
}

export interface FixtureCollisionResult {
  collisions: StockSimCollision[];
  /** Localized 3D impact-zone mesh clipped to the exact hit fixture boxes (null if no hits). */
  collisionMesh: MeshGeometryData | null;
}

type Pt2 = [number, number];

function buildSweptCirclePolygon2D(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  r: number,
): Pt2[] {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len = Math.hypot(dx, dy);
  const pts: Pt2[] = [];
  if (len < 1e-4) {
    const segs = 16;
    for (let i = 0; i < segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      pts.push([x0 + Math.cos(a) * r, y0 + Math.sin(a) * r]);
    }
    return pts;
  }
  const baseAngle = Math.atan2(dy, dx);
  const halfSegs = 8;
  // Semicircle around p1 from baseAngle - PI/2 to baseAngle + PI/2 (CCW)
  for (let i = 0; i <= halfSegs; i++) {
    const a = baseAngle - Math.PI * 0.5 + (i / halfSegs) * Math.PI;
    pts.push([x1 + Math.cos(a) * r, y1 + Math.sin(a) * r]);
  }
  // Semicircle around p0 from baseAngle + PI/2 to baseAngle + 3*PI/2 (CCW)
  for (let i = 0; i <= halfSegs; i++) {
    const a = baseAngle + Math.PI * 0.5 + (i / halfSegs) * Math.PI;
    pts.push([x0 + Math.cos(a) * r, y0 + Math.sin(a) * r]);
  }
  return pts;
}

function clipPolygonHalfPlane(
  poly: readonly Pt2[],
  isInside: (p: Pt2) => boolean,
  intersect: (a: Pt2, b: Pt2) => Pt2,
): Pt2[] {
  if (poly.length === 0) return [];
  const out: Pt2[] = [];
  let prev = poly[poly.length - 1]!;
  let prevIn = isInside(prev);
  for (let i = 0; i < poly.length; i++) {
    const curr = poly[i]!;
    const currIn = isInside(curr);
    if (currIn) {
      if (!prevIn) out.push(intersect(prev, curr));
      out.push(curr);
    } else if (prevIn) {
      out.push(intersect(prev, curr));
    }
    prev = curr;
    prevIn = currIn;
  }
  return out;
}

function clipPolygonToRect(
  poly: readonly Pt2[],
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
): Pt2[] {
  let cur = clipPolygonHalfPlane(
    poly,
    (p) => p[0] >= minX,
    (a, b) => {
      const t = (minX - a[0]) / (b[0] - a[0] || 1e-12);
      return [minX, a[1] + (b[1] - a[1]) * t];
    },
  );
  cur = clipPolygonHalfPlane(
    cur,
    (p) => p[0] <= maxX,
    (a, b) => {
      const t = (maxX - a[0]) / (b[0] - a[0] || 1e-12);
      return [maxX, a[1] + (b[1] - a[1]) * t];
    },
  );
  cur = clipPolygonHalfPlane(
    cur,
    (p) => p[1] >= minY,
    (a, b) => {
      const t = (minY - a[1]) / (b[1] - a[1] || 1e-12);
      return [a[0] + (b[0] - a[0]) * t, minY];
    },
  );
  cur = clipPolygonHalfPlane(
    cur,
    (p) => p[1] <= maxY,
    (a, b) => {
      const t = (maxY - a[1]) / (b[1] - a[1] || 1e-12);
      return [a[0] + (b[0] - a[0]) * t, maxY];
    },
  );
  return cur;
}

interface HitPrism {
  poly: Pt2[];
  z0: number;
  z1: number;
}

function buildCollisionPrismsMesh(prisms: readonly HitPrism[]): MeshGeometryData | null {
  if (prisms.length === 0) return null;
  let totalVerts = 0;
  let totalIndices = 0;
  for (const pr of prisms) {
    const n = pr.poly.length;
    if (n < 3) continue;
    // Top cap (n verts, (n-2)*3 idx) + bottom cap (n verts, (n-2)*3 idx) + n side quads (4n verts, 6n idx)
    totalVerts += n * 6;
    totalIndices += (n - 2) * 6 + n * 6;
  }
  if (totalVerts === 0 || totalIndices === 0) return null;

  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const indices = new Uint32Array(totalIndices);
  let vOff = 0;
  let iOff = 0;

  const pushVert = (x: number, y: number, z: number, nx: number, ny: number, nz: number): number => {
    const idx = vOff;
    const o = vOff * 3;
    positions[o] = x;
    positions[o + 1] = y;
    positions[o + 2] = z;
    normals[o] = nx;
    normals[o + 1] = ny;
    normals[o + 2] = nz;
    vOff++;
    return idx;
  };

  for (const pr of prisms) {
    const poly = pr.poly;
    const n = poly.length;
    if (n < 3) continue;

    // Top cap (+Z)
    const topBase = vOff;
    for (let i = 0; i < n; i++) {
      pushVert(poly[i]![0], poly[i]![1], pr.z1, 0, 0, 1);
    }
    for (let i = 1; i < n - 1; i++) {
      indices[iOff++] = topBase;
      indices[iOff++] = topBase + i;
      indices[iOff++] = topBase + i + 1;
    }

    // Bottom cap (-Z)
    const botBase = vOff;
    for (let i = 0; i < n; i++) {
      pushVert(poly[i]![0], poly[i]![1], pr.z0, 0, 0, -1);
    }
    for (let i = 1; i < n - 1; i++) {
      indices[iOff++] = botBase;
      indices[iOff++] = botBase + i + 1;
      indices[iOff++] = botBase + i;
    }

    // Side quads (outward normal for CCW XY polygon)
    for (let i = 0; i < n; i++) {
      const a = poly[i]!;
      const b = poly[(i + 1) % n]!;
      const ex = b[0] - a[0];
      const ey = b[1] - a[1];
      const elen = Math.hypot(ex, ey) || 1;
      const nx = ey / elen;
      const ny = -ex / elen;
      const q0 = pushVert(a[0], a[1], pr.z0, nx, ny, 0);
      const q1 = pushVert(b[0], b[1], pr.z0, nx, ny, 0);
      const q2 = pushVert(b[0], b[1], pr.z1, nx, ny, 0);
      const q3 = pushVert(a[0], a[1], pr.z1, nx, ny, 0);
      indices[iOff++] = q0;
      indices[iOff++] = q1;
      indices[iOff++] = q2;
      indices[iOff++] = q0;
      indices[iOff++] = q2;
      indices[iOff++] = q3;
    }
  }

  return {
    positions: positions.subarray(0, vOff * 3),
    normals: normals.subarray(0, vOff * 3),
    indices: indices.subarray(0, iOff),
  };
}

function clipPolygonToTriangle(
  poly: readonly Pt2[],
  a: Pt2,
  b: Pt2,
  c: Pt2,
): Pt2[] {
  const clipEdge = (input: readonly Pt2[], e0: Pt2, e1: Pt2): Pt2[] => {
    const ex = e1[0] - e0[0];
    const ey = e1[1] - e0[1];
    return clipPolygonHalfPlane(
      input,
      (p) => ex * (p[1] - e0[1]) - ey * (p[0] - e0[0]) >= -1e-7,
      (p0, p1) => {
        const d0 = ex * (p0[1] - e0[1]) - ey * (p0[0] - e0[0]);
        const d1 = ex * (p1[1] - e0[1]) - ey * (p1[0] - e0[0]);
        const t = d0 / (d0 - d1 || 1e-12);
        return [p0[0] + (p1[0] - p0[0]) * t, p0[1] + (p1[1] - p0[1]) * t];
      },
    );
  };
  let cur = clipEdge(poly, a, b);
  if (cur.length < 3) return [];
  cur = clipEdge(cur, b, c);
  if (cur.length < 3) return [];
  return clipEdge(cur, c, a);
}

function seg2dToSeg2dDistSq(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): number {
  const ux = bx - ax;
  const uy = by - ay;
  const vx = dx - cx;
  const vy = dy - cy;
  // Check proper intersection first
  const denom = ux * vy - uy * vx;
  if (Math.abs(denom) > 1e-12) {
    const t = ((cx - ax) * vy - (cy - ay) * vx) / denom;
    const s = ((cx - ax) * uy - (cy - ay) * ux) / denom;
    if (t >= 0 && t <= 1 && s >= 0 && s <= 1) return 0;
  }
  const ptToSegSq = (px: number, py: number, s0x: number, s0y: number, s1x: number, s1y: number) => {
    const sx = s1x - s0x;
    const sy = s1y - s0y;
    const lenSq = sx * sx + sy * sy;
    const t = lenSq > 1e-12 ? Math.max(0, Math.min(1, ((px - s0x) * sx + (py - s0y) * sy) / lenSq)) : 0;
    const ex = s0x + sx * t - px;
    const ey = s0y + sy * t - py;
    return ex * ex + ey * ey;
  };
  return Math.min(
    ptToSegSq(ax, ay, cx, cy, dx, dy),
    ptToSegSq(bx, by, cx, cy, dx, dy),
    ptToSegSq(cx, cy, ax, ay, bx, by),
    ptToSegSq(dx, dy, ax, ay, bx, by),
  );
}

function seg2dIntersectsPolygonWithinRadius(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  r: number,
  pr: FixtureExtrudedPrism,
): boolean {
  const rSq = r * r;
  // Fast test: either endpoint inside any ear-clipped triangle
  for (let i = 0; i < pr.tris.length; i += 3) {
    const t0 = pr.poly[pr.tris[i]!]!;
    const t1 = pr.poly[pr.tris[i + 1]!]!;
    const t2 = pr.poly[pr.tris[i + 2]!]!;
    if (
      pointInTri2D(ax, ay, t0[0], t0[1], t1[0], t1[1], t2[0], t2[1]) ||
      pointInTri2D(bx, by, t0[0], t0[1], t1[0], t1[1], t2[0], t2[1])
    ) {
      return true;
    }
  }
  // Distance from segment to every polygon boundary edge
  const n = pr.poly.length;
  for (let i = 0; i < n; i++) {
    const e0 = pr.poly[i]!;
    const e1 = pr.poly[(i + 1) % n]!;
    if (seg2dToSeg2dDistSq(ax, ay, bx, by, e0[0], e0[1], e1[0], e1[1]) <= rSq) {
      return true;
    }
  }
  return false;
}

/**
 * Fast, exact analytical swept-cylinder-vs-AABB & extruded-polygon collision detector checking
 * EVERY tool move (G0 rapid + G1/G2/G3 cut + shank + parametric `tool.holder` sections) against
 * all enabled workholding fixtures, returning both collision records and a localized 3D red
 * impact-zone mesh.
 */
export function detectFixtureCollisionsWithMesh(
  doc: IgmDocument,
  options?: DetectFixtureCollisionsOptions,
): FixtureCollisionResult {
  const fixtures = options?.fixtures ?? doc.fixtures;
  if (!fixtures || fixtures.length === 0) return { collisions: [], collisionMesh: null };

  const stockBounds = resolveFixtureStockBounds(doc, options?.stock);
  const enabledFixtures = fixtures.filter((f) => f.enabled !== false);
  if (enabledFixtures.length === 0) return { collisions: [], collisionMesh: null };

  const boxesWithClearance: Array<{ box: FixtureBox; clearance: number }> = [];
  for (const fx of enabledFixtures) {
    const clearance = Math.max(0, fx.clearanceMm ?? 0.5);
    for (const box of computeAllFixtureBoxes([fx], stockBounds)) {
      boxesWithClearance.push({ box, clearance });
    }
  }
  const extrudedPrisms = computeAllFixturePrisms(
    enabledFixtures,
    options?.cadLayers ?? doc.layers,
  );
  if (boxesWithClearance.length === 0 && extrudedPrisms.length === 0) {
    return { collisions: [], collisionMesh: null };
  }

  const toolMap = new Map<number, IgmTool>();
  for (const t of doc.tools ?? []) toolMap.set(t.number, t);
  for (const t of options?.tools ?? []) toolMap.set(t.number, t);
  const fallbackTool = options?.defaultTool ?? doc.tools?.[0] ?? DEFAULT_TOOL;
  if (options?.defaultTool?.holder) {
    const existing = toolMap.get(options.defaultTool.number);
    if (existing && !existing.holder) {
      toolMap.set(options.defaultTool.number, { ...existing, holder: options.defaultTool.holder });
    }
  }
  const zoneCache = new Map<number, AxialZone[]>();
  const getZones = (tool: IgmTool): AxialZone[] => {
    let z = zoneCache.get(tool.number);
    if (!z) {
      z = buildToolAxialZones(tool);
      zoneCache.set(tool.number, z);
    }
    return z;
  };

  // Collect visible executable moves
  const moves = [];
  let totalCuts = 0;
  for (const layer of doc.layers) {
    if (!layer.visible) continue;
    for (const seg of layer.segments) {
      if (seg.kind !== 'cut' && seg.kind !== 'rapid') continue;
      moves.push(seg);
      if (seg.kind === 'cut') totalCuts++;
    }
  }
  const progress = Math.max(0, Math.min(1, options?.progress ?? 1));
  const maxCuts = Math.ceil(totalCuts * progress);

  const collisions: StockSimCollision[] = [];
  const seen = new Set<string>();
  const hitPrisms: HitPrism[] = [];
  const lastPrismPos = new Map<string, Vec3>();
  const MAX_HIT_PRISMS = 320;
  const SKIN_OFFSET = 0.1;

  const testPair = (
    p0: Vec3,
    p1: Vec3,
    tool: IgmTool,
    source?: SourceRef,
    moveIdx?: number,
  ) => {
    const zMinSeg = Math.min(p0.z, p1.z);
    const zMaxSeg = Math.max(p0.z, p1.z);
    const zones = getZones(tool);

    for (let bi = 0; bi < boxesWithClearance.length; bi++) {
      const { box, clearance } = boxesWithClearance[bi]!;
      for (let zi = 0; zi < zones.length; zi++) {
        const zone = zones[zi]!;
        if (zMinSeg + zone.z0 > box.max.z + clearance) continue;
        if (zMaxSeg + zone.z1 < box.min.z - clearance) continue;
        const r = zone.radius + clearance;
        const dSq = seg2dToRectDistSq(
          p0.x,
          p0.y,
          p1.x,
          p1.y,
          box.min.x,
          box.max.x,
          box.min.y,
          box.max.y,
        );
        if (dSq <= r * r) {
          const kind = zone.isHolder ? 'holder-collision' : 'fixture-collision';
          const key = `${kind}:${box.part}:${source?.line ?? moveIdx ?? 0}`;
          if (!seen.has(key)) {
            seen.add(key);
            collisions.push({
              kind,
              source,
              toolNumber: tool.number,
              detail: zone.isHolder ? `${zone.label} → ${box.label}` : box.label,
              position: {
                x: (p0.x + p1.x) * 0.5,
                y: (p0.y + p1.y) * 0.5,
                z: Math.min(box.max.z, Math.max(box.min.z, zMinSeg + zone.z0)),
              },
            });
          }

          // Emit a localized 3D clipped impact prism on the exact hit box surface
          if (hitPrisms.length < MAX_HIT_PRISMS) {
            const thinKey = `${bi}:${zi}`;
            const prev = lastPrismPos.get(thinKey);
            const minStepXY = Math.max(0.6, zone.radius * 0.22);
            const movedEnough =
              !prev ||
              Math.hypot(p1.x - prev.x, p1.y - prev.y) >= minStepXY ||
              Math.abs(p1.z - prev.z) >= 0.5;
            if (movedEnough) {
              const hitZ0 = Math.max(box.min.z, zMinSeg + zone.z0) - SKIN_OFFSET;
              const hitZ1 = Math.min(box.max.z, zMaxSeg + zone.z1) + SKIN_OFFSET;
              if (hitZ1 > hitZ0 + 0.05) {
                const poly = buildSweptCirclePolygon2D(p0.x, p0.y, p1.x, p1.y, Math.max(zone.radius, r));
                const clipped = clipPolygonToRect(
                  poly,
                  box.min.x - SKIN_OFFSET,
                  box.max.x + SKIN_OFFSET,
                  box.min.y - SKIN_OFFSET,
                  box.max.y + SKIN_OFFSET,
                );
                if (clipped.length >= 3) {
                  hitPrisms.push({ poly: clipped, z0: hitZ0, z1: hitZ1 });
                  lastPrismPos.set(thinKey, p1);
                }
              }
            }
          }
        }
      }
    }

    // Check extruded 2D CAD fixtures (arbitrary convex/concave closed contours)
    for (let pi = 0; pi < extrudedPrisms.length; pi++) {
      const pr = extrudedPrisms[pi]!;
      for (let zi = 0; zi < zones.length; zi++) {
        const zone = zones[zi]!;
        if (zMinSeg + zone.z0 > pr.maxZ + pr.clearance) continue;
        if (zMaxSeg + zone.z1 < pr.minZ - pr.clearance) continue;
        const r = zone.radius + pr.clearance;
        if (
          seg2dToRectDistSq(p0.x, p0.y, p1.x, p1.y, pr.minX, pr.maxX, pr.minY, pr.maxY) >
          r * r
        ) {
          continue;
        }
        if (!seg2dIntersectsPolygonWithinRadius(p0.x, p0.y, p1.x, p1.y, r, pr)) continue;

        const kind = zone.isHolder ? 'holder-collision' : 'fixture-collision';
        const key = `${kind}:ext:${pr.id}:${source?.line ?? moveIdx ?? 0}`;
        if (!seen.has(key)) {
          seen.add(key);
          collisions.push({
            kind,
            source,
            toolNumber: tool.number,
            detail: zone.isHolder ? `${zone.label} → ${pr.label}` : pr.label,
            position: {
              x: (p0.x + p1.x) * 0.5,
              y: (p0.y + p1.y) * 0.5,
              z: Math.min(pr.maxZ, Math.max(pr.minZ, zMinSeg + zone.z0)),
            },
          });
        }

        if (hitPrisms.length < MAX_HIT_PRISMS) {
          const thinKey = `ext:${pi}:${zi}`;
          const prev = lastPrismPos.get(thinKey);
          const minStepXY = Math.max(0.6, zone.radius * 0.22);
          const movedEnough =
            !prev ||
            Math.hypot(p1.x - prev.x, p1.y - prev.y) >= minStepXY ||
            Math.abs(p1.z - prev.z) >= 0.5;
          if (movedEnough) {
            const hitZ0 = Math.max(pr.minZ, zMinSeg + zone.z0) - SKIN_OFFSET;
            const hitZ1 = Math.min(pr.maxZ, zMaxSeg + zone.z1) + SKIN_OFFSET;
            if (hitZ1 > hitZ0 + 0.05) {
              const swept = buildSweptCirclePolygon2D(
                p0.x,
                p0.y,
                p1.x,
                p1.y,
                Math.max(zone.radius, r) + SKIN_OFFSET,
              );
              let emitted = false;
              for (let ti = 0; ti < pr.tris.length && hitPrisms.length < MAX_HIT_PRISMS; ti += 3) {
                const a = pr.poly[pr.tris[ti]!]!;
                const b = pr.poly[pr.tris[ti + 1]!]!;
                const c = pr.poly[pr.tris[ti + 2]!]!;
                const clipped = clipPolygonToTriangle(swept, a, b, c);
                if (clipped.length >= 3) {
                  hitPrisms.push({ poly: clipped, z0: hitZ0, z1: hitZ1 });
                  emitted = true;
                }
              }
              if (emitted) {
                lastPrismPos.set(thinKey, p1);
              }
            }
          }
        }
      }
    }
  };

  let cutsSeen = 0;
  for (let i = 0; i < moves.length; i++) {
    const move = moves[i]!;
    if (move.kind === 'cut') {
      if (cutsSeen >= maxCuts) break;
      cutsSeen++;
    }
    const tool =
      (move.toolNumber !== undefined ? toolMap.get(move.toolNumber) : undefined) ?? fallbackTool;
    if (move.type === 'line') {
      testPair(move.start, move.end, tool, move.sourceRef, i);
    } else if (move.type === 'arc') {
      const pts = sampleArcPointsSimple(move);
      for (let k = 0; k < pts.length - 1; k++) {
        testPair(pts[k]!, pts[k + 1]!, tool, move.sourceRef, i);
      }
    }
  }

  return {
    collisions,
    collisionMesh: buildCollisionPrismsMesh(hitPrisms),
  };
}

/**
 * Fast, exact analytical swept-cylinder-vs-AABB collision detector checking EVERY tool move
 * (G0 rapid + G1/G2/G3 cut + shank + parametric `tool.holder` sections) against all enabled
 * workholding fixtures (e.g. parametric machine vise jaws & base).
 */
export function detectFixtureCollisions(
  doc: IgmDocument,
  options?: DetectFixtureCollisionsOptions,
): StockSimCollision[] {
  return detectFixtureCollisionsWithMesh(doc, options).collisions;
}

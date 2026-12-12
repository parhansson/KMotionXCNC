import {
  sampleBezier,
  sampleSpline,
  type ArcSegment,
  type IgmDocument,
  type IgmSegment,
  type IgmStock,
  type IgmTool,
} from '@kmxcnc/igm';
import type { MeshGeometryData, RotaryAxisAOptions, Vec3 } from './types';

/**
 * Serializable kinematics specification passed to 4/5-axis stock simulation engines.
 * Matches KMotionX `KinematicsType` identifiers from `@kmxcnc/cnc-core`.
 */
export interface StockSimKinematicsOptions {
  type: string;
  params?: Record<string, number>;
}

/**
 * Rotationally symmetric 1D radial height profile extracted from a 3D tool mesh
 * (`.wrl`, `.obj`, `.stl`, `.3mf`).
 *
 * `samples[i]` stores the height offset `>= 0` above the tool tip at normalized
 * radius `i / (samples.length - 1)` in `[0, 1]`.
 */
export interface RadialToolProfile {
  /** Native maximum radius of the source mesh in mm. */
  radius: number;
  /** Monotonically sampled Z offsets above the tip (`samples[0] === 0`). */
  samples: Float32Array;
}

export interface StockSimOptions {
  /** Override stock geometry (defaults to `doc.stock` or `doc.bounds` padded by 5mm). */
  stock?: IgmStock;
  /** Tool table used to resolve `segment.toolNumber`. */
  tools?: IgmTool[];
  /** Fallback tool when no matching tool is found (defaults to 6mm flat endmill). */
  defaultTool?: IgmTool;
  /** Optional radial cutting profiles extracted from 3D tool meshes, keyed by tool number. */
  toolProfiles?: Record<number, RadialToolProfile>;
  /** Fallback radial cutting profile when `defaultTool` has a loaded 3D mesh. */
  defaultToolProfile?: RadialToolProfile;
  /** Number of grid cells along the primary axis (engine-specific defaults/clamps). */
  resolution?: number;
  /** Fraction of cut segments to simulate in [0, 1] (default: 1). */
  progress?: number;
  /** Maximum chord error in mm when tessellating arcs/rotary moves (default: 0.05). */
  arcToleranceMm?: number;
  /** Optional 4th-axis cylindrical rotary A projection parameters (used by cylindrical & voxel engines). */
  rotaryAxisA?: RotaryAxisAOptions;
  /** Optional 4/5-axis machine kinematics model (used by the 3D voxel SDF engine). */
  kinematics?: StockSimKinematicsOptions;
}

interface StockBox {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
}

const DEFAULT_TOOL: IgmTool = {
  number: 1,
  type: 'flat',
  diameter: 6,
  length: 40,
};

const DEFAULT_RESOLUTION = 256;
const MAX_RESOLUTION = 768;
const DEFAULT_ARC_TOLERANCE_MM = 0.05;
const MAX_ARC_STEPS = 4096;
const STOCK_PADDING_MM = 5;
const TWO_PI = Math.PI * 2;

function resolveStockBox(doc: IgmDocument, stockOpt?: IgmStock): StockBox {
  const stock = stockOpt ?? doc.stock;

  if (stock?.type === 'box') {
    const minX = Math.min(stock.min.x, stock.max.x);
    const maxX = Math.max(stock.min.x, stock.max.x);
    const minY = Math.min(stock.min.y, stock.max.y);
    const maxY = Math.max(stock.min.y, stock.max.y);
    const minZ = Math.min(stock.min.z, stock.max.z);
    const maxZ = Math.max(stock.min.z, stock.max.z);
    return {
      minX,
      maxX: Math.max(maxX, minX + 1),
      minY,
      maxY: Math.max(maxY, minY + 1),
      minZ,
      maxZ: Math.max(maxZ, minZ + 1),
    };
  }

  if (stock?.type === 'cylinder') {
    const r = Math.max(stock.radius, 0.5);
    const halfH = Math.max(stock.height / 2, 0.5);
    const { x, y, z } = stock.center;
    if (stock.axis === 'X') {
      return {
        minX: x - halfH,
        maxX: x + halfH,
        minY: y - r,
        maxY: y + r,
        minZ: z - r,
        maxZ: z + r,
      };
    }
    if (stock.axis === 'Y') {
      return {
        minX: x - r,
        maxX: x + r,
        minY: y - halfH,
        maxY: y + halfH,
        minZ: z - r,
        maxZ: z + r,
      };
    }
    return {
      minX: x - r,
      maxX: x + r,
      minY: y - r,
      maxY: y + r,
      minZ: z - halfH,
      maxZ: z + halfH,
    };
  }

  // Fallback to doc.bounds padded by 5mm
  if (!doc.bounds.empty) {
    const minX = doc.bounds.min.x - STOCK_PADDING_MM;
    const maxX = doc.bounds.max.x + STOCK_PADDING_MM;
    const minY = doc.bounds.min.y - STOCK_PADDING_MM;
    const maxY = doc.bounds.max.y + STOCK_PADDING_MM;
    const minZ = doc.bounds.min.z - STOCK_PADDING_MM;
    const maxZ = Math.max(doc.bounds.max.z, minZ + 1);
    return {
      minX,
      maxX: Math.max(maxX, minX + 1),
      minY,
      maxY: Math.max(maxY, minY + 1),
      minZ,
      maxZ,
    };
  }

  // Empty document fallback
  return {
    minX: -50,
    maxX: 50,
    minY: -50,
    maxY: 50,
    minZ: -20,
    maxZ: 0,
  };
}

/**
 * Extracts a rotationally symmetric 1D radial height profile from a 3D tool mesh
 * (`.wrl`, `.obj`, `.stl`, `.3mf`) by computing the lower Z envelope as a function
 * of radial distance from the tool's Z centerline.
 *
 * Samples both vertices and triangle edges so coarse meshes (e.g. V-bits or tapered
 * mills) produce a smooth, gap-free cutting profile.
 */
export function extractRadialToolProfile(
  mesh: MeshGeometryData,
  numBins = 96,
): RadialToolProfile | null {
  const pos = mesh.positions;
  if (pos.length < 9) return null;

  const bins = Math.max(8, Math.min(256, Math.round(numBins)));
  let minZ = Infinity;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  for (let i = 0; i < pos.length; i += 3) {
    const x = pos[i]!;
    const y = pos[i + 1]!;
    const z = pos[i + 2]!;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
  }

  if (!Number.isFinite(minZ)) return null;

  // Center XY around the mesh's radial midpoint in case the model isn't centered at (0,0)
  const centerX = (minX + maxX) * 0.5;
  const centerY = (minY + maxY) * 0.5;

  let maxR = 0;
  for (let i = 0; i < pos.length; i += 3) {
    const r = Math.hypot(pos[i]! - centerX, pos[i + 1]! - centerY);
    if (r > maxR) maxR = r;
  }
  if (maxR <= 1e-6) return null;

  const samples = new Float32Array(bins);
  samples.fill(Infinity);

  const recordPoint = (x: number, y: number, z: number) => {
    const r = Math.hypot(x - centerX, y - centerY);
    const bin = Math.min(bins - 1, Math.max(0, Math.round((r / maxR) * (bins - 1))));
    const zRel = Math.max(0, z - minZ);
    if (zRel < samples[bin]!) {
      samples[bin] = zRel;
    }
  };

  const sampleEdge = (
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number,
  ) => {
    const rA = Math.hypot(ax - centerX, ay - centerY);
    const rB = Math.hypot(bx - centerX, by - centerY);
    const spanBins = Math.abs(rB - rA) / maxR * (bins - 1);
    const steps = Math.max(1, Math.min(bins, Math.ceil(spanBins * 2)));
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      recordPoint(ax + (bx - ax) * t, ay + (by - ay) * t, az + (bz - az) * t);
    }
  };

  for (let i = 0; i + 8 < pos.length; i += 9) {
    const ax = pos[i]!;
    const ay = pos[i + 1]!;
    const az = pos[i + 2]!;
    const bx = pos[i + 3]!;
    const by = pos[i + 4]!;
    const bz = pos[i + 5]!;
    const cx = pos[i + 6]!;
    const cy = pos[i + 7]!;
    const cz = pos[i + 8]!;

    sampleEdge(ax, ay, az, bx, by, bz);
    sampleEdge(bx, by, bz, cx, cy, cz);
    sampleEdge(cx, cy, cz, ax, ay, az);
  }

  // Fill any empty bins by linear interpolation from nearest populated neighbors
  let firstPopulated = -1;
  for (let i = 0; i < bins; i++) {
    if (Number.isFinite(samples[i]!)) {
      firstPopulated = i;
      break;
    }
  }
  if (firstPopulated < 0) return null;

  for (let i = 0; i < firstPopulated; i++) {
    samples[i] = samples[firstPopulated]!;
  }

  let prev = firstPopulated;
  for (let i = firstPopulated + 1; i < bins; i++) {
    if (Number.isFinite(samples[i]!)) {
      if (i - prev > 1) {
        const z0 = samples[prev]!;
        const z1 = samples[i]!;
        for (let k = prev + 1; k < i; k++) {
          const t = (k - prev) / (i - prev);
          samples[k] = z0 + (z1 - z0) * t;
        }
      }
      prev = i;
    }
  }
  for (let i = prev + 1; i < bins; i++) {
    samples[i] = samples[prev]!;
  }

  // Ensure the lowest point is anchored at z = 0
  let profileMin = Infinity;
  for (let i = 0; i < bins; i++) {
    if (samples[i]! < profileMin) profileMin = samples[i]!;
  }
  if (profileMin > 0 && Number.isFinite(profileMin)) {
    for (let i = 0; i < bins; i++) {
      samples[i] = Math.max(0, samples[i]! - profileMin);
    }
  }

  return { radius: maxR, samples };
}

/**
 * Evaluates a `RadialToolProfile` at radial distance `dist` (`0 <= dist <= effectiveRadius`),
 * linearly interpolating between adjacent profile bins.
 */
export function evaluateRadialProfileZ(
  profile: RadialToolProfile,
  dist: number,
  effectiveRadius: number,
): number {
  const n = profile.samples.length;
  if (n === 0 || effectiveRadius <= 0) return 0;
  const u = Math.min(1, Math.max(0, dist / effectiveRadius)) * (n - 1);
  const idx0 = Math.floor(u);
  const idx1 = Math.min(n - 1, idx0 + 1);
  const frac = u - idx0;
  const z0 = profile.samples[idx0]!;
  const z1 = profile.samples[idx1]!;
  // Scale vertical profile proportionally if the tool diameter overrides the mesh radius
  const zScale = profile.radius > 1e-6 ? effectiveRadius / profile.radius : 1;
  return (z0 + (z1 - z0) * frac) * zScale;
}

/**
 * Returns the vertical Z offset above the tool tip at radial distance `dist`
 * from the tool centerline (0 <= dist <= radius).
 */
export function evaluateToolProfileZ(
  tool: IgmTool,
  dist: number,
  radialProfile?: RadialToolProfile | null,
): number {
  const radius =
    tool.diameter > 0
      ? Math.max(tool.diameter / 2, 0.1)
      : Math.max(radialProfile?.radius ?? 3, 0.1);

  if (radialProfile && radialProfile.samples.length > 0) {
    return evaluateRadialProfileZ(radialProfile, dist, radius);
  }

  const clamped = Math.min(Math.max(dist, 0), radius);

  switch (tool.type) {
    case 'ball':
      return radius - Math.sqrt(Math.max(0, radius * radius - clamped * clamped));

    case 'bullnose': {
      const cr = Math.min(Math.max(tool.cornerRadius ?? radius * 0.25, 0), radius);
      const flatR = Math.max(0, radius - cr);
      if (clamped <= flatR) return 0;
      const d = clamped - flatR;
      return cr - Math.sqrt(Math.max(0, cr * cr - d * d));
    }

    case 'vbit':
    case 'drill': {
      const defaultAngle = tool.type === 'drill' ? 118 : 90;
      const angleDeg = Math.max(5, Math.min(175, tool.tipAngleDeg ?? defaultAngle));
      const halfRad = (angleDeg * Math.PI) / 360;
      return clamped / Math.tan(halfRad);
    }

    case 'flat':
    case 'laser':
    case 'custom':
    default:
      return 0;
  }
}

function tessellateArcPoints(arc: ArcSegment, toleranceMm: number): Vec3[] {
  const { start, end, center, clockwise, plane } = arc;

  let s1: number;
  let s2: number;
  let e1: number;
  let e2: number;
  let c1: number;
  let c2: number;

  switch (plane) {
    case 'XY':
      s1 = start.x;
      s2 = start.y;
      e1 = end.x;
      e2 = end.y;
      c1 = center.x;
      c2 = center.y;
      break;
    case 'ZX':
      s1 = start.z;
      s2 = start.x;
      e1 = end.z;
      e2 = end.x;
      c1 = center.z ?? start.z;
      c2 = center.x;
      break;
    case 'YZ':
      s1 = start.y;
      s2 = start.z;
      e1 = end.y;
      e2 = end.z;
      c1 = center.y;
      c2 = center.z ?? start.z;
      break;
  }

  const r0 = Math.hypot(s1 - c1, s2 - c2);
  const r1 = Math.hypot(e1 - c1, e2 - c2);
  if (r0 < 1e-9 && r1 < 1e-9) {
    return [
      { x: start.x, y: start.y, z: start.z },
      { x: end.x, y: end.y, z: end.z },
    ];
  }

  const a0 = Math.atan2(s2 - c2, s1 - c1);
  const a1 = Math.atan2(e2 - c2, e1 - c1);

  let delta = a1 - a0;
  if (clockwise) {
    if (delta >= -1e-9) delta -= TWO_PI;
  } else {
    if (delta <= 1e-9) delta += TWO_PI;
  }

  const maxRadius = Math.max(r0, r1);
  const tol = Math.max(toleranceMm, 1e-3);
  let maxStepAngle = Math.PI / 6;
  if (maxRadius > tol) {
    const ratio = Math.max(-1, Math.min(1, 1 - tol / maxRadius));
    const computed = 2 * Math.acos(ratio);
    if (Number.isFinite(computed) && computed > 1e-6) {
      maxStepAngle = Math.min(maxStepAngle, computed);
    }
  }
  const steps = Math.max(2, Math.min(MAX_ARC_STEPS, Math.ceil(Math.abs(delta) / maxStepAngle)));

  const points: Vec3[] = [{ x: start.x, y: start.y, z: start.z }];
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    const angle = a0 + delta * t;
    const r = r0 + (r1 - r0) * t;
    const p1 = c1 + r * Math.cos(angle);
    const p2 = c2 + r * Math.sin(angle);

    if (plane === 'XY') {
      points.push({ x: p1, y: p2, z: start.z + (end.z - start.z) * t });
    } else if (plane === 'ZX') {
      points.push({ x: p2, y: start.y + (end.y - start.y) * t, z: p1 });
    } else {
      points.push({ x: start.x + (end.x - start.x) * t, y: p1, z: p2 });
    }
  }
  points.push({ x: end.x, y: end.y, z: end.z });
  return points;
}

function truncatePolyline(points: Vec3[], fraction: number): Vec3[] {
  if (points.length < 2 || fraction >= 1) return points;
  if (fraction <= 0) return [points[0]!];

  let totalLen = 0;
  const segLens: number[] = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!;
    const b = points[i]!;
    const len = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
    segLens.push(len);
    totalLen += len;
  }

  if (totalLen <= 1e-9) return [points[0]!];

  const target = totalLen * fraction;
  let accum = 0;
  const out: Vec3[] = [points[0]!];
  for (let i = 0; i < segLens.length; i++) {
    const len = segLens[i]!;
    const a = points[i]!;
    const b = points[i + 1]!;
    if (accum + len >= target) {
      const localT = len > 1e-9 ? (target - accum) / len : 0;
      out.push({
        x: a.x + (b.x - a.x) * localT,
        y: a.y + (b.y - a.y) * localT,
        z: a.z + (b.z - a.z) * localT,
      });
      break;
    }
    out.push(b);
    accum += len;
  }
  return out;
}

interface HeightmapGrid {
  box: StockBox;
  nx: number;
  ny: number;
  dx: number;
  dy: number;
  invDx: number;
  invDy: number;
  heights: Float32Array;
}

/**
 * Analytical line-segment sweep across the heightmap.
 * Visits each potentially affected grid cell once (no discrete circle-stamping scallops).
 */
function carveLineSegment(
  grid: HeightmapGrid,
  p0: Vec3,
  p1: Vec3,
  tool: IgmTool,
  radius: number,
  radialProfile: RadialToolProfile | null,
): void {
  const { box, nx, ny, dx, dy, invDx, invDy, heights } = grid;
  if (p0.z >= box.maxZ && p1.z >= box.maxZ) return;

  const minX = Math.min(p0.x, p1.x) - radius;
  const maxX = Math.max(p0.x, p1.x) + radius;
  const minY = Math.min(p0.y, p1.y) - radius;
  const maxY = Math.max(p0.y, p1.y) + radius;

  const ixMin = Math.max(0, Math.floor((minX - box.minX) * invDx));
  const ixMax = Math.min(nx - 1, Math.ceil((maxX - box.minX) * invDx));
  const iyMin = Math.max(0, Math.floor((minY - box.minY) * invDy));
  const iyMax = Math.min(ny - 1, Math.ceil((maxY - box.minY) * invDy));
  if (ixMin > ixMax || iyMin > iyMax) return;

  const vx = p1.x - p0.x;
  const vy = p1.y - p0.y;
  const vz = p1.z - p0.z;
  const lenSq = vx * vx + vy * vy;
  const radiusSq = radius * radius;
  const isFlat =
    !radialProfile && (tool.type === 'flat' || tool.type === 'laser' || tool.type === 'custom');

  // Vertical plunge (no XY motion): use lowest Z directly
  if (lenSq < 1e-12) {
    const cz = Math.min(p0.z, p1.z);
    if (cz >= box.maxZ) return;
    for (let iy = iyMin; iy <= iyMax; iy++) {
      const ddy = box.minY + iy * dy - p0.y;
      const ddySq = ddy * ddy;
      const rowOffset = iy * nx;
      for (let ix = ixMin; ix <= ixMax; ix++) {
        const ddx = box.minX + ix * dx - p0.x;
        const dSq = ddx * ddx + ddySq;
        if (dSq > radiusSq) continue;
        const offsetZ = isFlat ? 0 : evaluateToolProfileZ(tool, Math.sqrt(dSq), radialProfile);
        const cutZ = Math.max(box.minZ, cz + offsetZ);
        const idx = rowOffset + ix;
        if (cutZ < heights[idx]!) heights[idx] = cutZ;
      }
    }
    return;
  }

  const invLenSq = 1 / lenSq;

  for (let iy = iyMin; iy <= iyMax; iy++) {
    const gy = box.minY + iy * dy;
    const py = gy - p0.y;
    const rowOffset = iy * nx;

    for (let ix = ixMin; ix <= ixMax; ix++) {
      const gx = box.minX + ix * dx;
      const px = gx - p0.x;

      let t = (px * vx + py * vy) * invLenSq;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;

      const ddx = px - t * vx;
      const ddy = py - t * vy;
      const dSq = ddx * ddx + ddy * ddy;
      if (dSq > radiusSq) continue;

      const cz = p0.z + t * vz;
      if (cz >= box.maxZ) continue;

      const offsetZ = isFlat ? 0 : evaluateToolProfileZ(tool, Math.sqrt(dSq), radialProfile);
      const cutZ = Math.max(box.minZ, cz + offsetZ);
      const idx = rowOffset + ix;
      if (cutZ < heights[idx]!) {
        heights[idx] = cutZ;
      }
    }
  }
}

/**
 * Analytical G17 (XY plane) circular/helical arc sweep across the heightmap.
 * Computes exact shortest distance from each grid cell to the circular arc
 * (no polygonal faceting on G2/G3 circles or helices).
 */
function carveArcSegmentG17(
  grid: HeightmapGrid,
  arc: ArcSegment,
  fraction: number,
  tool: IgmTool,
  toolRadius: number,
  radialProfile: RadialToolProfile | null,
): void {
  const { box, nx, ny, dx, dy, invDx, invDy, heights } = grid;
  const cx = arc.center.x;
  const cy = arc.center.y;
  const r0 = Math.hypot(arc.start.x - cx, arc.start.y - cy);
  const r1 = Math.hypot(arc.end.x - cx, arc.end.y - cy);

  // Degenerate or spiral arc with varying radius: fall back to fine tessellation
  if (r0 < 1e-6 || Math.abs(r1 - r0) > 0.02) {
    let poly = tessellateArcPoints(arc, 0.03);
    if (fraction < 1) poly = truncatePolyline(poly, fraction);
    for (let i = 1; i < poly.length; i++) {
      carveLineSegment(grid, poly[i - 1]!, poly[i]!, tool, toolRadius, radialProfile);
    }
    return;
  }

  const a0 = Math.atan2(arc.start.y - cy, arc.start.x - cx);
  const a1 = Math.atan2(arc.end.y - cy, arc.end.x - cx);
  let fullDelta = a1 - a0;
  if (arc.clockwise) {
    if (fullDelta >= -1e-9) fullDelta -= TWO_PI;
  } else {
    if (fullDelta <= 1e-9) fullDelta += TWO_PI;
  }

  const delta = fullDelta * fraction;
  const absDelta = Math.abs(delta);
  const endAngle = a0 + delta;
  const z0 = arc.start.z;
  const z1 = arc.start.z + (arc.end.z - arc.start.z) * fraction;
  if (z0 >= box.maxZ && z1 >= box.maxZ) return;

  const endX = cx + r0 * Math.cos(endAngle);
  const endY = cy + r0 * Math.sin(endAngle);

  const outerR = r0 + toolRadius;
  const innerR = Math.max(0, r0 - toolRadius);
  const outerRSq = outerR * outerR;
  const innerRSq = innerR * innerR;
  const toolRadiusSq = toolRadius * toolRadius;
  const isFlat =
    !radialProfile && (tool.type === 'flat' || tool.type === 'laser' || tool.type === 'custom');

  const ixMin = Math.max(0, Math.floor((cx - outerR - box.minX) * invDx));
  const ixMax = Math.min(nx - 1, Math.ceil((cx + outerR - box.minX) * invDx));
  const iyMin = Math.max(0, Math.floor((cy - outerR - box.minY) * invDy));
  const iyMax = Math.min(ny - 1, Math.ceil((cy + outerR - box.minY) * invDy));
  if (ixMin > ixMax || iyMin > iyMax) return;

  const sx = arc.start.x;
  const sy = arc.start.y;
  const isFullCircle = absDelta >= TWO_PI - 1e-5;
  const invAbsDelta = absDelta > 1e-9 ? 1 / absDelta : 0;

  for (let iy = iyMin; iy <= iyMax; iy++) {
    const gy = box.minY + iy * dy;
    const ry = gy - cy;
    const rySq = ry * ry;
    const rowOffset = iy * nx;

    for (let ix = ixMin; ix <= ixMax; ix++) {
      const gx = box.minX + ix * dx;
      const rx = gx - cx;
      const distCenterSq = rx * rx + rySq;
      if (distCenterSq > outerRSq) continue;
      if (innerR > 0 && distCenterSq < innerRSq) continue;

      const distCenter = Math.sqrt(distCenterSq);
      let bestDist = Infinity;
      let bestZ = Infinity;

      if (distCenter > 1e-9) {
        const theta = Math.atan2(ry, rx);
        let swept = arc.clockwise ? a0 - theta : theta - a0;
        // Wrap swept into [0, 2π)
        swept = ((swept % TWO_PI) + TWO_PI) % TWO_PI;

        if (isFullCircle || swept <= absDelta) {
          const radialDist = Math.abs(distCenter - r0);
          if (radialDist <= toolRadius) {
            const t = Math.min(1, swept * invAbsDelta);
            const cz = z0 + (z1 - z0) * t;
            bestDist = radialDist;
            bestZ = cz;
          }
        }
      } else if (r0 <= toolRadius) {
        // Grid point sits right on arc center and tool radius reaches arc
        bestDist = r0;
        bestZ = Math.min(z0, z1);
      }

      // Also check start & end caps for partial arcs (and helical Z endpoints)
      if (!isFullCircle || z0 !== z1) {
        const dStartSq = (gx - sx) * (gx - sx) + (gy - sy) * (gy - sy);
        if (dStartSq <= toolRadiusSq) {
          const dStart = Math.sqrt(dStartSq);
          const oz = isFlat ? 0 : evaluateToolProfileZ(tool, dStart, radialProfile);
          const candZ = z0 + oz;
          const bestCutZ =
            bestDist <= toolRadius
              ? bestZ + (isFlat ? 0 : evaluateToolProfileZ(tool, bestDist, radialProfile))
              : Infinity;
          if (candZ < bestCutZ) {
            bestDist = dStart;
            bestZ = z0;
          }
        }
        const dEndSq = (gx - endX) * (gx - endX) + (gy - endY) * (gy - endY);
        if (dEndSq <= toolRadiusSq) {
          const dEnd = Math.sqrt(dEndSq);
          const oz = isFlat ? 0 : evaluateToolProfileZ(tool, dEnd, radialProfile);
          const candZ = z1 + oz;
          const bestCutZ =
            bestDist <= toolRadius
              ? bestZ + (isFlat ? 0 : evaluateToolProfileZ(tool, bestDist, radialProfile))
              : Infinity;
          if (candZ < bestCutZ) {
            bestDist = dEnd;
            bestZ = z1;
          }
        }
      }

      if (bestDist <= toolRadius && bestZ < box.maxZ) {
        const offsetZ = isFlat ? 0 : evaluateToolProfileZ(tool, bestDist, radialProfile);
        const cutZ = Math.max(box.minZ, bestZ + offsetZ);
        const idx = rowOffset + ix;
        if (cutZ < heights[idx]!) {
          heights[idx] = cutZ;
        }
      }
    }
  }
}

function writeTriangle(
  positions: Float32Array,
  normals: Float32Array,
  offset: number,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  cx: number,
  cy: number,
  cz: number,
  nx?: number,
  ny?: number,
  nz?: number,
): number {
  let fnx: number;
  let fny: number;
  let fnz: number;

  if (nx !== undefined && ny !== undefined && nz !== undefined) {
    fnx = nx;
    fny = ny;
    fnz = nz;
  } else {
    const abx = bx - ax;
    const aby = by - ay;
    const abz = bz - az;
    const acx = cx - ax;
    const acy = cy - ay;
    const acz = cz - az;
    fnx = aby * acz - abz * acy;
    fny = abz * acx - abx * acz;
    fnz = abx * acy - aby * acx;
    const len = Math.hypot(fnx, fny, fnz);
    if (len > 1e-12) {
      fnx /= len;
      fny /= len;
      fnz /= len;
    } else {
      fnx = 0;
      fny = 0;
      fnz = 1;
    }
  }

  positions[offset] = ax;
  positions[offset + 1] = ay;
  positions[offset + 2] = az;
  positions[offset + 3] = bx;
  positions[offset + 4] = by;
  positions[offset + 5] = bz;
  positions[offset + 6] = cx;
  positions[offset + 7] = cy;
  positions[offset + 8] = cz;

  normals[offset] = fnx;
  normals[offset + 1] = fny;
  normals[offset + 2] = fnz;
  normals[offset + 3] = fnx;
  normals[offset + 4] = fny;
  normals[offset + 5] = fnz;
  normals[offset + 6] = fnx;
  normals[offset + 7] = fny;
  normals[offset + 8] = fnz;

  return offset + 9;
}

/**
 * Fast, pure TypeScript 2.5D heightmap / dexel material-removal engine.
 *
 * Initializes a top-surface heightmap at `stock.max.z`, sweeps the active tool's
 * 3D tip profile (parametric or extracted from a 3D tool mesh) analytically along
 * every `cut` line and G17 G2/G3 arc up to `progress`, and emits a solid triangulated
 * billet mesh (top surface + outer skirt walls + bottom cap) with crisp face normals.
 */
export function simulateStockRemoval(
  doc: IgmDocument,
  options?: StockSimOptions,
): MeshGeometryData {
  const effectiveStock = options?.stock ?? doc.stock;
  const box = resolveStockBox(doc, effectiveStock);
  const sizeX = box.maxX - box.minX;
  const sizeY = box.maxY - box.minY;

  const resolution = Math.max(
    4,
    Math.min(MAX_RESOLUTION, Math.round(options?.resolution ?? DEFAULT_RESOLUTION)),
  );
  const longest = Math.max(sizeX, sizeY);
  const cellsX =
    sizeX >= sizeY ? resolution : Math.max(2, Math.round((resolution * sizeX) / longest));
  const cellsY =
    sizeY > sizeX ? resolution : Math.max(2, Math.round((resolution * sizeY) / longest));

  const nx = cellsX + 1;
  const ny = cellsY + 1;
  const dx = sizeX / cellsX;
  const dy = sizeY / cellsY;
  const invDx = 1 / dx;
  const invDy = 1 / dy;

  const heights = new Float32Array(nx * ny);
  heights.fill(box.maxZ);

  const grid: HeightmapGrid = { box, nx, ny, dx, dy, invDx, invDy, heights };

  // Build tool lookup table
  const toolMap = new Map<number, IgmTool>();
  if (doc.tools) {
    for (const t of doc.tools) toolMap.set(t.number, t);
  }
  if (options?.tools) {
    for (const t of options.tools) toolMap.set(t.number, t);
  }
  const fallbackTool: IgmTool =
    options?.defaultTool ?? options?.tools?.[0] ?? doc.tools?.[0] ?? DEFAULT_TOOL;

  // Collect cut segments from visible layers
  const cutSegments: IgmSegment[] = [];
  for (const layer of doc.layers) {
    if (!layer.visible) continue;
    for (const seg of layer.segments) {
      if (seg.kind === 'cut') {
        cutSegments.push(seg);
      }
    }
  }

  const progress = Math.max(0, Math.min(1, options?.progress ?? 1));
  const arcToleranceMm = options?.arcToleranceMm ?? DEFAULT_ARC_TOLERANCE_MM;

  if (progress > 0 && cutSegments.length > 0) {
    const exactCount = cutSegments.length * progress;
    const fullCount = Math.floor(exactCount);
    const partial = exactCount - fullCount;
    const segLimit = partial > 1e-6 ? Math.min(fullCount + 1, cutSegments.length) : fullCount;

    for (let sIdx = 0; sIdx < segLimit; sIdx++) {
      const seg = cutSegments[sIdx]!;
      const tool =
        seg.toolNumber !== undefined ? toolMap.get(seg.toolNumber) ?? fallbackTool : fallbackTool;
      const radialProfile =
        (seg.toolNumber !== undefined ? options?.toolProfiles?.[seg.toolNumber] : undefined) ??
        options?.toolProfiles?.[tool.number] ??
        options?.defaultToolProfile ??
        null;
      const radius =
        tool.diameter > 0
          ? Math.max(tool.diameter / 2, 0.1)
          : Math.max(radialProfile?.radius ?? 3, 0.1);

      const segFraction = sIdx === fullCount && partial > 1e-6 && partial < 1 ? partial : 1;

      if (seg.type === 'line') {
        const p0: Vec3 = { x: seg.start.x, y: seg.start.y, z: seg.start.z };
        const p1: Vec3 =
          segFraction < 1
            ? {
                x: seg.start.x + (seg.end.x - seg.start.x) * segFraction,
                y: seg.start.y + (seg.end.y - seg.start.y) * segFraction,
                z: seg.start.z + (seg.end.z - seg.start.z) * segFraction,
              }
            : { x: seg.end.x, y: seg.end.y, z: seg.end.z };
        carveLineSegment(grid, p0, p1, tool, radius, radialProfile);
      } else if (seg.type === 'arc' && seg.plane === 'XY') {
        carveArcSegmentG17(grid, seg, segFraction, tool, radius, radialProfile);
      } else if (seg.type === 'point') {
        continue;
      } else {
        let polyline =
          seg.type === 'arc'
            ? tessellateArcPoints(seg, arcToleranceMm)
            : seg.type === 'bezier'
              ? sampleBezier(seg, arcToleranceMm)
              : sampleSpline(seg, arcToleranceMm);
        if (segFraction < 1) {
          polyline = truncatePolyline(polyline, segFraction);
        }
        for (let pIdx = 1; pIdx < polyline.length; pIdx++) {
          carveLineSegment(grid, polyline[pIdx - 1]!, polyline[pIdx]!, tool, radius, radialProfile);
        }
      }
    }
  }

  // If stock is a Z-axis cylinder, clip heights outside the cylinder radius down to minZ
  if (effectiveStock?.type === 'cylinder' && effectiveStock.axis === 'Z') {
    const cx = effectiveStock.center.x;
    const cy = effectiveStock.center.y;
    const rSq = effectiveStock.radius * effectiveStock.radius;
    for (let iy = 0; iy < ny; iy++) {
      const ddy = box.minY + iy * dy - cy;
      const ddySq = ddy * ddy;
      const rowOffset = iy * nx;
      for (let ix = 0; ix < nx; ix++) {
        const ddx = box.minX + ix * dx - cx;
        if (ddx * ddx + ddySq > rSq) {
          heights[rowOffset + ix] = box.minZ;
        }
      }
    }
  }

  // Build triangulated solid billet mesh:
  // Top surface: cellsX * cellsY * 2 triangles
  // 4 outer skirt walls: (cellsX * 2 + cellsY * 2) * 2 triangles
  // Bottom cap: 2 triangles
  const totalTriangles = cellsX * cellsY * 2 + (cellsX * 2 + cellsY * 2) * 2 + 2;
  const positions = new Float32Array(totalTriangles * 9);
  const normals = new Float32Array(totalTriangles * 9);
  let cursor = 0;

  // 1. Top surface
  for (let iy = 0; iy < cellsY; iy++) {
    const y0 = box.minY + iy * dy;
    const y1 = box.minY + (iy + 1) * dy;
    const row0 = iy * nx;
    const row1 = (iy + 1) * nx;

    for (let ix = 0; ix < cellsX; ix++) {
      const x0 = box.minX + ix * dx;
      const x1 = box.minX + (ix + 1) * dx;
      const z00 = heights[row0 + ix]!;
      const z10 = heights[row0 + ix + 1]!;
      const z01 = heights[row1 + ix]!;
      const z11 = heights[row1 + ix + 1]!;

      cursor = writeTriangle(
        positions,
        normals,
        cursor,
        x0,
        y0,
        z00,
        x1,
        y0,
        z10,
        x1,
        y1,
        z11,
      );
      cursor = writeTriangle(
        positions,
        normals,
        cursor,
        x0,
        y0,
        z00,
        x1,
        y1,
        z11,
        x0,
        y1,
        z01,
      );
    }
  }

  // 2. Front skirt wall (y = minY, normal = 0, -1, 0)
  for (let ix = 0; ix < cellsX; ix++) {
    const x0 = box.minX + ix * dx;
    const x1 = box.minX + (ix + 1) * dx;
    const z0 = heights[ix]!;
    const z1 = heights[ix + 1]!;

    cursor = writeTriangle(
      positions,
      normals,
      cursor,
      x0,
      box.minY,
      box.minZ,
      x1,
      box.minY,
      box.minZ,
      x1,
      box.minY,
      z1,
      0,
      -1,
      0,
    );
    cursor = writeTriangle(
      positions,
      normals,
      cursor,
      x0,
      box.minY,
      box.minZ,
      x1,
      box.minY,
      z1,
      x0,
      box.minY,
      z0,
      0,
      -1,
      0,
    );
  }

  // 3. Back skirt wall (y = maxY, normal = 0, 1, 0)
  const backRow = cellsY * nx;
  for (let ix = 0; ix < cellsX; ix++) {
    const x0 = box.minX + ix * dx;
    const x1 = box.minX + (ix + 1) * dx;
    const z0 = heights[backRow + ix]!;
    const z1 = heights[backRow + ix + 1]!;

    cursor = writeTriangle(
      positions,
      normals,
      cursor,
      x1,
      box.maxY,
      box.minZ,
      x0,
      box.maxY,
      box.minZ,
      x0,
      box.maxY,
      z0,
      0,
      1,
      0,
    );
    cursor = writeTriangle(
      positions,
      normals,
      cursor,
      x1,
      box.maxY,
      box.minZ,
      x0,
      box.maxY,
      z0,
      x1,
      box.maxY,
      z1,
      0,
      1,
      0,
    );
  }

  // 4. Left skirt wall (x = minX, normal = -1, 0, 0)
  for (let iy = 0; iy < cellsY; iy++) {
    const y0 = box.minY + iy * dy;
    const y1 = box.minY + (iy + 1) * dy;
    const z0 = heights[iy * nx]!;
    const z1 = heights[(iy + 1) * nx]!;

    cursor = writeTriangle(
      positions,
      normals,
      cursor,
      box.minX,
      y1,
      box.minZ,
      box.minX,
      y0,
      box.minZ,
      box.minX,
      y0,
      z0,
      -1,
      0,
      0,
    );
    cursor = writeTriangle(
      positions,
      normals,
      cursor,
      box.minX,
      y1,
      box.minZ,
      box.minX,
      y0,
      z0,
      box.minX,
      y1,
      z1,
      -1,
      0,
      0,
    );
  }

  // 5. Right skirt wall (x = maxX, normal = 1, 0, 0)
  for (let iy = 0; iy < cellsY; iy++) {
    const y0 = box.minY + iy * dy;
    const y1 = box.minY + (iy + 1) * dy;
    const z0 = heights[iy * nx + cellsX]!;
    const z1 = heights[(iy + 1) * nx + cellsX]!;

    cursor = writeTriangle(
      positions,
      normals,
      cursor,
      box.maxX,
      y0,
      box.minZ,
      box.maxX,
      y1,
      box.minZ,
      box.maxX,
      y1,
      z1,
      1,
      0,
      0,
    );
    cursor = writeTriangle(
      positions,
      normals,
      cursor,
      box.maxX,
      y0,
      box.minZ,
      box.maxX,
      y1,
      z1,
      box.maxX,
      y0,
      z0,
      1,
      0,
      0,
    );
  }

  // 6. Bottom cap (z = minZ, normal = 0, 0, -1)
  cursor = writeTriangle(
    positions,
    normals,
    cursor,
    box.minX,
    box.minY,
    box.minZ,
    box.minX,
    box.maxY,
    box.minZ,
    box.maxX,
    box.maxY,
    box.minZ,
    0,
    0,
    -1,
  );
  writeTriangle(
    positions,
    normals,
    cursor,
    box.minX,
    box.minY,
    box.minZ,
    box.maxX,
    box.maxY,
    box.minZ,
    box.maxX,
    box.minY,
    box.minZ,
    0,
    0,
    -1,
  );

  return { positions, normals };
}

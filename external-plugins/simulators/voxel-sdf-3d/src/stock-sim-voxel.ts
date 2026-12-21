import type {
  ArcSegment,
  IgmDocument,
  IgmSegment,
  IgmStock,
  IgmTool,
  KmxExternalPluginSdk,
  Vec8,
} from '@kmxcnc/plugin-sdk';
import type {
  MeshGeometryData,
  RadialToolProfile,
  RotaryAxisAOptions,
  StockSimKinematicsOptions,
  StockSimOptions,
  Vec3,
} from '@kmxcnc/viewer-3d';

export interface VoxelSimDeps {
  sampleBezier?: KmxExternalPluginSdk['igm']['sampleBezier'];
  sampleSpline?: KmxExternalPluginSdk['igm']['sampleSpline'];
  evaluateAxialProfileRadius?: NonNullable<KmxExternalPluginSdk['viewer3d']>['evaluateAxialProfileRadius'];
}

function fallbackEvaluateAxialProfileRadius(
  profile: RadialToolProfile,
  zAboveTip: number,
  effectiveRadius?: number,
): number {
  const arr = profile.axialRadiusSamples;
  const h = profile.height ?? 0;
  const targetR = effectiveRadius ?? profile.radius;
  if (!arr || arr.length === 0 || h <= 1e-6) return targetR;
  const scale = profile.radius > 1e-6 ? targetR / profile.radius : 1;
  const u = Math.min(Math.max(zAboveTip / h, 0), 1);
  const pos = u * (arr.length - 1);
  const i0 = Math.floor(pos);
  const i1 = Math.min(arr.length - 1, i0 + 1);
  const t = pos - i0;
  return (arr[i0]! * (1 - t) + arr[i1]! * t) * scale;
}

let activeEvalAxialRadius: (
  profile: RadialToolProfile,
  zAboveTip: number,
  effectiveRadius?: number,
) => number = fallbackEvaluateAxialProfileRadius;

function evaluateAxialProfileRadius(
  profile: RadialToolProfile,
  zAboveTip: number,
  effectiveRadius?: number,
): number {
  return activeEvalAxialRadius(profile, zAboveTip, effectiveRadius);
}

const DEFAULT_TOOL: IgmTool = {
  number: 1,
  type: 'flat',
  diameter: 6,
  length: 40,
};

const DEFAULT_RESOLUTION = 128;
const MAX_RESOLUTION = 512;
const MIN_RESOLUTION = 16;
const DEFAULT_ARC_TOLERANCE_MM = 0.1;
const MAX_ARC_STEPS = 2048;
const STOCK_PADDING_MM = 5;
const GRID_MARGIN_VOXELS = 2;
const CHUNK_SIZE = 8;
const CHUNK_SHIFT = 3;
const CHUNK_MASK = 7;
const CHUNK_VOL = CHUNK_SIZE * CHUNK_SIZE * CHUNK_SIZE;
const DEG_TO_RAD = Math.PI / 180;
const TWO_PI = Math.PI * 2;

class Float32Builder {
  private buf: Float32Array;
  length = 0;

  constructor(initialCapacity = 16384) {
    this.buf = new Float32Array(initialCapacity);
  }

  private ensure(extra: number): void {
    const needed = this.length + extra;
    if (needed <= this.buf.length) return;
    let nextCap = this.buf.length * 2;
    while (nextCap < needed) nextCap *= 2;
    const next = new Float32Array(nextCap);
    next.set(this.buf.subarray(0, this.length));
    this.buf = next;
  }

  push3(x: number, y: number, z: number): void {
    this.ensure(3);
    const i = this.length;
    this.buf[i] = x;
    this.buf[i + 1] = y;
    this.buf[i + 2] = z;
    this.length = i + 3;
  }

  toFloat32Array(): Float32Array {
    return this.buf.slice(0, this.length);
  }
}

class Uint32Builder {
  private buf: Uint32Array;
  length = 0;

  constructor(initialCapacity = 32768) {
    this.buf = new Uint32Array(initialCapacity);
  }

  private ensure(extra: number): void {
    const needed = this.length + extra;
    if (needed <= this.buf.length) return;
    let nextCap = this.buf.length * 2;
    while (nextCap < needed) nextCap *= 2;
    const next = new Uint32Array(nextCap);
    next.set(this.buf.subarray(0, this.length));
    this.buf = next;
  }

  push6(a: number, b: number, c: number, d: number, e: number, f: number): void {
    this.ensure(6);
    const i = this.length;
    this.buf[i] = a;
    this.buf[i + 1] = b;
    this.buf[i + 2] = c;
    this.buf[i + 3] = d;
    this.buf[i + 4] = e;
    this.buf[i + 5] = f;
    this.length = i + 6;
  }

  toUint32Array(): Uint32Array {
    return this.buf.slice(0, this.length);
  }
}

interface ResolvedStockShape {
  kind: 'box' | 'cylinder';
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
  cx: number;
  cy: number;
  cz: number;
  hx: number;
  hy: number;
  hz: number;
  radius: number;
  halfHeight: number;
  axis: 'X' | 'Y' | 'Z';
}

function resolveStockShape(doc: IgmDocument, options?: StockSimOptions): ResolvedStockShape {
  const stock: IgmStock | undefined = options?.stock ?? doc.stock;

  if (stock?.type === 'cylinder') {
    const r = Math.max(stock.radius, 0.5);
    const halfH = Math.max(stock.height / 2, 0.5);
    const { x, y, z } = stock.center;
    if (stock.axis === 'X') {
      return {
        kind: 'cylinder',
        minX: x - halfH,
        maxX: x + halfH,
        minY: y - r,
        maxY: y + r,
        minZ: z - r,
        maxZ: z + r,
        cx: x,
        cy: y,
        cz: z,
        hx: halfH,
        hy: r,
        hz: r,
        radius: r,
        halfHeight: halfH,
        axis: 'X',
      };
    }
    if (stock.axis === 'Y') {
      return {
        kind: 'cylinder',
        minX: x - r,
        maxX: x + r,
        minY: y - halfH,
        maxY: y + halfH,
        minZ: z - r,
        maxZ: z + r,
        cx: x,
        cy: y,
        cz: z,
        hx: r,
        hy: halfH,
        hz: r,
        radius: r,
        halfHeight: halfH,
        axis: 'Y',
      };
    }
    return {
      kind: 'cylinder',
      minX: x - r,
      maxX: x + r,
      minY: y - r,
      maxY: y + r,
      minZ: z - halfH,
      maxZ: z + halfH,
      cx: x,
      cy: y,
      cz: z,
      hx: r,
      hy: r,
      hz: halfH,
      radius: r,
      halfHeight: halfH,
      axis: 'Z',
    };
  }

  if (stock?.type === 'box') {
    const minX = Math.min(stock.min.x, stock.max.x);
    const maxX = Math.max(Math.max(stock.min.x, stock.max.x), minX + 1);
    const minY = Math.min(stock.min.y, stock.max.y);
    const maxY = Math.max(Math.max(stock.min.y, stock.max.y), minY + 1);
    const minZ = Math.min(stock.min.z, stock.max.z);
    const maxZ = Math.max(Math.max(stock.min.z, stock.max.z), minZ + 1);
    return {
      kind: 'box',
      minX,
      maxX,
      minY,
      maxY,
      minZ,
      maxZ,
      cx: (minX + maxX) * 0.5,
      cy: (minY + maxY) * 0.5,
      cz: (minZ + maxZ) * 0.5,
      hx: (maxX - minX) * 0.5,
      hy: (maxY - minY) * 0.5,
      hz: (maxZ - minZ) * 0.5,
      radius: 0,
      halfHeight: 0,
      axis: 'Z',
    };
  }

  if (options?.rotaryAxisA?.enabled) {
    const r = Math.max(options.rotaryAxisA.radiusMm, 1);
    const minX = !doc.bounds.empty ? doc.bounds.min.x - STOCK_PADDING_MM : -50;
    const maxX = !doc.bounds.empty ? Math.max(doc.bounds.max.x + STOCK_PADDING_MM, minX + 1) : 50;
    const halfH = (maxX - minX) * 0.5;
    const cx = (minX + maxX) * 0.5;
    return {
      kind: 'cylinder',
      minX,
      maxX,
      minY: -r,
      maxY: r,
      minZ: -r,
      maxZ: r,
      cx,
      cy: 0,
      cz: 0,
      hx: halfH,
      hy: r,
      hz: r,
      radius: r,
      halfHeight: halfH,
      axis: 'X',
    };
  }

  if (!doc.bounds.empty) {
    const minX = doc.bounds.min.x - STOCK_PADDING_MM;
    const maxX = Math.max(doc.bounds.max.x + STOCK_PADDING_MM, minX + 1);
    const minY = doc.bounds.min.y - STOCK_PADDING_MM;
    const maxY = Math.max(doc.bounds.max.y + STOCK_PADDING_MM, minY + 1);
    const minZ = doc.bounds.min.z - STOCK_PADDING_MM;
    const maxZ = Math.max(doc.bounds.max.z, minZ + 1);
    return {
      kind: 'box',
      minX,
      maxX,
      minY,
      maxY,
      minZ,
      maxZ,
      cx: (minX + maxX) * 0.5,
      cy: (minY + maxY) * 0.5,
      cz: (minZ + maxZ) * 0.5,
      hx: (maxX - minX) * 0.5,
      hy: (maxY - minY) * 0.5,
      hz: (maxZ - minZ) * 0.5,
      radius: 0,
      halfHeight: 0,
      axis: 'Z',
    };
  }

  return {
    kind: 'box',
    minX: -50,
    maxX: 50,
    minY: -50,
    maxY: 50,
    minZ: -20,
    maxZ: 0,
    cx: 0,
    cy: 0,
    cz: -10,
    hx: 50,
    hy: 50,
    hz: 10,
    radius: 0,
    halfHeight: 0,
    axis: 'Z',
  };
}

/**
 * Exact signed distance to the initial uncarved stock (`< 0` inside solid, `> 0` outside).
 */
function initialStockSdf(shape: ResolvedStockShape, x: number, y: number, z: number): number {
  if (shape.kind === 'cylinder') {
    const dx = x - shape.cx;
    const dy = y - shape.cy;
    const dz = z - shape.cz;
    let dRadial: number;
    let dAxial: number;
    if (shape.axis === 'X') {
      dRadial = Math.sqrt(dy * dy + dz * dz) - shape.radius;
      dAxial = Math.abs(dx) - shape.halfHeight;
    } else if (shape.axis === 'Y') {
      dRadial = Math.sqrt(dx * dx + dz * dz) - shape.radius;
      dAxial = Math.abs(dy) - shape.halfHeight;
    } else {
      dRadial = Math.sqrt(dx * dx + dy * dy) - shape.radius;
      dAxial = Math.abs(dz) - shape.halfHeight;
    }
    const outR = dRadial > 0 ? dRadial : 0;
    const outA = dAxial > 0 ? dAxial : 0;
    const outDist = Math.sqrt(outR * outR + outA * outA);
    const maxDA = dRadial > dAxial ? dRadial : dAxial;
    return outDist + (maxDA < 0 ? maxDA : 0);
  }

  const qx = Math.abs(x - shape.cx) - shape.hx;
  const qy = Math.abs(y - shape.cy) - shape.hy;
  const qz = Math.abs(z - shape.cz) - shape.hz;
  const ox = qx > 0 ? qx : 0;
  const oy = qy > 0 ? qy : 0;
  const oz = qz > 0 ? qz : 0;
  const outDist = Math.sqrt(ox * ox + oy * oy + oz * oz);
  const maxQ = qx > qy ? (qx > qz ? qx : qz) : qy > qz ? qy : qz;
  return outDist + (maxQ < 0 ? maxQ : 0);
}

function rotateX(v: Vec3, deg: number): Vec3 {
  const rad = deg * DEG_TO_RAD;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return { x: v.x, y: v.y * c - v.z * s, z: v.y * s + v.z * c };
}

function rotateY(v: Vec3, deg: number): Vec3 {
  const rad = deg * DEG_TO_RAD;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return { x: v.x * c + v.z * s, y: v.y, z: -v.x * s + v.z * c };
}

function rotateZ(v: Vec3, deg: number): Vec3 {
  const rad = deg * DEG_TO_RAD;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return { x: v.x * c - v.y * s, y: v.x * s + v.y * c, z: v.z };
}

function normalizeVec3(v: Vec3): Vec3 {
  const len = Math.hypot(v.x, v.y, v.z);
  if (len < 1e-9) return { x: 0, y: 0, z: 1 };
  return { x: v.x / len, y: v.y / len, z: v.z / len };
}

const Z_UP: Vec3 = { x: 0, y: 0, z: 1 };

interface ToolPose3D {
  tip: Vec3;
  axis: Vec3;
}

function evaluateToolPose3D(
  pt: Vec8,
  kinematics?: StockSimKinematicsOptions,
  rotaryAxisA?: RotaryAxisAOptions,
): ToolPose3D {
  if (rotaryAxisA?.enabled && (!kinematics || kinematics.type === 'Cartesian')) {
    const theta = (pt.a ?? 0) * DEG_TO_RAD;
    const r = rotaryAxisA.radiusMm + pt.z;
    const cos = Math.cos(theta);
    const sin = Math.sin(theta);
    return {
      tip: {
        x: pt.x,
        y: pt.y * cos - r * sin,
        z: pt.y * sin + r * cos,
      },
      axis: { x: 0, y: -sin, z: cos },
    };
  }

  const a = pt.a ?? 0;
  const b = pt.b ?? 0;
  const c = pt.c ?? 0;
  const tip: Vec3 = { x: pt.x, y: pt.y, z: pt.z };

  switch (kinematics?.type) {
    case '5AxisTableAC':
      return { tip, axis: normalizeVec3(rotateZ(rotateX(Z_UP, -a), -c)) };
    case 'Kinematics5AxisTableAB':
      return { tip, axis: normalizeVec3(rotateY(rotateX(Z_UP, -a), -b)) };
    case '5AxisTableBC':
      return { tip, axis: normalizeVec3(rotateZ(rotateY(Z_UP, -b), -c)) };
    case 'Kinematics5AxisTableAGimbalB':
      return { tip, axis: normalizeVec3(rotateX(rotateY(Z_UP, b), -a)) };
    case '5AxisGimbalAB':
      return { tip, axis: normalizeVec3(rotateX(rotateY(Z_UP, b), a)) };
    case '5AxisGimbalCB':
      return { tip, axis: normalizeVec3(rotateZ(rotateY(Z_UP, b), c)) };
    default: {
      if (Math.abs(a) > 1e-6 || Math.abs(b) > 1e-6 || Math.abs(c) > 1e-6) {
        return { tip, axis: normalizeVec3(rotateZ(rotateY(rotateX(Z_UP, a), b), c)) };
      }
      return { tip, axis: Z_UP };
    }
  }
}

function evaluateToolSdf3D(
  px: number,
  py: number,
  pz: number,
  tipX: number,
  tipY: number,
  tipZ: number,
  ax: number,
  ay: number,
  az: number,
  tool: IgmTool,
  radius: number,
  length: number,
  profile?: RadialToolProfile,
): number {
  const vx = px - tipX;
  const vy = py - tipY;
  const vz = pz - tipZ;
  const h = vx * ax + vy * ay + vz * az;
  const vLenSq = vx * vx + vy * vy + vz * vz;
  const rSq = vLenSq - h * h;
  const r = rSq > 0 ? Math.sqrt(rSq) : 0;

  if (profile?.axialRadiusSamples && profile.axialRadiusSamples.length > 0 && (profile.height ?? 0) > 0) {
    const clampedH = h < 0 ? 0 : h > length ? length : h;
    const rAtH = evaluateAxialProfileRadius(profile, clampedH, radius);
    const dR = r - rAtH;
    const dH = -h > h - length ? -h : h - length;
    const oR = dR > 0 ? dR : 0;
    const oH = dH > 0 ? dH : 0;
    const maxRH = dR > dH ? dR : dH;
    return Math.sqrt(oR * oR + oH * oH) + (maxRH < 0 ? maxRH : 0);
  }

  if (tool.type === 'ball') {
    if (h < radius) {
      const dh = h - radius;
      return Math.sqrt(r * r + dh * dh) - radius;
    }
    const dR = r - radius;
    const dH = h - length;
    const oR = dR > 0 ? dR : 0;
    const oH = dH > 0 ? dH : 0;
    const maxRH = dR > dH ? dR : dH;
    return Math.sqrt(oR * oR + oH * oH) + (maxRH < 0 ? maxRH : 0);
  }

  if (tool.type === 'bullnose') {
    const cr = Math.max(0.01, Math.min(tool.cornerRadius ?? radius * 0.25, radius));
    const ri = radius - cr;
    if (h < cr && r > ri) {
      const dr = r - ri;
      const dh = h - cr;
      return Math.sqrt(dr * dr + dh * dh) - cr;
    }
    const dR = r - radius;
    const dH = -h > h - length ? -h : h - length;
    const oR = dR > 0 ? dR : 0;
    const oH = dH > 0 ? dH : 0;
    const maxRH = dR > dH ? dR : dH;
    return Math.sqrt(oR * oR + oH * oH) + (maxRH < 0 ? maxRH : 0);
  }

  if (tool.type === 'vbit' || tool.type === 'drill') {
    const defaultAngle = tool.type === 'drill' ? 118 : 90;
    const angleDeg = Math.max(5, Math.min(175, tool.tipAngleDeg ?? defaultAngle));
    const halfRad = angleDeg * 0.5 * DEG_TO_RAD;
    const tanHalf = Math.tan(halfRad);
    const coneH = radius / Math.max(tanHalf, 1e-4);

    if (h <= 0) {
      return Math.sqrt(r * r + h * h);
    }
    if (h < coneH) {
      const sinA = Math.sin(halfRad);
      const cosA = Math.cos(halfRad);
      const coneDist = r * cosA - h * sinA;
      const cylDist = r - radius;
      return coneDist > cylDist ? coneDist : cylDist;
    }
    const dR = r - radius;
    const dH = h - length;
    const oR = dR > 0 ? dR : 0;
    const oH = dH > 0 ? dH : 0;
    const maxRH = dR > dH ? dR : dH;
    return Math.sqrt(oR * oR + oH * oH) + (maxRH < 0 ? maxRH : 0);
  }

  // Flat endmill (capped cylinder along +axis from h = 0 to h = length)
  const dR = r - radius;
  const dH = -h > h - length ? -h : h - length;
  const oR = dR > 0 ? dR : 0;
  const oH = dH > 0 ? dH : 0;
  const maxRH = dR > dH ? dR : dH;
  return Math.sqrt(oR * oR + oH * oH) + (maxRH < 0 ? maxRH : 0);
}

/**
 * High-performance Sparse 8×8×8 chunked 3D Signed Distance Field backed by a flat
 * chunk pointer table (zero Map hashing / GC overhead).
 */
class SparseSdfGrid {
  readonly shape: ResolvedStockShape;
  readonly originX: number;
  readonly originY: number;
  readonly originZ: number;
  readonly voxelSize: number;
  readonly invVoxelSize: number;
  readonly nx: number;
  readonly ny: number;
  readonly nz: number;
  readonly chunksX: number;
  readonly chunksY: number;
  readonly chunksZ: number;
  readonly chunkStrideY: number;
  readonly chunkStrideZ: number;
  readonly chunkTable: (Float32Array | null)[];

  constructor(shape: ResolvedStockShape, resolution: number) {
    this.shape = shape;
    const sizeX = shape.maxX - shape.minX;
    const sizeY = shape.maxY - shape.minY;
    const sizeZ = shape.maxZ - shape.minZ;
    const longest = Math.max(sizeX, sizeY, sizeZ, 1);

    this.voxelSize = longest / resolution;
    this.invVoxelSize = 1 / this.voxelSize;

    const margin = GRID_MARGIN_VOXELS * this.voxelSize;
    this.originX = shape.minX - margin;
    this.originY = shape.minY - margin;
    this.originZ = shape.minZ - margin;

    this.nx = Math.max(6, Math.ceil((sizeX + 2 * margin) * this.invVoxelSize) + 1);
    this.ny = Math.max(6, Math.ceil((sizeY + 2 * margin) * this.invVoxelSize) + 1);
    this.nz = Math.max(6, Math.ceil((sizeZ + 2 * margin) * this.invVoxelSize) + 1);

    this.chunksX = Math.ceil(this.nx / CHUNK_SIZE);
    this.chunksY = Math.ceil(this.ny / CHUNK_SIZE);
    this.chunksZ = Math.ceil(this.nz / CHUNK_SIZE);
    this.chunkStrideY = this.chunksX;
    this.chunkStrideZ = this.chunksX * this.chunksY;
    this.chunkTable = new Array<Float32Array | null>(
      this.chunksX * this.chunksY * this.chunksZ,
    ).fill(null);
  }

  getSdf(ix: number, iy: number, iz: number): number {
    const cx = ix >> CHUNK_SHIFT;
    const cy = iy >> CHUNK_SHIFT;
    const cz = iz >> CHUNK_SHIFT;
    const chunk = this.chunkTable[cz * this.chunkStrideZ + cy * this.chunkStrideY + cx];
    if (chunk !== null && chunk !== undefined) {
      return chunk[((iz & CHUNK_MASK) << 6) | ((iy & CHUNK_MASK) << 3) | (ix & CHUNK_MASK)]!;
    }
    return initialStockSdf(
      this.shape,
      this.originX + ix * this.voxelSize,
      this.originY + iy * this.voxelSize,
      this.originZ + iz * this.voxelSize,
    );
  }

  /**
   * Trilinearly interpolates the SDF at continuous grid coordinates `(gx, gy, gz)`.
   */
  sampleTrilinear(gx: number, gy: number, gz: number): number {
    const x0 = Math.max(0, Math.min(this.nx - 2, Math.floor(gx)));
    const y0 = Math.max(0, Math.min(this.ny - 2, Math.floor(gy)));
    const z0 = Math.max(0, Math.min(this.nz - 2, Math.floor(gz)));
    const fx = gx - x0;
    const fy = gy - y0;
    const fz = gz - z0;

    const c000 = this.getSdf(x0, y0, z0);
    const c100 = this.getSdf(x0 + 1, y0, z0);
    const c010 = this.getSdf(x0, y0 + 1, z0);
    const c110 = this.getSdf(x0 + 1, y0 + 1, z0);
    const c001 = this.getSdf(x0, y0, z0 + 1);
    const c101 = this.getSdf(x0 + 1, y0, z0 + 1);
    const c011 = this.getSdf(x0, y0 + 1, z0 + 1);
    const c111 = this.getSdf(x0 + 1, y0 + 1, z0 + 1);

    const c00 = c000 + (c100 - c000) * fx;
    const c10 = c010 + (c110 - c010) * fx;
    const c01 = c001 + (c101 - c001) * fx;
    const c11 = c011 + (c111 - c011) * fx;

    const c0 = c00 + (c10 - c00) * fy;
    const c1 = c01 + (c11 - c01) * fy;
    return c0 + (c1 - c0) * fz;
  }

  /**
   * Computes unit outward gradient normal at continuous grid coordinates `(gx, gy, gz)`.
   */
  sampleNormal(gx: number, gy: number, gz: number, out: Float32Array, outIdx: number): void {
    const eps = 0.5;
    const dx = this.sampleTrilinear(gx + eps, gy, gz) - this.sampleTrilinear(gx - eps, gy, gz);
    const dy = this.sampleTrilinear(gx, gy + eps, gz) - this.sampleTrilinear(gx, gy - eps, gz);
    const dz = this.sampleTrilinear(gx, gy, gz + eps) - this.sampleTrilinear(gx, gy, gz - eps);
    const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (len > 1e-9) {
      const inv = 1 / len;
      out[outIdx] = dx * inv;
      out[outIdx + 1] = dy * inv;
      out[outIdx + 2] = dz * inv;
    } else {
      out[outIdx] = 0;
      out[outIdx + 1] = 0;
      out[outIdx + 2] = 1;
    }
  }

  getOrCreateChunk(cx: number, cy: number, cz: number): Float32Array {
    const tableIdx = cz * this.chunkStrideZ + cy * this.chunkStrideY + cx;
    let chunk = this.chunkTable[tableIdx];
    if (chunk !== null && chunk !== undefined) return chunk;

    chunk = new Float32Array(CHUNK_VOL);
    const baseIx = cx << CHUNK_SHIFT;
    const baseIy = cy << CHUNK_SHIFT;
    const baseIz = cz << CHUNK_SHIFT;
    const h = this.voxelSize;

    let idx = 0;
    for (let lz = 0; lz < CHUNK_SIZE; lz++) {
      const wz = this.originZ + (baseIz + lz) * h;
      for (let ly = 0; ly < CHUNK_SIZE; ly++) {
        const wy = this.originY + (baseIy + ly) * h;
        for (let lx = 0; lx < CHUNK_SIZE; lx++) {
          const wx = this.originX + (baseIx + lx) * h;
          chunk[idx++] = initialStockSdf(this.shape, wx, wy, wz);
        }
      }
    }
    this.chunkTable[tableIdx] = chunk;
    return chunk;
  }

  carveSweptPose(
    pose0: ToolPose3D,
    pose1: ToolPose3D,
    tool: IgmTool,
    radius: number,
    length: number,
    profile?: RadialToolProfile,
  ): void {
    const h = this.voxelSize;
    const pad = radius + h * 1.5;

    const top0x = pose0.tip.x + pose0.axis.x * length;
    const top0y = pose0.tip.y + pose0.axis.y * length;
    const top0z = pose0.tip.z + pose0.axis.z * length;
    const top1x = pose1.tip.x + pose1.axis.x * length;
    const top1y = pose1.tip.y + pose1.axis.y * length;
    const top1z = pose1.tip.z + pose1.axis.z * length;

    const minX = Math.min(pose0.tip.x, pose1.tip.x, top0x, top1x) - pad;
    const maxX = Math.max(pose0.tip.x, pose1.tip.x, top0x, top1x) + pad;
    const minY = Math.min(pose0.tip.y, pose1.tip.y, top0y, top1y) - pad;
    const maxY = Math.max(pose0.tip.y, pose1.tip.y, top0y, top1y) + pad;
    const minZ = Math.min(pose0.tip.z, pose1.tip.z, top0z, top1z) - pad;
    const maxZ = Math.max(pose0.tip.z, pose1.tip.z, top0z, top1z) + pad;

    // Early-out if swept tool AABB misses the stock completely
    if (
      maxX < this.shape.minX - h ||
      minX > this.shape.maxX + h ||
      maxY < this.shape.minY - h ||
      minY > this.shape.maxY + h ||
      maxZ < this.shape.minZ - h ||
      minZ > this.shape.maxZ + h
    ) {
      return;
    }

    const ix0 = Math.max(1, Math.floor((minX - this.originX) * this.invVoxelSize));
    const ix1 = Math.min(this.nx - 2, Math.ceil((maxX - this.originX) * this.invVoxelSize));
    const iy0 = Math.max(1, Math.floor((minY - this.originY) * this.invVoxelSize));
    const iy1 = Math.min(this.ny - 2, Math.ceil((maxY - this.originY) * this.invVoxelSize));
    const iz0 = Math.max(1, Math.floor((minZ - this.originZ) * this.invVoxelSize));
    const iz1 = Math.min(this.nz - 2, Math.ceil((maxZ - this.originZ) * this.invVoxelSize));
    if (ix0 > ix1 || iy0 > iy1 || iz0 > iz1) return;

    const p0x = pose0.tip.x;
    const p0y = pose0.tip.y;
    const p0z = pose0.tip.z;
    const segDx = pose1.tip.x - p0x;
    const segDy = pose1.tip.y - p0y;
    const segDz = pose1.tip.z - p0z;
    const segLenSq = segDx * segDx + segDy * segDy + segDz * segDz;
    const invSegLenSq = segLenSq > 1e-12 ? 1 / segLenSq : 0;

    const axisMid = normalizeVec3({
      x: pose0.axis.x + pose1.axis.x,
      y: pose0.axis.y + pose1.axis.y,
      z: pose0.axis.z + pose1.axis.z,
    });
    const ax = axisMid.x;
    const ay = axisMid.y;
    const az = axisMid.z;
    const segDotAx = segDx * ax + segDy * ay + segDz * az;
    const isAxialPlunge =
      segLenSq > 1e-8 && Math.abs(segDotAx) >= 0.999 * Math.sqrt(segLenSq);
    const pBotX = segDotAx < 0 ? pose1.tip.x : p0x;
    const pBotY = segDotAx < 0 ? pose1.tip.y : p0y;
    const pBotZ = segDotAx < 0 ? pose1.tip.z : p0z;
    const hasCustomProfile = Boolean(
      profile?.axialRadiusSamples && profile.axialRadiusSamples.length > 0 && (profile.height ?? 0) > 0,
    );
    const isFlat = !hasCustomProfile && (tool.type === 'flat' || tool.type === 'laser' || tool.type === 'custom');
    const skipThreshold = h * 2;

    const cx0 = ix0 >> CHUNK_SHIFT;
    const cx1 = ix1 >> CHUNK_SHIFT;
    const cy0 = iy0 >> CHUNK_SHIFT;
    const cy1 = iy1 >> CHUNK_SHIFT;
    const cz0 = iz0 >> CHUNK_SHIFT;
    const cz1 = iz1 >> CHUNK_SHIFT;
    const chunkHalfDiag = CHUNK_SIZE * h * 0.8660254 + h;

    for (let cz = cz0; cz <= cz1; cz++) {
      const zStart = Math.max(iz0, cz << CHUNK_SHIFT);
      const zEnd = Math.min(iz1, ((cz + 1) << CHUNK_SHIFT) - 1);
      const chunkCenterZ = this.originZ + ((cz << CHUNK_SHIFT) + 3.5) * h;
      const czOffset = cz * this.chunkStrideZ;

      for (let cy = cy0; cy <= cy1; cy++) {
        const yStart = Math.max(iy0, cy << CHUNK_SHIFT);
        const yEnd = Math.min(iy1, ((cy + 1) << CHUNK_SHIFT) - 1);
        const chunkCenterY = this.originY + ((cy << CHUNK_SHIFT) + 3.5) * h;
        const cyOffset = czOffset + cy * this.chunkStrideY;

        for (let cx = cx0; cx <= cx1; cx++) {
          const xStart = Math.max(ix0, cx << CHUNK_SHIFT);
          const xEnd = Math.min(ix1, ((cx + 1) << CHUNK_SHIFT) - 1);
          const chunkCenterX = this.originX + ((cx << CHUNK_SHIFT) + 3.5) * h;

          let chunk = this.chunkTable[cyOffset + cx];
          if (chunk === null || chunk === undefined) {
            const centerSdf = initialStockSdf(this.shape, chunkCenterX, chunkCenterY, chunkCenterZ);
            if (centerSdf > chunkHalfDiag) continue;
            chunk = this.getOrCreateChunk(cx, cy, cz);
          }

          for (let iz = zStart; iz <= zEnd; iz++) {
            const wz = this.originZ + iz * h;
            const dzt = wz - p0z;
            const lzOff = (iz & CHUNK_MASK) << 6;

            for (let iy = yStart; iy <= yEnd; iy++) {
              const wy = this.originY + iy * h;
              const dyt = wy - p0y;
              const lyOff = lzOff | ((iy & CHUNK_MASK) << 3);
              const dotYZ = dyt * segDy + dzt * segDz;

              for (let ix = xStart; ix <= xEnd; ix++) {
                const idx = lyOff | (ix & CHUNK_MASK);
                const curSdf = chunk[idx]!;
                if (curSdf > skipThreshold) continue;

                const wx = this.originX + ix * h;
                let t = 0;
                if (invSegLenSq > 0) {
                  t = ((wx - p0x) * segDx + dotYZ) * invSegLenSq;
                  if (t < 0) t = 0;
                  else if (t > 1) t = 1;
                }
                const tipX = p0x + segDx * t;
                const tipY = p0y + segDy * t;
                const tipZ = p0z + segDz * t;

                let toolDist: number;
                if (isFlat) {
                  const vx = wx - tipX;
                  const vy = wy - tipY;
                  const vz = wz - tipZ;
                  const hh = vx * ax + vy * ay + vz * az;
                  const rSq = vx * vx + vy * vy + vz * vz - hh * hh;
                  const dR = (rSq > 0 ? Math.sqrt(rSq) : 0) - radius;
                  const dH = -hh > hh - length ? -hh : hh - length;
                  const oR = dR > 0 ? dR : 0;
                  const oH = dH > 0 ? dH : 0;
                  const maxRH = dR > dH ? dR : dH;
                  toolDist = Math.sqrt(oR * oR + oH * oH) + (maxRH < 0 ? maxRH : 0);
                } else {
                  if (isAxialPlunge) {
                    // For axial plunge (drill/V-bit/ball/custom), evaluate against the deepest tip position
                    // (plus swept max radius across [aLo, aHi] when a non-monotonic undercut profile is used)
                    const relBX = wx - pBotX;
                    const relBY = wy - pBotY;
                    const relBZ = wz - pBotZ;
                    const aHi = relBX * ax + relBY * ay + relBZ * az;
                    if (hasCustomProfile && profile) {
                      const pTopX = segDotAx < 0 ? p0x : pose1.tip.x;
                      const pTopY = segDotAx < 0 ? p0y : pose1.tip.y;
                      const pTopZ = segDotAx < 0 ? p0z : pose1.tip.z;
                      const aLo = (wx - pTopX) * ax + (wy - pTopY) * ay + (wz - pTopZ) * az;
                      const rSqB = relBX * relBX + relBY * relBY + relBZ * relBZ - aHi * aHi;
                      const radial = rSqB > 0 ? Math.sqrt(rSqB) : 0;
                      const lo = Math.max(0, Math.min(length, aLo));
                      const hi = Math.max(lo, Math.min(length, aHi));
                      let rSwept = Math.max(
                        evaluateAxialProfileRadius(profile, lo, radius),
                        evaluateAxialProfileRadius(profile, hi, radius),
                      );
                      const steps = 16;
                      for (let k = 1; k < steps; k++) {
                        const a = lo + ((hi - lo) * k) / steps;
                        const rk = evaluateAxialProfileRadius(profile, a, radius);
                        if (rk > rSwept) rSwept = rk;
                      }
                      const dR = radial - rSwept;
                      const dH = -aHi > aLo - length ? -aHi : aLo - length;
                      const oR = dR > 0 ? dR : 0;
                      const oH = dH > 0 ? dH : 0;
                      const maxRH = dR > dH ? dR : dH;
                      toolDist = Math.sqrt(oR * oR + oH * oH) + (maxRH < 0 ? maxRH : 0);
                    } else {
                      toolDist = evaluateToolSdf3D(
                        wx,
                        wy,
                        wz,
                        pBotX,
                        pBotY,
                        pBotZ,
                        ax,
                        ay,
                        az,
                        tool,
                        radius,
                        length + Math.abs(segDotAx),
                        profile,
                      );
                    }
                  } else {
                    toolDist = evaluateToolSdf3D(
                      wx,
                      wy,
                      wz,
                      tipX,
                      tipY,
                      tipZ,
                      ax,
                      ay,
                      az,
                      tool,
                      radius,
                      length,
                      profile,
                    );
                  }
                }

                const carved = -toolDist;
                if (carved > curSdf) {
                  chunk[idx] = carved;
                }
              }
            }
          }
        }
      }
    }
  }
}

const CUBE_EDGES: readonly [number, number][] = [
  [0, 1], [2, 3], [4, 5], [6, 7],
  [0, 2], [1, 3], [4, 6], [5, 7],
  [0, 4], [1, 5], [2, 6], [3, 7],
];

const CORNER_DX = [0, 1, 0, 1, 0, 1, 0, 1];
const CORNER_DY = [0, 0, 1, 1, 0, 0, 1, 1];
const CORNER_DZ = [0, 0, 0, 0, 1, 1, 1, 1];

/**
 * Extracts a compact indexed triangle mesh with sharp-feature Dual Contouring
 * vertex placement (tangent-plane QEF projection) and smooth SDF-gradient normals.
 */
function extractSharpDualMesh(grid: SparseSdfGrid): MeshGeometryData {
  const { nx, ny, nz, voxelSize: h, originX, originY, originZ } = grid;
  const totalChunks = grid.chunksX * grid.chunksY * grid.chunksZ;

  // Per-chunk Int32Array(512) storing vertex index per cell (-1 if empty)
  const vertChunks = new Array<Int32Array | null>(totalChunks).fill(null);

  const posBuilder = new Float32Builder();
  const normBuilder = new Float32Builder();
  const idxBuilder = new Uint32Builder();

  // Identify active surface-crossing chunks
  const chunkHalfDiag = CHUNK_SIZE * h * 0.8660254 + h * 2;
  const activeCx: number[] = [];
  const activeCy: number[] = [];
  const activeCz: number[] = [];

  for (let cz = 0; cz < grid.chunksZ; cz++) {
    const centerZ = originZ + ((cz << CHUNK_SHIFT) + 3.5) * h;
    const czOff = cz * grid.chunkStrideZ;
    for (let cy = 0; cy < grid.chunksY; cy++) {
      const centerY = originY + ((cy << CHUNK_SHIFT) + 3.5) * h;
      const cyOff = czOff + cy * grid.chunkStrideY;
      for (let cx = 0; cx < grid.chunksX; cx++) {
        if (grid.chunkTable[cyOff + cx] !== null) {
          activeCx.push(cx);
          activeCy.push(cy);
          activeCz.push(cz);
          continue;
        }
        const centerX = originX + ((cx << CHUNK_SHIFT) + 3.5) * h;
        const dist = Math.abs(initialStockSdf(grid.shape, centerX, centerY, centerZ));
        if (dist <= chunkHalfDiag) {
          activeCx.push(cx);
          activeCy.push(cy);
          activeCz.push(cz);
        }
      }
    }
  }

  // Reusable scratch buffers for Pass 1 (zero per-cell allocations)
  const cVal = new Float32Array(8);
  const qx = new Float32Array(12);
  const qy = new Float32Array(12);
  const qz = new Float32Array(12);
  const qn = new Float32Array(36); // 12 * 3 normals
  const tmpN = new Float32Array(3);

  // Pass 1: Place one sharp-feature vertex per sign-changing cell
  for (let a = 0; a < activeCx.length; a++) {
    const cx = activeCx[a]!;
    const cy = activeCy[a]!;
    const cz = activeCz[a]!;
    const x0 = cx << CHUNK_SHIFT;
    const y0 = cy << CHUNK_SHIFT;
    const z0 = cz << CHUNK_SHIFT;
    const x1 = Math.min(nx - 2, x0 + CHUNK_SIZE - 1);
    const y1 = Math.min(ny - 2, y0 + CHUNK_SIZE - 1);
    const z1 = Math.min(nz - 2, z0 + CHUNK_SIZE - 1);

    let vChunk: Int32Array | null = null;
    const tableIdx = cz * grid.chunkStrideZ + cy * grid.chunkStrideY + cx;

    for (let iz = z0; iz <= z1; iz++) {
      const lzOff = (iz & CHUNK_MASK) << 6;
      for (let iy = y0; iy <= y1; iy++) {
        const lyOff = lzOff | ((iy & CHUNK_MASK) << 3);
        for (let ix = x0; ix <= x1; ix++) {
          let mask = 0;
          for (let c = 0; c < 8; c++) {
            const v = grid.getSdf(ix + CORNER_DX[c]!, iy + CORNER_DY[c]!, iz + CORNER_DZ[c]!);
            cVal[c] = v;
            if (v < 0) mask |= 1 << c;
          }
          if (mask === 0 || mask === 255) continue;

          let sumX = 0;
          let sumY = 0;
          let sumZ = 0;
          let count = 0;

          for (let e = 0; e < 12; e++) {
            const [c0, c1] = CUBE_EDGES[e]!;
            const v0 = cVal[c0]!;
            const v1 = cVal[c1]!;
            if ((v0 < 0) === (v1 < 0)) continue;
            const denom = v0 - v1;
            const t = Math.abs(denom) > 1e-12 ? Math.max(0, Math.min(1, v0 / denom)) : 0.5;
            const ex = CORNER_DX[c0]! + (CORNER_DX[c1]! - CORNER_DX[c0]!) * t;
            const ey = CORNER_DY[c0]! + (CORNER_DY[c1]! - CORNER_DY[c0]!) * t;
            const ez = CORNER_DZ[c0]! + (CORNER_DZ[c1]! - CORNER_DZ[c0]!) * t;

            qx[count] = ex;
            qy[count] = ey;
            qz[count] = ez;
            grid.sampleNormal(ix + ex, iy + ey, iz + ez, qn, count * 3);
            sumX += ex;
            sumY += ey;
            sumZ += ez;
            count++;
          }

          if (count === 0) continue;

          // Mass point starting estimate
          const invC = 1 / count;
          let px = sumX * invC;
          let py = sumY * invC;
          let pz = sumZ * invC;

          // Dual Contouring QEF projection onto tangent planes (snaps to 90° edges & corners!)
          const step = 1.2 * invC;
          for (let iter = 0; iter < 6; iter++) {
            let fx = 0;
            let fy = 0;
            let fz = 0;
            for (let k = 0; k < count; k++) {
              const nOff = k * 3;
              const enx = qn[nOff]!;
              const eny = qn[nOff + 1]!;
              const enz = qn[nOff + 2]!;
              const err = (px - qx[k]!) * enx + (py - qy[k]!) * eny + (pz - qz[k]!) * enz;
              fx -= err * enx;
              fy -= err * eny;
              fz -= err * enz;
            }
            px += fx * step;
            py += fy * step;
            pz += fz * step;
            if (px < 0) px = 0;
            else if (px > 1) px = 1;
            if (py < 0) py = 0;
            else if (py > 1) py = 1;
            if (pz < 0) pz = 0;
            else if (pz > 1) pz = 1;
          }

          if (vChunk === null) {
            vChunk = new Int32Array(CHUNK_VOL);
            vChunk.fill(-1);
            vertChunks[tableIdx] = vChunk;
          }

          const vIdx = posBuilder.length / 3;
          posBuilder.push3(
            originX + (ix + px) * h,
            originY + (iy + py) * h,
            originZ + (iz + pz) * h,
          );
          grid.sampleNormal(ix + px, iy + py, iz + pz, tmpN, 0);
          normBuilder.push3(tmpN[0]!, tmpN[1]!, tmpN[2]!);
          vChunk[lyOff | (ix & CHUNK_MASK)] = vIdx;
        }
      }
    }
  }

  const getVertIndex = (ix: number, iy: number, iz: number): number => {
    const cx = ix >> CHUNK_SHIFT;
    const cy = iy >> CHUNK_SHIFT;
    const cz = iz >> CHUNK_SHIFT;
    const vChunk = vertChunks[cz * grid.chunkStrideZ + cy * grid.chunkStrideY + cx];
    if (vChunk === null || vChunk === undefined) return -1;
    return vChunk[((iz & CHUNK_MASK) << 6) | ((iy & CHUNK_MASK) << 3) | (ix & CHUNK_MASK)]!;
  };

  // Pass 2: Emit indexed quads for each sign-changing positive edge (X, Y, Z)
  for (let a = 0; a < activeCx.length; a++) {
    const cx = activeCx[a]!;
    const cy = activeCy[a]!;
    const cz = activeCz[a]!;
    const vChunk = vertChunks[cz * grid.chunkStrideZ + cy * grid.chunkStrideY + cx];
    if (vChunk === null || vChunk === undefined) continue;

    const x0 = cx << CHUNK_SHIFT;
    const y0 = cy << CHUNK_SHIFT;
    const z0 = cz << CHUNK_SHIFT;
    const x1 = Math.min(nx - 2, x0 + CHUNK_SIZE - 1);
    const y1 = Math.min(ny - 2, y0 + CHUNK_SIZE - 1);
    const z1 = Math.min(nz - 2, z0 + CHUNK_SIZE - 1);

    for (let iz = z0; iz <= z1; iz++) {
      const lzOff = (iz & CHUNK_MASK) << 6;
      for (let iy = y0; iy <= y1; iy++) {
        const lyOff = lzOff | ((iy & CHUNK_MASK) << 3);
        for (let ix = x0; ix <= x1; ix++) {
          const i11 = vChunk[lyOff | (ix & CHUNK_MASK)]!;
          if (i11 < 0) continue;

          const s0Inside = grid.getSdf(ix, iy, iz) < 0;

          // X-edge: (ix, iy, iz) -> (ix+1, iy, iz)
          if (iy > 0 && iz > 0 && ix + 1 < nx) {
            const s1Inside = grid.getSdf(ix + 1, iy, iz) < 0;
            if (s0Inside !== s1Inside) {
              const i00 = getVertIndex(ix, iy - 1, iz - 1);
              const i10 = getVertIndex(ix, iy, iz - 1);
              const i01 = getVertIndex(ix, iy - 1, iz);
              if (i00 >= 0 && i10 >= 0 && i01 >= 0) {
                if (s0Inside) {
                  idxBuilder.push6(i00, i10, i11, i00, i11, i01);
                } else {
                  idxBuilder.push6(i00, i11, i10, i00, i01, i11);
                }
              }
            }
          }

          // Y-edge: (ix, iy, iz) -> (ix, iy+1, iz)
          if (ix > 0 && iz > 0 && iy + 1 < ny) {
            const s1Inside = grid.getSdf(ix, iy + 1, iz) < 0;
            if (s0Inside !== s1Inside) {
              const i00 = getVertIndex(ix - 1, iy, iz - 1);
              const i10 = getVertIndex(ix - 1, iy, iz);
              const i01 = getVertIndex(ix, iy, iz - 1);
              if (i00 >= 0 && i10 >= 0 && i01 >= 0) {
                if (s0Inside) {
                  idxBuilder.push6(i00, i10, i11, i00, i11, i01);
                } else {
                  idxBuilder.push6(i00, i11, i10, i00, i01, i11);
                }
              }
            }
          }

          // Z-edge: (ix, iy, iz) -> (ix, iy, iz+1)
          if (ix > 0 && iy > 0 && iz + 1 < nz) {
            const s1Inside = grid.getSdf(ix, iy, iz + 1) < 0;
            if (s0Inside !== s1Inside) {
              const i00 = getVertIndex(ix - 1, iy - 1, iz);
              const i10 = getVertIndex(ix, iy - 1, iz);
              const i01 = getVertIndex(ix - 1, iy, iz);
              if (i00 >= 0 && i10 >= 0 && i01 >= 0) {
                if (s0Inside) {
                  idxBuilder.push6(i00, i10, i11, i00, i11, i01);
                } else {
                  idxBuilder.push6(i00, i11, i10, i00, i01, i11);
                }
              }
            }
          }
        }
      }
    }
  }

  return {
    positions: posBuilder.toFloat32Array(),
    normals: normBuilder.toFloat32Array(),
    indices: idxBuilder.toUint32Array(),
  };
}

function sampleArcVec8(arc: ArcSegment, fraction: number, toleranceMm: number): Vec8[] {
  const { start, end, center, clockwise, plane } = arc;
  const getPrimary = (p: { x: number; y: number; z?: number }) =>
    plane === 'YZ' ? p.y : plane === 'ZX' ? p.z ?? 0 : p.x;
  const getSecondary = (p: { x: number; y: number; z?: number }) =>
    plane === 'YZ' ? p.z ?? 0 : plane === 'ZX' ? p.x : p.y;

  const cu = getPrimary(center);
  const cv = getSecondary(center);
  const su = getPrimary(start) - cu;
  const sv = getSecondary(start) - cv;
  const eu = getPrimary(end) - cu;
  const ev = getSecondary(end) - cv;

  const rStart = Math.hypot(su, sv);
  const rEnd = Math.hypot(eu, ev);
  const rMax = Math.max(rStart, rEnd);
  if (rMax < 1e-6) return [start, end];

  const aStart = Math.atan2(sv, su);
  const aEnd = Math.atan2(ev, eu);
  let sweep = aEnd - aStart;
  if (clockwise) {
    if (sweep >= 0) sweep -= TWO_PI;
  } else if (sweep <= 0) {
    sweep += TWO_PI;
  }
  if (Math.abs(sweep) < 1e-6) {
    sweep = clockwise ? -TWO_PI : TWO_PI;
  }
  sweep *= fraction;

  const tol = Math.max(toleranceMm, 1e-3);
  let maxStepAngle = Math.PI / 8;
  if (rMax > tol) {
    const ratio = Math.max(-1, Math.min(1, 1 - tol / rMax));
    const computed = 2 * Math.acos(ratio);
    if (Number.isFinite(computed) && computed > 1e-6) {
      maxStepAngle = Math.min(maxStepAngle, computed);
    }
  }
  const steps = Math.max(2, Math.min(MAX_ARC_STEPS, Math.ceil(Math.abs(sweep) / maxStepAngle)));

  const lerpOpt = (a: number | undefined, b: number | undefined, t: number): number | undefined =>
    a === undefined && b === undefined ? undefined : (a ?? 0) + ((b ?? 0) - (a ?? 0)) * t;

  const pts: Vec8[] = [start];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const tFull = t * fraction;
    const angle = aStart + sweep * t;
    const r = rStart + (rEnd - rStart) * t;
    const u = cu + r * Math.cos(angle);
    const v = cv + r * Math.sin(angle);
    let x: number;
    let y: number;
    let z: number;
    if (plane === 'XY') {
      x = u;
      y = v;
      z = start.z + (end.z - start.z) * tFull;
    } else if (plane === 'ZX') {
      z = u;
      x = v;
      y = start.y + (end.y - start.y) * tFull;
    } else {
      y = u;
      z = v;
      x = start.x + (end.x - start.x) * tFull;
    }
    pts.push({
      x,
      y,
      z,
      a: lerpOpt(start.a, end.a, tFull),
      b: lerpOpt(start.b, end.b, tFull),
      c: lerpOpt(start.c, end.c, tFull),
    });
  }
  return pts;
}

/**
 * High-resolution Sparse 3D Signed-Distance-Field (8×8×8 chunks) + Sharp Dual Contouring
 * material-removal engine.
 *
 * Supports up to 512 voxels along the longest axis, sharp 90° edges/corners,
 * compact indexed geometry, undercuts, and 4/5-axis kinematics.
 */
export function simulateVoxelStockRemoval(
  doc: IgmDocument,
  options?: StockSimOptions,
  deps?: VoxelSimDeps,
): MeshGeometryData {
  activeEvalAxialRadius = deps?.evaluateAxialProfileRadius ?? fallbackEvaluateAxialProfileRadius;
  const shape = resolveStockShape(doc, options);
  const resolution = Math.max(
    MIN_RESOLUTION,
    Math.min(MAX_RESOLUTION, Math.round(options?.resolution ?? DEFAULT_RESOLUTION)),
  );

  const grid = new SparseSdfGrid(shape, resolution);

  const toolMap = new Map<number, IgmTool>();
  if (doc.tools) {
    for (const t of doc.tools) toolMap.set(t.number, t);
  }
  if (options?.tools) {
    for (const t of options.tools) toolMap.set(t.number, t);
  }
  const fallbackTool: IgmTool =
    options?.defaultTool ?? options?.tools?.[0] ?? doc.tools?.[0] ?? DEFAULT_TOOL;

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

  if (options?.poseModel && !options.evaluatePose) throw new Error('Unresolved simulation model');
  const pose = options?.evaluatePose ?? ((pt: Vec8) =>
    evaluateToolPose3D(pt, options?.kinematics, options?.rotaryAxisA));
  const carveLineVec8 = (
    p0: Vec8,
    p1: Vec8,
    tool: IgmTool,
    radius: number,
    length: number,
    profile?: RadialToolProfile,
  ) => {
    const a0 = p0.a ?? 0;
    const a1 = p1.a ?? a0;
    const b0 = p0.b ?? 0;
    const b1 = p1.b ?? b0;
    const c0 = p0.c ?? 0;
    const c1 = p1.c ?? c0;
    const maxRotDelta = Math.max(Math.abs(a1 - a0), Math.abs(b1 - b0), Math.abs(c1 - c0));

    const steps = maxRotDelta > 1e-4 ? Math.max(2, Math.min(256, Math.ceil(maxRotDelta / 3))) : 1;

    let prevPose = pose(p0);
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      const pt: Vec8 =
        s === steps
          ? p1
          : {
              x: p0.x + (p1.x - p0.x) * t,
              y: p0.y + (p1.y - p0.y) * t,
              z: p0.z + (p1.z - p0.z) * t,
              a: a0 + (a1 - a0) * t,
              b: b0 + (b1 - b0) * t,
              c: c0 + (c1 - c0) * t,
            };
      const nextPose = pose(pt);
      grid.carveSweptPose(prevPose, nextPose, tool, radius, length, profile);
      prevPose = nextPose;
    }
  };

  if (progress > 0 && cutSegments.length > 0) {
    const exactCount = cutSegments.length * progress;
    const fullCount = Math.floor(exactCount);
    const partial = exactCount - fullCount;
    const segLimit = partial > 1e-6 ? Math.min(fullCount + 1, cutSegments.length) : fullCount;

    for (let sIdx = 0; sIdx < segLimit; sIdx++) {
      const seg = cutSegments[sIdx]!;
      const mappedTool = seg.toolNumber !== undefined ? toolMap.get(seg.toolNumber) : undefined;
      const tool = mappedTool ?? fallbackTool;
      const usedFallbackTool = mappedTool === undefined;
      const profile =
        options?.toolProfiles?.[tool.number] ??
        (usedFallbackTool ? options?.defaultToolProfile : undefined);
      const radius = Math.max(tool.diameter > 0 ? tool.diameter * 0.5 : 3, 0.1);
      const profileScale = profile && profile.radius > 1e-6 ? radius / profile.radius : 1;
      const length =
        profile?.axialRadiusSamples && (profile.height ?? 0) > 0
          ? Math.max(0.1, profile.height! * profileScale)
          : Math.max(tool.length > 0 ? tool.length : 40, radius * 2);
      const segFraction = sIdx === fullCount && partial > 1e-6 && partial < 1 ? partial : 1;

      if (seg.type === 'line') {
        const p1: Vec8 =
          segFraction < 1
            ? {
                x: seg.start.x + (seg.end.x - seg.start.x) * segFraction,
                y: seg.start.y + (seg.end.y - seg.start.y) * segFraction,
                z: seg.start.z + (seg.end.z - seg.start.z) * segFraction,
                a:
                  seg.start.a !== undefined || seg.end.a !== undefined
                    ? (seg.start.a ?? 0) + ((seg.end.a ?? seg.start.a ?? 0) - (seg.start.a ?? 0)) * segFraction
                    : undefined,
                b:
                  seg.start.b !== undefined || seg.end.b !== undefined
                    ? (seg.start.b ?? 0) + ((seg.end.b ?? seg.start.b ?? 0) - (seg.start.b ?? 0)) * segFraction
                    : undefined,
                c:
                  seg.start.c !== undefined || seg.end.c !== undefined
                    ? (seg.start.c ?? 0) + ((seg.end.c ?? seg.start.c ?? 0) - (seg.start.c ?? 0)) * segFraction
                    : undefined,
              }
            : seg.end;
        carveLineVec8(seg.start, p1, tool, radius, length, profile);
      } else if (seg.type === 'arc') {
        const pts = sampleArcVec8(seg, segFraction, arcToleranceMm);
        for (let i = 1; i < pts.length; i++) {
          carveLineVec8(pts[i - 1]!, pts[i]!, tool, radius, length, profile);
        }
      } else if (seg.type === 'point') {
        continue;
      } else {
        const rawPts =
          seg.type === 'bezier'
            ? deps?.sampleBezier
              ? deps.sampleBezier(seg, arcToleranceMm)
              : [seg.start, seg.end]
            : deps?.sampleSpline
              ? deps.sampleSpline(seg, arcToleranceMm)
              : [seg.start, seg.end];
        const count =
          segFraction < 1
            ? Math.max(2, Math.ceil(rawPts.length * segFraction))
            : rawPts.length;
        for (let i = 1; i < Math.min(count, rawPts.length); i++) {
          carveLineVec8(rawPts[i - 1]!, rawPts[i]!, tool, radius, length, profile);
        }
      }
    }
  }

  return extractSharpDualMesh(grid);
}

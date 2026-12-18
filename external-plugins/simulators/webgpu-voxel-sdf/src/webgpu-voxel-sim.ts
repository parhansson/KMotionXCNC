import {
  sampleBezier,
  sampleSpline,
  type ArcSegment,
  type IgmDocument,
  type IgmStock,
  type IgmTool,
  type Vec8,
} from '@kmxcnc/igm';
import type {
  MeshGeometryData,
  RadialToolProfile,
  StockSimOptions,
  Vec3,
} from '@kmxcnc/viewer-3d';
import { buildParametricAxialProfile } from '@kmxcnc/viewer-3d/theme';
import { CARVE_VOXEL_SDF_WGSL, INIT_VOXEL_STOCK_WGSL } from './compute-shader.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
type GpuDeviceLike = any;
type GpuPipelineLike = any;
/* eslint-enable @typescript-eslint/no-explicit-any */

const GPU_BUFFER_USAGE = {
  MAP_READ: 0x0001,
  COPY_SRC: 0x0004,
  COPY_DST: 0x0008,
  UNIFORM: 0x0040,
  STORAGE: 0x0080,
} as const;

const GPU_MAP_MODE_READ = 0x0001;
const SDF_SCALE = 10000;
const DEG_TO_RAD = Math.PI / 180;
const AXIAL_PROFILE_BINS = 64;
const DEFAULT_TOOL: IgmTool = { number: 1, type: 'flat', diameter: 6, length: 40 };

interface StockDomain {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
  /** 0 = box, 1 = cylinder X, 2 = cylinder Y, 3 = cylinder Z */
  stockKind: number;
}

interface EncodedVoxelSeg {
  p0: Vec3;
  p1: Vec3;
  axis: Vec3;
  radius: number;
  fluteLen: number;
  toolKind: number;
}

let cachedPipelinesPromise: Promise<{
  device: GpuDeviceLike;
  initPipeline: GpuPipelineLike;
  carvePipeline: GpuPipelineLike;
} | null> | null = null;

export function disposeWebGpuVoxelResources(): void {
  const prev = cachedPipelinesPromise;
  cachedPipelinesPromise = null;
  if (prev) {
    void prev.then((res) => res?.device?.destroy?.());
  }
}

async function getOrCreateVoxelPipelines() {
  if (cachedPipelinesPromise) return cachedPipelinesPromise;
  cachedPipelinesPromise = (async () => {
    try {
      const gpu = (navigator as Navigator & { gpu?: { requestAdapter: () => Promise<unknown> } })
        ?.gpu;
      if (!gpu) return null;
      const adapter = (await gpu.requestAdapter()) as {
        requestDevice: () => Promise<GpuDeviceLike>;
      } | null;
      if (!adapter) return null;
      const device = await adapter.requestDevice();
      const initMod = device.createShaderModule({ code: INIT_VOXEL_STOCK_WGSL });
      const carveMod = device.createShaderModule({ code: CARVE_VOXEL_SDF_WGSL });
      const initPipeline = device.createComputePipeline({
        layout: 'auto',
        compute: { module: initMod, entryPoint: 'cs_init' },
      });
      const carvePipeline = device.createComputePipeline({
        layout: 'auto',
        compute: { module: carveMod, entryPoint: 'cs_carve' },
      });
      return { device, initPipeline, carvePipeline };
    } catch {
      return null;
    }
  })();
  return cachedPipelinesPromise;
}

function resolveStockDomain(doc: IgmDocument, stockOpt?: IgmStock): StockDomain {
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
      stockKind: 0,
    };
  }
  if (stock?.type === 'cylinder') {
    const r = Math.max(stock.radius, 0.5);
    const halfH = Math.max(stock.height / 2, 0.5);
    const { x, y, z } = stock.center;
    if (stock.axis === 'X') {
      return { minX: x - halfH, maxX: x + halfH, minY: y - r, maxY: y + r, minZ: z - r, maxZ: z + r, stockKind: 1 };
    }
    if (stock.axis === 'Y') {
      return { minX: x - r, maxX: x + r, minY: y - halfH, maxY: y + halfH, minZ: z - r, maxZ: z + r, stockKind: 2 };
    }
    return { minX: x - r, maxX: x + r, minY: y - r, maxY: y + r, minZ: z - halfH, maxZ: z + halfH, stockKind: 3 };
  }
  if (!doc.bounds.empty) {
    const pad = 5;
    const minZ = Math.min(doc.bounds.min.z - 2, -1);
    const maxZ = Math.max(doc.bounds.max.z, 0);
    return {
      minX: doc.bounds.min.x - pad,
      maxX: Math.max(doc.bounds.max.x + pad, doc.bounds.min.x + 1),
      minY: doc.bounds.min.y - pad,
      maxY: Math.max(doc.bounds.max.y + pad, doc.bounds.min.y + 1),
      minZ,
      maxZ: Math.max(maxZ, minZ + 1),
      stockKind: 0,
    };
  }
  return { minX: -50, maxX: 50, minY: -50, maxY: 50, minZ: -20, maxZ: 0, stockKind: 0 };
}

/** Computes unit tool axis from A/B/C rotary angles (default +Z when 0). */
function computeToolAxisFromAngles(p: Vec8): Vec3 {
  const aRad = (p.a ?? 0) * DEG_TO_RAD;
  const bRad = (p.b ?? 0) * DEG_TO_RAD;
  const cRad = (p.c ?? 0) * DEG_TO_RAD;
  // Start with (0, 0, 1), rotate by B around Y, A around X, then C around Z
  let x = Math.sin(bRad);
  let y = 0;
  let z = Math.cos(bRad);
  if (Math.abs(aRad) > 1e-6) {
    const ca = Math.cos(aRad);
    const sa = Math.sin(aRad);
    const ny = y * ca - z * sa;
    const nz = y * sa + z * ca;
    y = ny;
    z = nz;
  }
  if (Math.abs(cRad) > 1e-6) {
    const cc = Math.cos(cRad);
    const sc = Math.sin(cRad);
    const nx = x * cc - y * sc;
    const ny = x * sc + y * cc;
    x = nx;
    y = ny;
  }
  const len = Math.hypot(x, y, z) || 1;
  return { x: x / len, y: y / len, z: z / len };
}

function tessellateArc3D(arc: ArcSegment, tolMm: number): Vec8[] {
  const { start, end, center, clockwise, plane } = arc;
  const get2 = (p: Vec3): [number, number] =>
    plane === 'ZX' ? [p.x, p.z] : plane === 'YZ' ? [p.y, p.z] : [p.x, p.y];
  const [sx, sy] = get2(start);
  const [ex, ey] = get2(end);
  const [cx, cy] =
    plane === 'ZX'
      ? [center.x, center.z ?? start.z]
      : plane === 'YZ'
        ? [center.y, center.z ?? start.z]
        : [center.x, center.y];
  const r = Math.hypot(sx - cx, sy - cy);
  if (r < 1e-5) return [start, end];
  const a0 = Math.atan2(sy - cy, sx - cx);
  const a1 = Math.atan2(ey - cy, ex - cx);
  let sweep = a1 - a0;
  const full = Math.hypot(sx - ex, sy - ey) < 1e-4;
  if (full) sweep = clockwise ? -Math.PI * 2 : Math.PI * 2;
  else if (clockwise && sweep >= 0) sweep -= Math.PI * 2;
  else if (!clockwise && sweep <= 0) sweep += Math.PI * 2;
  const maxStep = 2 * Math.acos(Math.max(-1, Math.min(1, 1 - tolMm / Math.max(r, tolMm))));
  const steps = Math.max(4, Math.min(1024, Math.ceil(Math.abs(sweep) / Math.max(maxStep, 0.03))));
  const pts: Vec8[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const a = a0 + sweep * t;
    const u = cx + Math.cos(a) * r;
    const v = cy + Math.sin(a) * r;
    const base: Vec8 =
      plane === 'ZX'
        ? { x: u, y: start.y + (end.y - start.y) * t, z: v }
        : plane === 'YZ'
          ? { x: start.x + (end.x - start.x) * t, y: u, z: v }
          : { x: u, y: v, z: start.z + (end.z - start.z) * t };
    if (start.a !== undefined || end.a !== undefined) {
      base.a = (start.a ?? 0) + ((end.a ?? 0) - (start.a ?? 0)) * t;
    }
    if (start.b !== undefined || end.b !== undefined) {
      base.b = (start.b ?? 0) + ((end.b ?? 0) - (start.b ?? 0)) * t;
    }
    if (start.c !== undefined || end.c !== undefined) {
      base.c = (start.c ?? 0) + ((end.c ?? 0) - (start.c ?? 0)) * t;
    }
    pts.push(base);
  }
  return pts;
}

interface CollectedVoxelCuts {
  segs: EncodedVoxelSeg[];
  /** Packed 64-float axial R(z) profile tables (always at least 64 floats for valid GPU bind group) */
  profileRadii: Float32Array;
}

function packAxialProfile(profile: RadialToolProfile, effectiveRadius: number): { bins: Float32Array; height: number } | null {
  const src = profile.axialRadiusSamples;
  const srcH = profile.height ?? 0;
  if (!src || src.length === 0 || srcH <= 0) return null;
  const scale = profile.radius > 1e-6 ? effectiveRadius / profile.radius : 1;
  const bins = new Float32Array(AXIAL_PROFILE_BINS);
  const srcMax = src.length - 1;
  for (let i = 0; i < AXIAL_PROFILE_BINS; i++) {
    const u = (i / (AXIAL_PROFILE_BINS - 1)) * srcMax;
    const i0 = Math.min(Math.floor(u), srcMax);
    const i1 = Math.min(i0 + 1, srcMax);
    const frac = u - i0;
    bins[i] = (src[i0]! * (1 - frac) + src[i1]! * frac) * scale;
  }
  return { bins, height: Math.max(0.1, srcH * scale) };
}

function collectVoxelCutSegments(doc: IgmDocument, options?: StockSimOptions): CollectedVoxelCuts {
  const toolMap = new Map<number, IgmTool>();
  for (const t of options?.tools ?? doc.tools ?? []) toolMap.set(t.number, t);
  const fallbackTool = options?.defaultTool ?? DEFAULT_TOOL;
  const tol = Math.max(0.02, options?.arcToleranceMm ?? 0.1);
  const progress = Math.max(0, Math.min(1, options?.progress ?? 1));

  const rawCuts = doc.layers
    .filter((l) => l.visible)
    .flatMap((l) => l.segments.filter((s) => s.kind === 'cut'));
  const exactCount = rawCuts.length * progress;
  const fullCount = Math.floor(exactCount);
  const partial = exactCount - fullCount;
  const limit = partial > 1e-6 ? Math.min(fullCount + 1, rawCuts.length) : fullCount;

  const packedProfiles: Float32Array[] = [];
  const profileCache = new Map<string, { kind: number; height: number }>();

  const resolveProfile = (
    tool: IgmTool,
    usedFallbackTool: boolean,
    effectiveRadius: number,
    defaultFluteLen: number,
  ): { kind: number; height: number } | null => {
    const profile =
      options?.toolProfiles?.[tool.number] ?? (usedFallbackTool ? options?.defaultToolProfile : undefined);
    const key = profile
      ? `custom:${tool.number}:${usedFallbackTool ? 1 : 0}:${effectiveRadius.toFixed(4)}`
      : `param:${tool.type}:${effectiveRadius.toFixed(4)}:${defaultFluteLen.toFixed(2)}:${tool.cornerRadius ?? ''}:${tool.tipAngleDeg ?? ''}`;
    const cached = profileCache.get(key);
    if (cached) return cached;

    if (profile) {
      const packed = packAxialProfile(profile, effectiveRadius);
      if (packed) {
        const kind = 2 + packedProfiles.length;
        packedProfiles.push(packed.bins);
        const entry = { kind, height: packed.height };
        profileCache.set(key, entry);
        return entry;
      }
    }

    const paramBins = buildParametricAxialProfile(tool, effectiveRadius, defaultFluteLen, AXIAL_PROFILE_BINS);
    if (!paramBins) return null;
    const kind = 2 + packedProfiles.length;
    packedProfiles.push(paramBins);
    const entry = { kind, height: defaultFluteLen };
    profileCache.set(key, entry);
    return entry;
  };

  const out: EncodedVoxelSeg[] = [];
  const pushPair = (a: Vec8, b: Vec8, tool: IgmTool, usedFallbackTool: boolean) => {
    const radius = Math.max(0.05, (tool.diameter || 6) / 2);
    const defaultFluteLen = Math.max(radius * 2, tool.length || 40);
    const custom = resolveProfile(tool, usedFallbackTool, radius, defaultFluteLen);
    const fluteLen = custom ? custom.height : defaultFluteLen;
    const toolKind = custom ? custom.kind : tool.type === 'ball' ? 1 : 0;
    const ax0 = computeToolAxisFromAngles(a);
    const ax1 = computeToolAxisFromAngles(b);
    const axMid = { x: ax0.x + ax1.x, y: ax0.y + ax1.y, z: ax0.z + ax1.z };
    const len = Math.hypot(axMid.x, axMid.y, axMid.z) || 1;
    out.push({
      p0: { x: a.x, y: a.y, z: a.z },
      p1: { x: b.x, y: b.y, z: b.z },
      axis: { x: axMid.x / len, y: axMid.y / len, z: axMid.z / len },
      radius,
      fluteLen,
      toolKind,
    });
  };

  const lerpVec8 = (a: Vec8, b: Vec8, t: number): Vec8 => {
    const pt: Vec8 = {
      x: a.x + (b.x - a.x) * t,
      y: a.y + (b.y - a.y) * t,
      z: a.z + (b.z - a.z) * t,
    };
    if (a.a !== undefined || b.a !== undefined) pt.a = (a.a ?? 0) + ((b.a ?? a.a ?? 0) - (a.a ?? 0)) * t;
    if (a.b !== undefined || b.b !== undefined) pt.b = (a.b ?? 0) + ((b.b ?? a.b ?? 0) - (a.b ?? 0)) * t;
    if (a.c !== undefined || b.c !== undefined) pt.c = (a.c ?? 0) + ((b.c ?? a.c ?? 0) - (a.c ?? 0)) * t;
    return pt;
  };

  for (let i = 0; i < limit; i++) {
    const seg = rawCuts[i]!;
    const mappedTool = seg.toolNumber !== undefined ? toolMap.get(seg.toolNumber) : undefined;
    const tool = mappedTool ?? fallbackTool;
    const usedFallbackTool = mappedTool === undefined;
    const segFrac = i === fullCount && partial > 1e-6 && partial < 1 ? partial : 1;
    if (seg.type === 'line') {
      const endPt = segFrac < 1 ? lerpVec8(seg.start, seg.end, segFrac) : seg.end;
      pushPair(seg.start, endPt, tool, usedFallbackTool);
    } else if (seg.type === 'arc') {
      const pts = tessellateArc3D(seg, tol);
      const maxK = segFrac < 1 ? Math.max(1, Math.ceil((pts.length - 1) * segFrac)) : pts.length - 1;
      for (let k = 0; k < maxK; k++) pushPair(pts[k]!, pts[k + 1]!, tool, usedFallbackTool);
    } else if (seg.type === 'bezier' || seg.type === 'spline') {
      const pts = seg.type === 'bezier' ? sampleBezier(seg, 20) : sampleSpline(seg, 28);
      const maxK = segFrac < 1 ? Math.max(1, Math.ceil((pts.length - 1) * segFrac)) : pts.length - 1;
      for (let k = 0; k < maxK; k++) pushPair(pts[k]!, pts[k + 1]!, tool, usedFallbackTool);
    }
  }

  const profileRadii = new Float32Array(Math.max(1, packedProfiles.length) * AXIAL_PROFILE_BINS);
  for (let i = 0; i < packedProfiles.length; i++) {
    profileRadii.set(packedProfiles[i]!, i * AXIAL_PROFILE_BINS);
  }
  return { segs: out, profileRadii };
}

function evaluateCpuSdfFallback(
  origin: Vec3,
  voxelSize: number,
  nx: number,
  ny: number,
  nz: number,
  stock: StockDomain,
  segs: readonly EncodedVoxelSeg[],
  profileRadii: Float32Array,
): Float32Array {
  const nxy = nx * ny;
  const sdf = new Float32Array(nxy * nz);
  const cx = (stock.minX + stock.maxX) * 0.5;
  const cy = (stock.minY + stock.maxY) * 0.5;
  const cz = (stock.minZ + stock.maxZ) * 0.5;
  const hx = (stock.maxX - stock.minX) * 0.5;
  const hy = (stock.maxY - stock.minY) * 0.5;
  const hz = (stock.maxZ - stock.minZ) * 0.5;

  // Init stock SDF (box or cylinder along X / Y / Z — mirrors INIT_VOXEL_STOCK_WGSL)
  const stockKind = stock.stockKind;
  const cylHalfH = stockKind === 1 ? hx : stockKind === 2 ? hy : hz;
  const cylR = stockKind === 1 ? Math.max(hy, hz) : stockKind === 2 ? Math.max(hx, hz) : Math.max(hx, hy);
  for (let iz = 0; iz < nz; iz++) {
    const wz = origin.z + iz * voxelSize;
    const zOff = iz * nxy;
    for (let iy = 0; iy < ny; iy++) {
      const wy = origin.y + iy * voxelSize;
      const yzOff = zOff + iy * nx;
      for (let ix = 0; ix < nx; ix++) {
        const wx = origin.x + ix * voxelSize;
        if (stockKind === 0) {
          const dx = Math.abs(wx - cx) - hx;
          const dy = Math.abs(wy - cy) - hy;
          const dz = Math.abs(wz - cz) - hz;
          sdf[yzOff + ix] =
            Math.hypot(Math.max(dx, 0), Math.max(dy, 0), Math.max(dz, 0)) +
            Math.min(Math.max(dx, dy, dz), 0);
        } else {
          const ox = wx - cx;
          const oy = wy - cy;
          const oz = wz - cz;
          let axial: number;
          let radial: number;
          if (stockKind === 1) {
            axial = Math.abs(ox);
            radial = Math.hypot(oy, oz);
          } else if (stockKind === 2) {
            axial = Math.abs(oy);
            radial = Math.hypot(ox, oz);
          } else {
            axial = Math.abs(oz);
            radial = Math.hypot(ox, oy);
          }
          const qx = radial - cylR;
          const qy = axial - cylHalfH;
          sdf[yzOff + ix] = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0);
        }
      }
    }
  }

  // Carve segments
  const pad = voxelSize * 1.5;
  for (const s of segs) {
    const r = s.radius;
    const h = s.fluteLen;
    const ax = s.axis;
    const top0x = s.p0.x + ax.x * h;
    const top0y = s.p0.y + ax.y * h;
    const top0z = s.p0.z + ax.z * h;
    const top1x = s.p1.x + ax.x * h;
    const top1y = s.p1.y + ax.y * h;
    const top1z = s.p1.z + ax.z * h;

    const ix0 = Math.max(0, Math.floor((Math.min(s.p0.x, s.p1.x, top0x, top1x) - r - pad - origin.x) / voxelSize));
    const ix1 = Math.min(nx - 1, Math.ceil((Math.max(s.p0.x, s.p1.x, top0x, top1x) + r + pad - origin.x) / voxelSize));
    const iy0 = Math.max(0, Math.floor((Math.min(s.p0.y, s.p1.y, top0y, top1y) - r - pad - origin.y) / voxelSize));
    const iy1 = Math.min(ny - 1, Math.ceil((Math.max(s.p0.y, s.p1.y, top0y, top1y) + r + pad - origin.y) / voxelSize));
    const iz0 = Math.max(0, Math.floor((Math.min(s.p0.z, s.p1.z, top0z, top1z) - r - pad - origin.z) / voxelSize));
    const iz1 = Math.min(nz - 1, Math.ceil((Math.max(s.p0.z, s.p1.z, top0z, top1z) + r + pad - origin.z) / voxelSize));

    const vx = s.p1.x - s.p0.x;
    const vy = s.p1.y - s.p0.y;
    const vz = s.p1.z - s.p0.z;
    const vLenSq = vx * vx + vy * vy + vz * vz;
    const segDotAx = vx * ax.x + vy * ax.y + vz * ax.z;
    const isAxialPlunge = vLenSq > 1e-8 && Math.abs(segDotAx) >= 0.999 * Math.sqrt(vLenSq);
    const pBot = segDotAx < 0 ? s.p1 : s.p0;
    const pTop = segDotAx < 0 ? s.p0 : s.p1;

    const sampleProfAt = (kind: number, axialVal: number): number => {
      const pBase = (kind - 2) * AXIAL_PROFILE_BINS;
      const clampedAx = Math.max(0, Math.min(h, axialVal));
      const u = (clampedAx / Math.max(h, 1e-4)) * (AXIAL_PROFILE_BINS - 1);
      const i0 = Math.min(Math.floor(u), AXIAL_PROFILE_BINS - 1);
      const i1 = Math.min(i0 + 1, AXIAL_PROFILE_BINS - 1);
      const frac = u - i0;
      return profileRadii[pBase + i0]! * (1 - frac) + profileRadii[pBase + i1]! * frac;
    };

    const sampleMaxR = (kind: number, aLo: number, aHi: number): number => {
      if (kind === 0) return r;
      if (kind === 1) {
        const hi = Math.max(0, Math.min(h, aHi));
        if (hi >= r) return r;
        const d = r - hi;
        return Math.sqrt(Math.max(0, r * r - d * d));
      }
      const lo = Math.max(0, Math.min(h, aLo));
      const hi = Math.max(lo, Math.min(h, aHi));
      let maxR = Math.max(sampleProfAt(kind, lo), sampleProfAt(kind, hi));
      const pBase = (kind - 2) * AXIAL_PROFILE_BINS;
      const invH = (AXIAL_PROFILE_BINS - 1) / Math.max(h, 1e-4);
      const iStart = Math.min(Math.ceil(lo * invH), AXIAL_PROFILE_BINS - 1);
      const iEnd = Math.min(Math.floor(hi * invH), AXIAL_PROFILE_BINS - 1);
      for (let bi = iStart; bi <= iEnd; bi++) {
        const rb = profileRadii[pBase + bi]!;
        if (rb > maxR) maxR = rb;
      }
      return maxR;
    };

    for (let iz = iz0; iz <= iz1; iz++) {
      const wz = origin.z + iz * voxelSize;
      const zOff = iz * nxy;
      for (let iy = iy0; iy <= iy1; iy++) {
        const wy = origin.y + iy * voxelSize;
        const yzOff = zOff + iy * nx;
        for (let ix = ix0; ix <= ix1; ix++) {
          const wx = origin.x + ix * voxelSize;
          let dTool: number;
          if (isAxialPlunge) {
            const relBX = wx - pBot.x;
            const relBY = wy - pBot.y;
            const relBZ = wz - pBot.z;
            const aHi = relBX * ax.x + relBY * ax.y + relBZ * ax.z;
            const aLo = (wx - pTop.x) * ax.x + (wy - pTop.y) * ax.y + (wz - pTop.z) * ax.z;
            const radial = Math.hypot(relBX - ax.x * aHi, relBY - ax.y * aHi, relBZ - ax.z * aHi);
            const rSwept =
              aHi < 0
                ? s.toolKind >= 2
                  ? sampleProfAt(s.toolKind, 0)
                  : s.toolKind === 1
                    ? 0
                    : r
                : aLo > h
                  ? s.toolKind >= 2
                    ? sampleProfAt(s.toolKind, h)
                    : r
                  : sampleMaxR(s.toolKind, Math.max(0, aLo), Math.min(h, aHi));
            const dRad = radial - rSwept;
            const dAx = Math.max(-aHi, aLo - h);
            dTool = Math.hypot(Math.max(dRad, 0), Math.max(dAx, 0)) + Math.min(Math.max(dRad, dAx), 0);
          } else {
            const t =
              vLenSq > 1e-8
                ? Math.max(0, Math.min(1, ((wx - s.p0.x) * vx + (wy - s.p0.y) * vy + (wz - s.p0.z) * vz) / vLenSq))
                : 0;
            const relX = wx - (s.p0.x + vx * t);
            const relY = wy - (s.p0.y + vy * t);
            const relZ = wz - (s.p0.z + vz * t);
            const axial = relX * ax.x + relY * ax.y + relZ * ax.z;
            const radX = relX - ax.x * axial;
            const radY = relY - ax.y * axial;
            const radZ = relZ - ax.z * axial;
            const radial = Math.hypot(radX, radY, radZ);

            if (s.toolKind >= 2) {
              const rAtZ = sampleProfAt(s.toolKind, axial);
              const dRad = radial - rAtZ;
              const dAx = Math.max(-axial, axial - h);
              dTool = Math.hypot(Math.max(dRad, 0), Math.max(dAx, 0)) + Math.min(Math.max(dRad, dAx), 0);
            } else if (s.toolKind === 1) {
              const ch = Math.max(r, Math.min(Math.max(r, h), axial));
              dTool = Math.hypot(relX - ax.x * ch, relY - ax.y * ch, relZ - ax.z * ch) - r;
            } else {
              const dRad = radial - r;
              const dAx = Math.max(-axial, axial - h);
              dTool = Math.hypot(Math.max(dRad, 0), Math.max(dAx, 0)) + Math.min(Math.max(dRad, dAx), 0);
            }
          }

          if (dTool < pad) {
            const cell = yzOff + ix;
            const carved = -dTool;
            if (carved > sdf[cell]!) sdf[cell] = carved;
          }
        }
      }
    }
  }
  return sdf;
}

async function evaluateWebGpuSdf(
  device: GpuDeviceLike,
  initPipeline: GpuPipelineLike,
  carvePipeline: GpuPipelineLike,
  origin: Vec3,
  voxelSize: number,
  nx: number,
  ny: number,
  nz: number,
  stock: StockDomain,
  segs: readonly EncodedVoxelSeg[],
  profileRadii: Float32Array,
): Promise<Float32Array> {
  const totalVoxels = nx * ny * nz;
  const gridBytes = totalVoxels * 4;

  // GridUniforms: 64 bytes (16 * 4)
  const uBuf = new ArrayBuffer(64);
  const uf = new Float32Array(uBuf);
  const uu = new Uint32Array(uBuf);
  uf[0] = origin.x;
  uf[1] = origin.y;
  uf[2] = origin.z;
  uf[3] = voxelSize;
  uu[4] = nx;
  uu[5] = ny;
  uu[6] = nz;
  uu[7] = segs.length;
  uf[8] = stock.minX;
  uf[9] = stock.minY;
  uf[10] = stock.minZ;
  uu[11] = stock.stockKind;
  uf[12] = stock.maxX;
  uf[13] = stock.maxY;
  uf[14] = stock.maxZ;
  uf[15] = SDF_SCALE;

  // VoxelCutSeg: 48 bytes (12 * 4)
  const segBuf = new ArrayBuffer(Math.max(48, segs.length * 48));
  const sf = new Float32Array(segBuf);
  const su = new Uint32Array(segBuf);
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i]!;
    const o = i * 12;
    sf[o + 0] = s.p0.x;
    sf[o + 1] = s.p0.y;
    sf[o + 2] = s.p0.z;
    sf[o + 3] = s.radius;
    sf[o + 4] = s.p1.x;
    sf[o + 5] = s.p1.y;
    sf[o + 6] = s.p1.z;
    sf[o + 7] = s.fluteLen;
    sf[o + 8] = s.axis.x;
    sf[o + 9] = s.axis.y;
    sf[o + 10] = s.axis.z;
    su[o + 11] = s.toolKind;
  }

  const gpuUniform = device.createBuffer({
    size: 64,
    usage: GPU_BUFFER_USAGE.UNIFORM | GPU_BUFFER_USAGE.COPY_DST,
  });
  const gpuSegs = device.createBuffer({
    size: segBuf.byteLength,
    usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST,
  });
  const gpuProfiles = device.createBuffer({
    size: profileRadii.byteLength,
    usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST,
  });
  const gpuSdf = device.createBuffer({
    size: gridBytes,
    usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_SRC,
  });
  const gpuReadback = device.createBuffer({
    size: gridBytes,
    usage: GPU_BUFFER_USAGE.MAP_READ | GPU_BUFFER_USAGE.COPY_DST,
  });

  device.queue.writeBuffer(gpuUniform, 0, uBuf);
  device.queue.writeBuffer(gpuSegs, 0, segBuf);
  device.queue.writeBuffer(gpuProfiles, 0, profileRadii);

  const initBG = device.createBindGroup({
    layout: initPipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: gpuUniform } },
      { binding: 1, resource: { buffer: gpuSdf } },
    ],
  });
  const carveBG = device.createBindGroup({
    layout: carvePipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: gpuUniform } },
      { binding: 1, resource: { buffer: gpuSegs } },
      { binding: 2, resource: { buffer: gpuSdf } },
      { binding: 3, resource: { buffer: gpuProfiles } },
    ],
  });

  const encoder = device.createCommandEncoder();
  const initPass = encoder.beginComputePass();
  initPass.setPipeline(initPipeline);
  initPass.setBindGroup(0, initBG);
  initPass.dispatchWorkgroups(Math.ceil(nx / 4), Math.ceil(ny / 4), Math.ceil(nz / 4));
  initPass.end();

  if (segs.length > 0) {
    const carvePass = encoder.beginComputePass();
    carvePass.setPipeline(carvePipeline);
    carvePass.setBindGroup(0, carveBG);
    carvePass.dispatchWorkgroups(Math.ceil(segs.length / 64));
    carvePass.end();
  }

  encoder.copyBufferToBuffer(gpuSdf, 0, gpuReadback, 0, gridBytes);
  device.queue.submit([encoder.finish()]);

  await gpuReadback.mapAsync(GPU_MAP_MODE_READ);
  const mapped = new Int32Array(gpuReadback.getMappedRange().slice(0));
  gpuReadback.unmap();

  gpuUniform.destroy();
  gpuSegs.destroy();
  gpuProfiles.destroy();
  gpuSdf.destroy();
  gpuReadback.destroy();

  const out = new Float32Array(totalVoxels);
  const invScale = 1 / SDF_SCALE;
  for (let i = 0; i < totalVoxels; i++) {
    out[i] = mapped[i]! * invScale;
  }
  return out;
}

const CUBE_EDGES: ReadonlyArray<[number, number]> = [
  [0, 1], [2, 3], [4, 5], [6, 7],
  [0, 2], [1, 3], [4, 6], [5, 7],
  [0, 4], [1, 5], [2, 6], [3, 7],
];

const CORNER_OFFSETS: ReadonlyArray<[number, number, number]> = [
  [0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0],
  [0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1],
];

/**
 * Extracts an outward-oriented mesh using Sharp Dual Contouring (QEF tangent-plane
 * projection) so 90° stock edges & corners snap sharply without Surface Nets rounding,
 * while preserving smooth shading on curved milled pockets and cylindrical surfaces.
 */
function extractDualContouringMesh(
  sdf: Float32Array,
  origin: Vec3,
  voxelSize: number,
  nx: number,
  ny: number,
  nz: number,
): MeshGeometryData {
  const nxy = nx * ny;
  const cxN = nx - 1;
  const cyN = ny - 1;
  const czN = nz - 1;
  const cellVertIndex = new Int32Array(cxN * cyN * czN);
  cellVertIndex.fill(-1);

  const cellPos: number[] = [];
  const cellGrad: number[] = [];

  const sampleGrid = (ix: number, iy: number, iz: number): number => {
    const x = Math.max(0, Math.min(nx - 1, ix));
    const y = Math.max(0, Math.min(ny - 1, iy));
    const z = Math.max(0, Math.min(nz - 1, iz));
    return sdf[x + y * nx + z * nxy]!;
  };

  const sampleTrilinear = (fx: number, fy: number, fz: number): number => {
    const x0 = Math.max(0, Math.min(nx - 2, Math.floor(fx)));
    const y0 = Math.max(0, Math.min(ny - 2, Math.floor(fy)));
    const z0 = Math.max(0, Math.min(nz - 2, Math.floor(fz)));
    const tx = Math.max(0, Math.min(1, fx - x0));
    const ty = Math.max(0, Math.min(1, fy - y0));
    const tz = Math.max(0, Math.min(1, fz - z0));
    const c000 = sampleGrid(x0, y0, z0);
    const c100 = sampleGrid(x0 + 1, y0, z0);
    const c010 = sampleGrid(x0, y0 + 1, z0);
    const c110 = sampleGrid(x0 + 1, y0 + 1, z0);
    const c001 = sampleGrid(x0, y0, z0 + 1);
    const c101 = sampleGrid(x0 + 1, y0, z0 + 1);
    const c011 = sampleGrid(x0, y0 + 1, z0 + 1);
    const c111 = sampleGrid(x0 + 1, y0 + 1, z0 + 1);
    const c00 = c000 + (c100 - c000) * tx;
    const c10 = c010 + (c110 - c010) * tx;
    const c01 = c001 + (c101 - c001) * tx;
    const c11 = c011 + (c111 - c011) * tx;
    const c0 = c00 + (c10 - c00) * ty;
    const c1 = c01 + (c11 - c01) * ty;
    return c0 + (c1 - c0) * tz;
  };

  const sampleNormal = (fx: number, fy: number, fz: number, out: Float32Array, off: number) => {
    const eps = 0.5;
    const gx = sampleTrilinear(fx + eps, fy, fz) - sampleTrilinear(fx - eps, fy, fz);
    const gy = sampleTrilinear(fx, fy + eps, fz) - sampleTrilinear(fx, fy - eps, fz);
    const gz = sampleTrilinear(fx, fy, fz + eps) - sampleTrilinear(fx, fy, fz - eps);
    const len = Math.hypot(gx, gy, gz) || 1;
    out[off] = gx / len;
    out[off + 1] = gy / len;
    out[off + 2] = gz / len;
  };

  // 1. Place one QEF-snapped vertex inside each sign-changing cell
  const corners = new Float32Array(8);
  const qx = new Float32Array(12);
  const qy = new Float32Array(12);
  const qz = new Float32Array(12);
  const qn = new Float32Array(36);
  const tmpN = new Float32Array(3);

  for (let iz = 0; iz < czN; iz++) {
    for (let iy = 0; iy < cyN; iy++) {
      for (let ix = 0; ix < cxN; ix++) {
        let mask = 0;
        for (let c = 0; c < 8; c++) {
          const [ox, oy, oz] = CORNER_OFFSETS[c]!;
          const v = sdf[ix + ox + (iy + oy) * nx + (iz + oz) * nxy]!;
          corners[c] = v;
          if (v < 0) mask |= 1 << c;
        }
        if (mask === 0 || mask === 255) continue;

        let sumX = 0;
        let sumY = 0;
        let sumZ = 0;
        let count = 0;
        for (const [a, b] of CUBE_EDGES) {
          const va = corners[a]!;
          const vb = corners[b]!;
          if ((va < 0) !== (vb < 0)) {
            const t = va / (va - vb);
            const oa = CORNER_OFFSETS[a]!;
            const ob = CORNER_OFFSETS[b]!;
            const ex = oa[0] + (ob[0] - oa[0]) * t;
            const ey = oa[1] + (ob[1] - oa[1]) * t;
            const ez = oa[2] + (ob[2] - oa[2]) * t;
            qx[count] = ex;
            qy[count] = ey;
            qz[count] = ez;
            sampleNormal(ix + ex, iy + ey, iz + ez, qn, count * 3);
            sumX += ex;
            sumY += ey;
            sumZ += ez;
            count++;
          }
        }
        if (count === 0) continue;

        // Mass-point start + QEF tangent-plane projection (snaps sharply to 90° edges & corners!)
        const invC = 1 / count;
        let px = sumX * invC;
        let py = sumY * invC;
        let pz = sumZ * invC;
        const step = 1.2 * invC;
        for (let iter = 0; iter < 8; iter++) {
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
          px = Math.max(0, Math.min(1, px + fx * step));
          py = Math.max(0, Math.min(1, py + fy * step));
          pz = Math.max(0, Math.min(1, pz + fz * step));
        }

        const vi = cellPos.length / 3;
        cellVertIndex[ix + iy * cxN + iz * cxN * cyN] = vi;
        cellPos.push(
          origin.x + (ix + px) * voxelSize,
          origin.y + (iy + py) * voxelSize,
          origin.z + (iz + pz) * voxelSize,
        );
        sampleNormal(ix + px, iy + py, iz + pz, tmpN, 0);
        cellGrad.push(tmpN[0]!, tmpN[1]!, tmpN[2]!);
      }
    }
  }

  // 2. Emit quads with crease-aware normals (sharp 90° edges stay crisp, curved surfaces stay smooth)
  const outPos: number[] = [];
  const outNorm: number[] = [];
  const outIdx: number[] = [];
  const smoothVertMap = new Int32Array(cellPos.length / 3);
  smoothVertMap.fill(-1);
  const CREASE_COS = 0.82; // ~35° crease threshold

  const cellAt = (ix: number, iy: number, iz: number) =>
    cellVertIndex[ix + iy * cxN + iz * cxN * cyN]!;

  const pushTri = (a: number, b: number, c: number) => {
    const ax = cellPos[a * 3]!;
    const ay = cellPos[a * 3 + 1]!;
    const az = cellPos[a * 3 + 2]!;
    const bx = cellPos[b * 3]!;
    const by = cellPos[b * 3 + 1]!;
    const bz = cellPos[b * 3 + 2]!;
    const cx = cellPos[c * 3]!;
    const cy = cellPos[c * 3 + 1]!;
    const cz = cellPos[c * 3 + 2]!;
    const e1x = bx - ax;
    const e1y = by - ay;
    const e1z = bz - az;
    const e2x = cx - ax;
    const e2y = cy - ay;
    const e2z = cz - az;
    let fnx = e1y * e2z - e1z * e2y;
    let fny = e1z * e2x - e1x * e2z;
    let fnz = e1x * e2y - e1y * e2x;
    const fLen = Math.hypot(fnx, fny, fnz);
    if (fLen < 1e-9) return;
    fnx /= fLen;
    fny /= fLen;
    fnz /= fLen;

    const verts = [a, b, c];
    for (const v of verts) {
      const gnx = cellGrad[v * 3]!;
      const gny = cellGrad[v * 3 + 1]!;
      const gnz = cellGrad[v * 3 + 2]!;
      const dot = fnx * gnx + fny * gny + fnz * gnz;
      if (dot >= CREASE_COS) {
        let mapped = smoothVertMap[v]!;
        if (mapped < 0) {
          mapped = outPos.length / 3;
          smoothVertMap[v] = mapped;
          outPos.push(cellPos[v * 3]!, cellPos[v * 3 + 1]!, cellPos[v * 3 + 2]!);
          outNorm.push(gnx, gny, gnz);
        }
        outIdx.push(mapped);
      } else {
        const sharpIdx = outPos.length / 3;
        outPos.push(cellPos[v * 3]!, cellPos[v * 3 + 1]!, cellPos[v * 3 + 2]!);
        outNorm.push(fnx, fny, fnz);
        outIdx.push(sharpIdx);
      }
    }
  };

  const emitQuad = (v0: number, v1: number, v2: number, v3: number, flip: boolean) => {
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) return;
    if (!flip) {
      pushTri(v0, v1, v2);
      pushTri(v0, v2, v3);
    } else {
      pushTri(v0, v2, v1);
      pushTri(v0, v3, v2);
    }
  };

  for (let iz = 1; iz < czN; iz++) {
    for (let iy = 1; iy < cyN; iy++) {
      for (let ix = 1; ix < cxN; ix++) {
        const s0 = sdf[ix + iy * nx + iz * nxy]!;
        const sX = sdf[ix + 1 + iy * nx + iz * nxy]!;
        if ((s0 < 0) !== (sX < 0)) {
          emitQuad(
            cellAt(ix, iy - 1, iz - 1),
            cellAt(ix, iy, iz - 1),
            cellAt(ix, iy, iz),
            cellAt(ix, iy - 1, iz),
            s0 >= 0,
          );
        }
        const sY = sdf[ix + (iy + 1) * nx + iz * nxy]!;
        if ((s0 < 0) !== (sY < 0)) {
          emitQuad(
            cellAt(ix - 1, iy, iz - 1),
            cellAt(ix - 1, iy, iz),
            cellAt(ix, iy, iz),
            cellAt(ix, iy, iz - 1),
            s0 >= 0,
          );
        }
        const sZ = sdf[ix + iy * nx + (iz + 1) * nxy]!;
        if ((s0 < 0) !== (sZ < 0)) {
          emitQuad(
            cellAt(ix - 1, iy - 1, iz),
            cellAt(ix, iy - 1, iz),
            cellAt(ix, iy, iz),
            cellAt(ix - 1, iy, iz),
            s0 >= 0,
          );
        }
      }
    }
  }

  return {
    positions: new Float32Array(outPos),
    normals: new Float32Array(outNorm),
    indices: new Uint32Array(outIdx),
  };
}

/**
 * GPU-accelerated 3D Signed Distance Field stock material-removal simulator
 * using WGSL Compute Shaders + Sharp Dual Contouring (supporting 3/4/5-axis
 * tilts and undercuts), with automatic CPU fallback when `navigator.gpu` is unavailable.
 */
export async function simulateWebGpuVoxelStockRemoval(
  doc: IgmDocument,
  options?: StockSimOptions,
): Promise<MeshGeometryData> {
  const stock = resolveStockDomain(doc, options?.stock);
  const spanX = Math.max(1, stock.maxX - stock.minX);
  const spanY = Math.max(1, stock.maxY - stock.minY);
  const spanZ = Math.max(1, stock.maxZ - stock.minZ);
  const maxSpan = Math.max(spanX, spanY, spanZ);

  // Cap dense 3D grid at 256³ (~64 MB VRAM, well within WebGPU 128 MB default storage binding)
  const res = Math.max(16, Math.min(256, Math.round(options?.resolution ?? 96)));
  const voxelSize = maxSpan / (res - 4);
  const margin = voxelSize * 2;

  const origin: Vec3 = {
    x: stock.minX - margin,
    y: stock.minY - margin,
    z: stock.minZ - margin,
  };
  const nx = Math.max(8, Math.ceil((spanX + margin * 2) / voxelSize) + 1);
  const ny = Math.max(8, Math.ceil((spanY + margin * 2) / voxelSize) + 1);
  const nz = Math.max(8, Math.ceil((spanZ + margin * 2) / voxelSize) + 1);

  if (options?.signal?.aborted) throw new Error('Simulation aborted');
  options?.onProgress?.(0.1);
  const { segs, profileRadii } = collectVoxelCutSegments(doc, options);
  const gpu = await getOrCreateVoxelPipelines();
  if (options?.signal?.aborted) throw new Error('Simulation aborted');
  options?.onProgress?.(0.25);

  const sdf = gpu
    ? await evaluateWebGpuSdf(
        gpu.device,
        gpu.initPipeline,
        gpu.carvePipeline,
        origin,
        voxelSize,
        nx,
        ny,
        nz,
        stock,
        segs,
        profileRadii,
      )
    : evaluateCpuSdfFallback(origin, voxelSize, nx, ny, nz, stock, segs, profileRadii);

  if (options?.signal?.aborted) throw new Error('Simulation aborted');
  options?.onProgress?.(0.7);
  const mesh = extractDualContouringMesh(sdf, origin, voxelSize, nx, ny, nz);
  options?.onProgress?.(1);
  return mesh;
}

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
  SdfVolumeDescriptor,
  StockSimOptions,
  Vec3,
} from '@kmxcnc/viewer-3d';
import { buildParametricAxialProfile } from '@kmxcnc/viewer-3d/theme';
import { simulateWebGpuVoxelStockRemoval } from '../../webgpu-voxel-sdf/src/webgpu-voxel-sim.js';
import {
  CARVE_VOXEL_SDF_WGSL,
  INIT_VOXEL_STOCK_WGSL,
  PACK_SDF_F16_WGSL,
} from './compute-shader.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
type GpuDeviceLike = any;
type GpuPipelineLike = any;
type GpuBufferLike = any;
type GpuTextureLike = any;
/* eslint-enable @typescript-eslint/no-explicit-any */

const GPU_BUFFER_USAGE = {
  COPY_SRC: 0x0004,
  COPY_DST: 0x0008,
  UNIFORM: 0x0040,
  STORAGE: 0x0080,
} as const;

const GPU_TEXTURE_USAGE = {
  COPY_DST: 0x0002,
  TEXTURE_BINDING: 0x0004,
} as const;

const SDF_SCALE = 10000;
const AXIAL_PROFILE_BINS = 64;
const DEG_TO_RAD = Math.PI / 180;
const DEFAULT_TOOL: IgmTool = { number: 1, type: 'flat', diameter: 6, length: 40 };

interface StockDomain {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
  stockKind: number;
}

interface EncodedSeg {
  p0: Vec3;
  p1: Vec3;
  axis: Vec3;
  radius: number;
  fluteLen: number;
  toolKind: number;
}

interface DevicePipelines {
  initPipeline: GpuPipelineLike;
  carvePipeline: GpuPipelineLike;
  packPipeline: GpuPipelineLike;
  uniformBuf: GpuBufferLike;
  packUniformBuf: GpuBufferLike;
}

interface CachedVolumeBuffers {
  device: GpuDeviceLike;
  nx: number;
  ny: number;
  nz: number;
  bytesPerRow: number;
  sdfBuf: GpuBufferLike;
  packedBuf: GpuBufferLike;
  tex3d: GpuTextureLike;
  segBuf: GpuBufferLike | null;
  segBufBytes: number;
  profileBuf: GpuBufferLike | null;
  profileBufBytes: number;
}

const pipelineCache = new WeakMap<object, DevicePipelines>();
let cachedVolume: CachedVolumeBuffers | null = null;
const retiredTextures = new Set<GpuTextureLike>();

function retireTextureLater(tex: GpuTextureLike | null | undefined): void {
  if (!tex) return;
  retiredTextures.add(tex);
  if (typeof globalThis.setTimeout === 'function') {
    globalThis.setTimeout(() => {
      if (retiredTextures.delete(tex)) {
        tex.destroy?.();
      }
    }, 250);
  }
}

export function disposeWebGpuRaymarchResources(): void {
  for (const tex of retiredTextures) {
    tex?.destroy?.();
  }
  retiredTextures.clear();
  if (cachedVolume) {
    cachedVolume.sdfBuf?.destroy?.();
    cachedVolume.packedBuf?.destroy?.();
    cachedVolume.tex3d?.destroy?.();
    cachedVolume.segBuf?.destroy?.();
    cachedVolume.profileBuf?.destroy?.();
    cachedVolume = null;
  }
}

function getOrCreatePipelines(device: GpuDeviceLike): DevicePipelines {
  const existing = pipelineCache.get(device);
  if (existing) return existing;

  const initPipeline = device.createComputePipeline({
    layout: 'auto',
    compute: {
      module: device.createShaderModule({ code: INIT_VOXEL_STOCK_WGSL }),
      entryPoint: 'cs_init',
    },
  });
  const carvePipeline = device.createComputePipeline({
    layout: 'auto',
    compute: {
      module: device.createShaderModule({ code: CARVE_VOXEL_SDF_WGSL }),
      entryPoint: 'cs_carve',
    },
  });
  const packPipeline = device.createComputePipeline({
    layout: 'auto',
    compute: {
      module: device.createShaderModule({ code: PACK_SDF_F16_WGSL }),
      entryPoint: 'cs_pack_f16',
    },
  });
  const uniformBuf = device.createBuffer({
    size: 64,
    usage: GPU_BUFFER_USAGE.UNIFORM | GPU_BUFFER_USAGE.COPY_DST,
  });
  const packUniformBuf = device.createBuffer({
    size: 32,
    usage: GPU_BUFFER_USAGE.UNIFORM | GPU_BUFFER_USAGE.COPY_DST,
  });

  const created: DevicePipelines = {
    initPipeline,
    carvePipeline,
    packPipeline,
    uniformBuf,
    packUniformBuf,
  };
  pipelineCache.set(device, created);
  return created;
}

function getOrCreateVolumeBuffers(
  device: GpuDeviceLike,
  nx: number,
  ny: number,
  nz: number,
): CachedVolumeBuffers {
  if (
    cachedVolume &&
    cachedVolume.device === device &&
    cachedVolume.nx === nx &&
    cachedVolume.ny === ny &&
    cachedVolume.nz === nz
  ) {
    return cachedVolume;
  }
  if (cachedVolume) {
    cachedVolume.sdfBuf?.destroy?.();
    cachedVolume.packedBuf?.destroy?.();
    cachedVolume.segBuf?.destroy?.();
    cachedVolume.profileBuf?.destroy?.();
    // Defer destroying the previous 3D texture until the renderer has swapped its bind group
    // and any in-flight rAF frame referencing the old texture has finished.
    retireTextureLater(cachedVolume.tex3d);
    cachedVolume = null;
  }

  const bytesPerRow = Math.ceil((nx * 2) / 256) * 256;
  const sdfBuf = device.createBuffer({
    size: nx * ny * nz * 4,
    usage: GPU_BUFFER_USAGE.STORAGE,
  });
  const packedBuf = device.createBuffer({
    size: bytesPerRow * ny * nz,
    usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_SRC,
  });
  const tex3d = device.createTexture({
    size: { width: nx, height: ny, depthOrArrayLayers: nz },
    dimension: '3d',
    format: 'r16float',
    usage: GPU_TEXTURE_USAGE.TEXTURE_BINDING | GPU_TEXTURE_USAGE.COPY_DST,
  });

  cachedVolume = {
    device,
    nx,
    ny,
    nz,
    bytesPerRow,
    sdfBuf,
    packedBuf,
    tex3d,
    segBuf: null,
    segBufBytes: 0,
    profileBuf: null,
    profileBufBytes: 0,
  };
  return cachedVolume;
}

function resolveStockDomain(doc: IgmDocument, stockOpt?: IgmStock): StockDomain {
  const stock = stockOpt ?? doc.stock;
  if (stock?.type === 'box') {
    return {
      minX: Math.min(stock.min.x, stock.max.x),
      maxX: Math.max(stock.min.x, stock.max.x),
      minY: Math.min(stock.min.y, stock.max.y),
      maxY: Math.max(stock.min.y, stock.max.y),
      minZ: Math.min(stock.min.z, stock.max.z),
      maxZ: Math.max(stock.min.z, stock.max.z),
      stockKind: 0,
    };
  }
  if (stock?.type === 'cylinder') {
    const r = Math.max(0.5, stock.radius);
    const halfH = Math.max(0.5, stock.height * 0.5);
    const { x, y, z } = stock.center;
    if (stock.axis === 'X') {
      return { minX: x - halfH, maxX: x + halfH, minY: y - r, maxY: y + r, minZ: z - r, maxZ: z + r, stockKind: 1 };
    }
    if (stock.axis === 'Y') {
      return { minX: x - r, maxX: x + r, minY: y - halfH, maxY: y + halfH, minZ: z - r, maxZ: z + r, stockKind: 2 };
    }
    return { minX: x - r, maxX: x + r, minY: y - r, maxY: y + r, minZ: z - halfH, maxZ: z + halfH, stockKind: 3 };
  }
  const b = doc.bounds;
  if (b && !b.empty) {
    const pad = 5;
    return {
      minX: b.min.x - pad,
      maxX: b.max.x + pad,
      minY: b.min.y - pad,
      maxY: b.max.y + pad,
      minZ: Math.min(b.min.z - 2, -10),
      maxZ: Math.max(b.max.z, 0),
      stockKind: 0,
    };
  }
  return { minX: -50, maxX: 50, minY: -50, maxY: 50, minZ: -20, maxZ: 0, stockKind: 0 };
}

function computeToolAxisFromAngles(p: Vec8): Vec3 {
  let ax = 0;
  let ay = 0;
  let az = 1;
  const aRad = (p.a ?? 0) * DEG_TO_RAD;
  const bRad = (p.b ?? 0) * DEG_TO_RAD;
  const cRad = (p.c ?? 0) * DEG_TO_RAD;
  if (Math.abs(aRad) > 1e-6) {
    const ca = Math.cos(aRad);
    const sa = Math.sin(aRad);
    const ny = ay * ca - az * sa;
    const nz = ay * sa + az * ca;
    ay = ny;
    az = nz;
  }
  if (Math.abs(bRad) > 1e-6) {
    const cb = Math.cos(bRad);
    const sb = Math.sin(bRad);
    const nx = ax * cb + az * sb;
    const nz = -ax * sb + az * cb;
    ax = nx;
    az = nz;
  }
  if (Math.abs(cRad) > 1e-6) {
    const cc = Math.cos(cRad);
    const sc = Math.sin(cRad);
    const nx = ax * cc - ay * sc;
    const ny = ax * sc + ay * cc;
    ax = nx;
    ay = ny;
  }
  const len = Math.hypot(ax, ay, az) || 1;
  return { x: ax / len, y: ay / len, z: az / len };
}

function tessellateArc3D(arc: ArcSegment, tolMm: number): Vec8[] {
  const { start, end, center, clockwise, plane } = arc;
  const get2 = (p: Vec8): [number, number] =>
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
    if (start.a !== undefined || end.a !== undefined) base.a = (start.a ?? 0) + ((end.a ?? 0) - (start.a ?? 0)) * t;
    if (start.b !== undefined || end.b !== undefined) base.b = (start.b ?? 0) + ((end.b ?? 0) - (start.b ?? 0)) * t;
    if (start.c !== undefined || end.c !== undefined) base.c = (start.c ?? 0) + ((end.c ?? 0) - (start.c ?? 0)) * t;
    pts.push(base);
  }
  return pts;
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

function collectCutSegments(
  doc: IgmDocument,
  options?: StockSimOptions,
): { segs: EncodedSeg[]; profileRadii: Float32Array } {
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

  const out: EncodedSeg[] = [];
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
      pushPair(seg.start, segFrac < 1 ? lerpVec8(seg.start, seg.end, segFrac) : seg.end, tool, usedFallbackTool);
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

/**
 * Zero-readback, 0-triangle Direct GPU Raymarching SDF stock simulator.
 * Runs `cs_init` -> `cs_carve` -> `cs_pack_f16` -> `copyBufferToTexture` entirely
 * on the shared `GPUDevice` and returns a `SdfVolumeDescriptor` for `NativeWebGpuRenderer`.
 */
export async function simulateWebGpuRaymarchVolume(
  device: GpuDeviceLike,
  doc: IgmDocument,
  options?: StockSimOptions,
): Promise<SdfVolumeDescriptor | null> {
  if (!device) return null;
  const stock = resolveStockDomain(doc, options?.stock);
  const spanX = Math.max(1, stock.maxX - stock.minX);
  const spanY = Math.max(1, stock.maxY - stock.minY);
  const spanZ = Math.max(1, stock.maxZ - stock.minZ);
  const maxSpan = Math.max(spanX, spanY, spanZ);

  // Up to 304³ (r16float texture = 56 MB, i32 sdfBuf = 112 MB < 128 MB default WebGPU limit)
  const res = Math.max(24, Math.min(304, Math.round(options?.resolution ?? 160)));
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
  options?.onProgress?.(0.15);

  const { segs, profileRadii } = collectCutSegments(doc, options);
  const pipes = getOrCreatePipelines(device);
  const volBufs = getOrCreateVolumeBuffers(device, nx, ny, nz);

  // GridUniforms: 64 bytes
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

  // PackUniforms: 32 bytes
  const pBuf = new ArrayBuffer(32);
  const pf = new Float32Array(pBuf);
  const pu = new Uint32Array(pBuf);
  pu[0] = nx;
  pu[1] = ny;
  pu[2] = nz;
  pu[3] = volBufs.bytesPerRow / 4;
  pf[4] = 1 / SDF_SCALE;

  // VoxelCutSeg: 48 bytes per segment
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

  // Reuse/grow segment & profile storage buffers (safe across all WebGPU drivers, zero alloc per scrub)
  if (!volBufs.segBuf || volBufs.segBufBytes < segBuf.byteLength) {
    volBufs.segBuf?.destroy?.();
    volBufs.segBufBytes = Math.max(4096, segBuf.byteLength);
    volBufs.segBuf = device.createBuffer({
      size: volBufs.segBufBytes,
      usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST,
    });
  }
  if (!volBufs.profileBuf || volBufs.profileBufBytes < profileRadii.byteLength) {
    volBufs.profileBuf?.destroy?.();
    volBufs.profileBufBytes = Math.max(1024, profileRadii.byteLength);
    volBufs.profileBuf = device.createBuffer({
      size: volBufs.profileBufBytes,
      usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST,
    });
  }
  const gpuSegs = volBufs.segBuf;
  const gpuProfiles = volBufs.profileBuf;

  device.queue.writeBuffer(pipes.uniformBuf, 0, uBuf);
  device.queue.writeBuffer(pipes.packUniformBuf, 0, pBuf);
  device.queue.writeBuffer(gpuSegs, 0, segBuf);
  device.queue.writeBuffer(gpuProfiles, 0, profileRadii);

  const initBG = device.createBindGroup({
    layout: pipes.initPipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: pipes.uniformBuf } },
      { binding: 1, resource: { buffer: volBufs.sdfBuf } },
    ],
  });
  const carveBG = device.createBindGroup({
    layout: pipes.carvePipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: pipes.uniformBuf } },
      { binding: 1, resource: { buffer: gpuSegs } },
      { binding: 2, resource: { buffer: volBufs.sdfBuf } },
      { binding: 3, resource: { buffer: gpuProfiles } },
    ],
  });
  const packBG = device.createBindGroup({
    layout: pipes.packPipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: pipes.packUniformBuf } },
      { binding: 1, resource: { buffer: volBufs.sdfBuf } },
      { binding: 2, resource: { buffer: volBufs.packedBuf } },
    ],
  });

  const encoder = device.createCommandEncoder();

  const initPass = encoder.beginComputePass();
  initPass.setPipeline(pipes.initPipeline);
  initPass.setBindGroup(0, initBG);
  initPass.dispatchWorkgroups(Math.ceil(nx / 4), Math.ceil(ny / 4), Math.ceil(nz / 4));
  initPass.end();

  if (segs.length > 0) {
    const carvePass = encoder.beginComputePass();
    carvePass.setPipeline(pipes.carvePipeline);
    carvePass.setBindGroup(0, carveBG);
    carvePass.dispatchWorkgroups(Math.ceil(segs.length / 64));
    carvePass.end();
  }

  const pairsX = Math.ceil(nx / 2);
  const packPass = encoder.beginComputePass();
  packPass.setPipeline(pipes.packPipeline);
  packPass.setBindGroup(0, packBG);
  packPass.dispatchWorkgroups(Math.ceil(pairsX / 4), Math.ceil(ny / 4), Math.ceil(nz / 4));
  packPass.end();

  encoder.copyBufferToTexture(
    { buffer: volBufs.packedBuf, bytesPerRow: volBufs.bytesPerRow, rowsPerImage: ny },
    { texture: volBufs.tex3d },
    { width: nx, height: ny, depthOrArrayLayers: nz },
  );

  device.queue.submit([encoder.finish()]);

  options?.onProgress?.(1);

  // Align voxel centers (i + 0.5) / n so hardware trilinear sampling has zero 0.5-voxel shift
  return {
    texture: volBufs.tex3d,
    origin: {
      x: origin.x - 0.5 * voxelSize,
      y: origin.y - 0.5 * voxelSize,
      z: origin.z - 0.5 * voxelSize,
    },
    extent: {
      x: nx * voxelSize,
      y: ny * voxelSize,
      z: nz * voxelSize,
    },
    voxelSize,
    stockMin: { x: stock.minX, y: stock.minY, z: stock.minZ },
    stockMax: { x: stock.maxX, y: stock.maxY, z: stock.maxZ },
    stockKind: stock.stockKind,
  };
}

/**
 * Fallback mesh-based simulation when invoked on a WebGL renderer without a shared WebGPU device.
 */
export async function simulateWebGpuRaymarchFallbackMesh(
  doc: IgmDocument,
  options?: StockSimOptions,
): Promise<MeshGeometryData> {
  return simulateWebGpuVoxelStockRemoval(doc, options);
}

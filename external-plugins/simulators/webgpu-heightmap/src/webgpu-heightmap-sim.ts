import {
  sampleBezier,
  sampleSpline,
  type ArcSegment,
  type IgmDocument,
  type IgmStock,
  type IgmTool,
} from '@kmxcnc/igm';
import type { MeshGeometryData, RadialToolProfile, StockSimOptions, Vec3 } from '@kmxcnc/viewer-3d';
import { HEIGHTMAP_CARVE_WGSL } from './compute-shader.js';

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
const Z_QUANT_SCALE = 10000; // 0.1 µm fixed-point precision
const RADIAL_PROFILE_BINS = 96;
const DEFAULT_TOOL: IgmTool = { number: 1, type: 'flat', diameter: 6, length: 40 };

interface StockBox {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
}

interface EncodedCutSeg {
  x0: number;
  y0: number;
  z0: number;
  radius: number;
  x1: number;
  y1: number;
  z1: number;
  toolParam: number;
  toolKind: number;
}

let cachedGpuPromise: Promise<{ device: GpuDeviceLike; pipeline: GpuPipelineLike } | null> | null =
  null;

export function disposeWebGpuHeightmapResources(): void {
  const prev = cachedGpuPromise;
  cachedGpuPromise = null;
  if (prev) {
    void prev.then((res) => res?.device?.destroy?.());
  }
}

async function getOrCreateComputePipeline(): Promise<{
  device: GpuDeviceLike;
  pipeline: GpuPipelineLike;
} | null> {
  if (cachedGpuPromise) return cachedGpuPromise;
  cachedGpuPromise = (async () => {
    try {
      const gpu = (navigator as Navigator & { gpu?: { requestAdapter: () => Promise<unknown> } })
        ?.gpu;
      if (!gpu) return null;
      const adapter = (await gpu.requestAdapter()) as {
        requestDevice: () => Promise<GpuDeviceLike>;
      } | null;
      if (!adapter) return null;
      const device = await adapter.requestDevice();
      const mod = device.createShaderModule({ code: HEIGHTMAP_CARVE_WGSL });
      const pipeline = device.createComputePipeline({
        layout: 'auto',
        compute: { module: mod, entryPoint: 'cs_main' },
      });
      return { device, pipeline };
    } catch {
      return null;
    }
  })();
  return cachedGpuPromise;
}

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
      return { minX: x - halfH, maxX: x + halfH, minY: y - r, maxY: y + r, minZ: z - r, maxZ: z + r };
    }
    if (stock.axis === 'Y') {
      return { minX: x - r, maxX: x + r, minY: y - halfH, maxY: y + halfH, minZ: z - r, maxZ: z + r };
    }
    return { minX: x - r, maxX: x + r, minY: y - r, maxY: y + r, minZ: z - halfH, maxZ: z + halfH };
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
    };
  }
  return { minX: -50, maxX: 50, minY: -50, maxY: 50, minZ: -20, maxZ: 0 };
}

function encodeTool(tool: IgmTool): { radius: number; toolKind: number; toolParam: number } {
  const radius = Math.max(0.05, (tool.diameter || 6) / 2);
  if (tool.type === 'ball') return { radius, toolKind: 1, toolParam: 0 };
  if (tool.type === 'bullnose') {
    return { radius, toolKind: 2, toolParam: tool.cornerRadius ?? radius * 0.25 };
  }
  if (tool.type === 'vbit' || tool.type === 'drill') {
    const angleDeg = Math.max(5, Math.min(175, tool.tipAngleDeg ?? (tool.type === 'drill' ? 118 : 90)));
    return { radius, toolKind: 3, toolParam: Math.tan((angleDeg * Math.PI) / 360) };
  }
  return { radius, toolKind: 0, toolParam: 0 };
}

function tessellateArc(arc: ArcSegment, tolMm: number): Vec3[] {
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
  if (full) {
    sweep = clockwise ? -Math.PI * 2 : Math.PI * 2;
  } else if (clockwise && sweep >= 0) {
    sweep -= Math.PI * 2;
  } else if (!clockwise && sweep <= 0) {
    sweep += Math.PI * 2;
  }

  const maxStepAngle = 2 * Math.acos(Math.max(-1, Math.min(1, 1 - tolMm / Math.max(r, tolMm))));
  const steps = Math.max(4, Math.min(2048, Math.ceil(Math.abs(sweep) / Math.max(maxStepAngle, 0.02))));
  const pts: Vec3[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const a = a0 + sweep * t;
    const u = cx + Math.cos(a) * r;
    const v = cy + Math.sin(a) * r;
    if (plane === 'ZX') pts.push({ x: u, y: start.y + (end.y - start.y) * t, z: v });
    else if (plane === 'YZ') pts.push({ x: start.x + (end.x - start.x) * t, y: u, z: v });
    else pts.push({ x: u, y: v, z: start.z + (end.z - start.z) * t });
  }
  return pts;
}

interface CollectedHeightmapCuts {
  segs: EncodedCutSeg[];
  profileZ: Float32Array;
}

function packRadialProfileZ(profile: RadialToolProfile, effectiveRadius: number): Float32Array | null {
  const src = profile.samples;
  if (!src || src.length === 0) return null;
  const scale = profile.radius > 1e-6 ? effectiveRadius / profile.radius : 1;
  const bins = new Float32Array(RADIAL_PROFILE_BINS);
  const srcMax = src.length - 1;
  for (let i = 0; i < RADIAL_PROFILE_BINS; i++) {
    const u = (i / (RADIAL_PROFILE_BINS - 1)) * srcMax;
    const i0 = Math.min(Math.floor(u), srcMax);
    const i1 = Math.min(i0 + 1, srcMax);
    const frac = u - i0;
    bins[i] = (src[i0]! * (1 - frac) + src[i1]! * frac) * scale;
  }
  return bins;
}

function collectCutSegments(doc: IgmDocument, options?: StockSimOptions): CollectedHeightmapCuts {
  const toolMap = new Map<number, IgmTool>();
  for (const t of options?.tools ?? doc.tools ?? []) toolMap.set(t.number, t);
  const fallbackTool = options?.defaultTool ?? DEFAULT_TOOL;
  const tol = Math.max(0.01, options?.arcToleranceMm ?? 0.05);
  const progress = Math.max(0, Math.min(1, options?.progress ?? 1));

  const rawCutSegs = doc.layers
    .filter((l) => l.visible)
    .flatMap((l) => l.segments.filter((s) => s.kind === 'cut'));
  const exactCount = rawCutSegs.length * progress;
  const fullCount = Math.floor(exactCount);
  const partial = exactCount - fullCount;
  const limit = partial > 1e-6 ? Math.min(fullCount + 1, rawCutSegs.length) : fullCount;

  const packedProfiles: Float32Array[] = [];
  const profileCache = new Map<string, number>();

  const resolveTool = (
    tool: IgmTool,
    usedFallbackTool: boolean,
  ): { radius: number; toolKind: number; toolParam: number } => {
    const enc = encodeTool(tool);
    const profile =
      options?.toolProfiles?.[tool.number] ?? (usedFallbackTool ? options?.defaultToolProfile : undefined);
    if (!profile) return enc;
    const key = `${tool.number}:${usedFallbackTool ? 1 : 0}:${enc.radius.toFixed(4)}`;
    let kind = profileCache.get(key);
    if (kind === undefined) {
      const bins = packRadialProfileZ(profile, enc.radius);
      if (!bins) return enc;
      kind = 4 + packedProfiles.length;
      packedProfiles.push(bins);
      profileCache.set(key, kind);
    }
    return { radius: enc.radius, toolKind: kind, toolParam: 0 };
  };

  const out: EncodedCutSeg[] = [];
  for (let i = 0; i < limit; i++) {
    const seg = rawCutSegs[i]!;
    const mappedTool = seg.toolNumber !== undefined ? toolMap.get(seg.toolNumber) : undefined;
    const tool = mappedTool ?? fallbackTool;
    const enc = resolveTool(tool, mappedTool === undefined);
    const segFrac = i === fullCount && partial > 1e-6 && partial < 1 ? partial : 1;

    if (seg.type === 'line') {
      out.push({
        x0: seg.start.x,
        y0: seg.start.y,
        z0: seg.start.z,
        x1: seg.start.x + (seg.end.x - seg.start.x) * segFrac,
        y1: seg.start.y + (seg.end.y - seg.start.y) * segFrac,
        z1: seg.start.z + (seg.end.z - seg.start.z) * segFrac,
        ...enc,
      });
    } else if (seg.type === 'arc') {
      const pts = tessellateArc(seg, tol);
      const maxK = segFrac < 1 ? Math.max(1, Math.ceil((pts.length - 1) * segFrac)) : pts.length - 1;
      for (let k = 0; k < maxK; k++) {
        out.push({
          x0: pts[k]!.x,
          y0: pts[k]!.y,
          z0: pts[k]!.z,
          x1: pts[k + 1]!.x,
          y1: pts[k + 1]!.y,
          z1: pts[k + 1]!.z,
          ...enc,
        });
      }
    } else if (seg.type === 'bezier' || seg.type === 'spline') {
      const pts =
        seg.type === 'bezier' ? sampleBezier(seg, 24) : sampleSpline(seg, 32);
      const maxK = segFrac < 1 ? Math.max(1, Math.ceil((pts.length - 1) * segFrac)) : pts.length - 1;
      for (let k = 0; k < maxK; k++) {
        out.push({
          x0: pts[k]!.x,
          y0: pts[k]!.y,
          z0: pts[k]!.z,
          x1: pts[k + 1]!.x,
          y1: pts[k + 1]!.y,
          z1: pts[k + 1]!.z,
          ...enc,
        });
      }
    }
  }
  const profileZ = new Float32Array(Math.max(1, packedProfiles.length) * RADIAL_PROFILE_BINS);
  for (let i = 0; i < packedProfiles.length; i++) {
    profileZ.set(packedProfiles[i]!, i * RADIAL_PROFILE_BINS);
  }
  return { segs: out, profileZ };
}

function carveHeightmapCpuFallback(
  grid: Float32Array,
  box: StockBox,
  nx: number,
  ny: number,
  dx: number,
  dy: number,
  segs: readonly EncodedCutSeg[],
  profileZ: Float32Array,
): void {
  for (const s of segs) {
    const r = Math.max(s.radius, 0.05);
    const rSq = r * r;
    const ix0 = Math.max(0, Math.floor((Math.min(s.x0, s.x1) - r - box.minX) / dx));
    const ix1 = Math.min(nx - 1, Math.ceil((Math.max(s.x0, s.x1) + r - box.minX) / dx));
    const iy0 = Math.max(0, Math.floor((Math.min(s.y0, s.y1) - r - box.minY) / dy));
    const iy1 = Math.min(ny - 1, Math.ceil((Math.max(s.y0, s.y1) + r - box.minY) / dy));
    const vx = s.x1 - s.x0;
    const vy = s.y1 - s.y0;
    const vLenSq = vx * vx + vy * vy;

    for (let iy = iy0; iy <= iy1; iy++) {
      const wy = box.minY + iy * dy;
      const row = iy * nx;
      for (let ix = ix0; ix <= ix1; ix++) {
        const wx = box.minX + ix * dx;
        const t =
          vLenSq > 1e-8 ? Math.max(0, Math.min(1, ((wx - s.x0) * vx + (wy - s.y0) * vy) / vLenSq)) : 0;
        const qx = s.x0 + vx * t;
        const qy = s.y0 + vy * t;
        const distSq = (wx - qx) * (wx - qx) + (wy - qy) * (wy - qy);
        if (distSq <= rSq) {
          const dist = Math.sqrt(distSq);
          let profZ = 0;
          if (s.toolKind >= 4) {
            const pBase = (s.toolKind - 4) * RADIAL_PROFILE_BINS;
            const u = (Math.min(dist, r) / Math.max(r, 1e-4)) * (RADIAL_PROFILE_BINS - 1);
            const i0 = Math.min(Math.floor(u), RADIAL_PROFILE_BINS - 1);
            const i1 = Math.min(i0 + 1, RADIAL_PROFILE_BINS - 1);
            const frac = u - i0;
            profZ = profileZ[pBase + i0]! * (1 - frac) + profileZ[pBase + i1]! * frac;
          } else if (s.toolKind === 1) profZ = r - Math.sqrt(Math.max(0, r * r - dist * dist));
          else if (s.toolKind === 2) {
            const cr = Math.min(Math.max(s.toolParam, 0), r);
            const flatR = Math.max(0, r - cr);
            if (dist > flatR) {
              const cd = dist - flatR;
              profZ = cr - Math.sqrt(Math.max(0, cr * cr - cd * cd));
            }
          } else if (s.toolKind === 3) {
            profZ = dist / Math.max(s.toolParam, 0.01);
          }
          const tipZ = vLenSq > 1e-8 ? s.z0 + (s.z1 - s.z0) * t : Math.min(s.z0, s.z1);
          const cutZ = Math.max(box.minZ, tipZ + profZ);
          const cell = row + ix;
          if (cutZ < grid[cell]!) grid[cell] = cutZ;
        }
      }
    }
  }
}

async function carveHeightmapWebGpu(
  device: GpuDeviceLike,
  pipeline: GpuPipelineLike,
  box: StockBox,
  nx: number,
  ny: number,
  dx: number,
  dy: number,
  segs: readonly EncodedCutSeg[],
  profileZ: Float32Array,
): Promise<Float32Array> {
  const cellCount = nx * ny;
  const maxQuant = Math.round((box.maxZ - box.minZ) * Z_QUANT_SCALE);
  const initGrid = new Uint32Array(cellCount);
  initGrid.fill(maxQuant);

  // Uniform buffer (48 bytes = 12 * 4)
  const uBuf = new ArrayBuffer(48);
  const uf = new Float32Array(uBuf);
  const uu = new Uint32Array(uBuf);
  uf[0] = box.minX;
  uf[1] = box.minY;
  uf[2] = box.minZ;
  uf[3] = box.maxZ;
  uf[4] = dx;
  uf[5] = dy;
  uu[6] = nx;
  uu[7] = ny;
  uu[8] = segs.length;
  uf[9] = Z_QUANT_SCALE;

  // Segment buffer (48 bytes = 12 * 4 per CutSeg)
  const segBuf = new ArrayBuffer(Math.max(48, segs.length * 48));
  const sf = new Float32Array(segBuf);
  const su = new Uint32Array(segBuf);
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i]!;
    const o = i * 12;
    sf[o + 0] = s.x0;
    sf[o + 1] = s.y0;
    sf[o + 2] = s.z0;
    sf[o + 3] = s.radius;
    sf[o + 4] = s.x1;
    sf[o + 5] = s.y1;
    sf[o + 6] = s.z1;
    sf[o + 7] = s.toolParam;
    su[o + 8] = s.toolKind;
  }

  const gpuUniform = device.createBuffer({
    size: 48,
    usage: GPU_BUFFER_USAGE.UNIFORM | GPU_BUFFER_USAGE.COPY_DST,
  });
  const gpuSegs = device.createBuffer({
    size: segBuf.byteLength,
    usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST,
  });
  const gpuProfiles = device.createBuffer({
    size: profileZ.byteLength,
    usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST,
  });
  const gpuGrid = device.createBuffer({
    size: initGrid.byteLength,
    usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST | GPU_BUFFER_USAGE.COPY_SRC,
  });
  const gpuReadback = device.createBuffer({
    size: initGrid.byteLength,
    usage: GPU_BUFFER_USAGE.MAP_READ | GPU_BUFFER_USAGE.COPY_DST,
  });

  device.queue.writeBuffer(gpuUniform, 0, uBuf);
  device.queue.writeBuffer(gpuSegs, 0, segBuf);
  device.queue.writeBuffer(gpuProfiles, 0, profileZ);
  device.queue.writeBuffer(gpuGrid, 0, initGrid);

  const bindGroup = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: gpuUniform } },
      { binding: 1, resource: { buffer: gpuSegs } },
      { binding: 2, resource: { buffer: gpuGrid } },
      { binding: 3, resource: { buffer: gpuProfiles } },
    ],
  });

  const encoder = device.createCommandEncoder();
  if (segs.length > 0) {
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.dispatchWorkgroups(Math.ceil(segs.length / 64));
    pass.end();
  }
  encoder.copyBufferToBuffer(gpuGrid, 0, gpuReadback, 0, initGrid.byteLength);
  device.queue.submit([encoder.finish()]);

  await gpuReadback.mapAsync(GPU_MAP_MODE_READ);
  const mapped = new Uint32Array(gpuReadback.getMappedRange().slice(0));
  gpuReadback.unmap();

  gpuUniform.destroy();
  gpuSegs.destroy();
  gpuProfiles.destroy();
  gpuGrid.destroy();
  gpuReadback.destroy();

  const heights = new Float32Array(cellCount);
  const invScale = 1 / Z_QUANT_SCALE;
  for (let i = 0; i < cellCount; i++) {
    heights[i] = box.minZ + mapped[i]! * invScale;
  }
  return heights;
}

function buildHeightmapMesh(
  heights: Float32Array,
  box: StockBox,
  nx: number,
  ny: number,
  dx: number,
  dy: number,
): MeshGeometryData {
  const topVerts = nx * ny;
  const sideVerts = (nx + ny) * 4;
  const bottomVerts = 4;
  const totalVerts = topVerts + sideVerts + bottomVerts;

  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);

  // Top surface vertices & smooth central-difference normals
  for (let iy = 0; iy < ny; iy++) {
    const wy = box.minY + iy * dy;
    for (let ix = 0; ix < nx; ix++) {
      const idx = iy * nx + ix;
      const p3 = idx * 3;
      positions[p3] = box.minX + ix * dx;
      positions[p3 + 1] = wy;
      positions[p3 + 2] = heights[idx]!;

      const zL = heights[iy * nx + Math.max(0, ix - 1)]!;
      const zR = heights[iy * nx + Math.min(nx - 1, ix + 1)]!;
      const zD = heights[Math.max(0, iy - 1) * nx + ix]!;
      const zU = heights[Math.min(ny - 1, iy + 1) * nx + ix]!;
      const gx = (zR - zL) / ((ix === 0 || ix === nx - 1 ? 1 : 2) * dx);
      const gy = (zU - zD) / ((iy === 0 || iy === ny - 1 ? 1 : 2) * dy);
      const len = Math.hypot(-gx, -gy, 1) || 1;
      normals[p3] = -gx / len;
      normals[p3 + 1] = -gy / len;
      normals[p3 + 2] = 1 / len;
    }
  }

  const indices: number[] = [];
  for (let iy = 0; iy < ny - 1; iy++) {
    for (let ix = 0; ix < nx - 1; ix++) {
      const a = iy * nx + ix;
      const b = a + 1;
      const c = a + nx;
      const d = c + 1;
      indices.push(a, b, d, a, d, c);
    }
  }

  // 4 side skirts
  let vCursor = topVerts;
  const addSkirt = (
    count: number,
    getXY: (k: number) => [number, number, number],
    n: [number, number, number],
    flip: boolean,
  ) => {
    const start = vCursor;
    for (let k = 0; k < count; k++) {
      const [x, y, zTop] = getXY(k);
      const pTop = vCursor * 3;
      positions[pTop] = x;
      positions[pTop + 1] = y;
      positions[pTop + 2] = zTop;
      normals[pTop] = n[0];
      normals[pTop + 1] = n[1];
      normals[pTop + 2] = n[2];
      vCursor++;

      const pBot = vCursor * 3;
      positions[pBot] = x;
      positions[pBot + 1] = y;
      positions[pBot + 2] = box.minZ;
      normals[pBot] = n[0];
      normals[pBot + 1] = n[1];
      normals[pBot + 2] = n[2];
      vCursor++;

      if (k < count - 1) {
        const b = start + k * 2;
        if (!flip) indices.push(b, b + 1, b + 3, b, b + 3, b + 2);
        else indices.push(b, b + 3, b + 1, b, b + 2, b + 3);
      }
    }
  };

  addSkirt(nx, (ix) => [box.minX + ix * dx, box.minY, heights[ix]!], [0, -1, 0], false);
  addSkirt(
    nx,
    (ix) => [box.minX + ix * dx, box.maxY, heights[(ny - 1) * nx + ix]!],
    [0, 1, 0],
    true,
  );
  addSkirt(ny, (iy) => [box.minX, box.minY + iy * dy, heights[iy * nx]!], [-1, 0, 0], true);
  addSkirt(
    ny,
    (iy) => [box.maxX, box.minY + iy * dy, heights[iy * nx + (nx - 1)]!],
    [1, 0, 0],
    false,
  );

  // Bottom cap
  const botStart = vCursor;
  const botPts: Array<[number, number]> = [
    [box.minX, box.minY],
    [box.maxX, box.minY],
    [box.maxX, box.maxY],
    [box.minX, box.maxY],
  ];
  for (const [x, y] of botPts) {
    const p = vCursor * 3;
    positions[p] = x;
    positions[p + 1] = y;
    positions[p + 2] = box.minZ;
    normals[p] = 0;
    normals[p + 1] = 0;
    normals[p + 2] = -1;
    vCursor++;
  }
  indices.push(botStart, botStart + 2, botStart + 1, botStart, botStart + 3, botStart + 2);

  return { positions, normals, indices: new Uint32Array(indices) };
}

/**
 * Simulates 2.5D stock material removal using a WebGPU WGSL Compute Shader
 * (up to 1024×1024 grid via race-free `atomicMin`), automatically falling back
 * to an identical CPU kernel when `navigator.gpu` is unavailable.
 */
export async function simulateWebGpuHeightmapStockRemoval(
  doc: IgmDocument,
  options?: StockSimOptions,
): Promise<MeshGeometryData> {
  const box = resolveStockBox(doc, options?.stock);
  const spanX = Math.max(1, box.maxX - box.minX);
  const spanY = Math.max(1, box.maxY - box.minY);
  const res = Math.max(16, Math.min(1024, Math.round(options?.resolution ?? 384)));

  const nx = spanX >= spanY ? res : Math.max(16, Math.round((res * spanX) / spanY));
  const ny = spanY > spanX ? res : Math.max(16, Math.round((res * spanY) / spanX));
  const dx = spanX / (nx - 1);
  const dy = spanY / (ny - 1);

  if (options?.signal?.aborted) throw new Error('Simulation aborted');
  options?.onProgress?.(0.1);
  const { segs, profileZ } = collectCutSegments(doc, options);
  const gpu = await getOrCreateComputePipeline();
  if (options?.signal?.aborted) throw new Error('Simulation aborted');
  options?.onProgress?.(0.25);

  let heights: Float32Array;
  if (gpu) {
    heights = await carveHeightmapWebGpu(gpu.device, gpu.pipeline, box, nx, ny, dx, dy, segs, profileZ);
  } else {
    heights = new Float32Array(nx * ny);
    heights.fill(box.maxZ);
    carveHeightmapCpuFallback(heights, box, nx, ny, dx, dy, segs, profileZ);
  }

  if (options?.signal?.aborted) throw new Error('Simulation aborted');
  options?.onProgress?.(0.75);
  const mesh = buildHeightmapMesh(heights, box, nx, ny, dx, dy);
  options?.onProgress?.(1);
  return mesh;
}

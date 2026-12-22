import type {
  ArcSegment,
  IgmDocument,
  IgmStock,
  IgmTool,
  KmxExternalPluginSdk,
  SourceRef,
  Vec3,
  Vec8,
} from '@kmxcnc/plugin-sdk';
import type {
  MeshGeometryData,
  RadialToolProfile,
  SdfVolumeDescriptor,
  StockSimCollision,
  StockSimEngine,
  StockSimOptions,
} from '@kmxcnc/viewer-3d';

export interface WebGpuRaymarchDeps {
  motion?: KmxExternalPluginSdk['machiningGeometry'];
  heightmap25dEngine?: Pick<StockSimEngine, 'simulate'>;
}
import {
  ALLOC_BRICKS_WGSL,
  BIN_CHECKS_WGSL,
  BIN_SEGMENTS_WGSL,
  CLEAR_BRICK_HEADS_WGSL,
  CLEAR_INDIRECTION_WGSL,
  GATHER_CARVE_SPARSE_SDF_WGSL,
  GATHER_CHECK_COLLISIONS_WGSL,
  INIT_SPARSE_BRICKS_WGSL,
  MARK_CHECK_BRICKS_WGSL,
  MARK_CUT_BRICKS_WGSL,
} from './compute-shader.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
type GpuDeviceLike = any;
type GpuPipelineLike = any;
type GpuBufferLike = any;
type GpuTextureLike = any;
/* eslint-enable @typescript-eslint/no-explicit-any */

const GPU_BUFFER_USAGE = {
  MAP_READ: 0x0001,
  COPY_SRC: 0x0004,
  COPY_DST: 0x0008,
  UNIFORM: 0x0040,
  STORAGE: 0x0080,
} as const;

const GPU_MAP_MODE_READ = 0x0001;

// 24-bit signed distance quantization (precision 1/512 mm ≈ 0.002 mm, range ±16,000 mm)
// paired with 8-bit metadata in the low byte (`packed = q * 256 + voxelMeta`).
const SDF_SCALE = 512;
const BRICK_VOXELS = 512; // 8 × 8 × 8
const DEFAULT_MAX_SPARSE_BRICKS = 60_000; // 60,000 × 2 KB = 117.2 MiB (< 128 MiB WebGPU baseline)
const HARD_MAX_SPARSE_BRICKS = 120_000; // 120,000 × 2 KB = 234.4 MiB (when GPU grants 256 MiB storage)
const MAX_BIN_NODES = 1_048_576; // 1M linked-list nodes × 8 B = 8 MiB per-chunk binning pool

function getMaxSparseBricksForDevice(device: GpuDeviceLike): number {
  const storageLimit = device?.limits?.maxStorageBufferBindingSize;
  const bufferLimit = device?.limits?.maxBufferSize;
  const byteLimit = Math.min(
    typeof storageLimit === 'number' && storageLimit > 0 ? storageLimit : 128 * 1024 * 1024,
    typeof bufferLimit === 'number' && bufferLimit > 0 ? bufferLimit : 256 * 1024 * 1024,
  );
  // Leave a small 4 MiB headroom under the device limit
  const safeBytes = Math.max(64 * 1024 * 1024, byteLimit - 4 * 1024 * 1024);
  const byLimit = Math.floor(safeBytes / (BRICK_VOXELS * 4));
  return Math.max(DEFAULT_MAX_SPARSE_BRICKS, Math.min(HARD_MAX_SPARSE_BRICKS, byLimit));
}
const AXIAL_PROFILE_BINS = 64;
const BATCH_UNIFORM_STRIDE = 256;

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
  toolSlot: number;
}

interface CollisionCandidate {
  moveIndex: number;
  p0: Vec3;
  p1: Vec3;
  axis: Vec3;
  radius: number;
  axialStart: number;
  axialEnd: number;
  topRadius?: number;
  checkKind: 1 | 2; // 1 = rapid-crash, 2 = shank/holder-collision
  isHolder?: boolean;
  detail?: string;
  source?: SourceRef;
  toolNumber?: number;
}

interface ChronoStep {
  kind: 'carve' | 'check';
  startIdx: number;
  count: number;
}

interface DevicePipelines {
  clearPipeline: GpuPipelineLike;
  markCutPipeline: GpuPipelineLike;
  markCheckPipeline: GpuPipelineLike;
  allocPipeline: GpuPipelineLike;
  initBricksPipeline: GpuPipelineLike;
  clearHeadsPipeline: GpuPipelineLike;
  binSegmentsPipeline: GpuPipelineLike;
  gatherCarvePipeline: GpuPipelineLike;
  binChecksPipeline: GpuPipelineLike;
  gatherCollisionPipeline: GpuPipelineLike;
  uniformBuf: GpuBufferLike;
  checkCountBuf: GpuBufferLike;
  brickCounterBuf: GpuBufferLike;
  nodeCounterBuf: GpuBufferLike;
}

interface IncrementalSimState {
  partialRequiresReplay: boolean;
  savedTail?: TailBox;
  evaluatePose: StockSimOptions['evaluatePose'];
  doc: IgmDocument;
  res: number;
  stockKey: string;
  toolsRef: IgmTool[] | undefined;
  defaultToolRef: IgmTool | undefined;
  toolProfilesRef: Record<number, RadialToolProfile> | undefined;
  defaultToolProfileRef: RadialToolProfile | undefined;
  detectCollisions: boolean;
  fullCutCount: number;
  partial: number;
  toolLegend: Array<{ slot: number; toolNumber: number }>;
  collisions: StockSimCollision[];
}

interface CachedSparseBuffers {
  tail?: { data: GpuBufferLike; params: GpuBufferLike; save: GpuPipelineLike; restore: GpuPipelineLike };
  device: GpuDeviceLike;
  indirectionBuf: GpuBufferLike | null;
  indirectionBytes: number;
  brickPoolBuf: GpuBufferLike | null;
  brickPoolCapacity: number; // number of bricks
  brickHeadsBuf: GpuBufferLike | null;
  brickHeadsBytes: number;
  nodePoolBuf: GpuBufferLike | null;
  segBuf: GpuBufferLike | null;
  segBufBytes: number;
  profileBuf: GpuBufferLike | null;
  profileBufBytes: number;
  checkBuf: GpuBufferLike | null;
  checkBufBytes: number;
  collisionFlagBuf: GpuBufferLike | null;
  collisionBufBytes: number;
  batchUniformBuf: GpuBufferLike | null;
  batchUniformBytes: number;
  incremental: IncrementalSimState | null;
}

const pipelineCache = new WeakMap<object, DevicePipelines>();
let cachedSparse: CachedSparseBuffers | null = null;
const retiredBuffers = new Set<GpuBufferLike>();
const pendingSwapBuffers = new Set<GpuBufferLike>();
let activeSimTail: Promise<void> = Promise.resolve();

function getMaxSegsPerGpuSubmit(res: number): number {
  if (res <= 256) return 1024;
  if (res <= 384) return 384;
  return 192;
}

function yieldToBrowserFrame(): Promise<void> {
  if (typeof globalThis.requestAnimationFrame === 'function') {
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (!done) {
          done = true;
          resolve();
        }
      };
      // rAF lets Chrome paint camera rotation & UI; 32 ms fallback prevents stalling in background tabs
      globalThis.requestAnimationFrame(finish);
      globalThis.setTimeout(finish, 32);
    });
  }
  return new Promise<void>((resolve) => globalThis.setTimeout(resolve, 0));
}

function deferBufferUntilRendererSwap(buf: GpuBufferLike | null | undefined): void {
  if (!buf) return;
  pendingSwapBuffers.add(buf);
}

function flushPendingSwapBuffers(
  device: GpuDeviceLike | null | undefined,
  keepIndir: GpuBufferLike | null | undefined,
  keepPool: GpuBufferLike | null | undefined,
): void {
  if (pendingSwapBuffers.size === 0) return;
  const toRetire: GpuBufferLike[] = [];
  for (const buf of pendingSwapBuffers) {
    if (buf === keepIndir || buf === keepPool) continue;
    pendingSwapBuffers.delete(buf);
    toRetire.push(buf);
  }
  for (const buf of toRetire) {
    retireBufferAfterGpuDone(device, buf);
  }
}

function retireBufferAfterGpuDone(
  device: GpuDeviceLike | null | undefined,
  buf: GpuBufferLike | null | undefined,
): void {
  if (!buf) return;
  retiredBuffers.add(buf);
  const finalize = () => {
    if (retiredBuffers.delete(buf)) {
      buf.destroy?.();
    }
  };
  const donePromise = device?.queue?.onSubmittedWorkDone?.();
  if (donePromise && typeof donePromise.then === 'function') {
    void donePromise.then(finalize, finalize);
  } else if (typeof globalThis.setTimeout === 'function') {
    globalThis.setTimeout(finalize, 500);
  } else {
    finalize();
  }
}

export function disposeWebGpuRaymarchResources(): void {
  for (const buf of pendingSwapBuffers) {
    buf?.destroy?.();
  }
  pendingSwapBuffers.clear();
  for (const buf of retiredBuffers) {
    buf?.destroy?.();
  }
  retiredBuffers.clear();
  if (cachedSparse) {
    cachedSparse.tail?.data.destroy();
    cachedSparse.tail?.params.destroy();
    cachedSparse.indirectionBuf?.destroy?.();
    cachedSparse.brickPoolBuf?.destroy?.();
    cachedSparse.brickHeadsBuf?.destroy?.();
    cachedSparse.nodePoolBuf?.destroy?.();
    cachedSparse.segBuf?.destroy?.();
    cachedSparse.profileBuf?.destroy?.();
    cachedSparse.checkBuf?.destroy?.();
    cachedSparse.collisionFlagBuf?.destroy?.();
    cachedSparse.batchUniformBuf?.destroy?.();
    cachedSparse = null;
  }
}

function createLoggedShader(device: GpuDeviceLike, label: string, code: string) {
  const mod = device.createShaderModule({ label, code });
  if (typeof mod.getCompilationInfo === 'function') {
    void mod
      .getCompilationInfo()
      .then((info: { messages: Array<{ type: string; lineNum: number; message: string }> }) => {
        for (const msg of info.messages) {
          if (msg.type === 'error') {
            console.error(`[webgpu-raymarch] ${label} line ${msg.lineNum}: ${msg.message}`);
          }
        }
      });
  }
  return mod;
}

// A clipped arc chord can leave a scar when replaced by its full chord.
// Save just its local brick box, not the whole volume. The original carve,
// allocation and binning passes are unchanged. Oversized tails use replay.
const TAIL_BRICKS = 4096;
type TailBox = { first: number; width: number; height: number; depth: number };
function tailBox(segments: EncodedSeg[], start: number, origin: Vec3, voxel: number,
  gx: number, gy: number, gz: number): TailBox | undefined {
  const range = (axis: keyof Vec3, size: number) => {
    let lo = size, hi = -1;
    for (let i = start; i < segments.length; i++) {
      const { p0, p1, radius, axis: direction, fluteLen } = segments[i]!;
      const delta = direction[axis] * fluteLen;
      // Bin padding is three voxels; leave two more for rounding and f32.
      const pad = radius + 5 * voxel;
      const a = Math.min(p0[axis], p1[axis]) + Math.min(delta, 0) - pad;
      const b = Math.max(p0[axis], p1[axis]) + Math.max(delta, 0) + pad;
      lo = Math.min(lo, Math.floor((a - origin[axis]) / (8 * voxel)));
      hi = Math.max(hi, Math.floor((b - origin[axis]) / (8 * voxel)));
    }
    return [Math.max(0, lo), Math.min(size - 1, hi)] as const;
  };
  const [x, x1] = range('x', gx), [y, y1] = range('y', gy), [z, z1] = range('z', gz);
  const width = x1 - x + 1, height = y1 - y + 1, depth = z1 - z + 1;
  if (!(width > 0 && height > 0 && depth > 0 && width * height * depth <= TAIL_BRICKS)) return;
  return { first: x + gx * (y + gy * z), width, height, depth };
}

function copyTail(buffers: CachedSparseBuffers, encoder: ReturnType<GpuDeviceLike['createCommandEncoder']>,
  box: TailBox, gx: number, gy: number, restore: boolean) {
  const device = buffers.device;
  if (!buffers.tail) {
    const pipeline = (assignment: string) => device.createComputePipeline({
      layout: 'auto', compute: { entryPoint: 'copyTail', module: createLoggedShader(device, 'partial-chord', `
        @group(0) @binding(0) var<uniform> region: vec4<u32>;
        @group(0) @binding(1) var<storage, read> grid: array<u32>;
        @group(0) @binding(2) var<storage, read_write> pool: array<u32>;
        @group(0) @binding(3) var<storage, read_write> saved: array<u32>;
        @compute @workgroup_size(64)
        fn copyTail(@builtin(workgroup_id) p: vec3<u32>, @builtin(num_workgroups) n: vec3<u32>,
                    @builtin(local_invocation_index) lane: u32) {
          let id = grid[region.x + p.x + region.y * p.y + region.z * p.z];
          if (id == 0u) { return; }
          let slot = p.x + n.x * (p.y + n.y * p.z);
          for (var i = lane; i < 512u; i += 64u) {
            let a = (id - 1u) * 512u + i;
            let b = slot * 512u + i;
            ${assignment}
          }
        }`) },
    });
    buffers.tail = {
      data: device.createBuffer({ size: TAIL_BRICKS * BRICK_VOXELS * 4, usage: GPU_BUFFER_USAGE.STORAGE }),
      params: device.createBuffer({ size: 16, usage: GPU_BUFFER_USAGE.UNIFORM | GPU_BUFFER_USAGE.COPY_DST }),
      save: pipeline('saved[b] = pool[a];'), restore: pipeline('pool[a] = saved[b];'),
    };
  }
  const tail = buffers.tail;
  const pipeline = restore ? tail.restore : tail.save;
  if (!restore) device.queue.writeBuffer(tail.params, 0, new Uint32Array([box.first, gx, gx * gy, 0]));
  const pass = encoder.beginComputePass();
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [tail.params, buffers.indirectionBuf, buffers.brickPoolBuf, tail.data]
      .map((buffer, binding) => ({ binding, resource: { buffer } })),
  }));
  pass.dispatchWorkgroups(box.width, box.height, box.depth);
  pass.end();
}

function getOrCreatePipelines(device: GpuDeviceLike): DevicePipelines {
  const existing = pipelineCache.get(device);
  if (existing) return existing;

  const clearPipeline = device.createComputePipeline({
    label: 'sparse-clear-indirection',
    layout: 'auto',
    compute: {
      module: createLoggedShader(device, 'CLEAR_INDIRECTION_WGSL', CLEAR_INDIRECTION_WGSL),
      entryPoint: 'cs_clear',
    },
  });
  const markCutPipeline = device.createComputePipeline({
    label: 'sparse-mark-cuts',
    layout: 'auto',
    compute: {
      module: createLoggedShader(device, 'MARK_CUT_BRICKS_WGSL', MARK_CUT_BRICKS_WGSL),
      entryPoint: 'cs_mark_cuts',
    },
  });
  const markCheckPipeline = device.createComputePipeline({
    label: 'sparse-mark-checks',
    layout: 'auto',
    compute: {
      module: createLoggedShader(device, 'MARK_CHECK_BRICKS_WGSL', MARK_CHECK_BRICKS_WGSL),
      entryPoint: 'cs_mark_checks',
    },
  });
  const allocPipeline = device.createComputePipeline({
    label: 'sparse-alloc-bricks',
    layout: 'auto',
    compute: {
      module: createLoggedShader(device, 'ALLOC_BRICKS_WGSL', ALLOC_BRICKS_WGSL),
      entryPoint: 'cs_alloc',
    },
  });
  const initBricksPipeline = device.createComputePipeline({
    label: 'sparse-init-bricks',
    layout: 'auto',
    compute: {
      module: createLoggedShader(device, 'INIT_SPARSE_BRICKS_WGSL', INIT_SPARSE_BRICKS_WGSL),
      entryPoint: 'cs_init_bricks',
    },
  });
  const clearHeadsPipeline = device.createComputePipeline({
    label: 'sparse-clear-brick-heads',
    layout: 'auto',
    compute: {
      module: createLoggedShader(device, 'CLEAR_BRICK_HEADS_WGSL', CLEAR_BRICK_HEADS_WGSL),
      entryPoint: 'cs_clear_heads',
    },
  });
  const binSegmentsPipeline = device.createComputePipeline({
    label: 'sparse-bin-segments',
    layout: 'auto',
    compute: {
      module: createLoggedShader(device, 'BIN_SEGMENTS_WGSL', BIN_SEGMENTS_WGSL),
      entryPoint: 'cs_bin_segments',
    },
  });
  const gatherCarvePipeline = device.createComputePipeline({
    label: 'sparse-gather-carve-sdf',
    layout: 'auto',
    compute: {
      module: createLoggedShader(
        device,
        'GATHER_CARVE_SPARSE_SDF_WGSL',
        GATHER_CARVE_SPARSE_SDF_WGSL,
      ),
      entryPoint: 'cs_gather_carve',
    },
  });
  const binChecksPipeline = device.createComputePipeline({
    label: 'sparse-bin-checks',
    layout: 'auto',
    compute: {
      module: createLoggedShader(device, 'BIN_CHECKS_WGSL', BIN_CHECKS_WGSL),
      entryPoint: 'cs_bin_checks',
    },
  });
  const gatherCollisionPipeline = device.createComputePipeline({
    label: 'sparse-gather-check-collisions',
    layout: 'auto',
    compute: {
      module: createLoggedShader(
        device,
        'GATHER_CHECK_COLLISIONS_WGSL',
        GATHER_CHECK_COLLISIONS_WGSL,
      ),
      entryPoint: 'cs_gather_check_collisions',
    },
  });
  const uniformBuf = device.createBuffer({
    size: 80,
    usage: GPU_BUFFER_USAGE.UNIFORM | GPU_BUFFER_USAGE.COPY_DST,
  });
  const checkCountBuf = device.createBuffer({
    size: 16,
    usage: GPU_BUFFER_USAGE.UNIFORM | GPU_BUFFER_USAGE.COPY_DST,
  });
  const brickCounterBuf = device.createBuffer({
    size: 16,
    usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST | GPU_BUFFER_USAGE.COPY_SRC,
  });
  const nodeCounterBuf = device.createBuffer({
    size: 16,
    usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST,
  });

  const created: DevicePipelines = {
    clearPipeline,
    markCutPipeline,
    markCheckPipeline,
    allocPipeline,
    initBricksPipeline,
    clearHeadsPipeline,
    binSegmentsPipeline,
    gatherCarvePipeline,
    binChecksPipeline,
    gatherCollisionPipeline,
    uniformBuf,
    checkCountBuf,
    brickCounterBuf,
    nodeCounterBuf,
  };
  pipelineCache.set(device, created);
  return created;
}

function getOrCreateSparseBuffers(
  device: GpuDeviceLike,
  totalBricks: number,
  targetPoolBricks: number,
): CachedSparseBuffers {
  if (!cachedSparse || cachedSparse.device !== device) {
    disposeWebGpuRaymarchResources();
    cachedSparse = {
      device,
      indirectionBuf: null,
      indirectionBytes: 0,
      brickPoolBuf: null,
      brickPoolCapacity: 0,
      brickHeadsBuf: null,
      brickHeadsBytes: 0,
      nodePoolBuf: null,
      segBuf: null,
      segBufBytes: 0,
      profileBuf: null,
      profileBufBytes: 0,
      checkBuf: null,
      checkBufBytes: 0,
      collisionFlagBuf: null,
      collisionBufBytes: 0,
      batchUniformBuf: null,
      batchUniformBytes: 0,
      incremental: null,
    };
  }

  const neededIndirBytes = Math.max(256, totalBricks * 4);
  if (!cachedSparse.indirectionBuf || cachedSparse.indirectionBytes < neededIndirBytes) {
    deferBufferUntilRendererSwap(cachedSparse.indirectionBuf);
    cachedSparse.indirectionBytes = neededIndirBytes;
    cachedSparse.indirectionBuf = device.createBuffer({
      size: cachedSparse.indirectionBytes,
      usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_SRC,
    });
    cachedSparse.incremental = null;
  }

  if (!cachedSparse.brickPoolBuf || cachedSparse.brickPoolCapacity < targetPoolBricks) {
    deferBufferUntilRendererSwap(cachedSparse.brickPoolBuf);
    cachedSparse.brickPoolCapacity = targetPoolBricks;
    cachedSparse.brickPoolBuf = device.createBuffer({
      size: cachedSparse.brickPoolCapacity * BRICK_VOXELS * 4,
      usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_SRC,
    });
    cachedSparse.incremental = null;
  }

  const neededHeadsBytes = Math.max(256, cachedSparse.brickPoolCapacity * 4);
  if (!cachedSparse.brickHeadsBuf || cachedSparse.brickHeadsBytes < neededHeadsBytes) {
    retireBufferAfterGpuDone(device, cachedSparse.brickHeadsBuf);
    cachedSparse.brickHeadsBytes = neededHeadsBytes;
    cachedSparse.brickHeadsBuf = device.createBuffer({
      size: cachedSparse.brickHeadsBytes,
      usage: GPU_BUFFER_USAGE.STORAGE,
    });
  }

  if (!cachedSparse.nodePoolBuf) {
    cachedSparse.nodePoolBuf = device.createBuffer({
      size: MAX_BIN_NODES * 8,
      usage: GPU_BUFFER_USAGE.STORAGE,
    });
  }

  return cachedSparse;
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

/** The GPU limits chord counts; the shared evaluator owns planes, pitch and axis interpolation. */
export function sampleRaymarchArc(
  arc: ArcSegment, tolMm: number, fraction: number, motion: WebGpuRaymarchDeps['motion'],
): Vec8[] {
  if (!motion?.preparePreviewArc) throw new Error('Raymarch arcs require sdk.machiningGeometry.preparePreviewArc');
  const m = motion.preparePreviewArc(arc);
  const { radius, endRadius, sweep } = m.arc!;
  const r = Math.max(radius, endRadius);
  const maxStep = 2 * Math.acos(1 - tolMm / Math.max(r, tolMm));
  const steps = r < 1e-5 ? 1 : Math.max(4, Math.min(1024, Math.ceil(Math.abs(sweep) / Math.max(maxStep, 0.03))));
  // Keep complete chords on the full-job grid. A clipped last chord must
  // not persist in the next frame (see partialRequiresReplay).
  const count = Math.floor(steps * fraction);
  const pts = [arc.start];
  for (let i = 1; i <= count; i++) pts.push(motion.evaluateMotion(m, i / steps));
  if (count < steps * fraction) pts.push(motion.evaluateMotion(m, fraction));
  return pts;
}

function packAxialProfile(profile: RadialToolProfile, effectiveRadius: number, tool: IgmTool,
  geometry: NonNullable<WebGpuRaymarchDeps['motion']>): { bins: Float32Array; height: number } | null {
  const src = profile.axialRadiusSamples;
  const srcH = profile.height ?? 0;
  if (!src || src.length === 0 || srcH <= 0) return null;
  const scaled = geometry.scaledAxialProfile(profile, effectiveRadius);
  const height = geometry.toolDimensions(tool, Math.max(0.1, scaled.height!)).fluteLength;
  const bins = new Float32Array(AXIAL_PROFILE_BINS);
  for (let i = 0; i < AXIAL_PROFILE_BINS; i++) {
    const z = i / (AXIAL_PROFILE_BINS - 1) * height;
    bins[i] = geometry.evaluateAxialProfileRadius(scaled, Math.min(z, scaled.height!), effectiveRadius);
  }
  return { bins, height };
}

function overlapsStockXY(p0: Vec3, p1: Vec3, r: number, stock: StockDomain): boolean {
  const minX = Math.min(p0.x, p1.x) - r;
  const maxX = Math.max(p0.x, p1.x) + r;
  const minY = Math.min(p0.y, p1.y) - r;
  const maxY = Math.max(p0.y, p1.y) + r;
  return maxX >= stock.minX && minX <= stock.maxX && maxY >= stock.minY && minY <= stock.maxY;
}

export function collectSimulationWork(
  doc: IgmDocument,
  stock: StockDomain,
  voxelSize: number,
  options?: StockSimOptions,
  deps?: WebGpuRaymarchDeps,
  startCutIdx = 0,
  initialToolLegend?: ReadonlyArray<{ slot: number; toolNumber: number }>,
): {
  segs: EncodedSeg[];
  checks: CollisionCandidate[];
  steps: ChronoStep[];
  profileRadii: Float32Array;
  toolLegend: Array<{ slot: number; toolNumber: number }>;
  fullCount: number;
  partial: number;
  partialRequiresReplay: boolean;
  tailStart?: number;
} {
  if (!deps?.motion?.cutProgress) throw new Error('Raymarch requires the current sdk.machiningGeometry');
  const geometry = deps.motion;
  const { cutProgress, simulationTools, toolDimensions, holderEnvelope, interpolateAxes, rotarySpan } = geometry;
  const { toolMap, fallbackTool } = simulationTools(doc.tools, options?.tools, options?.defaultTool);
  const tol = Math.max(0.02, options?.arcToleranceMm ?? 0.1);
  const progress = Math.max(0, Math.min(1, options?.progress ?? 1));

  // Collect chronological visible cut + rapid moves so G0 rapids are tested against the
  // exact intermediate stock state at the moment they execute.
  const visibleMoves = doc.layers
    .filter((l) => l.visible)
    .flatMap((l) => l.segments.filter((s) => s.kind === 'cut' || s.kind === 'rapid'));

  let totalCuts = 0;
  for (const m of visibleMoves) {
    if (m.kind === 'cut') totalCuts++;
  }
  const { fullCount, partial, cutLimit } = cutProgress(totalCuts, progress);

  // Deterministic 1-based tool slots (1..254) for per-tool surface coloring
  const toolSlotMap = new Map<number, number>();
  const toolLegend: Array<{ slot: number; toolNumber: number }> = [];
  if (initialToolLegend) {
    for (const entry of initialToolLegend) {
      toolSlotMap.set(entry.toolNumber, entry.slot);
      toolLegend.push({ ...entry });
    }
  }
  const getToolSlot = (toolNumber: number): number => {
    const existing = toolSlotMap.get(toolNumber);
    if (existing !== undefined) return existing;
    const slot = Math.min(254, toolLegend.length + 1);
    toolSlotMap.set(toolNumber, slot);
    toolLegend.push({ slot, toolNumber });
    return slot;
  };

  const packedProfiles: Float32Array[] = [];
  const profileCache = new Map<string, { kind: number; height: number }>();

  const resolveProfile = (
    tool: IgmTool,
    usedFallbackTool: boolean,
    effectiveRadius: number,
    defaultFluteLen: number,
  ): { kind: number; height: number } | null => {
    const profile = tool.type === 'tslot' || tool.type === 'dovetail' ? undefined :
      options?.toolProfiles?.[tool.number] ?? (usedFallbackTool ? options?.defaultToolProfile : undefined);
    const key = profile
      ? `custom:${tool.number}:${usedFallbackTool ? 1 : 0}:${effectiveRadius.toFixed(4)}`
      : `param:${tool.type}:${effectiveRadius.toFixed(4)}:${defaultFluteLen.toFixed(2)}:${tool.cornerRadius ?? ''}:${tool.tipAngleDeg ?? ''}:${tool.neckDiameter ?? ''}:${tool.headHeight ?? ''}`;
    const cached = profileCache.get(key);
    if (cached) return cached;

    if (profile) {
      const packed = packAxialProfile(profile, effectiveRadius, tool, geometry);
      if (packed) {
        const kind = 2 + packedProfiles.length;
        packedProfiles.push(packed.bins);
        const entry = { kind, height: packed.height };
        profileCache.set(key, entry);
        return entry;
      }
    }

    const paramBins = geometry.buildParametricAxialProfile(tool, effectiveRadius, defaultFluteLen, AXIAL_PROFILE_BINS);
    if (!paramBins) return null;
    const kind = 2 + packedProfiles.length;
    packedProfiles.push(paramBins);
    const entry = { kind, height: defaultFluteLen };
    profileCache.set(key, entry);
    return entry;
  };

  const segs: EncodedSeg[] = [];
  const checks: CollisionCandidate[] = [];
  const steps: ChronoStep[] = [];
  const detectCollisions = options?.detectCollisions !== false;
  let lastShankCheckPos: Vec3 | null = null;
  let lastHolderCheckPos: Vec3 | null = null;
  let cutBatchStart = 0;
  let checkStart = 0;
  let pendingPlane: { tool: IgmTool; z: number } | undefined;

  const flushCutBatch = () => {
    const count = segs.length - cutBatchStart;
    if (count > 0) {
      steps.push({ kind: 'carve', startIdx: cutBatchStart, count });
      cutBatchStart = segs.length;
    }
  };

  // Never test against a later tool's stock. Coplanar passes by the same
  // vertical cutter can share a batch: they cannot remove material above
  // their flute plane. G0, changes of plane and tilted chords are barriers.
  const flushChecks = () => {
    if (checks.length === checkStart) return;
    flushCutBatch();
    steps.push({ kind: 'check', startIdx: checkStart, count: checks.length - checkStart });
    checkStart = checks.length;
    pendingPlane = undefined;
  };

  const evaluate = options?.evaluatePose;
  if (options?.poseModel && !evaluate) throw new Error('Unresolved simulation model');
  if (evaluate && options?.rotaryAxisA?.enabled) throw new Error('Conflicting simulation frames');
  let lastPoint: Vec8 | undefined;
  let lastPose: ReturnType<NonNullable<StockSimOptions['evaluatePose']>> | undefined;
  const pose = (p: Vec8) => {
    if (!evaluate) {
      if (p.a || p.b || p.c) throw new Error('Rotary cuts require an explicit simulation model');
      return { tip: p, axis: { x: 0, y: 0, z: 1 } };
    }
    if (p === lastPoint && lastPose) return lastPose;
    const { tip, axis } = evaluate(p);
    if (!(Math.abs(Math.hypot(axis.x, axis.y, axis.z) - 1) < 1e-5) ||
        ![tip.x, tip.y, tip.z].every(Number.isFinite)) throw new Error('Invalid simulation pose');
    lastPoint = p;
    return lastPose = { tip, axis };
  };
  const pushChord = (
    a: Vec8,
    b: Vec8,
    tool: IgmTool,
    usedFallbackTool: boolean,
    source?: SourceRef,
  ) => {
    const head = geometry.undercutHead(tool);
    const dimensions = toolDimensions(tool);
    const { radius } = dimensions;
    const custom = resolveProfile(tool, usedFallbackTool, radius, dimensions.fluteLength);
    const { fluteLength: fluteLen, stickout: holderStartZ } =
      custom ? toolDimensions(tool, custom.height) : dimensions;
    const toolKind = custom ? custom.kind : tool.type === 'ball' ? 1 : 0;
    const toolSlot = getToolSlot(tool.number);
    const { tip: p0, axis: ax0 } = pose(a);
    const { tip: p1, axis: ax1 } = pose(b);
    const axMid = { x: ax0.x + ax1.x, y: ax0.y + ax1.y, z: ax0.z + ax1.z };
    const len = Math.hypot(axMid.x, axMid.y, axMid.z) || 1;
    const axis = { x: axMid.x / len, y: axMid.y / len, z: axMid.z / len };
    const tilted = !!evaluate && axis.z < 0.999999;
    // On withdrawal the neck reaches the roof before the cutting head.
    const bodyLeads = head && detectCollisions &&
      (p1.x - p0.x) * axis.x + (p1.y - p0.y) * axis.y + (p1.z - p0.z) * axis.z > 0;
    if (detectCollisions) {
      const horizontal = axis.z === 1 && p0.z === p1.z;
      if (!horizontal || pendingPlane?.tool !== tool || pendingPlane.z !== p0.z) flushChecks();
      if (bodyLeads) flushCutBatch();
      pendingPlane = horizontal ? { tool, z: p0.z } : undefined;
    }
    const segLen = Math.hypot(p1.x - p0.x, p1.y - p0.y, p1.z - p0.z);
    // Subdivide long cuts so no single GPU thread loops over huge AABBs at 512³
    // (prevents GPU watchdog timeouts AND maximizes GPU thread parallelism)
    const maxSubLen = Math.max(radius * 1.5, voxelSize * 14);
    let subSteps = segLen > maxSubLen ? Math.min(128, Math.ceil(segLen / maxSubLen)) : 1;
    if (head) {
      // The GPU closest-tip approximation misses part of a short head on
      // oblique moves. Keep those chords below half a voxel; leave horizontal
      // strokes and axial plunges on the normal fast paths.
      const axial = Math.abs((p1.x - p0.x) * axis.x + (p1.y - p0.y) * axis.y + (p1.z - p0.z) * axis.z);
      if (axial > 1e-8 && axial < segLen * (1 - 1e-10)) {
        subSteps = Math.max(subSteps, Math.ceil(2 * segLen / voxelSize));
        if (subSteps > 16384) throw new Error('Undercut ramp exceeds preview limits');
      }
    }
    for (let si = 0; si < subSteps; si++) {
      const t0 = si / subSteps;
      const t1 = (si + 1) / subSteps;
      segs.push({
        p0: {
          x: p0.x + (p1.x - p0.x) * t0,
          y: p0.y + (p1.y - p0.y) * t0,
          z: p0.z + (p1.z - p0.z) * t0,
        },
        p1: {
          x: p0.x + (p1.x - p0.x) * t1,
          y: p0.y + (p1.y - p0.y) * t1,
          z: p0.z + (p1.z - p0.z) * t1,
        },
        axis,
        radius,
        // All GPU passes use this same extent. Never stretch a short head into its neck.
        fluteLen: head?.height ?? Math.max(fluteLen, radius * 2),
        toolKind,
        toolSlot,
      });
    }

    // Skip non-cutting shank & holder checks during live scrubbing / preview passes (`detectCollisions: false`)
    if (!detectCollisions) return;

    const hasHolder = Boolean(tool.holder && tool.holder.segments.length > 0);

    // Check non-cutting shank above fluteLen (up to holderStartZ if a holder is mounted, else +25mm).
    // Spatially thin checks on dense 3D toolpaths so we don't dispatch thousands of redundant checks.
    if (head) {
      for (const zone of geometry.undercutBody(head)) {
        if (!tilted && (Math.min(p0.z, p1.z) + zone.z0 >= stock.maxZ ||
            !overlapsStockXY(p0, p1, zone.radius, stock))) continue;
        checks.push({ moveIndex,
          p0, p1, axis, radius: zone.radius, axialStart: zone.z0, axialEnd: zone.z1,
          detail: `T${tool.number} ${zone.role} → stock`, checkKind: 2, source, toolNumber: tool.number,
        });
      }
    }
    const shankTopZ = hasHolder ? holderStartZ : fluteLen + 25.0;
    const shankBotZ = Math.min(p0.z, p1.z) + fluteLen * Math.max(0.1, axis.z);
    if (
      !head && shankTopZ > fluteLen + 0.75 &&
      (tilted || (shankBotZ < stock.maxZ - 0.25 &&
      overlapsStockXY(p0, p1, radius, stock)))
    ) {
      const minShankStepXY = Math.max(1.0, radius * 0.45);
      const shankMoved =
        !lastShankCheckPos ||
        Math.hypot(p1.x - lastShankCheckPos.x, p1.y - lastShankCheckPos.y) >= minShankStepXY ||
        Math.abs(p1.z - lastShankCheckPos.z) >= 0.5;
      if (tilted || shankMoved) {
        checks.push({ moveIndex,
          p0,
          p1,
          axis,
          radius: Math.max(0.05, radius * 0.88),
          axialStart: fluteLen + 0.5,
          axialEnd: shankTopZ,
          checkKind: 2,
          source,
          toolNumber: tool.number,
        });
        lastShankCheckPos = p1;
      }
    }

    // Check parametric tool holder sections (e.g. ER16/ER25 collet nut & chuck) against stock SDF.
    // Spatially thin checks on dense 3D toolpaths: a Ø28-63 mm holder only needs checking every ~2-4 mm
    // in XY (or 0.5 mm in Z), cutting GPU work by 30-60x with zero loss of crash accuracy.
    if (tool.holder && tool.holder.segments.length > 0) {
      let curZ = holderStartZ;
      const firstSeg = tool.holder.segments[0]!;
      const minHolderRad = holderEnvelope(firstSeg).radius;
      const minStepXY = Math.max(1.5, minHolderRad * 0.16);
      const movedEnough =
        !lastHolderCheckPos ||
        Math.hypot(p1.x - lastHolderCheckPos.x, p1.y - lastHolderCheckPos.y) >= minStepXY ||
        Math.abs(p1.z - lastHolderCheckPos.z) >= 0.5;
      if (head || tilted || movedEnough) {
        const holderName = tool.holder.preset ? tool.holder.preset.toUpperCase() : 'Holder';
        let emittedAny = false;
        for (const hSeg of tool.holder.segments) {
          const { height: hLen, radius: hRad } = holderEnvelope(hSeg);
          const hBotZ = Math.min(p0.z, p1.z) + curZ * Math.max(0.1, axis.z);
          if (tilted || (hBotZ < stock.maxZ - (head ? 0 : 0.25) && overlapsStockXY(p0, p1, hRad, stock))) {
            checks.push({ moveIndex,
              p0,
              p1,
              axis,
              radius: head ? hRad : hRad * 0.96,
              axialStart: curZ,
              axialEnd: curZ + hLen,
              checkKind: 2,
              isHolder: true,
              detail: `${holderName} → Stock`,
              source,
              toolNumber: tool.number,
            });
            emittedAny = true;
          }
          curZ += hLen;
        }
        if (emittedAny) {
          lastHolderCheckPos = p1;
        }
      }
    }
    if (bodyLeads && checks.length > checkStart) {
      steps.push({ kind: 'check', startIdx: checkStart, count: checks.length - checkStart });
      checkStart = checks.length;
    }
  };

  // A GPU segment carries a single axis. Split in unwrapped coordinates
  // before evaluating poses: a complete turn has identical endpoint axes.
  const pieces = (a: Vec8, b: Vec8) => {
    if (!evaluate) return 1;
    const degrees = rotarySpan(a, b);
    if (degrees > 16384) throw new Error('Unsupported rotary span');
    return Math.max(1, Math.ceil(degrees));
  };
  const pushCutPair = (a: Vec8, b: Vec8, tool: IgmTool, fallback: boolean, source?: SourceRef) => {
    const count = pieces(a, b);
    let prev = a;
    for (let i = 1; i <= count; i++) {
      const next = i === count ? b : interpolateAxes(a, b, i / count);
      pushChord(prev, next, tool, fallback, source);
      prev = next;
    }
  };
  let partialRequiresReplay = false;
  let tailStart: number | undefined;
  let cutsSeen = 0;
  let moveIndex = -1;
  for (const move of visibleMoves) {
    moveIndex++;
    if (cutsSeen >= cutLimit && progress < 1) break;

    const mappedTool = move.toolNumber !== undefined ? toolMap.get(move.toolNumber) : undefined;
    const tool = mappedTool ?? fallbackTool;
    const usedFallbackTool = mappedTool === undefined;

    if (move.kind === 'rapid') {
      if (!detectCollisions || cutsSeen < startCutIdx) continue;
      if (move.type !== 'line') continue;
      const head = geometry.undercutHead(tool);
      const { radius, fluteLength: fluteLen } = toolDimensions(tool);
      const body: { role: string; radius: number; z0: number; z1: number }[] =
        head ? geometry.undercutBody(head) : [];
      if (head && tool.holder) {
        let z0 = head.stickout;
        for (const section of tool.holder.segments) {
          const envelope = holderEnvelope(section);
          body.push({ role: 'holder', radius: envelope.radius, z0, z1: z0 + envelope.height });
          z0 += envelope.height;
        }
      }
      const bodyRadius = body.reduce((r, zone) => Math.max(r, zone.radius), radius);
      const count = pieces(move.start, move.end);
      flushChecks();
      for (let i = 0; i < count; i++) {
        const { tip: p0, axis: ax0 } = pose(i ? interpolateAxes(move.start, move.end, i / count) : move.start);
        const { tip: p1, axis: ax1 } = pose(interpolateAxes(move.start, move.end, (i + 1) / count));
        // Tip-only bounds cannot exclude a tilted shank from the stock.
        const tilted = evaluate && (ax0.z < 0.999999 || ax1.z < 0.999999);
        const retract = Math.hypot(p1.x - p0.x, p1.y - p0.y) < 1e-3 && p1.z > p0.z;
        if (!tilted && ((retract && !head) || Math.min(p0.z, p1.z) >= stock.maxZ - 0.1 ||
            !overlapsStockXY(p0, p1, bodyRadius, stock))) continue;
        const axMid = { x: ax0.x + ax1.x, y: ax0.y + ax1.y, z: ax0.z + ax1.z };
        const len = Math.hypot(axMid.x, axMid.y, axMid.z) || 1;
        const axis = { x: axMid.x / len, y: axMid.y / len, z: axMid.z / len };
        // Slightly inset radius & tip clearance so conical drill tips / ball-nose corners don't false-positive on walls
        const rapidRadius = Math.max(0.05, radius * 0.82);
        const rapidStart = tool.type === 'drill' || tool.type === 'ball' || tool.type === 'vbit' ? radius * 0.5 : 0;
        for (const zone of body) {
          checks.push({ moveIndex,
            p0, p1, axis, radius: zone.radius, axialStart: zone.z0, axialEnd: zone.z1,
            detail: `G0 T${tool.number} ${zone.role} → stock`,
            checkKind: 1, source: move.sourceRef, toolNumber: tool.number,
          });
        }
        checks.push({ moveIndex,
          ...(head ? { detail: `G0 T${tool.number} head → stock` } : {}),
          p0, p1, axis, radius: head?.radius ?? rapidRadius, topRadius: head?.topRadius,
          axialStart: rapidStart, axialEnd: head?.height ?? fluteLen + 25,
          checkKind: 1, source: move.sourceRef, toolNumber: tool.number,
        });
      }
      flushChecks();
      continue;
    }

    // Cut segment
    if (cutsSeen < startCutIdx) {
      cutsSeen++;
      continue;
    }
    const segFrac = cutsSeen === fullCount && partial > 1e-6 && partial < 1 ? partial : 1;
    if (move.type === 'line') {
      // Repartitioning a partially cut rotating line changes its midpoint
      // axes. Rebuild that preview, but keep XYZ and fixed poses incremental.
      if (segFrac < 1) {
        partialRequiresReplay = move.start.a !== move.end.a || move.start.b !== move.end.b ||
          move.start.c !== move.end.c;
      }
      pushCutPair(
        move.start,
        interpolateAxes(move.start, move.end, segFrac),
        tool,
        usedFallbackTool,
        move.sourceRef,
      );
    } else if (move.type === 'arc') {
      partialRequiresReplay = segFrac < 1;
      const pts = sampleRaymarchArc(move, tol, segFrac, deps?.motion);
      for (let k = 0; k + 1 < pts.length; k++) {
        if (partialRequiresReplay && !detectCollisions && k === pts.length - 2) {
          flushCutBatch();
          tailStart = segs.length;
        }
        pushCutPair(pts[k]!, pts[k + 1]!, tool, usedFallbackTool, move.sourceRef);
      }
    } else if (move.type === 'bezier' || move.type === 'spline') {
      if (!deps?.motion?.samplePreviewCurve) throw new Error('Curves require sdk.machiningGeometry.samplePreviewCurve');
      partialRequiresReplay = segFrac < 1;
      const pts = deps.motion.samplePreviewCurve(move, tol, segFrac);
      for (let k = 0; k + 1 < pts.length; k++) {
        pushCutPair(pts[k]!, pts[k + 1]!, tool, usedFallbackTool, move.sourceRef);
      }
    }
    cutsSeen++;
  }

  flushCutBatch();
  flushChecks();

  const profileRadii = new Float32Array(Math.max(1, packedProfiles.length) * AXIAL_PROFILE_BINS);
  for (let i = 0; i < packedProfiles.length; i++) {
    profileRadii.set(packedProfiles[i]!, i * AXIAL_PROFILE_BINS);
  }
  return { segs, checks, steps, profileRadii, toolLegend, fullCount, partial, partialRequiresReplay, tailStart };
}

/**
 * Zero-readback, 0-triangle Sparse 8×8×8 Brick-Grid GPU Raymarching SDF stock simulator:
 * - Up to 512³ effective 3D resolution within WebGPU's 128 MiB default storage buffer limit
 * - Only allocates 8×8×8 bricks touched by toolpaths (untouched stock is exact analytical SDF)
 * - Race-free per-voxel `toolId` surface coloring & chronological G0/shank collision detection
 */
export async function simulateWebGpuRaymarchVolume(
  device: GpuDeviceLike,
  doc: IgmDocument,
  options?: StockSimOptions,
  deps?: WebGpuRaymarchDeps,
): Promise<SdfVolumeDescriptor | null> {
  if (!device) return null;

  // Serialize GPU writes to the shared sparse brick buffers so an aborting chunked run
  // finishes its tiny in-flight command buffer before the next simulation overwrites buffers.
  const prevTail = activeSimTail;
  let releaseTail!: () => void;
  activeSimTail = new Promise<void>((resolve) => {
    releaseTail = resolve;
  });
  await prevTail;

  try {
    return await simulateWebGpuRaymarchVolumeInner(device, doc, options, deps);
  } finally {
    releaseTail();
  }
}

async function simulateWebGpuRaymarchVolumeInner(
  device: GpuDeviceLike,
  doc: IgmDocument,
  options?: StockSimOptions,
  deps?: WebGpuRaymarchDeps,
): Promise<SdfVolumeDescriptor | null> {
  const stock = resolveStockDomain(doc, options?.stock);
  if (!deps?.motion?.cutProgress) throw new Error('Raymarch requires the current sdk.machiningGeometry');
  if (options?.poseModel && !options.evaluatePose) throw new Error('Unresolved simulation model');
  if (options?.evaluatePose && options.rotaryAxisA?.enabled) throw new Error('Conflicting simulation frames');
  const spanX = Math.max(1, stock.maxX - stock.minX);
  const spanY = Math.max(1, stock.maxY - stock.minY);
  const spanZ = Math.max(1, stock.maxZ - stock.minZ);
  const maxSpan = Math.max(spanX, spanY, spanZ);

  // Sparse 8×8×8 bricks support up to 512³ within 93.75 MiB brick pool (< 128 MiB WebGPU limit)
  const res = Math.max(32, Math.min(512, Math.round(options?.resolution ?? 224)));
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
  const gx = Math.ceil(nx / 8);
  const gy = Math.ceil(ny / 8);
  const gz = Math.ceil(nz / 8);
  const totalBricks = gx * gy * gz;
  const maxBricks = Math.min(totalBricks, getMaxSparseBricksForDevice(device));

  if (options?.signal?.aborted) throw new Error('Simulation aborted');
  options?.onProgress?.(0.15);

  const pipes = getOrCreatePipelines(device);
  const volBufs = getOrCreateSparseBuffers(device, totalBricks, maxBricks);

  // Check if we can use the 0-VRAM forward-incremental fast path (forward scrubbing & live run)
  const stockKey = `${stock.minX},${stock.minY},${stock.minZ},${stock.maxX},${stock.maxY},${stock.maxZ},${stock.stockKind}`;
  const detectCollisions = options?.detectCollisions !== false;
  const inc = volBufs.incremental;
  const incMatches =
    inc !== null &&
    inc.doc === doc &&
    inc.evaluatePose === options?.evaluatePose &&
    inc.res === res &&
    inc.stockKey === stockKey &&
    inc.toolsRef === options?.tools &&
    inc.defaultToolRef === options?.defaultTool &&
    inc.toolProfilesRef === options?.toolProfiles &&
    inc.defaultToolProfileRef === options?.defaultToolProfile;

  let isIncremental = false;
  let startCutIdx = 0;
  if (incMatches && inc) {
    // Count total visible cuts to compare target cut position against cached progress
    let totalVisibleCuts = 0;
    for (const layer of doc.layers) {
      if (!layer.visible) continue;
      for (const s of layer.segments) {
        if (s.kind === 'cut') totalVisibleCuts++;
      }
    }
    const progress = Math.max(0, Math.min(1, options?.progress ?? 1));
    const { fullCount: targetFull, partial: targetPartial } = deps.motion.cutProgress(totalVisibleCuts, progress);
    const sameProgress =
      targetFull === inc.fullCutCount && Math.abs(targetPartial - inc.partial) < 1e-6;

    if (sameProgress && (inc.detectCollisions || !detectCollisions)) {
      // Exact same progress already in GPU VRAM — 0 GPU work!
      options?.onProgress?.(1);
      return {
        sparse: {
          indirectionBuffer: volBufs.indirectionBuf,
          brickPoolBuffer: volBufs.brickPoolBuf,
          volDims: { x: nx, y: ny, z: nz },
          gridDims: { x: gx, y: gy, z: gz },
          sdfScale: SDF_SCALE,
        },
        toolLegend: inc.toolLegend,
        collisions: detectCollisions ? inc.collisions : [],
        origin,
        extent: {
          x: (nx - 1) * voxelSize,
          y: (ny - 1) * voxelSize,
          z: (nz - 1) * voxelSize,
        },
        voxelSize,
        stockMin: { x: stock.minX, y: stock.minY, z: stock.minZ },
        stockMax: { x: stock.maxX, y: stock.maxY, z: stock.maxZ },
        stockKind: stock.stockKind,
        onBindSwapped: () => {
          flushPendingSwapBuffers(device, volBufs.indirectionBuf, volBufs.brickPoolBuf);
        },
      };
    }

    // On release an unchecked preview has already removed later stock.
    // Replay the prefix instead of testing historical moves against that volume.
    // Only resume a checked run at a completed motion boundary.
    if (
      (!detectCollisions || (inc.detectCollisions && inc.partial === 0)) &&
      (!inc.partialRequiresReplay || inc.savedTail) &&
      (targetFull > inc.fullCutCount ||
        (targetFull === inc.fullCutCount && targetPartial > inc.partial))
    ) {
      isIncremental = true;
      startCutIdx = inc.fullCutCount;
    }
  }

  // Invalidate incremental state until this run finishes cleanly (protects against mid-run aborts)
  const prevCollisions = detectCollisions && isIncremental && inc ? inc.collisions : [];
  const prevLegend = isIncremental && inc ? inc.toolLegend : undefined;
  volBufs.incremental = null;

  const collected = collectSimulationWork(
    doc,
    stock,
    voxelSize,
    options,
    deps,
    startCutIdx,
    prevLegend,
  );
  const segs = collected.segs;
  const savedTail = collected.tailStart === undefined ? undefined
    : tailBox(segs, collected.tailStart, origin, voxelSize, gx, gy, gz);
  const checks = collected.checks;
  const steps = collected.steps;
  const { profileRadii, toolLegend, fullCount, partial } = collected;

  // SparseGridUniforms: 80 bytes
  const uBuf = new ArrayBuffer(80);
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
  uu[16] = gx;
  uu[17] = gy;
  uu[18] = gz;
  uu[19] = volBufs.brickPoolCapacity;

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
    su[o + 11] = (s.toolKind & 0xffff) | ((s.toolSlot & 0xff) << 16);
  }

  // CollisionCheckSeg: 64 bytes per candidate
  const checkBufData = new ArrayBuffer(Math.max(64, checks.length * 64));
  const cf = new Float32Array(checkBufData);
  const cu = new Uint32Array(checkBufData);
  for (let i = 0; i < checks.length; i++) {
    const c = checks[i]!;
    const o = i * 16;
    cf[o + 0] = c.p0.x;
    cf[o + 1] = c.p0.y;
    cf[o + 2] = c.p0.z;
    cf[o + 3] = c.radius;
    cf[o + 4] = c.p1.x;
    cf[o + 5] = c.p1.y;
    cf[o + 6] = c.p1.z;
    cf[o + 7] = c.axialStart;
    cf[o + 8] = c.axis.x;
    cf[o + 9] = c.axis.y;
    cf[o + 10] = c.axis.z;
    cf[o + 11] = c.axialEnd;
    cu[o + 12] = i;
    cu[o + 13] = c.checkKind;
    cf[o + 14] = c.topRadius ?? c.radius;
  }

  // Sub-chunk large carve/check steps so nodePoolBuf (1M nodes) NEVER overflows even for wide
  // Ø63 mm ER32 holders at 512³ (~9,000 bricks per check × 32 = 288K << 1M nodes).
  const maxPerSubmit = getMaxSegsPerGpuSubmit(res);
  const maxCheckPerSubmit = res > 384 ? 32 : res > 256 ? 64 : 128;
  const chunkedSteps: ChronoStep[] = [];
  for (const st of steps) {
    const limit = st.kind === 'check' ? maxCheckPerSubmit : maxPerSubmit;
    if (st.count <= limit) {
      chunkedSteps.push(st);
    } else {
      for (let off = 0; off < st.count; off += limit) {
        chunkedSteps.push({
          kind: st.kind,
          startIdx: st.startIdx + off,
          count: Math.min(limit, st.count - off),
        });
      }
    }
  }

  // BatchUniforms: 256-byte aligned slot per chronological chunk
  const batchBytes = Math.max(BATCH_UNIFORM_STRIDE, chunkedSteps.length * BATCH_UNIFORM_STRIDE);
  const batchData = new Uint32Array(batchBytes / 4);
  for (let i = 0; i < chunkedSteps.length; i++) {
    const st = chunkedSteps[i]!;
    const o = (i * BATCH_UNIFORM_STRIDE) / 4;
    batchData[o + 0] = st.startIdx;
    batchData[o + 1] = st.count;
    batchData[o + 2] = MAX_BIN_NODES;
  }

  // Reuse/grow storage & uniform buffers safely (retire old buffers only after GPU finishes)
  if (!volBufs.segBuf || volBufs.segBufBytes < segBuf.byteLength) {
    retireBufferAfterGpuDone(device, volBufs.segBuf);
    volBufs.segBufBytes = Math.max(4096, segBuf.byteLength);
    volBufs.segBuf = device.createBuffer({
      size: volBufs.segBufBytes,
      usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST,
    });
  }
  if (!volBufs.profileBuf || volBufs.profileBufBytes < profileRadii.byteLength) {
    retireBufferAfterGpuDone(device, volBufs.profileBuf);
    volBufs.profileBufBytes = Math.max(1024, profileRadii.byteLength);
    volBufs.profileBuf = device.createBuffer({
      size: volBufs.profileBufBytes,
      usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST,
    });
  }
  if (!volBufs.checkBuf || volBufs.checkBufBytes < checkBufData.byteLength) {
    retireBufferAfterGpuDone(device, volBufs.checkBuf);
    volBufs.checkBufBytes = Math.max(1024, checkBufData.byteLength);
    volBufs.checkBuf = device.createBuffer({
      size: volBufs.checkBufBytes,
      usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST,
    });
  }
  const flagBytes = Math.max(16, Math.ceil((Math.max(1, checks.length) * 4) / 4) * 4);
  if (!volBufs.collisionFlagBuf || volBufs.collisionBufBytes < flagBytes) {
    retireBufferAfterGpuDone(device, volBufs.collisionFlagBuf);
    volBufs.collisionBufBytes = Math.max(256, flagBytes);
    volBufs.collisionFlagBuf = device.createBuffer({
      size: volBufs.collisionBufBytes,
      usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST | GPU_BUFFER_USAGE.COPY_SRC,
    });
  }
  if (!volBufs.batchUniformBuf || volBufs.batchUniformBytes < batchBytes) {
    retireBufferAfterGpuDone(device, volBufs.batchUniformBuf);
    volBufs.batchUniformBytes = Math.max(BATCH_UNIFORM_STRIDE * 4, batchBytes);
    volBufs.batchUniformBuf = device.createBuffer({
      size: volBufs.batchUniformBytes,
      usage: GPU_BUFFER_USAGE.UNIFORM | GPU_BUFFER_USAGE.COPY_DST,
    });
  }

  device.queue.writeBuffer(pipes.uniformBuf, 0, uBuf);
  device.queue.writeBuffer(pipes.checkCountBuf, 0, new Uint32Array([checks.length, 0, 0, 0]));
  device.queue.writeBuffer(volBufs.segBuf, 0, segBuf);
  device.queue.writeBuffer(volBufs.profileBuf, 0, profileRadii);
  if (checks.length > 0) {
    device.queue.writeBuffer(volBufs.checkBuf, 0, checkBufData);
    device.queue.writeBuffer(volBufs.collisionFlagBuf, 0, new Uint32Array(checks.length));
  }
  if (chunkedSteps.length > 0) {
    device.queue.writeBuffer(volBufs.batchUniformBuf, 0, batchData);
  }

  const clearBG = device.createBindGroup({
    layout: pipes.clearPipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: pipes.uniformBuf } },
      { binding: 1, resource: { buffer: volBufs.indirectionBuf } },
      { binding: 2, resource: { buffer: pipes.brickCounterBuf } },
    ],
  });
  const allocBG = device.createBindGroup({
    layout: pipes.allocPipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: pipes.uniformBuf } },
      { binding: 1, resource: { buffer: volBufs.indirectionBuf } },
      { binding: 2, resource: { buffer: pipes.brickCounterBuf } },
    ],
  });
  const initBricksBG = device.createBindGroup({
    layout: pipes.initBricksPipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: pipes.uniformBuf } },
      { binding: 1, resource: { buffer: volBufs.indirectionBuf } },
      { binding: 2, resource: { buffer: volBufs.brickPoolBuf } },
    ],
  });

  const encoder = device.createCommandEncoder();

  // 1. Clear indirection grid & reset brick allocator counter (skipped on forward-incremental runs!)
  if (isIncremental && inc?.savedTail) {
    copyTail(volBufs, encoder, inc.savedTail, gx, gy, true);
  }
  if (!isIncremental) {
    const clearPass = encoder.beginComputePass();
    clearPass.setPipeline(pipes.clearPipeline);
    clearPass.setBindGroup(0, clearBG);
    clearPass.dispatchWorkgroups(Math.ceil(totalBricks / 64));
    clearPass.end();
  }

  // 2. Mark active 8×8×8 bricks touched by cuts and collision checks
  if (segs.length > 0) {
    const markCutBG = device.createBindGroup({
      layout: pipes.markCutPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: pipes.uniformBuf } },
        { binding: 1, resource: { buffer: volBufs.segBuf } },
        { binding: 2, resource: { buffer: volBufs.indirectionBuf } },
      ],
    });
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipes.markCutPipeline);
    pass.setBindGroup(0, markCutBG);
    pass.dispatchWorkgroups(Math.ceil(segs.length / 64));
    pass.end();
  }
  if (checks.length > 0) {
    const markCheckBG = device.createBindGroup({
      layout: pipes.markCheckPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: pipes.uniformBuf } },
        { binding: 1, resource: { buffer: volBufs.checkBuf } },
        { binding: 2, resource: { buffer: volBufs.indirectionBuf } },
        { binding: 3, resource: { buffer: pipes.checkCountBuf } },
      ],
    });
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipes.markCheckPipeline);
    pass.setBindGroup(0, markCheckBG);
    pass.dispatchWorkgroups(Math.ceil(checks.length / 64));
    pass.end();
  }

  // 3. Allocate contiguous brick pool slots & initialize stock SDF only for active bricks
  if (segs.length > 0 || checks.length > 0) {
    const allocPass = encoder.beginComputePass();
    allocPass.setPipeline(pipes.allocPipeline);
    allocPass.setBindGroup(0, allocBG);
    allocPass.dispatchWorkgroups(Math.ceil(totalBricks / 64));
    allocPass.end();

    const initPass = encoder.beginComputePass();
    initPass.setPipeline(pipes.initBricksPipeline);
    initPass.setBindGroup(0, initBricksBG);
    // 1 workgroup per 8×8×8 brick (empty bricks exit on the 1st read!)
    initPass.dispatchWorkgroups(gx, gy, gz);
    initPass.end();
  }

  // Submit setup passes (clear + mark + alloc + initBricks) first
  device.queue.submit([encoder.finish()]);
  if (chunkedSteps.length > 1 && typeof device.queue.onSubmittedWorkDone === 'function') {
    await device.queue.onSubmittedWorkDone();
    if (options?.signal?.aborted) throw new Error('Simulation aborted');
  }

  // 4. Execute chronological cut chunks (Brick-Centric Gather: 0 atomics in voxel loop!) & collision checks
  const clearHeadsBG = device.createBindGroup({
    layout: pipes.clearHeadsPipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: pipes.uniformBuf } },
      { binding: 1, resource: { buffer: volBufs.brickHeadsBuf } },
      { binding: 2, resource: { buffer: pipes.nodeCounterBuf } },
    ],
  });
  const gatherCarveBG = device.createBindGroup({
    layout: pipes.gatherCarvePipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: pipes.uniformBuf } },
      { binding: 1, resource: { buffer: volBufs.segBuf } },
      { binding: 2, resource: { buffer: volBufs.indirectionBuf } },
      { binding: 3, resource: { buffer: volBufs.brickPoolBuf } },
      { binding: 4, resource: { buffer: volBufs.profileBuf } },
      { binding: 5, resource: { buffer: volBufs.brickHeadsBuf } },
      { binding: 6, resource: { buffer: volBufs.nodePoolBuf } },
    ],
  });
  const gatherCollisionBG = device.createBindGroup({
    layout: pipes.gatherCollisionPipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: pipes.uniformBuf } },
      { binding: 1, resource: { buffer: volBufs.checkBuf } },
      { binding: 2, resource: { buffer: volBufs.indirectionBuf } },
      { binding: 3, resource: { buffer: volBufs.brickPoolBuf } },
      { binding: 4, resource: { buffer: volBufs.collisionFlagBuf } },
      { binding: 5, resource: { buffer: volBufs.brickHeadsBuf } },
      { binding: 6, resource: { buffer: volBufs.nodePoolBuf } },
    ],
  });
  const binLayout = pipes.binSegmentsPipeline.getBindGroupLayout(0);
  const binChecksLayout = pipes.binChecksPipeline.getBindGroupLayout(0);
  const totalChunkWork = Math.max(
    1,
    chunkedSteps.reduce((acc, s) => acc + s.count, 0),
  );
  let doneChunkWork = 0;
  let pendingWork = 0;
  let lastYieldMs = typeof performance !== 'undefined' ? performance.now() : 0;
  let chunkEnc = device.createCommandEncoder();

  const flushChunkEncoder = async (isFinal: boolean) => {
    if (pendingWork === 0 && !isFinal) return;
    if (pendingWork > 0) {
      device.queue.submit([chunkEnc.finish()]);
      pendingWork = 0;
      if (!isFinal) {
        chunkEnc = device.createCommandEncoder();
      }
      if (chunkedSteps.length > 1 && typeof device.queue.onSubmittedWorkDone === 'function') {
        await device.queue.onSubmittedWorkDone();
        options?.onProgress?.(0.2 + 0.78 * (doneChunkWork / totalChunkWork));
        // Hand control back to Chrome every ~16 ms so 3D camera orbit & UI stay responsive!
        if (!isFinal && typeof performance !== 'undefined') {
          const now = performance.now();
          if (now - lastYieldMs >= 16) {
            await yieldToBrowserFrame();
            lastYieldMs = performance.now();
          }
        }
      }
    }
  };

  for (let i = 0; i < chunkedSteps.length; i++) {
    if (options?.signal?.aborted) throw new Error('Simulation aborted');
    const st = chunkedSteps[i]!;
    const offset = i * BATCH_UNIFORM_STRIDE;
    if (st.kind === 'carve') {
      if (savedTail && st.startIdx === collected.tailStart) {
        copyTail(volBufs, chunkEnc, savedTail, gx, gy, false);
      }
      // 4a. Clear per-brick linked-list heads & reset node counter
      const clearHPass = chunkEnc.beginComputePass();
      clearHPass.setPipeline(pipes.clearHeadsPipeline);
      clearHPass.setBindGroup(0, clearHeadsBG);
      clearHPass.dispatchWorkgroups(Math.ceil(volBufs.brickPoolCapacity / 64));
      clearHPass.end();

      // 4b. Bin chunk segments into per-brick linked lists (only iterates bricks, not voxels!)
      const binBG = device.createBindGroup({
        layout: binLayout,
        entries: [
          { binding: 0, resource: { buffer: pipes.uniformBuf } },
          { binding: 1, resource: { buffer: volBufs.segBuf } },
          { binding: 2, resource: { buffer: volBufs.indirectionBuf } },
          { binding: 3, resource: { buffer: volBufs.brickHeadsBuf } },
          { binding: 4, resource: { buffer: volBufs.nodePoolBuf } },
          { binding: 5, resource: { buffer: pipes.nodeCounterBuf } },
          { binding: 6, resource: { buffer: volBufs.batchUniformBuf, offset, size: 16 } },
        ],
      });
      const binPass = chunkEnc.beginComputePass();
      binPass.setPipeline(pipes.binSegmentsPipeline);
      binPass.setBindGroup(0, binBG);
      binPass.dispatchWorkgroups(Math.ceil(st.count / 64));
      binPass.end();

      // 4c. Brick-centric gather carve: 1 workgroup per 8×8×8 brick, register-local SDF, 0 atomics!
      const gatherPass = chunkEnc.beginComputePass();
      gatherPass.setPipeline(pipes.gatherCarvePipeline);
      gatherPass.setBindGroup(0, gatherCarveBG);
      gatherPass.dispatchWorkgroups(gx, gy, gz);
      gatherPass.end();
    } else {
      // 4d. Brick-centric gather collision check (0 atomics on brickPool, 8 voxels/thread!)
      const clearHPass = chunkEnc.beginComputePass();
      clearHPass.setPipeline(pipes.clearHeadsPipeline);
      clearHPass.setBindGroup(0, clearHeadsBG);
      clearHPass.dispatchWorkgroups(Math.ceil(volBufs.brickPoolCapacity / 64));
      clearHPass.end();

      const binCheckBG = device.createBindGroup({
        layout: binChecksLayout,
        entries: [
          { binding: 0, resource: { buffer: pipes.uniformBuf } },
          { binding: 1, resource: { buffer: volBufs.checkBuf } },
          { binding: 2, resource: { buffer: volBufs.indirectionBuf } },
          { binding: 3, resource: { buffer: volBufs.brickHeadsBuf } },
          { binding: 4, resource: { buffer: volBufs.nodePoolBuf } },
          { binding: 5, resource: { buffer: pipes.nodeCounterBuf } },
          { binding: 6, resource: { buffer: volBufs.batchUniformBuf, offset, size: 16 } },
        ],
      });
      const binCheckPass = chunkEnc.beginComputePass();
      binCheckPass.setPipeline(pipes.binChecksPipeline);
      binCheckPass.setBindGroup(0, binCheckBG);
      binCheckPass.dispatchWorkgroups(Math.ceil(st.count / 64));
      binCheckPass.end();

      const gatherColPass = chunkEnc.beginComputePass();
      gatherColPass.setPipeline(pipes.gatherCollisionPipeline);
      gatherColPass.setBindGroup(0, gatherCollisionBG);
      gatherColPass.dispatchWorkgroups(gx, gy, gz);
      gatherColPass.end();
    }
    doneChunkWork += st.count;
    pendingWork += st.count;
    const flushThreshold = st.kind === 'check' ? maxCheckPerSubmit : maxPerSubmit;
    if (pendingWork >= flushThreshold) {
      await flushChunkEncoder(i === chunkedSteps.length - 1);
    }
  }
  await flushChunkEncoder(true);

  const shouldReadCollisions = checks.length > 0 && options?.detectCollisions !== false;
  // Dedicated per-call tiny staging buffer so concurrent calls never hit "used in submit while mapped"
  const collisionReadBuf = shouldReadCollisions
    ? device.createBuffer({
        size: checks.length * 4,
        usage: GPU_BUFFER_USAGE.COPY_DST | GPU_BUFFER_USAGE.MAP_READ,
      })
    : null;
  if (collisionReadBuf) {
    const copyEnc = device.createCommandEncoder();
    copyEnc.copyBufferToBuffer(
      volBufs.collisionFlagBuf,
      0,
      collisionReadBuf,
      0,
      checks.length * 4,
    );
    device.queue.submit([copyEnc.finish()]);
  }

  const collisions: StockSimCollision[] = isIncremental ? [...prevCollisions] : [];
  if (collisionReadBuf?.mapAsync) {
    try {
      await collisionReadBuf.mapAsync(GPU_MAP_MODE_READ, 0, checks.length * 4);
      const flags = new Uint32Array(
        collisionReadBuf.getMappedRange(0, checks.length * 4).slice(0),
      );
      collisionReadBuf.unmap();

      const seen = new Set<string>();
      for (let i = 0; i < checks.length; i++) {
        const flag = flags[i] ?? 0;
        if (flag === 0) continue;
        const c = checks[i]!;
        const kind =
          flag === 1 ? 'rapid-crash' : c.isHolder ? 'holder-collision' : 'shank-collision';
        const dedupKey = `${kind}:${c.toolNumber}:${c.detail}:${c.moveIndex}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        collisions.push({
          moveIndex: c.moveIndex,
          kind,
          source: c.source,
          toolNumber: c.toolNumber,
          ...(c.detail ? { detail: c.detail } : {}),
          position: {
            x: (c.p0.x + c.p1.x) * 0.5,
            y: (c.p0.y + c.p1.y) * 0.5,
            z: (c.p0.z + c.p1.z) * 0.5,
          },
        });
      }
    } finally {
      collisionReadBuf.destroy?.();
    }
  }

  volBufs.incremental = {
    doc,
    res,
    stockKey,
    toolsRef: options?.tools,
    defaultToolRef: options?.defaultTool,
    toolProfilesRef: options?.toolProfiles,
    defaultToolProfileRef: options?.defaultToolProfile,
    evaluatePose: options?.evaluatePose,
    partialRequiresReplay: collected.partialRequiresReplay,
    savedTail,
    detectCollisions,
    fullCutCount: fullCount,
    partial,
    toolLegend,
    collisions,
  };

  options?.onProgress?.(1);

  return {
    sparse: {
      indirectionBuffer: volBufs.indirectionBuf,
      brickPoolBuffer: volBufs.brickPoolBuf,
      volDims: { x: nx, y: ny, z: nz },
      gridDims: { x: gx, y: gy, z: gz },
      sdfScale: SDF_SCALE,
    },
    toolLegend,
    collisions,
    origin,
    extent: {
      x: (nx - 1) * voxelSize,
      y: (ny - 1) * voxelSize,
      z: (nz - 1) * voxelSize,
    },
    voxelSize,
    stockMin: { x: stock.minX, y: stock.minY, z: stock.minZ },
    stockMax: { x: stock.maxX, y: stock.maxY, z: stock.maxZ },
    stockKind: stock.stockKind,
    onBindSwapped: () => {
      flushPendingSwapBuffers(device, volBufs.indirectionBuf, volBufs.brickPoolBuf);
    },
  };
}

function evalAnalyticalStockCpu(x: number, y: number, z: number, stock: StockDomain): number {
  const cx = (stock.minX + stock.maxX) * 0.5;
  const cy = (stock.minY + stock.maxY) * 0.5;
  const cz = (stock.minZ + stock.maxZ) * 0.5;
  const hx = (stock.maxX - stock.minX) * 0.5;
  const hy = (stock.maxY - stock.minY) * 0.5;
  const hz = (stock.maxZ - stock.minZ) * 0.5;
  if (stock.stockKind === 0) {
    const qx = Math.abs(x - cx) - hx;
    const qy = Math.abs(y - cy) - hy;
    const qz = Math.abs(z - cz) - hz;
    return (
      Math.hypot(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0)) +
      Math.min(Math.max(qx, qy, qz), 0)
    );
  }
  const dx = x - cx;
  const dy = y - cy;
  const dz = z - cz;
  let axial = 0;
  let radial = 0;
  let halfH = 1;
  let r = 1;
  if (stock.stockKind === 1) {
    axial = Math.abs(dx);
    radial = Math.hypot(dy, dz);
    halfH = hx;
    r = Math.max(hy, hz);
  } else if (stock.stockKind === 2) {
    axial = Math.abs(dy);
    radial = Math.hypot(dx, dz);
    halfH = hy;
    r = Math.max(hx, hz);
  } else {
    axial = Math.abs(dz);
    radial = Math.hypot(dx, dy);
    halfH = hz;
    r = Math.max(hx, hy);
  }
  const qx = radial - r;
  const qy = axial - halfH;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0);
}

const CUBE_EDGES: ReadonlyArray<[number, number]> = [
  [0, 1], [2, 3], [4, 5], [6, 7],
  [0, 2], [1, 3], [4, 6], [5, 7],
  [0, 4], [1, 5], [2, 6], [3, 7],
];

/**
 * On-demand watertight Surface Nets triangle mesh extraction directly from the Sparse 8×8×8
 * Brick-Grid GPU SDF (called only when exporting STL — zero triangles during live rendering!).
 */
export async function extractWebGpuRaymarchMesh(
  device: GpuDeviceLike,
  doc: IgmDocument,
  options?: StockSimOptions,
  deps?: WebGpuRaymarchDeps,
): Promise<MeshGeometryData | null> {
  if (!device) return null;
  // Cap export resolution at 256³ for crisp yet practical STL file sizes (~2-20 MB)
  const exportRes = Math.max(48, Math.min(256, Math.round(options?.resolution ?? 224)));
  const vol = await simulateWebGpuRaymarchVolume(
    device,
    doc,
    {
      ...options,
      resolution: exportRes,
      detectCollisions: false,
    },
    deps,
  );
  if (!vol?.sparse) return null;

  const pipes = getOrCreatePipelines(device);
  const { indirectionBuffer, brickPoolBuffer, volDims, gridDims, sdfScale } = vol.sparse;
  const nx = volDims.x;
  const ny = volDims.y;
  const nz = volDims.z;
  const gx = gridDims.x;
  const gy = gridDims.y;
  const gz = gridDims.z;
  const totalBricks = gx * gy * gz;

  const counterRead = device.createBuffer({
    size: 16,
    usage: GPU_BUFFER_USAGE.COPY_DST | GPU_BUFFER_USAGE.MAP_READ,
  });
  const indirRead = device.createBuffer({
    size: totalBricks * 4,
    usage: GPU_BUFFER_USAGE.COPY_DST | GPU_BUFFER_USAGE.MAP_READ,
  });
  let poolRead: GpuBufferLike | null = null;

  try {
    const enc1 = device.createCommandEncoder();
    enc1.copyBufferToBuffer(pipes.brickCounterBuf, 0, counterRead, 0, 16);
    enc1.copyBufferToBuffer(indirectionBuffer, 0, indirRead, 0, totalBricks * 4);
    device.queue.submit([enc1.finish()]);

    await Promise.all([
      counterRead.mapAsync(GPU_MAP_MODE_READ, 0, 16),
      indirRead.mapAsync(GPU_MAP_MODE_READ, 0, totalBricks * 4),
    ]);
    const allocatedCount = Math.min(
      new Uint32Array(counterRead.getMappedRange(0, 16))[0] ?? 0,
      getMaxSparseBricksForDevice(device),
    );
    const indirection = new Uint32Array(indirRead.getMappedRange(0, totalBricks * 4).slice(0));
    counterRead.unmap();
    indirRead.unmap();

    let brickPool = new Int32Array(0);
    if (allocatedCount > 0) {
      const poolBytes = allocatedCount * BRICK_VOXELS * 4;
      poolRead = device.createBuffer({
        size: poolBytes,
        usage: GPU_BUFFER_USAGE.COPY_DST | GPU_BUFFER_USAGE.MAP_READ,
      });
      const enc2 = device.createCommandEncoder();
      enc2.copyBufferToBuffer(brickPoolBuffer, 0, poolRead, 0, poolBytes);
      device.queue.submit([enc2.finish()]);
      await poolRead.mapAsync(GPU_MAP_MODE_READ, 0, poolBytes);
      brickPool = new Int32Array(poolRead.getMappedRange(0, poolBytes).slice(0));
      poolRead.unmap();
    }

    const stock: StockDomain = {
      minX: vol.stockMin.x,
      maxX: vol.stockMax.x,
      minY: vol.stockMin.y,
      maxY: vol.stockMax.y,
      minZ: vol.stockMin.z,
      maxZ: vol.stockMax.z,
      stockKind: vol.stockKind,
    };
    const vs = vol.voxelSize;
    const ox = vol.origin.x;
    const oy = vol.origin.y;
    const oz = vol.origin.z;
    const invScale = 1 / sdfScale;
    const gxy = gx * gy;

    const readDist = (ix: number, iy: number, iz: number): number => {
      const bVal = indirection[(ix >> 3) + (iy >> 3) * gx + (iz >> 3) * gxy] ?? 0;
      if (bVal === 0) {
        return evalAnalyticalStockCpu(ox + ix * vs, oy + iy * vs, oz + iz * vs, stock);
      }
      const poolIdx = ((bVal - 1) << 9) | ((iz & 7) << 6) | ((iy & 7) << 3) | (ix & 7);
      return ((brickPool[poolIdx] ?? 0) >> 8) * invScale;
    };

    // Surface Nets vertex map keyed by flat cell index
    const cellToVert = new Map<number, number>();
    const vertPos: number[] = [];
    const nxy = nx * ny;
    const cVals = new Float32Array(8);
    const brickSkipDist = vs * 10;

    // 1. Generate 1 vertex per sign-changing cell (skipping empty interior/air bricks)
    for (let bz = 0; bz < gz; bz++) {
      const iz0 = bz << 3;
      const iz1 = Math.min(iz0 + 8, nz - 1);
      for (let by = 0; by < gy; by++) {
        const iy0 = by << 3;
        const iy1 = Math.min(iy0 + 8, ny - 1);
        for (let bx = 0; bx < gx; bx++) {
          const ix0 = bx << 3;
          const ix1 = Math.min(ix0 + 8, nx - 1);
          const bVal = indirection[bx + by * gx + bz * gxy] ?? 0;
          if (bVal === 0) {
            // Skip untouched bricks far from the analytical outer stock surface
            const midD = evalAnalyticalStockCpu(
              ox + (ix0 + 4) * vs,
              oy + (iy0 + 4) * vs,
              oz + (iz0 + 4) * vs,
              stock,
            );
            if (Math.abs(midD) > brickSkipDist) continue;
          }

          for (let iz = iz0; iz < iz1; iz++) {
            for (let iy = iy0; iy < iy1; iy++) {
              for (let ix = ix0; ix < ix1; ix++) {
                let mask = 0;
                cVals[0] = readDist(ix, iy, iz);
                cVals[1] = readDist(ix + 1, iy, iz);
                cVals[2] = readDist(ix, iy + 1, iz);
                cVals[3] = readDist(ix + 1, iy + 1, iz);
                cVals[4] = readDist(ix, iy, iz + 1);
                cVals[5] = readDist(ix + 1, iy, iz + 1);
                cVals[6] = readDist(ix, iy + 1, iz + 1);
                cVals[7] = readDist(ix + 1, iy + 1, iz + 1);
                for (let k = 0; k < 8; k++) {
                  if (cVals[k]! < 0) mask |= 1 << k;
                }
                if (mask === 0 || mask === 255) continue;

                let sx = 0;
                let sy = 0;
                let sz = 0;
                let hits = 0;
                for (const [e0, e1] of CUBE_EDGES) {
                  const v0 = cVals[e0]!;
                  const v1 = cVals[e1]!;
                  if ((v0 < 0) === (v1 < 0)) continue;
                  const t = Math.max(0, Math.min(1, v0 / (v0 - v1)));
                  const x0 = e0 & 1;
                  const y0 = (e0 >> 1) & 1;
                  const z0 = (e0 >> 2) & 1;
                  const x1 = e1 & 1;
                  const y1 = (e1 >> 1) & 1;
                  const z1 = (e1 >> 2) & 1;
                  sx += x0 + (x1 - x0) * t;
                  sy += y0 + (y1 - y0) * t;
                  sz += z0 + (z1 - z0) * t;
                  hits++;
                }
                if (hits === 0) continue;
                const vIdx = vertPos.length / 3;
                cellToVert.set(ix + iy * nx + iz * nxy, vIdx);
                vertPos.push(
                  ox + (ix + sx / hits) * vs,
                  oy + (iy + sy / hits) * vs,
                  oz + (iz + sz / hits) * vs,
                );
              }
            }
          }
        }
      }
    }

    // 2. Emit 2 outward-wound triangles for each sign-changing interior grid edge
    const indices: number[] = [];
    const emitQuad = (a: number, b: number, c: number, d: number, flip: boolean) => {
      if (flip) {
        indices.push(a, c, b, a, d, c);
      } else {
        indices.push(a, b, c, a, c, d);
      }
    };

    for (const [cellKey, v00] of cellToVert) {
      const iz = Math.floor(cellKey / nxy);
      const rem = cellKey - iz * nxy;
      const iy = Math.floor(rem / nx);
      const ix = rem - iy * nx;

      const d0 = readDist(ix, iy, iz);
      // Edge along +X: shared by cells (ix, iy-1, iz-1), (ix, iy, iz-1), (ix, iy, iz), (ix, iy-1, iz)
      if (iy > 0 && iz > 0 && ix + 1 < nx) {
        const dX = readDist(ix + 1, iy, iz);
        if ((d0 < 0) !== (dX < 0)) {
          const v01 = cellToVert.get(ix + (iy - 1) * nx + iz * nxy);
          const v11 = cellToVert.get(ix + (iy - 1) * nx + (iz - 1) * nxy);
          const v10 = cellToVert.get(ix + iy * nx + (iz - 1) * nxy);
          if (v01 !== undefined && v11 !== undefined && v10 !== undefined) {
            emitQuad(v00, v01, v11, v10, d0 >= 0);
          }
        }
      }
      // Edge along +Y
      if (ix > 0 && iz > 0 && iy + 1 < ny) {
        const dY = readDist(ix, iy + 1, iz);
        if ((d0 < 0) !== (dY < 0)) {
          const v01 = cellToVert.get((ix - 1) + iy * nx + iz * nxy);
          const v11 = cellToVert.get((ix - 1) + iy * nx + (iz - 1) * nxy);
          const v10 = cellToVert.get(ix + iy * nx + (iz - 1) * nxy);
          if (v01 !== undefined && v11 !== undefined && v10 !== undefined) {
            emitQuad(v00, v10, v11, v01, d0 >= 0);
          }
        }
      }
      // Edge along +Z
      if (ix > 0 && iy > 0 && iz + 1 < nz) {
        const dZ = readDist(ix, iy, iz + 1);
        if ((d0 < 0) !== (dZ < 0)) {
          const v01 = cellToVert.get((ix - 1) + iy * nx + iz * nxy);
          const v11 = cellToVert.get((ix - 1) + (iy - 1) * nx + iz * nxy);
          const v10 = cellToVert.get(ix + (iy - 1) * nx + iz * nxy);
          if (v01 !== undefined && v11 !== undefined && v10 !== undefined) {
            emitQuad(v00, v01, v11, v10, d0 >= 0);
          }
        }
      }
    }

    const positions = new Float32Array(vertPos);
    const normals = new Float32Array(vertPos.length);
    for (let i = 0; i < indices.length; i += 3) {
      const a = indices[i]! * 3;
      const b = indices[i + 1]! * 3;
      const c = indices[i + 2]! * 3;
      const ux = positions[b]! - positions[a]!;
      const uy = positions[b + 1]! - positions[a + 1]!;
      const uz = positions[b + 2]! - positions[a + 2]!;
      const vx = positions[c]! - positions[a]!;
      const vy = positions[c + 1]! - positions[a + 1]!;
      const vz = positions[c + 2]! - positions[a + 2]!;
      const nxv = uy * vz - uz * vy;
      const nyv = uz * vx - ux * vz;
      const nzv = ux * vy - uy * vx;
      for (const idx of [a, b, c]) {
        normals[idx]! += nxv;
        normals[idx + 1]! += nyv;
        normals[idx + 2]! += nzv;
      }
    }
    for (let i = 0; i < normals.length; i += 3) {
      const len = Math.hypot(normals[i]!, normals[i + 1]!, normals[i + 2]!) || 1;
      normals[i]! /= len;
      normals[i + 1]! /= len;
      normals[i + 2]! /= len;
    }

    return { positions, normals, indices: new Uint32Array(indices) };
  } finally {
    counterRead.destroy?.();
    indirRead.destroy?.();
    poolRead?.destroy?.();
  }
}

/**
 * Minimal standalone mesh fallback when `simulate()` is invoked directly outside a WebGPU renderer
 * (in the UI, `Viewer3DPanel` automatically delegates to a registered 3D CPU engine such as `voxel-sdf-3d`).
 */
export async function simulateWebGpuRaymarchFallbackMesh(
  doc: IgmDocument,
  options?: StockSimOptions,
  deps?: WebGpuRaymarchDeps,
): Promise<MeshGeometryData> {
  if (options?.poseModel || options?.evaluatePose) throw new Error('Simulation model requires direct WebGPU');
  if (deps?.heightmap25dEngine) {
    return deps.heightmap25dEngine.simulate(doc, options);
  }
  return {
    positions: new Float32Array(0),
    normals: new Float32Array(0),
  };
}

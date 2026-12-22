import createPlugin from './engine.mjs';
import { NativeWebGpuRenderer, machiningGeometry } from './renderer.mjs';

// Separate uninstrumented device: measure progress change through renderer submission
// and queue completion, not just simulation throughput. This excludes React debounce.
async function playback(engine, path, resolution) {
  const renderer = new NativeWebGpuRenderer();
  const host = document.body.appendChild(document.createElement('div'));
  host.style.cssText = 'width:800px;height:600px';
  renderer.mount(host);
  const device = await renderer.getGpuDevice();
  if (!device) throw new Error('Native WebGPU renderer unavailable');
  device.pushErrorScope('validation');
  renderer.resize(800, 600);
  const doc = fixture(path);
  renderer.setStock(doc.stock);
  renderer.setCameraPreset('iso');
  const samples = [];
  for (let i = 0; i < 40; i++) {
    const progress = 1 - Math.abs((i % 20) - 10) / 12;
    const start = performance.now();
    const volume = await engine.simulateGpuVolume(device, doc, { resolution, progress, detectCollisions: false });
    if (!volume?.sparse) throw new Error('No sparse volume to render');
    renderer.setSdfVolume(volume);
    await new Promise(requestAnimationFrame);
    await device.queue.onSubmittedWorkDone();
    if (i >= 20) samples.push(performance.now() - start);
  }
  const error = await device.popErrorScope();
  if (error) throw new Error(error.message);
  const canvas = host.querySelector('canvas');
  const size = [canvas.width, canvas.height];
  renderer.unmount();
  engine.dispose();
  return { path, resolution, size, samples, fps: 1000 * samples.length / samples.reduce((a, b) => a + b) };
}

function fixture(path) {
  const segments = Array.from({ length: 128 }, (_, i) => {
    const y = 4 + (i % 64) * 0.8;
    const z = i < 64 ? -2 : -4;
    const segment = { kind: 'cut', layer: 'path', toolNumber: 1 };
    if (path === 'linear') return { ...segment, type: 'line', start: { x: 8, y, z }, end: { x: 72, y, z } };
    // Benchmark the engine's existing raw ABC convention, not a physical machine.
    const rotation = j => path === 'rotary' ? { a: 20 * Math.sin(j / 8), b: 45 * Math.cos(j / 8), c: j * 9 } : {};
    return { ...segment, type: 'arc', plane: 'XY', center: { x: 40, y: 30 }, clockwise: i % 2 === 0,
      start: { x: 40 + 10 + i % 16, y: 30, z, ...rotation(i) },
      end: { x: 40 - 10 - i % 16, y: 30, z: z - 1, ...rotation(i + 1) } };
  });
  return { version: 1, units: 'mm', executable: false,
    layers: [{ id: 'path', name: 'path', visible: true, segments }],
    tools: [{ number: 1, type: 'flat', diameter: 4, length: 20 }],
    stock: { type: 'box', min: { x: 0, y: 0, z: -12 }, max: { x: 80, y: 60, z: 0 } } };
}

const hash = async data => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)),
  byte => byte.toString(16).padStart(2, '0')).join('');

// Outside all timed regions. GPU allocation order varies, so compare active bricks
// in logical grid order, including their locations and the packed tool slots.
async function fingerprint(device, { gridDims, volDims, indirectionBuffer, brickPoolBuffer }) {
  async function read(source, bytes) {
    const buffer = device.createBuffer({ size: bytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer(source, 0, buffer, 0, bytes);
    device.queue.submit([encoder.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    return buffer;
  }
  const grid = await read(indirectionBuffer, gridDims.x * gridDims.y * gridDims.z * 4);
  const ids = new Uint32Array(grid.getMappedRange().slice(0));
  grid.destroy();
  const words = 8 ** 3;
  const bricks = ids.reduce((max, id) => Math.max(max, id), 0);
  if (!bricks || bricks * words * 4 > brickPoolBuffer.size) throw new Error('Invalid brick pool');
  const pool = await read(brickPoolBuffer, bricks * words * 4);
  const raw = new Uint32Array(pool.getMappedRange());
  const ordered = new Uint32Array(bricks * (words + 1));
  let offset = 0;
  ids.forEach((id, index) => {
    if (!id) return;
    ordered[offset++] = index;
    // cs_init_bricks skips padding outside volDims; those words may belong to a prior job.
    const nx = Math.min(8, volDims.x - (index % gridDims.x) * 8);
    const ny = Math.min(8, volDims.y - (Math.floor(index / gridDims.x) % gridDims.y) * 8);
    const nz = Math.min(8, volDims.z - Math.floor(index / (gridDims.x * gridDims.y)) * 8);
    const base = (id - 1) * words;
    if (nx * ny * nz === words) ordered.set(raw.subarray(base, base + words), offset);
    else for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) {
      const row = z * 64 + y * 8;
      ordered.set(raw.subarray(base + row, base + row + nx), offset + row);
    }
    offset += words;
  });
  pool.destroy();
  if (offset !== ordered.length) throw new Error('Unexpected non-contiguous brick IDs');
  return { bricks, volume: await hash(ordered) };
}

// Instrument the isolated device, never the production bundle. The first upload
// follows CPU path packing; queue completion includes all asynchronous GPU work.
function instrument(device) {
  const queue = device.queue;
  const write = queue.writeBuffer.bind(queue);
  let sample;
  queue.writeBuffer = (buffer, offset, data, ...rest) => {
    if (sample) {
      sample.firstUpload ??= performance.now();
      sample.uploadBytes += data.byteLength;
      // SparseGridUniforms (80 bytes), u32[7] = packed segment count.
      if (data instanceof ArrayBuffer && data.byteLength === 80 && sample.segments == null)
        sample.segments = new Uint32Array(data)[7];
    }
    return write(buffer, offset, data, ...rest);
  };
  const timestamps = device.features.has('timestamp-query');
  const count = 512;
  const querySet = timestamps && device.createQuerySet({ type: 'timestamp', count });
  const resolve = timestamps && device.createBuffer({ size: count * 8, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
  const read = timestamps && device.createBuffer({ size: count * 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const encoder = device.createCommandEncoder.bind(device);
  if (timestamps) device.createCommandEncoder = (...args) => {
    const enc = encoder(...args);
    const begin = enc.beginComputePass.bind(enc);
    enc.beginComputePass = desc => {
      if (!sample) return begin(desc);
      if (sample.queries + 2 > count) throw new Error('Too many compute passes');
      return begin({ ...desc, timestampWrites: { querySet,
        beginningOfPassWriteIndex: sample.queries++, endOfPassWriteIndex: sample.queries++ } });
    };
    return enc;
  };
  return async simulate => {
    sample = { uploadBytes: 0, queries: 0 };
    const start = performance.now();
    const volume = await simulate();
    await queue.onSubmittedWorkDone();
    const totalMs = performance.now() - start;
    const { queries, segments, firstUpload, uploadBytes } = sample;
    sample = null;
    if (!segments || !volume?.sparse) throw new Error('Missing GPU work or unexpected uniform layout');
    volume.onBindSwapped?.();
    let gpuMs = null;
    if (queries) {
      const enc = encoder();
      enc.resolveQuerySet(querySet, 0, queries, resolve, 0);
      enc.copyBufferToBuffer(resolve, 0, read, 0, queries * 8);
      queue.submit([enc.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const times = new BigUint64Array(read.getMappedRange());
      gpuMs = 0;
      for (let i = 0; i < queries; i += 2) gpuMs += Number(times[i + 1] - times[i]) / 1e6;
      read.unmap();
    }
    return { totalMs, gpuMs, prepMs: firstUpload - start, segments, uploadBytes,
      sparseBytes: volume.sparse.indirectionBuffer.size + volume.sparse.brickPoolBuffer.size };
  };
}

// Control for browser/GPU state: alternate engines on one device, swapping the
// order each round. Inspect upload bytes separately, outside the timed rounds.
async function paired(device, engine, measure) {
  const { default: createBaseline } = await import('./baseline.mjs');
  const old = createBaseline({ machiningGeometry, igm: {}, viewer3d: {} }).stockSimEngines[0];
  const pairs = [];
  for (const path of ['helical', 'rotary']) for (const resolution of [128, 224, 384, 512]) {
    const doc = fixture(path);
    const simulate = target => target.simulateGpuVolume(device, { ...doc },
      { resolution, progress: 1, detectCollisions: false });
    const capture = async target => {
      const writes = [];
      const write = device.queue.writeBuffer;
      device.queue.writeBuffer = (buffer, offset, data, ...rest) => {
        const bytes = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
          : new Uint8Array(data);
        writes.push(bytes.slice());
        return write(buffer, offset, data, ...rest);
      };
      try {
        const volume = await simulate(target);
        await device.queue.onSubmittedWorkDone();
        volume.onBindSwapped?.();
        return await Promise.all(writes.map(hash));
      } finally { device.queue.writeBuffer = write; }
    };
    const before = [], after = [];
    for (let i = 0; i < 24; i++) {
      const order = [[old, before], [engine, after]];
      if (i % 2) order.reverse();
      for (const [target, samples] of order) {
        const result = await measure(() => simulate(target));
        if (i >= 4) samples.push(result);
      }
    }
    const original = await capture(old);
    const current = await capture(engine);
    pairs.push({ path, resolution, identicalUploads: original.length > 0 &&
      JSON.stringify(original) === JSON.stringify(current), before, after });
  }
  old.dispose();
  return pairs;
}

export async function run(compare = false) {
  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter || adapter.info.isFallbackAdapter || /swiftshader/i.test(adapter.info.description))
    throw new Error('Hardware WebGPU adapter required');
  const device = await adapter.requestDevice({
    requiredFeatures: adapter.features.has('timestamp-query') ? ['timestamp-query'] : [],
    requiredLimits: { maxStorageBufferBindingSize: Math.min(256 * 1024 ** 2, adapter.limits.maxStorageBufferBindingSize) },
  });
  device.pushErrorScope('validation');
  const measure = instrument(device);
  const engine = createPlugin({ machiningGeometry, igm: {}, viewer3d: {} }).stockSimEngines[0];
  if (compare) {
    const pairs = await paired(device, engine, measure);
    const error = await device.popErrorScope();
    if (error) throw new Error(error.message);
    engine.dispose();
    device.destroy();
    return { browser: navigator.userAgent, pairs };
  }
  const results = [];
  const resolutions = [128, 224, 384, 512];
  for (const resolution of resolutions) for (const path of ['linear', 'helical', 'rotary']) {
    const doc = fixture(path);
    const options = { resolution, detectCollisions: false };
    const step = (path, progress) => measure(() => engine.simulateGpuVolume(device, path, { ...options, progress }));
    // Fresh document identity forces a full rebuild; same identity exercises scrubbing.
    for (let i = 0; i < 3; i++) await step({ ...doc }, 1);
    const full = [], scrub = [];
    for (let i = 0; i < 9; i++) full.push(await step({ ...doc }, 1));
    for (const progress of [0.2, 0.4, 0.6, 0.8, 1, 0.8, 0.6, 0.4, 0.2])
      scrub.push({ progress, ...await step(doc, progress) });
    const rebuilt = await engine.simulateGpuVolume(device, { ...doc }, { ...options, progress: 1 });
    const data = await fingerprint(device, rebuilt.sparse);
    if (resolution <= 256) {
      const mesh = await engine.extractMesh(device, doc, { ...options, progress: 1 });
      if (!mesh?.positions.length || !mesh.indices.length) throw new Error('Empty mesh');
      Object.assign(data, { vertices: mesh.positions.length / 3, triangles: mesh.indices.length / 3,
        positions: await hash(mesh.positions), indices: await hash(mesh.indices) });
    }
    results.push({ path, inputSegments: 128, resolution, full, scrub, ...data });
  }
  const error = await device.popErrorScope();
  if (error) throw new Error(error.message);
  engine.dispose();
  device.destroy();
  const frames = [await playback(engine, 'helical', 128)];
  for (const resolution of resolutions) frames.push(await playback(engine, 'rotary', resolution));
  return { browser: navigator.userAgent, frames, gpu: adapter.info.toJSON?.() ?? {
    vendor: adapter.info.vendor, architecture: adapter.info.architecture, description: adapter.info.description,
  }, results };
}

import createPlugin from './engine.mjs';
import { NativeWebGpuRenderer } from './renderer.mjs';

// Separate uninstrumented device: measure progress change through renderer submission
// and queue completion, not just simulation throughput. This excludes React debounce.
async function playback(engine) {
  const renderer = new NativeWebGpuRenderer();
  const host = document.body.appendChild(document.createElement('div'));
  host.style.cssText = 'width:800px;height:600px';
  renderer.mount(host);
  const device = await renderer.getGpuDevice();
  if (!device) throw new Error('Native WebGPU renderer unavailable');
  device.pushErrorScope('validation');
  renderer.resize(800, 600);
  const doc = fixture(true);
  renderer.setStock(doc.stock);
  renderer.setCameraPreset('iso');
  const samples = [];
  for (let i = 0; i < 40; i++) {
    const progress = 1 - Math.abs((i % 20) - 10) / 12;
    const start = performance.now();
    const volume = await engine.simulateGpuVolume(device, doc, { resolution: 128, progress, detectCollisions: false });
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
  return { size, samples, fps: 1000 * samples.length / samples.reduce((a, b) => a + b) };
}

function fixture(arcs) {
  const segments = Array.from({ length: 128 }, (_, i) => {
    const y = 4 + (i % 64) * 0.8;
    const z = i < 64 ? -2 : -4;
    const start = { x: 8, y, z }, end = { x: 72, y, z };
    return { kind: 'cut', layer: 'path', toolNumber: 1, start, end,
      ...(arcs ? { type: 'arc', plane: 'XY', center: { x: 40, y: 30 }, clockwise: i % 2 === 0,
        start: { x: 40 + 10 + i % 16, y: 30, z }, end: { x: 40 - 10 - i % 16, y: 30, z: z - 1 } }
        : { type: 'line' }) };
  });
  return { version: 1, units: 'mm', executable: false,
    layers: [{ id: 'path', name: 'path', visible: true, segments }],
    tools: [{ number: 1, type: 'flat', diameter: 4, length: 20 }],
    stock: { type: 'box', min: { x: 0, y: 0, z: -12 }, max: { x: 80, y: 60, z: 0 } } };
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

export async function run() {
  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter || adapter.info.isFallbackAdapter || /swiftshader/i.test(adapter.info.description))
    throw new Error('Hardware WebGPU adapter required');
  const device = await adapter.requestDevice({
    requiredFeatures: adapter.features.has('timestamp-query') ? ['timestamp-query'] : [],
    requiredLimits: { maxStorageBufferBindingSize: Math.min(256 * 1024 ** 2, adapter.limits.maxStorageBufferBindingSize) },
  });
  device.pushErrorScope('validation');
  const measure = instrument(device);
  const engine = createPlugin().stockSimEngines[0];
  const results = [];
  for (const arcs of [false, true]) {
    const doc = fixture(arcs);
    const options = { resolution: 128, detectCollisions: false };
    const step = (path, progress) => measure(() => engine.simulateGpuVolume(device, path, { ...options, progress }));
    // Fresh document identity forces a full rebuild; same identity exercises scrubbing.
    for (let i = 0; i < 3; i++) await step({ ...doc }, 1);
    const full = [], scrub = [];
    for (let i = 0; i < 9; i++) full.push(await step({ ...doc }, 1));
    for (const progress of [0.2, 0.4, 0.6, 0.8, 1, 0.8, 0.6, 0.4, 0.2])
      scrub.push({ progress, ...await step(doc, progress) });
    const mesh = await engine.extractMesh(device, doc, { ...options, progress: 1 });
    if (!mesh?.positions.length || !mesh.indices.length) throw new Error('Empty mesh');
    const hash = async data => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)),
      byte => byte.toString(16).padStart(2, '0')).join('');
    results.push({ path: arcs ? 'helical' : 'linear', inputSegments: 128, resolution: options.resolution,
      full, scrub, vertices: mesh.positions.length / 3, triangles: mesh.indices.length / 3,
      positions: await hash(mesh.positions), indices: await hash(mesh.indices) });
  }
  const error = await device.popErrorScope();
  if (error) throw new Error(error.message);
  engine.dispose();
  device.destroy();
  const frames = await playback(engine);
  return { browser: navigator.userAgent, frames, gpu: adapter.info.toJSON?.() ?? {
    vendor: adapter.info.vendor, architecture: adapter.info.architecture, description: adapter.info.description,
  }, results };
}

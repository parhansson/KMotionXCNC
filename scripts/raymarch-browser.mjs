import createPlugin from './engine.mjs';
import { NativeWebGpuRenderer, machiningGeometry } from './renderer.mjs';

// Explicit test-only model reproducing the pre-migration ABC convention.
// The baseline ignores evaluatePose. No implicit rotary model in production.
function referencePose(tip) {
  const rad = Math.PI / 180;
  const a = (tip.a ?? 0) * rad, b = (tip.b ?? 0) * rad, c = (tip.c ?? 0) * rad;
  const x = Math.cos(a) * Math.sin(b), y = -Math.sin(a), z = Math.cos(a) * Math.cos(b);
  return { tip, axis: { x: x * Math.cos(c) - y * Math.sin(c), y: x * Math.sin(c) + y * Math.cos(c), z } };
}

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
    const volume = await engine.simulateGpuVolume(device, doc, { resolution, progress, detectCollisions: false, evaluatePose: referencePose });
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
    // Synthetic input, not a physical machine.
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
      { resolution, progress: 1, detectCollisions: false, evaluatePose: referencePose });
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
        return { uploads: await Promise.all(writes.map(hash)), data: await fingerprint(device, volume.sparse) };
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
    const identicalVolume = original.data.volume === current.data.volume;
    if (!identicalVolume) throw new Error(`Volume mismatch: ${path} ${resolution}`);
    pairs.push({ path, resolution, identicalVolume, identicalUploads: original.uploads.length > 0 &&
      JSON.stringify(original.uploads) === JSON.stringify(current.uploads), before, after });
  }
  old.dispose();
  return pairs;
}

// Same job, device and progress: changing the evaluator must invalidate the volume.
async function verifyModelSwitch(device, engine) {
  const doc = fixture('linear');
  const segment = doc.layers[0].segments[0];
  segment.start = { x: 40, y: 25, z: -6, b: 90 };
  segment.end = { x: 40, y: 35, z: -6, b: 90 };
  doc.layers[0].segments = [segment];
  for (const sign of [1, -1]) {
    const evaluatePose = tip => ({ tip, axis: { x: sign, y: 0, z: 0 } });
    const options = { resolution: 128, progress: 1, detectCollisions: false, evaluatePose };
    await engine.simulateGpuVolume(device, doc, options);
    const { positions } = await engine.extractMesh(device, doc, options);
    let reach = 0, opposite = 0;
    for (let i = 0; i < positions.length; i += 3) {
      if (Math.abs(positions[i + 2] + 6) > 3 || Math.abs(positions[i + 1] - 30) > 9 ||
          Math.abs(positions[i] - 40) > 25) continue;
      const x = sign * (positions[i] - 40);
      reach = Math.max(reach, x);
      opposite = Math.max(opposite, -x);
    }
    if (reach < 15 || opposite > 4) throw new Error(`Wrong model mesh: ${sign}, ${reach}, ${opposite}`);
  }
}

async function verifyUndercuts(device, engine) {
  for (const type of ['tslot', 'dovetail']) {
    const doc = fixture('linear');
    const cut = { ...doc.layers[0].segments[0],
      start: { x: 20, y: 30, z: -9 }, end: { x: 60, y: 30, z: -9 } };
    doc.tools.push({ number: 2, type, diameter: 12, length: 20, neckDiameter: 3, headHeight: 4 });
    const head = { ...cut, toolNumber: 2 };
    const options = { resolution: 224, progress: 1, detectCollisions: true };
    // A buried head without a pilot slot must hit stock with its neck.
    doc.layers[0].segments = [head];
    const blocked = await engine.simulateGpuVolume(device, doc, options);
    if (!blocked.collisions.some(c => c.kind === 'shank-collision' &&
        (!engine.capabilities.includes('neck-collisions') || c.detail?.includes('T2 neck'))))
      throw new Error(`${type}: missed neck collision`);

    const cleared = { ...doc, layers: [{ ...doc.layers[0], segments: [cut, head] }] };
    const volume = await engine.simulateGpuVolume(device, cleared, options);
    if (volume.collisions.length) throw new Error(`${type}: false collision in pilot slot`);
    const late = { ...doc, layers: [{ ...doc.layers[0], segments: [head, cut] }] };
    await engine.simulateGpuVolume(device, late, { ...options, detectCollisions: false });
    for (const progress of [1, 0.25, 0.5, 1]) {
      const result = await engine.simulateGpuVolume(device, late, { ...options, progress });
      if (!result.collisions.some(c => c.moveIndex === 0 && c.detail?.includes('T2 neck')))
        throw new Error(`${type}: later pilot hid neck collision at ${progress}`);
    }
    const retract = { ...head, kind: 'rapid', start: head.end, end: { ...head.end, z: 5 } };
    const trapped = { ...doc, layers: [{ ...doc.layers[0], segments: [cut, head, retract] }] };
    const exit = await engine.simulateGpuVolume(device, trapped, options);
    if (!exit.collisions.some(c => c.kind === 'rapid-crash' && c.moveIndex === 2 && c.detail?.includes('head')))
      throw new Error(`${type}: missed final retract through roof`);
    const { positions } = await engine.extractMesh(device, cleared, options);
    // At 4 mm off center the cavity must have both a floor and a roof.
    const roof = type === 'tslot' ? -5 : -9 + 4 * (6 - 4) / (6 - 1.5);
    let floorSeen = false, roofSeen = false;
    for (let i = 0; i < positions.length; i += 3) {
      if (Math.abs(positions[i] - 40) > 10 || Math.abs(positions[i + 1] - 34) > 0.25) continue;
      floorSeen ||= Math.abs(positions[i + 2] + 9) < 0.4;
      roofSeen ||= Math.abs(positions[i + 2] - roof) < 0.5;
    }
    if (!floorSeen || !roofSeen) throw new Error(`${type}: missing floor or roof at ${roof}`);
    const back = { ...head, kind: 'rapid', start: head.end, end: head.start };
    const traverse = { ...doc, layers: [{ ...doc.layers[0], segments: [cut, head, back, head] }] };
    const replay = await engine.simulateGpuVolume(device, traverse, options);
    if (replay.collisions.length) throw new Error(`${type}: rapid hit in cleared slot`);
    // The thin neck fits the pilot, but the wider shank starts below the stock top.
    const stepped = { ...cleared, tools: cleared.tools.map(tool => tool.number === 2
      ? { ...tool, neckLength: 2, shankDiameter: 9 } : tool) };
    const hit = await engine.simulateGpuVolume(device, stepped, options);
    if (!hit.collisions.some(c => c.detail?.includes('T2 shank')) ||
        hit.collisions.some(c => c.detail?.includes('T2 neck'))) {
      throw new Error(`${type}: wrong collision zone for exposed shank`);
    }
  }
}

async function verifyPartialReplay(device, engine, measure) {
  const doc = fixture('helical');
  doc.layers[0].segments.length = 5;
  const evaluatePose = tip => ({ tip, axis: { x: 0, y: 0, z: 1 } });
  const run = (job, progress) => engine.simulateGpuVolume(device, job,
    { resolution: 128, progress, detectCollisions: false, evaluatePose });
  await run(doc, 0.612);
  await run(doc, 0.743);
  let volume;
  const finish = async job => (volume = await run(job, 1));
  const forward = await measure(() => finish(doc));
  const actual = await fingerprint(device, volume.sparse);
  const full = await measure(() => finish({ ...doc }));
  const expected = await fingerprint(device, volume.sparse);
  if (forward.segments >= full.segments || actual.volume !== expected.volume) {
    throw new Error(`Partial replay mismatch ${JSON.stringify({ forward, full, actual, expected })}`);
  }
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
  if (engine.capabilities.includes('tool-pose')) {
    await verifyUndercuts(device, engine);
    await verifyModelSwitch(device, engine);
    await verifyPartialReplay(device, engine, measure);
  }
  if (compare) {
    // Both engines must start with empty buffer caches after the GPU checks.
    engine.dispose();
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
    const options = { resolution, detectCollisions: false, evaluatePose: referencePose };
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

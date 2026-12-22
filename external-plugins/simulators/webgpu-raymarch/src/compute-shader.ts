/**
 * WGSL Compute Shaders for Sparse 8×8×8 Brick-Grid (NanoVDB-style) Direct GPU Raymarching
 * 3D Signed Distance Field (SDF) CNC material-removal simulation up to 512³+ resolution.
 *
 * Architecture:
 *   - Coarse indirection grid `brickIndirection[bx + by*gx + bz*gx*gy]`:
 *       0u       => unallocated / untouched raw stock (analytical sdBox/sdCylinder, 0 VRAM!)
 *       1..N     => 1-based brick index (`brickId = val - 1u`) into `brickPool`
 *   - `brickPool[brickId * 512 + lz * 64 + ly * 8 + lx]`:
 *       packed `i32` = `q * 256 + voxelMeta` (strictly monotonic for `atomicMax`!)
 *       voxelMeta = 0       => untouched raw stock
 *       voxelMeta = 1..254  => cutting tool slot (per-tool surface coloring)
 *       voxelMeta = 255     => G0 rapid crash or non-cutting shank/holder collision
 *   - Zero CPU readback, zero `copyBufferToTexture`, zero brick-atlas halo seams!
 */

const SPARSE_GRID_UNIFORMS_WGSL = /* wgsl */ `
struct SparseGridUniforms {
  origin : vec3<f32>,
  voxelSize : f32,
  dims : vec3<u32>,
  segCount : u32,
  stockMin : vec3<f32>,
  stockKind : u32,
  stockMax : vec3<f32>,
  sdfScale : f32,
  gridDims : vec3<u32>,
  maxBricks : u32,
};
`;

const SD_STOCK_HELPERS_WGSL = /* wgsl */ `
fn sdBox(p : vec3<f32>, bMin : vec3<f32>, bMax : vec3<f32>) -> f32 {
  let c = (bMin + bMax) * 0.5;
  let halfExt = (bMax - bMin) * 0.5;
  let q = abs(p - c) - halfExt;
  return length(max(q, vec3<f32>(0.0))) + min(max(q.x, max(q.y, q.z)), 0.0);
}

fn sdCylinder(p : vec3<f32>, bMin : vec3<f32>, bMax : vec3<f32>, axisKind : u32) -> f32 {
  let c = (bMin + bMax) * 0.5;
  let halfExt = (bMax - bMin) * 0.5;
  let d = p - c;
  var axial : f32 = 0.0;
  var radial : f32 = 0.0;
  var r : f32 = 1.0;
  var halfH : f32 = 1.0;
  if (axisKind == 1u) {
    axial = abs(d.x);
    radial = length(d.yz);
    halfH = halfExt.x;
    r = max(halfExt.y, halfExt.z);
  } else if (axisKind == 2u) {
    axial = abs(d.y);
    radial = length(d.xz);
    halfH = halfExt.y;
    r = max(halfExt.x, halfExt.z);
  } else {
    axial = abs(d.z);
    radial = length(d.xy);
    halfH = halfExt.z;
    r = max(halfExt.x, halfExt.y);
  }
  let q = vec2<f32>(radial - r, axial - halfH);
  return length(max(q, vec2<f32>(0.0))) + min(max(q.x, q.y), 0.0);
}
`;

export const CLEAR_INDIRECTION_WGSL = /* wgsl */ `
${SPARSE_GRID_UNIFORMS_WGSL}

@group(0) @binding(0) var<uniform> g : SparseGridUniforms;
@group(0) @binding(1) var<storage, read_write> brickIndirection : array<u32>;
@group(0) @binding(2) var<storage, read_write> brickCounter : array<u32>;

@compute @workgroup_size(64)
fn cs_clear(@builtin(global_invocation_id) gid : vec3<u32>) {
  let totalBricks = g.gridDims.x * g.gridDims.y * g.gridDims.z;
  if (gid.x == 0u) {
    brickCounter[0] = 0u;
  }
  if (gid.x < totalBricks) {
    brickIndirection[gid.x] = 0u;
  }
}
`;

export const MARK_CUT_BRICKS_WGSL = /* wgsl */ `
${SPARSE_GRID_UNIFORMS_WGSL}

struct VoxelCutSeg {
  p0 : vec3<f32>,
  radius : f32,
  p1 : vec3<f32>,
  fluteLen : f32,
  axis : vec3<f32>,
  toolMeta : u32,
};

@group(0) @binding(0) var<uniform> g : SparseGridUniforms;
@group(0) @binding(1) var<storage, read> segs : array<VoxelCutSeg>;
@group(0) @binding(2) var<storage, read_write> brickIndirection : array<atomic<u32>>;

@compute @workgroup_size(64)
fn cs_mark_cuts(@builtin(global_invocation_id) gid : vec3<u32>) {
  if (gid.x >= g.segCount) {
    return;
  }
  let s = segs[gid.x];
  let r = max(s.radius, 0.05);
  let h = s.fluteLen;
  let axis = normalize(s.axis);
  let top0 = s.p0 + axis * h;
  let top1 = s.p1 + axis * h;

  let pad = r + g.voxelSize * 3.0;
  let bMin = min(min(s.p0, s.p1), min(top0, top1)) - vec3<f32>(pad);
  let bMax = max(max(s.p0, s.p1), max(top0, top1)) + vec3<f32>(pad);

  let iMin = vec3<i32>(floor((bMin - g.origin) / g.voxelSize));
  let iMax = vec3<i32>(ceil((bMax - g.origin) / g.voxelSize));
  let maxIdx = vec3<i32>(g.dims) - vec3<i32>(1, 1, 1);

  if (iMax.x < 0 || iMin.x > maxIdx.x || iMax.y < 0 || iMin.y > maxIdx.y || iMax.z < 0 || iMin.z > maxIdx.z) {
    return;
  }

  let cMin = vec3<u32>(clamp(iMin, vec3<i32>(0, 0, 0), maxIdx));
  let cMax = vec3<u32>(clamp(iMax, vec3<i32>(0, 0, 0), maxIdx));
  let brickMin = cMin >> vec3<u32>(3u, 3u, 3u);
  let brickMax = cMax >> vec3<u32>(3u, 3u, 3u);
  let gdx = g.gridDims.x;
  let gdxy = g.gridDims.x * g.gridDims.y;

  for (var bz = brickMin.z; bz <= brickMax.z; bz = bz + 1u) {
    let zOff = bz * gdxy;
    for (var by = brickMin.y; by <= brickMax.y; by = by + 1u) {
      let yzOff = zOff + by * gdx;
      for (var bx = brickMin.x; bx <= brickMax.x; bx = bx + 1u) {
        // Avoid atomicCompareExchangeWeak (Safari/WebKit WGSL->Metal compiler bug on __atomic_compare_exchange_result)
        if (atomicLoad(&brickIndirection[yzOff + bx]) == 0u) {
          atomicOr(&brickIndirection[yzOff + bx], 0x80000000u);
        }
      }
    }
  }
}
`;

export const MARK_CHECK_BRICKS_WGSL = /* wgsl */ `
${SPARSE_GRID_UNIFORMS_WGSL}

struct CollisionCheckSeg {
  p0 : vec3<f32>,
  radius : f32,
  p1 : vec3<f32>,
  axialStart : f32,
  axis : vec3<f32>,
  axialEnd : f32,
  flagIndex : u32,
  checkKind : u32,
  topRadius : f32,
  _pad1 : u32,
};

struct CheckCountUniform {
  count : u32,
  _pad0 : u32,
  _pad1 : u32,
  _pad2 : u32,
};

@group(0) @binding(0) var<uniform> g : SparseGridUniforms;
@group(0) @binding(1) var<storage, read> checks : array<CollisionCheckSeg>;
@group(0) @binding(2) var<storage, read_write> brickIndirection : array<atomic<u32>>;
@group(0) @binding(3) var<uniform> checkCount : CheckCountUniform;

@compute @workgroup_size(64)
fn cs_mark_checks(@builtin(global_invocation_id) gid : vec3<u32>) {
  if (gid.x >= checkCount.count) {
    return;
  }
  let c = checks[gid.x];
  let r = max(c.radius, 0.05);
  let axis = normalize(c.axis);
  let bot0 = c.p0 + axis * c.axialStart;
  let bot1 = c.p1 + axis * c.axialStart;
  let top0 = c.p0 + axis * c.axialEnd;
  let top1 = c.p1 + axis * c.axialEnd;

  let pad = r + g.voxelSize * 2.0;
  let bMin = min(min(bot0, bot1), min(top0, top1)) - vec3<f32>(pad);
  let bMax = max(max(bot0, bot1), max(top0, top1)) + vec3<f32>(pad);

  let iMin = vec3<i32>(floor((bMin - g.origin) / g.voxelSize));
  let iMax = vec3<i32>(ceil((bMax - g.origin) / g.voxelSize));
  let maxIdx = vec3<i32>(g.dims) - vec3<i32>(1, 1, 1);

  if (iMax.x < 0 || iMin.x > maxIdx.x || iMax.y < 0 || iMin.y > maxIdx.y || iMax.z < 0 || iMin.z > maxIdx.z) {
    return;
  }

  let cMin = vec3<u32>(clamp(iMin, vec3<i32>(0, 0, 0), maxIdx));
  let cMax = vec3<u32>(clamp(iMax, vec3<i32>(0, 0, 0), maxIdx));
  let brickMin = cMin >> vec3<u32>(3u, 3u, 3u);
  let brickMax = cMax >> vec3<u32>(3u, 3u, 3u);
  let gdx = g.gridDims.x;
  let gdxy = g.gridDims.x * g.gridDims.y;

  for (var bz = brickMin.z; bz <= brickMax.z; bz = bz + 1u) {
    let zOff = bz * gdxy;
    for (var by = brickMin.y; by <= brickMax.y; by = by + 1u) {
      let yzOff = zOff + by * gdx;
      for (var bx = brickMin.x; bx <= brickMax.x; bx = bx + 1u) {
        // Avoid atomicCompareExchangeWeak (Safari/WebKit WGSL->Metal compiler bug on __atomic_compare_exchange_result)
        if (atomicLoad(&brickIndirection[yzOff + bx]) == 0u) {
          atomicOr(&brickIndirection[yzOff + bx], 0x80000000u);
        }
      }
    }
  }
}
`;

export const ALLOC_BRICKS_WGSL = /* wgsl */ `
${SPARSE_GRID_UNIFORMS_WGSL}

@group(0) @binding(0) var<uniform> g : SparseGridUniforms;
@group(0) @binding(1) var<storage, read_write> brickIndirection : array<u32>;
@group(0) @binding(2) var<storage, read_write> brickCounter : array<atomic<u32>>;

@compute @workgroup_size(64)
fn cs_alloc(@builtin(global_invocation_id) gid : vec3<u32>) {
  let totalBricks = g.gridDims.x * g.gridDims.y * g.gridDims.z;
  if (gid.x >= totalBricks) {
    return;
  }
  if (brickIndirection[gid.x] == 0x80000000u) {
    let slot = atomicAdd(&brickCounter[0], 1u);
    if (slot < g.maxBricks) {
      // High bit marks this newly allocated brick for initialization in cs_init_bricks
      brickIndirection[gid.x] = (slot + 1u) | 0x80000000u;
    } else {
      brickIndirection[gid.x] = 0u;
    }
  }
}
`;

export const INIT_SPARSE_BRICKS_WGSL = /* wgsl */ `
${SPARSE_GRID_UNIFORMS_WGSL}
${SD_STOCK_HELPERS_WGSL}

@group(0) @binding(0) var<uniform> g : SparseGridUniforms;
@group(0) @binding(1) var<storage, read_write> brickIndirection : array<u32>;
@group(0) @binding(2) var<storage, read_write> brickPool : array<i32>;

@compute @workgroup_size(4, 4, 4)
fn cs_init_bricks(
  @builtin(workgroup_id) wgid : vec3<u32>,
  @builtin(local_invocation_id) lid : vec3<u32>,
) {
  // 1 workgroup per 8×8×8 brick: untouched & already-initialized bricks exit on 1st read!
  if (wgid.x >= g.gridDims.x || wgid.y >= g.gridDims.y || wgid.z >= g.gridDims.z) {
    return;
  }
  let indirIdx = wgid.x + wgid.y * g.gridDims.x + wgid.z * g.gridDims.x * g.gridDims.y;
  let bVal = brickIndirection[indirIdx];
  if ((bVal & 0x80000000u) == 0u) {
    return;
  }
  let cleanVal = bVal & 0x7FFFFFFFu;
  let brickId = cleanVal - 1u;
  let baseCoord = wgid << vec3<u32>(3u, 3u, 3u);
  let poolBase = brickId << 9u;

  for (var oz : u32 = 0u; oz < 8u; oz = oz + 4u) {
    let lz = lid.z + oz;
    let gz = baseCoord.z + lz;
    if (gz >= g.dims.z) { continue; }
    for (var oy : u32 = 0u; oy < 8u; oy = oy + 4u) {
      let ly = lid.y + oy;
      let gy = baseCoord.y + ly;
      if (gy >= g.dims.y) { continue; }
      for (var ox : u32 = 0u; ox < 8u; ox = ox + 4u) {
        let lx = lid.x + ox;
        let gx = baseCoord.x + lx;
        if (gx >= g.dims.x) { continue; }
        let wp = g.origin + vec3<f32>(f32(gx), f32(gy), f32(gz)) * g.voxelSize;
        var d : f32 = 0.0;
        if (g.stockKind == 0u) {
          d = sdBox(wp, g.stockMin, g.stockMax);
        } else {
          d = sdCylinder(wp, g.stockMin, g.stockMax, g.stockKind);
        }
        let q = i32(round(clamp(d, -16000.0, 16000.0) * g.sdfScale));
        brickPool[poolBase | (lz << 6u) | (ly << 3u) | lx] = q * 256;
      }
    }
  }
  if (lid.x == 0u && lid.y == 0u && lid.z == 0u) {
    brickIndirection[indirIdx] = cleanVal;
  }
}
`;

export const CLEAR_BRICK_HEADS_WGSL = /* wgsl */ `
${SPARSE_GRID_UNIFORMS_WGSL}

@group(0) @binding(0) var<uniform> g : SparseGridUniforms;
@group(0) @binding(1) var<storage, read_write> brickHeads : array<u32>;
@group(0) @binding(2) var<storage, read_write> nodeCounter : array<u32>;

@compute @workgroup_size(64)
fn cs_clear_heads(@builtin(global_invocation_id) gid : vec3<u32>) {
  if (gid.x == 0u) {
    nodeCounter[0] = 0u;
  }
  if (gid.x < g.maxBricks) {
    brickHeads[gid.x] = 0xFFFFFFFFu;
  }
}
`;

export const BIN_SEGMENTS_WGSL = /* wgsl */ `
${SPARSE_GRID_UNIFORMS_WGSL}

struct BatchUniforms {
  startIdx : u32,
  count : u32,
  maxNodes : u32,
  _pad1 : u32,
};

struct VoxelCutSeg {
  p0 : vec3<f32>,
  radius : f32,
  p1 : vec3<f32>,
  fluteLen : f32,
  axis : vec3<f32>,
  toolMeta : u32,
};

@group(0) @binding(0) var<uniform> g : SparseGridUniforms;
@group(0) @binding(1) var<storage, read> segs : array<VoxelCutSeg>;
@group(0) @binding(2) var<storage, read> brickIndirection : array<u32>;
@group(0) @binding(3) var<storage, read_write> brickHeads : array<atomic<u32>>;
@group(0) @binding(4) var<storage, read_write> nodePool : array<u32>;
@group(0) @binding(5) var<storage, read_write> nodeCounter : array<atomic<u32>>;
@group(0) @binding(6) var<uniform> batch : BatchUniforms;

@compute @workgroup_size(64)
fn cs_bin_segments(@builtin(global_invocation_id) gid : vec3<u32>) {
  if (gid.x >= batch.count) {
    return;
  }
  let idx = batch.startIdx + gid.x;
  if (idx >= g.segCount) {
    return;
  }
  let s = segs[idx];
  let r = max(s.radius, 0.05);
  let h = s.fluteLen;
  let axis = normalize(s.axis);
  let top0 = s.p0 + axis * h;
  let top1 = s.p1 + axis * h;

  let pad = r + g.voxelSize * 3.0;
  let bMin = min(min(s.p0, s.p1), min(top0, top1)) - vec3<f32>(pad);
  let bMax = max(max(s.p0, s.p1), max(top0, top1)) + vec3<f32>(pad);

  let iMin = vec3<i32>(floor((bMin - g.origin) / g.voxelSize));
  let iMax = vec3<i32>(ceil((bMax - g.origin) / g.voxelSize));
  let maxIdx = vec3<i32>(g.dims) - vec3<i32>(1, 1, 1);

  if (iMax.x < 0 || iMin.x > maxIdx.x || iMax.y < 0 || iMin.y > maxIdx.y || iMax.z < 0 || iMin.z > maxIdx.z) {
    return;
  }

  let cMin = vec3<u32>(clamp(iMin, vec3<i32>(0, 0, 0), maxIdx));
  let cMax = vec3<u32>(clamp(iMax, vec3<i32>(0, 0, 0), maxIdx));
  let brickMin = cMin >> vec3<u32>(3u, 3u, 3u);
  let brickMax = cMax >> vec3<u32>(3u, 3u, 3u);
  let gdx = g.gridDims.x;
  let gdxy = g.gridDims.x * g.gridDims.y;

  for (var bz = brickMin.z; bz <= brickMax.z; bz = bz + 1u) {
    let zOff = bz * gdxy;
    for (var by = brickMin.y; by <= brickMax.y; by = by + 1u) {
      let yzOff = zOff + by * gdx;
      for (var bx = brickMin.x; bx <= brickMax.x; bx = bx + 1u) {
        let bVal = brickIndirection[yzOff + bx];
        if (bVal == 0u) {
          continue;
        }
        let brickId = bVal - 1u;
        let nodeIdx = atomicAdd(&nodeCounter[0], 1u);
        if (nodeIdx < batch.maxNodes) {
          let prevHead = atomicExchange(&brickHeads[brickId], nodeIdx);
          let base = nodeIdx * 2u;
          nodePool[base] = idx;
          nodePool[base + 1u] = prevHead;
        }
      }
    }
  }
}
`;

export const GATHER_CARVE_SPARSE_SDF_WGSL = /* wgsl */ `
${SPARSE_GRID_UNIFORMS_WGSL}

struct VoxelCutSeg {
  p0 : vec3<f32>,
  radius : f32,
  p1 : vec3<f32>,
  fluteLen : f32,
  axis : vec3<f32>,
  toolMeta : u32,
};

@group(0) @binding(0) var<uniform> g : SparseGridUniforms;
@group(0) @binding(1) var<storage, read> segs : array<VoxelCutSeg>;
@group(0) @binding(2) var<storage, read> brickIndirection : array<u32>;
@group(0) @binding(3) var<storage, read_write> brickPool : array<i32>;
@group(0) @binding(4) var<storage, read> profileRadii : array<f32>;
@group(0) @binding(5) var<storage, read> brickHeads : array<u32>;
@group(0) @binding(6) var<storage, read> nodePool : array<u32>;

var<workgroup> sharedBrickVal : u32;
var<workgroup> sharedHead : u32;
var<workgroup> sharedCount : u32;
var<workgroup> sharedNext : u32;
var<workgroup> sharedSegIds : array<u32, 64>;
var<workgroup> sharedSegs : array<VoxelCutSeg, 64>;

fn sampleAxialRadius(kind : u32, axial : f32, h : f32) -> f32 {
  let pBase = (kind - 2u) * 64u;
  let clampedAx = clamp(axial, 0.0, h);
  let u = (clampedAx / max(h, 1e-4)) * 63.0;
  let i0 = min(u32(floor(u)), 63u);
  let i1 = min(i0 + 1u, 63u);
  let frac = u - f32(i0);
  return mix(profileRadii[pBase + i0], profileRadii[pBase + i1], frac);
}

fn sampleMaxAxialRadius(kind : u32, aLo : f32, aHi : f32, r : f32, h : f32) -> f32 {
  if (kind == 0u) { return r; }
  if (kind == 1u) {
    let hi = clamp(aHi, 0.0, h);
    if (hi >= r) { return r; }
    let d = r - hi;
    return sqrt(max(0.0, r * r - d * d));
  }
  let lo = clamp(aLo, 0.0, h);
  let hi = clamp(aHi, lo, h);
  var maxR = max(sampleAxialRadius(kind, lo, h), sampleAxialRadius(kind, hi, h));
  let pBase = (kind - 2u) * 64u;
  let invH = 63.0 / max(h, 1e-4);
  let iStart = min(u32(ceil(lo * invH)), 63u);
  let iEnd = min(u32(floor(hi * invH)), 63u);
  for (var bi : u32 = iStart; bi <= iEnd; bi = bi + 1u) {
    maxR = max(maxR, profileRadii[pBase + bi]);
  }
  return maxR;
}

fn sdToolAtPoint(p : vec3<f32>, tip : vec3<f32>, axis : vec3<f32>, r : f32, h : f32, kind : u32) -> f32 {
  let rel = p - tip;
  let axial = dot(rel, axis);
  let radial = length(rel - axis * axial);

  if (kind >= 2u) {
    let rAtZ = sampleAxialRadius(kind, axial, h);
    let dRad = radial - rAtZ;
    let dAx = max(-axial, axial - h);
    return length(max(vec2<f32>(dRad, dAx), vec2<f32>(0.0))) + min(max(dRad, dAx), 0.0);
  }

  if (kind == 1u) {
    let clampedH = clamp(axial, r, max(r, h));
    let closestOnShaft = tip + axis * clampedH;
    return length(p - closestOnShaft) - r;
  }

  let dRad = radial - r;
  let dAx = max(-axial, axial - h);
  return length(max(vec2<f32>(dRad, dAx), vec2<f32>(0.0))) + min(max(dRad, dAx), 0.0);
}

@compute @workgroup_size(4, 4, 4)
fn cs_gather_carve(
  @builtin(workgroup_id) wgid : vec3<u32>,
  @builtin(local_invocation_id) lid : vec3<u32>,
  @builtin(local_invocation_index) tid : u32,
) {
  if (wgid.x >= g.gridDims.x || wgid.y >= g.gridDims.y || wgid.z >= g.gridDims.z) {
    return;
  }
  if (tid == 0u) {
    let bVal = brickIndirection[wgid.x + wgid.y * g.gridDims.x + wgid.z * g.gridDims.x * g.gridDims.y];
    sharedBrickVal = bVal;
    if (bVal != 0u) {
      sharedHead = brickHeads[bVal - 1u];
    } else {
      sharedHead = 0xFFFFFFFFu;
    }
  }
  let uBrickVal = workgroupUniformLoad(&sharedBrickVal);
  if (uBrickVal == 0u) {
    return;
  }
  var curNode = workgroupUniformLoad(&sharedHead);
  if (curNode == 0xFFFFFFFFu) {
    return;
  }

  let brickId = uBrickVal - 1u;
  let baseCoord = wgid << vec3<u32>(3u, 3u, 3u);
  let poolBase = brickId << 9u;

  // Load this thread's 8 voxels into private registers ONCE (zero atomics!)
  var localVoxels : array<i32, 8>;
  var localPos : array<vec3<f32>, 8>;
  var localValid : array<bool, 8>;
  var vi : u32 = 0u;
  for (var oz : u32 = 0u; oz < 8u; oz = oz + 4u) {
    let lz = lid.z + oz;
    let gz = baseCoord.z + lz;
    for (var oy : u32 = 0u; oy < 8u; oy = oy + 4u) {
      let ly = lid.y + oy;
      let gy = baseCoord.y + ly;
      for (var ox : u32 = 0u; ox < 8u; ox = ox + 4u) {
        let lx = lid.x + ox;
        let gx = baseCoord.x + lx;
        let ok = gx < g.dims.x && gy < g.dims.y && gz < g.dims.z;
        localValid[vi] = ok;
        if (ok) {
          localVoxels[vi] = brickPool[poolBase | (lz << 6u) | (ly << 3u) | lx];
          localPos[vi] = g.origin + vec3<f32>(f32(gx), f32(gy), f32(gz)) * g.voxelSize;
        }
        vi = vi + 1u;
      }
    }
  }

  let maxBand = g.voxelSize * 3.0;

  // Process brick's binned segment list in 64-segment shared-memory tiles
  loop {
    if (curNode == 0xFFFFFFFFu) {
      break;
    }
    if (tid == 0u) {
      var cnt : u32 = 0u;
      var n = curNode;
      while (n != 0xFFFFFFFFu && cnt < 64u) {
        sharedSegIds[cnt] = nodePool[n * 2u];
        n = nodePool[n * 2u + 1u];
        cnt = cnt + 1u;
      }
      sharedCount = cnt;
      sharedNext = n;
    }
    let tileCount = workgroupUniformLoad(&sharedCount);
    if (tid < tileCount) {
      sharedSegs[tid] = segs[sharedSegIds[tid]];
    }
    workgroupBarrier();

    for (var si : u32 = 0u; si < tileCount; si = si + 1u) {
      let s = sharedSegs[si];
      let toolKind = s.toolMeta & 0xFFFFu;
      let toolSlot = clamp((s.toolMeta >> 16u) & 0xFFu, 1u, 254u);
      let r = max(s.radius, 0.05);
      let h = s.fluteLen;
      let axis = normalize(s.axis);
      let segVec = s.p1 - s.p0;
      let segLenSq = dot(segVec, segVec);
      let segDotAxis = dot(segVec, axis);
      let isAxialPlunge = segLenSq > 1e-8 && abs(segDotAxis) >= 0.999 * sqrt(segLenSq);
      let pBot = select(s.p0, s.p1, segDotAxis < 0.0);
      let pTop = select(s.p1, s.p0, segDotAxis < 0.0);

      for (var k : u32 = 0u; k < 8u; k = k + 1u) {
        if (!localValid[k]) {
          continue;
        }
        let wp = localPos[k];
        var dTool : f32 = 0.0;
        if (isAxialPlunge) {
          let relBot = wp - pBot;
          let aHi = dot(relBot, axis);
          let aLo = dot(wp - pTop, axis);
          if (aHi < 0.0) {
            dTool = sdToolAtPoint(wp, pBot, axis, r, h, toolKind);
          } else if (aLo > h) {
            dTool = sdToolAtPoint(wp, pTop, axis, r, h, toolKind);
          } else {
            let radial = length(relBot - axis * aHi);
            let rSwept = sampleMaxAxialRadius(toolKind, max(0.0, aLo), min(h, aHi), r, h);
            let dRad = radial - rSwept;
            let dAx = max(-aHi, aLo - h);
            dTool = length(max(vec2<f32>(dRad, dAx), vec2<f32>(0.0))) + min(max(dRad, dAx), 0.0);
          }
        } else {
          var t : f32 = 0.0;
          if (segLenSq > 1e-8) {
            t = clamp(dot(wp - s.p0, segVec) / segLenSq, 0.0, 1.0);
          }
          let tip = s.p0 + segVec * t;
          dTool = sdToolAtPoint(wp, tip, axis, r, h, toolKind);
        }

        if (dTool < maxBand) {
          let qCut = i32(round(clamp(-dTool, -16000.0, 16000.0) * g.sdfScale));
          let packed = qCut * 256 + i32(toolSlot);
          if (packed > localVoxels[k]) {
            localVoxels[k] = packed;
          }
        }
      }
    }

    curNode = workgroupUniformLoad(&sharedNext);
  }

  // Write final register results back to VRAM ONCE (race-free, non-atomic!)
  vi = 0u;
  for (var oz : u32 = 0u; oz < 8u; oz = oz + 4u) {
    let lz = lid.z + oz;
    for (var oy : u32 = 0u; oy < 8u; oy = oy + 4u) {
      let ly = lid.y + oy;
      for (var ox : u32 = 0u; ox < 8u; ox = ox + 4u) {
        let lx = lid.x + ox;
        if (localValid[vi]) {
          brickPool[poolBase | (lz << 6u) | (ly << 3u) | lx] = localVoxels[vi];
        }
        vi = vi + 1u;
      }
    }
  }
}
`;

export const CARVE_SPARSE_SDF_WGSL = /* wgsl */ `
${SPARSE_GRID_UNIFORMS_WGSL}

struct BatchUniforms {
  startIdx : u32,
  count : u32,
  _pad0 : u32,
  _pad1 : u32,
};

struct VoxelCutSeg {
  p0 : vec3<f32>,
  radius : f32,
  p1 : vec3<f32>,
  fluteLen : f32,
  axis : vec3<f32>,
  toolMeta : u32,
};

@group(0) @binding(0) var<uniform> g : SparseGridUniforms;
@group(0) @binding(1) var<storage, read> segs : array<VoxelCutSeg>;
@group(0) @binding(2) var<storage, read> brickIndirection : array<u32>;
@group(0) @binding(3) var<storage, read_write> brickPool : array<atomic<i32>>;
@group(0) @binding(4) var<storage, read> profileRadii : array<f32>;
@group(0) @binding(5) var<uniform> batch : BatchUniforms;

fn sampleAxialRadius(kind : u32, axial : f32, h : f32) -> f32 {
  let pBase = (kind - 2u) * 64u;
  let clampedAx = clamp(axial, 0.0, h);
  let u = (clampedAx / max(h, 1e-4)) * 63.0;
  let i0 = min(u32(floor(u)), 63u);
  let i1 = min(i0 + 1u, 63u);
  let frac = u - f32(i0);
  return mix(profileRadii[pBase + i0], profileRadii[pBase + i1], frac);
}

fn sampleMaxAxialRadius(kind : u32, aLo : f32, aHi : f32, r : f32, h : f32) -> f32 {
  if (kind == 0u) { return r; }
  if (kind == 1u) {
    let hi = clamp(aHi, 0.0, h);
    if (hi >= r) { return r; }
    let d = r - hi;
    return sqrt(max(0.0, r * r - d * d));
  }
  let lo = clamp(aLo, 0.0, h);
  let hi = clamp(aHi, lo, h);
  var maxR = max(sampleAxialRadius(kind, lo, h), sampleAxialRadius(kind, hi, h));
  let pBase = (kind - 2u) * 64u;
  let invH = 63.0 / max(h, 1e-4);
  let iStart = min(u32(ceil(lo * invH)), 63u);
  let iEnd = min(u32(floor(hi * invH)), 63u);
  for (var bi : u32 = iStart; bi <= iEnd; bi = bi + 1u) {
    maxR = max(maxR, profileRadii[pBase + bi]);
  }
  return maxR;
}

fn sdToolAtPoint(p : vec3<f32>, tip : vec3<f32>, axis : vec3<f32>, r : f32, h : f32, kind : u32) -> f32 {
  let rel = p - tip;
  let axial = dot(rel, axis);
  let radialVec = rel - axis * axial;
  let radial = length(radialVec);

  if (kind >= 2u) {
    let rAtZ = sampleAxialRadius(kind, axial, h);
    let dRad = radial - rAtZ;
    let dAx = max(-axial, axial - h);
    return length(max(vec2<f32>(dRad, dAx), vec2<f32>(0.0))) + min(max(dRad, dAx), 0.0);
  }

  if (kind == 1u) {
    let clampedH = clamp(axial, r, max(r, h));
    let closestOnShaft = tip + axis * clampedH;
    return length(p - closestOnShaft) - r;
  }

  let dRad = radial - r;
  let dBot = -axial;
  let dTop = axial - h;
  let dAx = max(dBot, dTop);
  return length(max(vec2<f32>(dRad, dAx), vec2<f32>(0.0))) + min(max(dRad, dAx), 0.0);
}

@compute @workgroup_size(64)
fn cs_carve(@builtin(global_invocation_id) gid : vec3<u32>) {
  if (gid.x >= batch.count) {
    return;
  }
  let idx = batch.startIdx + gid.x;
  if (idx >= g.segCount) {
    return;
  }

  let s = segs[idx];
  let toolKind = s.toolMeta & 0xFFFFu;
  let toolSlot = clamp((s.toolMeta >> 16u) & 0xFFu, 1u, 254u);
  let r = max(s.radius, 0.05);
  let h = s.fluteLen;
  let axis = normalize(s.axis);
  let top0 = s.p0 + axis * h;
  let top1 = s.p1 + axis * h;

  let pad = r + g.voxelSize * 3.0;
  let bMin = min(min(s.p0, s.p1), min(top0, top1)) - vec3<f32>(pad);
  let bMax = max(max(s.p0, s.p1), max(top0, top1)) + vec3<f32>(pad);

  let iMin = vec3<i32>(floor((bMin - g.origin) / g.voxelSize));
  let iMax = vec3<i32>(ceil((bMax - g.origin) / g.voxelSize));
  let maxIdx = vec3<i32>(g.dims) - vec3<i32>(1, 1, 1);

  if (iMax.x < 0 || iMin.x > maxIdx.x || iMax.y < 0 || iMin.y > maxIdx.y || iMax.z < 0 || iMin.z > maxIdx.z) {
    return;
  }

  let cMin = clamp(iMin, vec3<i32>(0, 0, 0), maxIdx);
  let cMax = clamp(iMax, vec3<i32>(0, 0, 0), maxIdx);

  let segVec = s.p1 - s.p0;
  let segLenSq = dot(segVec, segVec);
  let segDotAxis = dot(segVec, axis);
  let isAxialPlunge = segLenSq > 1e-8 && abs(segDotAxis) >= 0.999 * sqrt(segLenSq);
  let pBot = select(s.p0, s.p1, segDotAxis < 0.0);
  let pTop = select(s.p1, s.p0, segDotAxis < 0.0);
  let gdx = g.gridDims.x;
  let gdxy = g.gridDims.x * g.gridDims.y;

  for (var iz = cMin.z; iz <= cMax.z; iz = iz + 1) {
    let wz = g.origin.z + f32(iz) * g.voxelSize;
    let bzOff = (u32(iz) >> 3u) * gdxy;
    let lzOff = (u32(iz) & 7u) << 6u;
    for (var iy = cMin.y; iy <= cMax.y; iy = iy + 1) {
      let wy = g.origin.y + f32(iy) * g.voxelSize;
      let byzOff = bzOff + (u32(iy) >> 3u) * gdx;
      let lyzOff = lzOff | ((u32(iy) & 7u) << 3u);
      for (var ix = cMin.x; ix <= cMax.x; ix = ix + 1) {
        let bVal = brickIndirection[byzOff + (u32(ix) >> 3u)];
        if (bVal == 0u) {
          // Skip the rest of this unallocated 8-voxel brick span in one step
          ix = ix | 7;
          continue;
        }
        let wx = g.origin.x + f32(ix) * g.voxelSize;
        let wp = vec3<f32>(wx, wy, wz);

        var dTool : f32 = 0.0;
        if (isAxialPlunge) {
          let relBot = wp - pBot;
          let aHi = dot(relBot, axis);
          let aLo = dot(wp - pTop, axis);
          if (aHi < 0.0) {
            dTool = sdToolAtPoint(wp, pBot, axis, r, h, toolKind);
          } else if (aLo > h) {
            dTool = sdToolAtPoint(wp, pTop, axis, r, h, toolKind);
          } else {
            let radial = length(relBot - axis * aHi);
            let rSwept = sampleMaxAxialRadius(toolKind, max(0.0, aLo), min(h, aHi), r, h);
            let dRad = radial - rSwept;
            let dAx = max(-aHi, aLo - h);
            dTool = length(max(vec2<f32>(dRad, dAx), vec2<f32>(0.0))) + min(max(dRad, dAx), 0.0);
          }
        } else {
          var t : f32 = 0.0;
          if (segLenSq > 1e-8) {
            t = clamp(dot(wp - s.p0, segVec) / segLenSq, 0.0, 1.0);
          }
          let tip = s.p0 + segVec * t;
          dTool = sdToolAtPoint(wp, tip, axis, r, h, toolKind);
        }

        if (dTool < g.voxelSize * 3.0) {
          let qCut = i32(round(clamp(-dTool, -16000.0, 16000.0) * g.sdfScale));
          let packed = qCut * 256 + i32(toolSlot);
          let poolIdx = ((bVal - 1u) << 9u) | lyzOff | (u32(ix) & 7u);
          // Read-before-atomicMax avoids ~85-90% of expensive atomic cache-line contention
          if (packed > atomicLoad(&brickPool[poolIdx])) {
            atomicMax(&brickPool[poolIdx], packed);
          }
        }
      }
    }
  }
}
`;

export const BIN_CHECKS_WGSL = /* wgsl */ `
${SPARSE_GRID_UNIFORMS_WGSL}

struct BatchUniforms {
  startIdx : u32,
  count : u32,
  maxNodes : u32,
  _pad1 : u32,
};

struct CollisionCheckSeg {
  p0 : vec3<f32>,
  radius : f32,
  p1 : vec3<f32>,
  axialStart : f32,
  axis : vec3<f32>,
  axialEnd : f32,
  flagIndex : u32,
  checkKind : u32,
  topRadius : f32,
  _pad1 : u32,
};

@group(0) @binding(0) var<uniform> g : SparseGridUniforms;
@group(0) @binding(1) var<storage, read> checks : array<CollisionCheckSeg>;
@group(0) @binding(2) var<storage, read> brickIndirection : array<u32>;
@group(0) @binding(3) var<storage, read_write> brickHeads : array<atomic<u32>>;
@group(0) @binding(4) var<storage, read_write> nodePool : array<u32>;
@group(0) @binding(5) var<storage, read_write> nodeCounter : array<atomic<u32>>;
@group(0) @binding(6) var<uniform> batch : BatchUniforms;

@compute @workgroup_size(64)
fn cs_bin_checks(@builtin(global_invocation_id) gid : vec3<u32>) {
  if (gid.x >= batch.count) {
    return;
  }
  let idx = batch.startIdx + gid.x;
  let c = checks[idx];
  let r = max(c.radius, 0.05);
  let axis = normalize(c.axis);
  let bot0 = c.p0 + axis * c.axialStart;
  let bot1 = c.p1 + axis * c.axialStart;
  let top0 = c.p0 + axis * c.axialEnd;
  let top1 = c.p1 + axis * c.axialEnd;

  let pad = r + g.voxelSize * 2.0;
  let bMin = min(min(bot0, bot1), min(top0, top1)) - vec3<f32>(pad);
  let bMax = max(max(bot0, bot1), max(top0, top1)) + vec3<f32>(pad);

  let iMin = vec3<i32>(floor((bMin - g.origin) / g.voxelSize));
  let iMax = vec3<i32>(ceil((bMax - g.origin) / g.voxelSize));
  let maxIdx = vec3<i32>(g.dims) - vec3<i32>(1, 1, 1);

  if (iMax.x < 0 || iMin.x > maxIdx.x || iMax.y < 0 || iMin.y > maxIdx.y || iMax.z < 0 || iMin.z > maxIdx.z) {
    return;
  }

  let cMin = vec3<u32>(clamp(iMin, vec3<i32>(0, 0, 0), maxIdx));
  let cMax = vec3<u32>(clamp(iMax, vec3<i32>(0, 0, 0), maxIdx));
  let brickMin = cMin >> vec3<u32>(3u, 3u, 3u);
  let brickMax = cMax >> vec3<u32>(3u, 3u, 3u);
  let gdx = g.gridDims.x;
  let gdxy = g.gridDims.x * g.gridDims.y;

  for (var bz = brickMin.z; bz <= brickMax.z; bz = bz + 1u) {
    let zOff = bz * gdxy;
    for (var by = brickMin.y; by <= brickMax.y; by = by + 1u) {
      let yzOff = zOff + by * gdx;
      for (var bx = brickMin.x; bx <= brickMax.x; bx = bx + 1u) {
        let bVal = brickIndirection[yzOff + bx];
        if (bVal == 0u) {
          continue;
        }
        let brickId = bVal - 1u;
        let nodeIdx = atomicAdd(&nodeCounter[0], 1u);
        if (nodeIdx < batch.maxNodes) {
          let prevHead = atomicExchange(&brickHeads[brickId], nodeIdx);
          let base = nodeIdx * 2u;
          nodePool[base] = idx;
          nodePool[base + 1u] = prevHead;
        }
      }
    }
  }
}
`;

export const GATHER_CHECK_COLLISIONS_WGSL = /* wgsl */ `
${SPARSE_GRID_UNIFORMS_WGSL}

struct CollisionCheckSeg {
  p0 : vec3<f32>,
  radius : f32,
  p1 : vec3<f32>,
  axialStart : f32,
  axis : vec3<f32>,
  axialEnd : f32,
  flagIndex : u32,
  checkKind : u32,
  topRadius : f32,
  _pad1 : u32,
};

@group(0) @binding(0) var<uniform> g : SparseGridUniforms;
@group(0) @binding(1) var<storage, read> checks : array<CollisionCheckSeg>;
@group(0) @binding(2) var<storage, read> brickIndirection : array<u32>;
@group(0) @binding(3) var<storage, read_write> brickPool : array<i32>;
@group(0) @binding(4) var<storage, read_write> collisionFlags : array<atomic<u32>>;
@group(0) @binding(5) var<storage, read> brickHeads : array<u32>;
@group(0) @binding(6) var<storage, read> nodePool : array<u32>;

var<workgroup> sharedBrickVal : u32;
var<workgroup> sharedHead : u32;
var<workgroup> sharedCount : u32;
var<workgroup> sharedNext : u32;
var<workgroup> sharedThreadHits : array<u32, 64>;
var<workgroup> sharedCheckHitVal : u32;
var<workgroup> sharedCheckIds : array<u32, 64>;
var<workgroup> sharedChecks : array<CollisionCheckSeg, 64>;

// Clip motion time to the body's axial interval, not the closest tip.
// In particular a vertical G0 can cross a roof and finish entirely in air.
// The squared radial clearance of a translating frustum is quadratic in t.
fn sweptBody(p : vec3<f32>, c : CollisionCheckSeg, axis : vec3<f32>) -> f32 {
  let rel = p - c.p0;
  let v = c.p1 - c.p0;
  let z = dot(rel, axis);
  let dz = dot(v, axis);
  let a0 = c.axialStart;
  let a1 = c.axialEnd;
  var lo = 0.0;
  var hi = 1.0;
  if (abs(dz) > 1e-7) {
    let t0 = (z - a0) / dz;
    let t1 = (z - a1) / dz;
    lo = max(lo, min(t0, t1));
    hi = min(hi, max(t0, t1));
    if (hi <= lo) { return 1e9; }
  } else if (z <= a0 || z >= a1) {
    return 1e9;
  }
  let radial = rel - axis * z;
  let travel = v - axis * dz;
  let slope = (c.topRadius - c.radius) / max(a1 - a0, 1e-6);
  let r0 = c.radius + (z - a0) * slope;
  let dr = dz * slope;
  let a = dot(travel, travel) - dr * dr;
  let b = dot(radial, travel) - r0 * dr;
  var t = lo;
  if (a > 1e-9) {
    t = clamp(b / a, lo, hi);
  } else if (a * (hi + lo) < 2.0 * b) {
    t = hi;
  }
  return length(radial - travel * t) - (r0 - dr * t);
}

@compute @workgroup_size(4, 4, 4)
fn cs_gather_check_collisions(
  @builtin(workgroup_id) wgid : vec3<u32>,
  @builtin(local_invocation_id) lid : vec3<u32>,
  @builtin(local_invocation_index) tid : u32,
) {
  if (wgid.x >= g.gridDims.x || wgid.y >= g.gridDims.y || wgid.z >= g.gridDims.z) {
    return;
  }
  if (tid == 0u) {
    let bVal = brickIndirection[wgid.x + wgid.y * g.gridDims.x + wgid.z * g.gridDims.x * g.gridDims.y];
    sharedBrickVal = bVal;
    if (bVal != 0u) {
      sharedHead = brickHeads[bVal - 1u];
    } else {
      sharedHead = 0xFFFFFFFFu;
    }
  }
  let uBrickVal = workgroupUniformLoad(&sharedBrickVal);
  if (uBrickVal == 0u) {
    return;
  }
  var curNode = workgroupUniformLoad(&sharedHead);
  if (curNode == 0xFFFFFFFFu) {
    return;
  }

  let brickId = uBrickVal - 1u;
  let baseCoord = wgid << vec3<u32>(3u, 3u, 3u);
  let poolBase = brickId << 9u;
  let invScale = 1.0 / g.sdfScale;
  let crashThreshold = -g.voxelSize * 0.85;
  let paintBand = g.voxelSize * 1.6;

  // Load this thread's 8 voxels into private registers ONCE (zero atomics on brickPool!)
  var localVoxels : array<i32, 8>;
  var localQ : array<i32, 8>;
  var localDist : array<f32, 8>;
  var localPos : array<vec3<f32>, 8>;
  var localValid : array<bool, 8>;
  var dirty = false;

  var vi : u32 = 0u;
  for (var oz : u32 = 0u; oz < 8u; oz = oz + 4u) {
    let lz = lid.z + oz;
    let gz = baseCoord.z + lz;
    for (var oy : u32 = 0u; oy < 8u; oy = oy + 4u) {
      let ly = lid.y + oy;
      let gy = baseCoord.y + ly;
      for (var ox : u32 = 0u; ox < 8u; ox = ox + 4u) {
        let lx = lid.x + ox;
        let gx = baseCoord.x + lx;
        let ok = gx < g.dims.x && gy < g.dims.y && gz < g.dims.z;
        localValid[vi] = ok;
        if (ok) {
          let cur = brickPool[poolBase | (lz << 6u) | (ly << 3u) | lx];
          let q = cur >> 8u;
          localVoxels[vi] = cur;
          localQ[vi] = q;
          localDist[vi] = f32(q) * invScale;
          localPos[vi] = g.origin + vec3<f32>(f32(gx), f32(gy), f32(gz)) * g.voxelSize;
        }
        vi = vi + 1u;
      }
    }
  }

  // Stream binned collision checks in 64-item shared-memory tiles
  loop {
    if (curNode == 0xFFFFFFFFu) {
      break;
    }
    if (tid == 0u) {
      var cnt : u32 = 0u;
      var n = curNode;
      while (n != 0xFFFFFFFFu && cnt < 64u) {
        sharedCheckIds[cnt] = nodePool[n * 2u];
        n = nodePool[n * 2u + 1u];
        cnt = cnt + 1u;
      }
      sharedCount = cnt;
      sharedNext = n;
    }
    let tileCount = workgroupUniformLoad(&sharedCount);
    if (tid < tileCount) {
      sharedChecks[tid] = checks[sharedCheckIds[tid]];
    }
    workgroupBarrier();

    for (var ci : u32 = 0u; ci < tileCount; ci = ci + 1u) {
      let c = sharedChecks[ci];
      let axis = normalize(c.axis);

      var dBodies : array<f32, 8>;
      var threadHit = false;
      for (var k : u32 = 0u; k < 8u; k = k + 1u) {
        if (!localValid[k] || localDist[k] >= paintBand) {
          dBodies[k] = 1e9;
          continue;
        }
        let dBody = sweptBody(localPos[k], c, axis);
        dBodies[k] = dBody;
        if (dBody < 0.0 && localDist[k] < crashThreshold) {
          threadHit = true;
        }
      }

      sharedThreadHits[tid] = select(0u, 1u, threadHit);
      workgroupBarrier();
      if (tid == 0u) {
        var hit : u32 = 0u;
        for (var ti : u32 = 0u; ti < 64u; ti = ti + 1u) {
          hit = hit | sharedThreadHits[ti];
        }
        sharedCheckHitVal = hit;
        if (hit != 0u) {
          atomicMax(&collisionFlags[c.flagIndex], c.checkKind);
        }
      }
      workgroupBarrier();
      let anyHit = sharedCheckHitVal;
      if (anyHit != 0u) {
        for (var k : u32 = 0u; k < 8u; k = k + 1u) {
          if (localValid[k] && dBodies[k] < paintBand && localDist[k] < paintBand) {
            let redPacked = localQ[k] * 256 + 255;
            if (redPacked > localVoxels[k]) {
              localVoxels[k] = redPacked;
              dirty = true;
            }
          }
        }
      }
      workgroupBarrier();
    }

    curNode = workgroupUniformLoad(&sharedNext);
  }

  // Write modified voxels back to VRAM ONCE (race-free, non-atomic!)
  if (dirty) {
    vi = 0u;
    for (var oz : u32 = 0u; oz < 8u; oz = oz + 4u) {
      let lz = lid.z + oz;
      for (var oy : u32 = 0u; oy < 8u; oy = oy + 4u) {
        let ly = lid.y + oy;
        for (var ox : u32 = 0u; ox < 8u; ox = ox + 4u) {
          let lx = lid.x + ox;
          if (localValid[vi]) {
            brickPool[poolBase | (lz << 6u) | (ly << 3u) | lx] = localVoxels[vi];
          }
          vi = vi + 1u;
        }
      }
    }
  }
}
`;

export const CHECK_COLLISIONS_SPARSE_WGSL = /* wgsl */ `
${SPARSE_GRID_UNIFORMS_WGSL}

struct BatchUniforms {
  startIdx : u32,
  count : u32,
  _pad0 : u32,
  _pad1 : u32,
};

struct CollisionCheckSeg {
  p0 : vec3<f32>,
  radius : f32,
  p1 : vec3<f32>,
  axialStart : f32,
  axis : vec3<f32>,
  axialEnd : f32,
  flagIndex : u32,
  checkKind : u32,
  topRadius : f32,
  _pad1 : u32,
};

@group(0) @binding(0) var<uniform> g : SparseGridUniforms;
@group(0) @binding(1) var<storage, read> checks : array<CollisionCheckSeg>;
@group(0) @binding(2) var<storage, read> brickIndirection : array<u32>;
@group(0) @binding(3) var<storage, read_write> brickPool : array<atomic<i32>>;
@group(0) @binding(4) var<storage, read_write> collisionFlags : array<atomic<u32>>;
@group(0) @binding(5) var<uniform> batch : BatchUniforms;

fn sdBody(p : vec3<f32>, tip : vec3<f32>, axis : vec3<f32>, r : f32, topR : f32, a0 : f32, a1 : f32) -> f32 {
  let rel = p - tip;
  let axial = dot(rel, axis);
  let radial = length(rel - axis * axial);
  let t = clamp((axial - a0) / max(a1 - a0, 1e-6), 0.0, 1.0);
  let dRad = radial - mix(r, topR, t);
  let dAx = max(a0 - axial, axial - a1);
  return length(max(vec2<f32>(dRad, dAx), vec2<f32>(0.0))) + min(max(dRad, dAx), 0.0);
}

@compute @workgroup_size(64)
fn cs_check_collisions(@builtin(global_invocation_id) gid : vec3<u32>) {
  if (gid.x >= batch.count) {
    return;
  }
  let c = checks[batch.startIdx + gid.x];
  let r = max(c.radius, 0.05);
  let axis = normalize(c.axis);
  let bot0 = c.p0 + axis * c.axialStart;
  let bot1 = c.p1 + axis * c.axialStart;
  let top0 = c.p0 + axis * c.axialEnd;
  let top1 = c.p1 + axis * c.axialEnd;

  let pad = r + g.voxelSize * 2.0;
  let bMin = min(min(bot0, bot1), min(top0, top1)) - vec3<f32>(pad);
  let bMax = max(max(bot0, bot1), max(top0, top1)) + vec3<f32>(pad);

  let iMin = vec3<i32>(floor((bMin - g.origin) / g.voxelSize));
  let iMax = vec3<i32>(ceil((bMax - g.origin) / g.voxelSize));
  let maxIdx = vec3<i32>(g.dims) - vec3<i32>(1, 1, 1);

  if (iMax.x < 0 || iMin.x > maxIdx.x || iMax.y < 0 || iMin.y > maxIdx.y || iMax.z < 0 || iMin.z > maxIdx.z) {
    return;
  }

  let cMin = clamp(iMin, vec3<i32>(0, 0, 0), maxIdx);
  let cMax = clamp(iMax, vec3<i32>(0, 0, 0), maxIdx);
  let segVec = c.p1 - c.p0;
  let segLenSq = dot(segVec, segVec);
  let gdx = g.gridDims.x;
  let gdxy = g.gridDims.x * g.gridDims.y;
  let invScale = 1.0 / g.sdfScale;
  let crashThreshold = -g.voxelSize * 0.85;
  let paintBand = g.voxelSize * 1.6;
  var hitAny = false;

  // Pass 1: Detect whether this non-cutting body genuinely penetrates solid stock.
  // Wide bodies (e.g. Ø28-63 mm ER holders) can safely stride by 2 voxels in Pass 1 (8x faster!).
  let detectStride = select(1, 2, r > g.voxelSize * 8.0);
  for (var iz = cMin.z; iz <= cMax.z && !hitAny; iz = iz + detectStride) {
    let wz = g.origin.z + f32(iz) * g.voxelSize;
    let bzOff = (u32(iz) >> 3u) * gdxy;
    let lzOff = (u32(iz) & 7u) << 6u;
    for (var iy = cMin.y; iy <= cMax.y && !hitAny; iy = iy + detectStride) {
      let wy = g.origin.y + f32(iy) * g.voxelSize;
      let byzOff = bzOff + (u32(iy) >> 3u) * gdx;
      let lyzOff = lzOff | ((u32(iy) & 7u) << 3u);
      for (var ix = cMin.x; ix <= cMax.x; ix = ix + detectStride) {
        let bVal = brickIndirection[byzOff + (u32(ix) >> 3u)];
        if (bVal == 0u) {
          ix = ix | 7;
          continue;
        }
        let wx = g.origin.x + f32(ix) * g.voxelSize;
        let wp = vec3<f32>(wx, wy, wz);

        var t : f32 = 0.0;
        if (segLenSq > 1e-8) {
          t = clamp(dot(wp - c.p0, segVec) / segLenSq, 0.0, 1.0);
        }
        let tip = c.p0 + segVec * t;
        let dBody = sdBody(wp, tip, axis, r, c.topRadius, c.axialStart, c.axialEnd);
        if (dBody >= 0.0) {
          continue;
        }

        let poolIdx = ((bVal - 1u) << 9u) | lyzOff | (u32(ix) & 7u);
        let cur = atomicLoad(&brickPool[poolIdx]);
        let curQ = cur >> 8u;
        let curDist = f32(curQ) * invScale;
        if (curDist < crashThreshold) {
          hitAny = true;
          break;
        }
      }
    }
  }

  // Pass 2: Only on confirmed crashes, paint the entire visible surface footprint bright red (meta = 255)
  if (hitAny) {
    for (var iz = cMin.z; iz <= cMax.z; iz = iz + 1) {
      let wz = g.origin.z + f32(iz) * g.voxelSize;
      let bzOff = (u32(iz) >> 3u) * gdxy;
      let lzOff = (u32(iz) & 7u) << 6u;
      for (var iy = cMin.y; iy <= cMax.y; iy = iy + 1) {
        let wy = g.origin.y + f32(iy) * g.voxelSize;
        let byzOff = bzOff + (u32(iy) >> 3u) * gdx;
        let lyzOff = lzOff | ((u32(iy) & 7u) << 3u);
        for (var ix = cMin.x; ix <= cMax.x; ix = ix + 1) {
          let bVal = brickIndirection[byzOff + (u32(ix) >> 3u)];
          if (bVal == 0u) {
            ix = ix | 7;
            continue;
          }
          let wx = g.origin.x + f32(ix) * g.voxelSize;
          let wp = vec3<f32>(wx, wy, wz);

          var t : f32 = 0.0;
          if (segLenSq > 1e-8) {
            t = clamp(dot(wp - c.p0, segVec) / segLenSq, 0.0, 1.0);
          }
          let tip = c.p0 + segVec * t;
          let dBody = sdBody(wp, tip, axis, r, c.topRadius, c.axialStart, c.axialEnd);
          if (dBody >= paintBand) {
            continue;
          }

          let poolIdx = ((bVal - 1u) << 9u) | lyzOff | (u32(ix) & 7u);
          let cur = atomicLoad(&brickPool[poolIdx]);
          let curQ = cur >> 8u;
          let curDist = f32(curQ) * invScale;
          if (curDist < paintBand) {
            let redPacked = curQ * 256 + 255;
            if (redPacked > cur) {
              atomicMax(&brickPool[poolIdx], redPacked);
            }
          }
        }
      }
    }
    atomicMax(&collisionFlags[c.flagIndex], c.checkKind);
  }
}
`;

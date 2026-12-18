/**
 * WGSL Compute Shaders for zero-readback, 0-triangle Direct GPU Raymarching
 * 3D Signed Distance Field (SDF) CNC material-removal simulation with full
 * 3/4/5-axis & undercut support.
 *
 * SDF convention:
 *   sdf < 0  => inside solid stock material
 *   sdf > 0  => outside / carved air
 *   CSG subtraction: sdf = max(sdf, -toolSdf)  ==> race-free `atomicMax` on quantized i32!
 */

export const INIT_VOXEL_STOCK_WGSL = /* wgsl */ `
struct GridUniforms {
  origin : vec3<f32>,
  voxelSize : f32,
  dims : vec3<u32>,
  segCount : u32,
  stockMin : vec3<f32>,
  stockKind : u32,     // 0 = box, 1 = cylinder X, 2 = cylinder Y, 3 = cylinder Z
  stockMax : vec3<f32>,
  sdfScale : f32,
};

@group(0) @binding(0) var<uniform> g : GridUniforms;
@group(0) @binding(1) var<storage, read_write> sdfGrid : array<i32>;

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

@compute @workgroup_size(4, 4, 4)
fn cs_init(@builtin(global_invocation_id) gid : vec3<u32>) {
  if (gid.x >= g.dims.x || gid.y >= g.dims.y || gid.z >= g.dims.z) {
    return;
  }
  let wp = g.origin + vec3<f32>(gid) * g.voxelSize;
  var d : f32 = 0.0;
  if (g.stockKind == 0u) {
    d = sdBox(wp, g.stockMin, g.stockMax);
  } else {
    d = sdCylinder(wp, g.stockMin, g.stockMax, g.stockKind);
  }
  let idx = gid.x + gid.y * g.dims.x + gid.z * g.dims.x * g.dims.y;
  sdfGrid[idx] = i32(round(clamp(d, -10000.0, 10000.0) * g.sdfScale));
}
`;

export const CARVE_VOXEL_SDF_WGSL = /* wgsl */ `
struct GridUniforms {
  origin : vec3<f32>,
  voxelSize : f32,
  dims : vec3<u32>,
  segCount : u32,
  stockMin : vec3<f32>,
  stockKind : u32,
  stockMax : vec3<f32>,
  sdfScale : f32,
};

struct VoxelCutSeg {
  p0 : vec3<f32>,
  radius : f32,
  p1 : vec3<f32>,
  fluteLen : f32,
  axis : vec3<f32>,
  toolKind : u32,   // 0 = flat, 1 = ball, >= 2 = revolved R(z) profile index (kind - 2)
};

@group(0) @binding(0) var<uniform> g : GridUniforms;
@group(0) @binding(1) var<storage, read> segs : array<VoxelCutSeg>;
@group(0) @binding(2) var<storage, read_write> sdfGrid : array<atomic<i32>>;
@group(0) @binding(3) var<storage, read> profileRadii : array<f32>;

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
    // Revolved custom tool profile R(z) over axial in [0, h] (supports T-slot / dovetail undercuts)
    let rAtZ = sampleAxialRadius(kind, axial, h);
    let dRad = radial - rAtZ;
    let dAx = max(-axial, axial - h);
    return length(max(vec2<f32>(dRad, dAx), vec2<f32>(0.0))) + min(max(dRad, dAx), 0.0);
  }

  if (kind == 1u) {
    // Ball-nose endmill: hemisphere at tip + cylinder above
    let clampedH = clamp(axial, r, max(r, h));
    let closestOnShaft = tip + axis * clampedH;
    return length(p - closestOnShaft) - r;
  }

  // Flat / cylinder cutter aligned with tool axis from axial = 0 to h
  let dRad = radial - r;
  let dBot = -axial;
  let dTop = axial - h;
  let dAx = max(dBot, dTop);
  return length(max(vec2<f32>(dRad, dAx), vec2<f32>(0.0))) + min(max(dRad, dAx), 0.0);
}

@compute @workgroup_size(64)
fn cs_carve(@builtin(global_invocation_id) gid : vec3<u32>) {
  let idx = gid.x;
  if (idx >= g.segCount) {
    return;
  }

  let s = segs[idx];
  let r = max(s.radius, 0.05);
  let h = max(s.fluteLen, r * 2.0);
  let axis = normalize(s.axis);
  let top0 = s.p0 + axis * h;
  let top1 = s.p1 + axis * h;

  let pad = r + g.voxelSize * 3.0;
  let bMin = min(min(s.p0, s.p1), min(top0, top1)) - vec3<f32>(pad);
  let bMax = max(max(s.p0, s.p1), max(top0, top1)) + vec3<f32>(pad);

  let iMin = vec3<i32>(floor((bMin - g.origin) / g.voxelSize));
  let iMax = vec3<i32>(ceil((bMax - g.origin) / g.voxelSize));
  let maxIdx = vec3<i32>(g.dims) - vec3<i32>(1);

  if (iMax.x < 0 || iMin.x > maxIdx.x || iMax.y < 0 || iMin.y > maxIdx.y || iMax.z < 0 || iMin.z > maxIdx.z) {
    return;
  }

  let cMin = clamp(iMin, vec3<i32>(0), maxIdx);
  let cMax = clamp(iMax, vec3<i32>(0), maxIdx);

  let segVec = s.p1 - s.p0;
  let segLenSq = dot(segVec, segVec);
  let segDotAxis = dot(segVec, axis);
  let isAxialPlunge = segLenSq > 1e-8 && abs(segDotAxis) >= 0.999 * sqrt(segLenSq);
  let pBot = select(s.p0, s.p1, segDotAxis < 0.0);
  let pTop = select(s.p1, s.p0, segDotAxis < 0.0);
  let nx = g.dims.x;
  let nxy = g.dims.x * g.dims.y;

  for (var iz = cMin.z; iz <= cMax.z; iz = iz + 1) {
    let wz = g.origin.z + f32(iz) * g.voxelSize;
    let zOff = u32(iz) * nxy;
    for (var iy = cMin.y; iy <= cMax.y; iy = iy + 1) {
      let wy = g.origin.y + f32(iy) * g.voxelSize;
      let yzOff = zOff + u32(iy) * nx;
      for (var ix = cMin.x; ix <= cMax.x; ix = ix + 1) {
        let wx = g.origin.x + f32(ix) * g.voxelSize;
        let wp = vec3<f32>(wx, wy, wz);

        var dTool : f32 = 0.0;
        if (isAxialPlunge) {
          let relBot = wp - pBot;
          let aHi = dot(relBot, axis);
          let aLo = dot(wp - pTop, axis);
          if (aHi < 0.0) {
            dTool = sdToolAtPoint(wp, pBot, axis, r, h, s.toolKind);
          } else if (aLo > h) {
            dTool = sdToolAtPoint(wp, pTop, axis, r, h, s.toolKind);
          } else {
            let radial = length(relBot - axis * aHi);
            let rSwept = sampleMaxAxialRadius(s.toolKind, max(0.0, aLo), min(h, aHi), r, h);
            let dRad = radial - rSwept;
            let dAx = max(-aHi, aLo - h);
            dTool = length(max(vec2<f32>(dRad, dAx), vec2<f32>(0.0))) + min(max(dRad, dAx), 0.0);
          }
        } else {
          // Closest point along the linear tool-tip motion path
          var t : f32 = 0.0;
          if (segLenSq > 1e-8) {
            t = clamp(dot(wp - s.p0, segVec) / segLenSq, 0.0, 1.0);
          }
          let tip = s.p0 + segVec * t;
          dTool = sdToolAtPoint(wp, tip, axis, r, h, s.toolKind);
        }

        // Only update voxels near or inside the carved tool volume (3-voxel band for clean normals)
        if (dTool < g.voxelSize * 3.0) {
          let qCut = i32(round(clamp(-dTool, -10000.0, 10000.0) * g.sdfScale));
          atomicMax(&sdfGrid[yzOff + u32(ix)], qCut);
        }
      }
    }
  }
}
`;

/**
 * Packs quantized `i32` SDF grid directly into a 256-byte row-aligned `r16float` buffer
 * (`pack2x16float`, 100% core WGSL) for zero-readback GPU `copyBufferToTexture` into a
 * hardware-filtered `texture_3d<f32>` (`r16float`).
 */
export const PACK_SDF_F16_WGSL = /* wgsl */ `
struct PackUniforms {
  nx : u32,
  ny : u32,
  nz : u32,
  u32RowStride : u32,
  invSdfScale : f32,
  _pad0 : f32,
  _pad1 : f32,
  _pad2 : f32,
};

@group(0) @binding(0) var<uniform> p : PackUniforms;
@group(0) @binding(1) var<storage, read> sdfGrid : array<i32>;
@group(0) @binding(2) var<storage, read_write> packedOut : array<u32>;

@compute @workgroup_size(4, 4, 4)
fn cs_pack_f16(@builtin(global_invocation_id) gid : vec3<u32>) {
  let pairsX = (p.nx + 1u) / 2u;
  if (gid.x >= pairsX || gid.y >= p.ny || gid.z >= p.nz) {
    return;
  }
  let ix0 = gid.x * 2u;
  let ix1 = min(ix0 + 1u, p.nx - 1u);
  let rowOff = gid.y * p.nx + gid.z * p.nx * p.ny;
  let v0 = clamp(f32(sdfGrid[rowOff + ix0]) * p.invSdfScale, -65000.0, 65000.0);
  let v1 = clamp(f32(sdfGrid[rowOff + ix1]) * p.invSdfScale, -65000.0, 65000.0);
  let dstIdx = gid.x + gid.y * p.u32RowStride + gid.z * p.u32RowStride * p.ny;
  packedOut[dstIdx] = pack2x16float(vec2<f32>(v0, v1));
}
`;

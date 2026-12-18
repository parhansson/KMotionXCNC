/**
 * WGSL Compute Shader for parallel 2.5D CNC stock material removal.
 *
 * Each thread processes one tessellated cut segment (capsule sweep in XY with
 * linear Z interpolation) and atomically lowers affected heightmap cells via
 * fixed-point `atomicMin` (0.1 µm resolution, 100% race-free on all WebGPU GPUs).
 *
 * Tool types encoded in `toolKind`:
 *   0 = flat / laser / custom
 *   1 = ball nose
 *   2 = bullnose (`toolParam` = cornerRadius mm)
 *   3 = vbit / drill (`toolParam` = tan(tipAngle / 2))
 *   >= 4 = custom radial z(r) profile index (`toolKind - 4`, 96 floats per profile)
 */
export const HEIGHTMAP_CARVE_WGSL = /* wgsl */ `
struct GridUniforms {
  minX : f32,
  minY : f32,
  minZ : f32,
  maxZ : f32,
  dx : f32,
  dy : f32,
  nx : u32,
  ny : u32,
  segCount : u32,
  zScale : f32,
  _pad0 : u32,
  _pad1 : u32,
};

struct CutSeg {
  x0 : f32,
  y0 : f32,
  z0 : f32,
  radius : f32,
  x1 : f32,
  y1 : f32,
  z1 : f32,
  toolParam : f32,
  toolKind : u32,
  _pad0 : u32,
  _pad1 : u32,
  _pad2 : u32,
};

@group(0) @binding(0) var<uniform> g : GridUniforms;
@group(0) @binding(1) var<storage, read> segs : array<CutSeg>;
@group(0) @binding(2) var<storage, read_write> heightGrid : array<atomic<u32>>;
@group(0) @binding(3) var<storage, read> profileZ : array<f32>;

fn evalToolProfileZ(kind : u32, r : f32, param : f32, dist : f32) -> f32 {
  let d = clamp(dist, 0.0, r);
  if (kind >= 4u) {
    let pBase = (kind - 4u) * 96u;
    let u = (d / max(r, 1e-4)) * 95.0;
    let i0 = min(u32(floor(u)), 95u);
    let i1 = min(i0 + 1u, 95u);
    let frac = u - f32(i0);
    return mix(profileZ[pBase + i0], profileZ[pBase + i1], frac);
  }
  if (kind == 1u) {
    // Ball nose
    return r - sqrt(max(0.0, r * r - d * d));
  }
  if (kind == 2u) {
    // Bullnose (param = corner radius)
    let cr = clamp(param, 0.0, r);
    let flatR = max(0.0, r - cr);
    if (d <= flatR) {
      return 0.0;
    }
    let cd = d - flatR;
    return cr - sqrt(max(0.0, cr * cr - cd * cd));
  }
  if (kind == 3u) {
    // V-bit / drill (param = tan(halfAngle))
    return d / max(param, 0.01);
  }
  return 0.0;
}

@compute @workgroup_size(64)
fn cs_main(@builtin(global_invocation_id) gid : vec3<u32>) {
  let idx = gid.x;
  if (idx >= g.segCount) {
    return;
  }

  let s = segs[idx];
  let r = max(s.radius, 0.05);
  let rSq = r * r;

  let segMinX = min(s.x0, s.x1) - r;
  let segMaxX = max(s.x0, s.x1) + r;
  let segMinY = min(s.y0, s.y1) - r;
  let segMaxY = max(s.y0, s.y1) + r;

  let ix0 = i32(floor((segMinX - g.minX) / g.dx));
  let ix1 = i32(ceil((segMaxX - g.minX) / g.dx));
  let iy0 = i32(floor((segMinY - g.minY) / g.dy));
  let iy1 = i32(ceil((segMaxY - g.minY) / g.dy));

  let maxIx = i32(g.nx) - 1;
  let maxIy = i32(g.ny) - 1;
  if (ix1 < 0 || ix0 > maxIx || iy1 < 0 || iy0 > maxIy) {
    return;
  }

  let cx0 = clamp(ix0, 0, maxIx);
  let cx1 = clamp(ix1, 0, maxIx);
  let cy0 = clamp(iy0, 0, maxIy);
  let cy1 = clamp(iy1, 0, maxIy);

  let vx = s.x1 - s.x0;
  let vy = s.y1 - s.y0;
  let vLenSq = vx * vx + vy * vy;

  for (var iy = cy0; iy <= cy1; iy = iy + 1) {
    let wy = g.minY + f32(iy) * g.dy;
    let rowBase = u32(iy) * g.nx;
    for (var ix = cx0; ix <= cx1; ix = ix + 1) {
      let wx = g.minX + f32(ix) * g.dx;
      var t : f32 = 0.0;
      if (vLenSq > 1e-8) {
        t = clamp(((wx - s.x0) * vx + (wy - s.y0) * vy) / vLenSq, 0.0, 1.0);
      }
      let qx = s.x0 + vx * t;
      let qy = s.y0 + vy * t;
      let distSq = (wx - qx) * (wx - qx) + (wy - qy) * (wy - qy);
      if (distSq <= rSq) {
        let tipZ = select(min(s.z0, s.z1), s.z0 + (s.z1 - s.z0) * t, vLenSq > 1e-8);
        let cutZ = tipZ + evalToolProfileZ(s.toolKind, r, s.toolParam, sqrt(distSq));
        let clampedZ = clamp(cutZ, g.minZ, g.maxZ);
        let qz = u32(round((clampedZ - g.minZ) * g.zScale));
        atomicMin(&heightGrid[rowBase + u32(ix)], qz);
      }
    }
  }
}
`;

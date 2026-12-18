export {
  CARVE_VOXEL_SDF_WGSL,
  INIT_VOXEL_STOCK_WGSL,
} from '../../webgpu-voxel-sdf/src/compute-shader.js';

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

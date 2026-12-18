import { describe, expect, it } from 'vitest';
import {
  CARVE_VOXEL_SDF_WGSL,
  INIT_VOXEL_STOCK_WGSL,
  PACK_SDF_F16_WGSL,
} from './compute-shader.js';
import createWebGpuRaymarchPlugin from './index.js';

describe('external-plugins/simulators/webgpu-raymarch', () => {
  it('exposes valid WGSL compute shaders and GPU-direct plugin metadata', () => {
    expect(INIT_VOXEL_STOCK_WGSL).toContain('fn cs_init');
    expect(CARVE_VOXEL_SDF_WGSL).toContain('fn cs_carve');
    expect(PACK_SDF_F16_WGSL).toContain('fn cs_pack_f16');
    expect(PACK_SDF_F16_WGSL).toContain('pack2x16float');

    const plugin = createWebGpuRaymarchPlugin();
    expect(plugin.id).toBe('sim-webgpu-raymarch');
    const eng = plugin.stockSimEngines?.[0];
    expect(eng?.id).toBe('webgpu-raymarch-3d');
    expect(eng?.capabilities).toContain('undercuts');
    expect(typeof eng?.simulateGpuVolume).toBe('function');
  });
});

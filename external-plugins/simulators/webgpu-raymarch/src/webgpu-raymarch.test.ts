import { describe, expect, it } from 'vitest';
import {
  ALLOC_BRICKS_WGSL,
  CARVE_SPARSE_SDF_WGSL,
  CHECK_COLLISIONS_SPARSE_WGSL,
  CLEAR_INDIRECTION_WGSL,
  INIT_SPARSE_BRICKS_WGSL,
  MARK_CHECK_BRICKS_WGSL,
  MARK_CUT_BRICKS_WGSL,
} from './compute-shader.js';
import createWebGpuRaymarchPlugin from './index.js';

describe('external-plugins/simulators/webgpu-raymarch', () => {
  it('exposes valid Sparse 8×8×8 Brick-Grid WGSL compute shaders and GPU-direct plugin metadata', () => {
    expect(CLEAR_INDIRECTION_WGSL).toContain('fn cs_clear');
    expect(MARK_CUT_BRICKS_WGSL).toContain('fn cs_mark_cuts');
    expect(MARK_CHECK_BRICKS_WGSL).toContain('fn cs_mark_checks');
    expect(ALLOC_BRICKS_WGSL).toContain('fn cs_alloc');
    expect(INIT_SPARSE_BRICKS_WGSL).toContain('fn cs_init_bricks');
    expect(CARVE_SPARSE_SDF_WGSL).toContain('fn cs_carve');
    expect(CHECK_COLLISIONS_SPARSE_WGSL).toContain('fn cs_check_collisions');

    // Guard against WGSL reserved keyword `meta`
    const allWgsl = [
      CLEAR_INDIRECTION_WGSL,
      MARK_CUT_BRICKS_WGSL,
      MARK_CHECK_BRICKS_WGSL,
      ALLOC_BRICKS_WGSL,
      INIT_SPARSE_BRICKS_WGSL,
      CARVE_SPARSE_SDF_WGSL,
      CHECK_COLLISIONS_SPARSE_WGSL,
    ].join('\n');
    expect(allWgsl).not.toMatch(/\b(let|var)\s+meta\b/);

    const plugin = createWebGpuRaymarchPlugin();
    expect(plugin.id).toBe('sim-webgpu-raymarch');
    const eng = plugin.stockSimEngines?.[0];
    expect(eng?.id).toBe('webgpu-raymarch-3d');
    expect(eng?.capabilities).toContain('undercuts');
    expect(eng?.capabilities).toContain('gpu-volume');
    expect(eng?.qualityResolutions.ultra).toBe(512);
    expect(typeof eng?.simulateGpuVolume).toBe('function');
  });
});

import { describe, expect, it } from 'vitest';
import { createExternalPluginSdk, type ArcSegment } from '@kmxcnc/plugin-sdk';
import { sampleRaymarchArc } from './webgpu-raymarch-sim.js';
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

describe('shared Raymarch arc evaluation', () => {
  const motion = createExternalPluginSdk().machiningGeometry!;
  const circle: ArcSegment = {
    type: 'arc', kind: 'cut', layer: 'path', plane: 'XY', clockwise: false,
    start: { x: 2, y: 0, z: 1, a: 0 }, end: { x: 2, y: 0, z: -7, a: 1080 },
    center: { x: 0, y: 0, z: 0 },
  };
  it('keeps incremental samples on the same chord grid and does not wrap angles', () => {
    const full = sampleRaymarchArc(circle, 1, 1, motion);
    expect(full).toHaveLength(5);
    expect(full[2]).toMatchObject({ x: -2, z: -3, a: 540 });
    expect(full.at(-1)).toEqual(circle.end);
    expect(sampleRaymarchArc(circle, 1, 0.3, motion)).toEqual(full.slice(0, 3));
    expect(sampleRaymarchArc(circle, 1, 0, motion)).toEqual([circle.start]);
  });

  it.each(['ZX', 'YZ'] as const)('uses the right-handed %s plane for a clockwise helix', plane => {
    const arc = { ...circle, plane, clockwise: true,
      start: { x: 0, y: 0, z: 2 },
      end: plane === 'ZX' ? { x: 0, y: 8, z: 2 } : { x: 8, y: 0, z: 2 } };
    const quarter = sampleRaymarchArc(arc, 1, 1, motion)[1]!;
    expect(quarter.x).toBeCloseTo(plane === 'ZX' ? -2 : 2);
    expect(quarter.y).toBeCloseTo(2);
    expect(quarter.z).toBeCloseTo(0);
  });

  it('retains the preview convention for an omitted centre Z', () => {
    const arc = { ...circle, plane: 'YZ' as const, center: { x: 0, y: 0 },
      start: { x: 0, y: 2, z: 7 }, end: { x: 4, y: 2, z: 7 } };
    expect(sampleRaymarchArc(arc, 1, 1, motion)[1]!.z).toBeCloseTo(9);
  });

  it('uses the shared polar radius and fails explicitly without the motion SDK', () => {
    const arc = { ...circle, end: { x: -4, y: 0, z: 1 } };
    expect(sampleRaymarchArc(arc, 1, 1, motion)[2]!.y).toBeCloseTo(3);
    expect(() => sampleRaymarchArc(arc, 1, 1, undefined)).toThrow(/machiningGeometry/);
  });
});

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

import { describe, expect, it } from 'vitest';
import { createExternalPluginSdk, type ArcSegment } from '@kmxcnc/plugin-sdk';
import { collectSimulationWork, sampleRaymarchArc } from './webgpu-raymarch-sim.js';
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

it('samples unwrapped model rotation for carving and rapid checks, including partial playback', () => {
  const line = {
    type: 'line' as const, layer: 'path', start: { x: 0, y: 0, z: -5, b: 0 },
    end: { x: 0, y: 1, z: -5, b: 360 },
  };
  const doc: Parameters<typeof collectSimulationWork>[0] = {
    version: 1, units: 'mm', executable: false,
    bounds: { empty: false, min: line.start, max: line.end },
    layers: [{ id: 'path', name: 'path', visible: true,
      segments: [{ ...line, kind: 'rapid' }, { ...line, kind: 'cut' }] }],
  };
  const stock = { minX: -10, maxX: 10, minY: -10, maxY: 10, minZ: -10, maxZ: 0, stockKind: 0 };
  const poseModel = { pluginId: 'test', id: 'table', entryUrl: 'test.mjs' };
  const deps = { motion: createExternalPluginSdk().machiningGeometry };
  const run = (progress: number, sign: number) => collectSimulationWork(doc, stock, 0.1, {
    progress, poseModel, detectCollisions: true,
    evaluatePose: ({ b = 0, y, z }) => {
      const angle = b * Math.PI / 180;
      return { tip: { x: 2, y, z }, axis: { x: sign * Math.sin(angle), y: 0, z: Math.cos(angle) } };
    },
  }, deps);
  const full = run(1, -1);
  expect(full.segs[89]!.axis.x).toBeCloseTo(-1);
  expect(full.segs[269]!.axis.x).toBeCloseTo(1);
  expect(full.checks.filter(c => c.checkKind === 1)[89]!.axis.x).toBeCloseTo(-1);
  const half = run(0.5, 1);
  expect(half.partialRequiresReplay).toBe(true);
  expect(half.segs[89]!.axis.x).toBeCloseTo(1);
  expect(half.segs.at(-1)!.p1).toEqual({ x: 2, y: 0.5, z: -5 });
  expect(() => collectSimulationWork(doc, stock, 0.1, { poseModel }, deps)).toThrow(/Unresolved/);
  expect(() => run(1, NaN)).toThrow(/Invalid simulation pose/);
});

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
    const part = sampleRaymarchArc(circle, 1, 0.3, motion);
    expect(part.slice(0, -1)).toEqual(full.slice(0, 2));
    expect(part.at(-1)).toEqual(motion.evaluateMotion(motion.preparePreviewArc(circle), 0.3));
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
    expect(eng?.capabilities).toContain('tool-pose');
    expect(eng?.qualityResolutions.ultra).toBe(512);
    expect(typeof eng?.simulateGpuVolume).toBe('function');
  });
});

import { describe, expect, it } from 'vitest';
import { generateSurface3dIgm, type Surface3dMeshInput } from './surface-3d';

/** Builds a smooth 3D dome mesh: z(x, y) = 8 * cos(...) over [0..30] × [0..30]. */
function makeDomeMesh(): Surface3dMeshInput {
  const n = 16;
  const positions: number[] = [];
  const indices: number[] = [];
  const faceIds: number[] = [];

  for (let j = 0; j <= n; j++) {
    for (let i = 0; i <= n; i++) {
      const x = (i / n) * 30;
      const y = (j / n) * 30;
      const dx = (x - 15) / 15;
      const dy = (y - 15) / 15;
      const r = Math.min(1, Math.hypot(dx, dy));
      const z = -10 + 8 * Math.cos(r * Math.PI * 0.5);
      positions.push(x, y, z);
    }
  }

  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const a = j * (n + 1) + i;
      const b = a + 1;
      const c = a + (n + 1);
      const d = c + 1;
      indices.push(a, b, d, a, d, c);
      faceIds.push(1, 1);
    }
  }

  return {
    positions: new Float32Array(positions),
    indices: new Uint32Array(indices),
    faceIds: new Uint32Array(faceIds),
  };
}

describe('surface-3d Drop-Cutter & Waterline Roughing', () => {
  it('generates smooth 3D parallel ball-endmill finishing passes following a dome', () => {
    const mesh = makeDomeMesh();
    const res = generateSurface3dIgm(mesh, {
      strategy: 'parallel',
      toolShape: 'ball',
      toolDiameterMm: 6,
      stepOverMm: 2,
      sampleStepMm: 1,
      angleDeg: 0,
      finishAllowanceMm: 0,
      clearanceZ: 5,
    });

    expect(res.passCount).toBeGreaterThan(10);
    const cuts = res.segments.filter((s) => s.kind === 'cut');
    expect(cuts.length).toBeGreaterThan(50);

    // Peak of dome is at z = -2, edges at z = -10; horizontal surface cuts climb up to ~ -2
    const surfaceCuts = cuts.filter(
      (s) => Math.hypot(s.end.x - s.start.x, s.end.y - s.start.y) > 1e-4,
    );
    const maxCutZ = Math.max(...surfaceCuts.map((s) => Math.max(s.start.z, s.end.z)));
    const minCutZ = Math.min(...surfaceCuts.map((s) => Math.min(s.start.z, s.end.z)));
    expect(maxCutZ).toBeCloseTo(-2, 0);
    expect(minCutZ).toBeLessThan(-8);
  });

  it('generates layered Z-Level waterline roughing passes with finish allowance', () => {
    const mesh = makeDomeMesh();
    const res = generateSurface3dIgm(mesh, {
      strategy: 'waterline',
      toolShape: 'flat',
      toolDiameterMm: 6,
      stepOverMm: 3,
      sampleStepMm: 1.5,
      stepDownMm: 2.5,
      finishAllowanceMm: 0.3,
      stockTopZ: 0,
      clearanceZ: 5,
    });

    expect(res.passCount).toBeGreaterThan(5);
    const cuts = res.segments.filter((s) => s.kind === 'cut');
    expect(cuts.length).toBeGreaterThan(20);
    // Roughing stays above the dome floor with allowance
    const distinctZ = new Set(cuts.map((s) => Number(s.end.z.toFixed(2))));
    expect(distinctZ.size).toBeGreaterThanOrEqual(3);
    // Never G0 rapid plunge below stockTopZ on downward moves!
    const downwardRapidsIntoStock = res.segments.filter(
      (s) => s.kind === 'rapid' && s.end.z < s.start.z && s.end.z < -0.05,
    );
    expect(downwardRapidsIntoStock).toHaveLength(0);
  });
});

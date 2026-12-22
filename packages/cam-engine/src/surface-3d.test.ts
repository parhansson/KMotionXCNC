import { describe, expect, it } from 'vitest';
import { createEmptyDocument } from '@kmxcnc/igm';
import { compileCamOperations } from './cam-compiler';
import { buildStepSurface3dCamFeature } from './step-to-cam';
import { buildSpatialGrid, computeDropCutterZ, generateSurface3dIgm, type Surface3dMeshInput } from './surface-3d';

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
  it('finds V-bit apex, uphill rim, sloping edge and clipped edge maxima', () => {
    const drop = (positions: number[], angle = 90) => {
      const { grid } = buildSpatialGrid({ positions: new Float32Array(positions) });
      return computeDropCutterZ(grid, 0, 0, 'vbit', 2, 0, 0, new Int32Array(1), 1, angle);
    };
    expect(drop([-10,-10,-20, 10,-10,20, 0,10,0], 45)).toBeCloseTo(0);
    expect(drop([-10,-10,-20, 10,-10,20, 0,10,0], 60)).toBeCloseTo(4 - 2 * Math.sqrt(3));
    // y=1, z=x/2: contact occurs at x=1/sqrt(3), not at the nearest point.
    expect(drop([-4,1,-2, 4,1,2, 0,5,-10])).toBeCloseTo(-Math.sqrt(3) / 2);
    expect(drop([-4,1,-8, 4,1,8, 0,5,-10])).toBeCloseTo(2 * Math.sqrt(3) - 2);
  });

  it('uses the explicit V-bit angle even on recompilation and blocks waterline', () => {
    const doc = createEmptyDocument(true);
    const mesh = { positions: new Float32Array([0,0,-40, 20,0,0, 0,20,-40]) };
    const { operation } = buildStepSurface3dCamFeature({
      mode: 'surface-finish', opId: 'finish', toolDiameter: 8, toolNumber: 7,
    });
    operation.surface3d!.toolShape = 'vbit';
    const compile = (tipAngleDeg: number) => compileCamOperations(doc, [operation], undefined,
      [{ number: 7, type: 'vbit', diameter: 8, length: 60, tipAngleDeg }], mesh);
    const narrow = compile(60);
    expect(narrow.document.tools?.[0]).toMatchObject({ type: 'vbit', tipAngleDeg: 60 });
    expect(narrow.document.layers[0]?.segments.length).toBeGreaterThan(0);
    expect(compile(90).document.layers[0]?.segments).not.toEqual(narrow.document.layers[0]?.segments);
    operation.surface3d!.strategy = 'waterline';
    expect(compile(60).document).toMatchObject({ executable: false, layers: [] });
    expect(() => generateSurface3dIgm(mesh, {
      strategy: 'waterline', toolShape: 'vbit', toolDiameterMm: 8,
    })).toThrow(/parallel/);
  });

  it('does not silently turn an 8 mm V-bit into an R4 ball cutter', () => {
    const doc = createEmptyDocument(true);
    doc.tools = [{ number: 7, type: 'vbit', diameter: 8, length: 60, tipAngleDeg: 60 }];
    const { operation } = buildStepSurface3dCamFeature({
      mode: 'surface-finish', opId: 'finish', toolDiameter: 8, toolNumber: 7,
    });
    const mesh = makeDomeMesh();
    const result = compileCamOperations(doc, [operation], undefined, undefined, mesh);
    expect(result.warningsByOpId.finish?.[0]).toContain('T7 is vbit');
    expect(result.document).toMatchObject({ executable: false, layers: [] });
    expect(result.usedToolNumbers).toEqual([]);
    const corrected = compileCamOperations({
      ...doc, tools: [{ number: 7, type: 'ball', diameter: 8, length: 60 }],
    }, [operation], undefined, doc.tools, mesh);
    expect(corrected.document.tools?.[0]?.type).toBe('ball');
    expect(corrected.document.layers.length).toBeGreaterThan(0);
  });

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

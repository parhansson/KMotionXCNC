import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import type { BRepImportResult, BRepToolVolumeSpec } from '@kmxcnc/plugin-sdk';
import { createOcctCadKernelService } from './occt-kernel.js';
import { referenceCutZ } from './sweep-reference.js';
import {
  ballRasterEnvelopeZ,
  sampleSolidTopZ,
  verifyBallRasterStep,
} from './ball-raster-verify.js';

const wasmUrl = createRequire(import.meta.url).resolve('replicad-opencascadejs/src/replicad_single.wasm');

const STOCK = {
  type: 'box' as const,
  min: { x: 0, y: 0, z: -15 },
  max: { x: 40, y: 30, z: 0 },
};

const kernel = createOcctCadKernelService({ wasmUrl });

const round3 = (n: number) => +n.toFixed(3);

async function strictStepRoundTrip(
  cuts: readonly BRepToolVolumeSpec[],
  box = STOCK,
): Promise<{ solid: BRepImportResult; stepText: string; dispose: () => void }> {
  const stockId = await kernel.createStockSolid!(box);
  let cutId: string | null = null;
  let imported: BRepImportResult | null = null;
  try {
    cutId = await kernel.booleanSubtract!(stockId, [...cuts], { strict: true });
    const stepBytes = await kernel.exportStep(cutId);
    const stepText = new TextDecoder().decode(stepBytes);
    expect(stepText).toContain('ISO-10303-21;');
    expect(stepText).toContain('END-ISO-10303-21;');
    imported = await kernel.importStep(new Uint8Array(stepBytes).buffer, { linearDeflectionMm: 0.005 });
    for (const axis of ['x', 'y', 'z'] as const) {
      expect(imported.bounds.min[axis]).toBeGreaterThanOrEqual(box.min[axis] - 1e-5);
      expect(imported.bounds.max[axis]).toBeLessThanOrEqual(box.max[axis] + 1e-5);
    }
    const solid = imported;
    return {
      solid,
      stepText,
      dispose: () => {
        kernel.disposeSolid(solid.solidId);
        if (cutId) kernel.disposeSolid(cutId);
        kernel.disposeSolid(stockId);
      },
    };
  } catch (err) {
    if (imported) kernel.disposeSolid(imported.solidId);
    if (cutId) kernel.disposeSolid(cutId);
    kernel.disposeSolid(stockId);
    throw err;
  }
}

describe.skipIf(process.env.KMX_SWEEP_INTEGRATION !== '1')('OCCT sweep integration (strict STEP roundtrip)', () => {
  describe('isolated-sweep', () => {
    it.each(['flat', 'bullnose'] as const)('diagonal ramps in both directions: %s', async toolType => {
      // Exercise the normal kernel without a measurement probe. The two
      // unequal segments lie on the same line in XYZ, not only in XY.
      const poses = [{ x: 8, y: 8, z: -6 }, { x: 11, y: 12, z: -5 }, { x: 17, y: 20, z: -3 }];
      for (const path of [poses, [...poses].reverse()]) {
        const cuts = path.slice(1).map((p1, i) => ({
          p0: path[i]!, p1, toolType, radiusMm: 2, lengthMm: 25,
          cornerRadiusMm: toolType === 'bullnose' ? 1 : undefined,
        }));
        const { solid, dispose } = await strictStepRoundTrip(cuts);
        try {
          for (const t of [-1, 0, 4.9, 5, 5.1, 10, 15, 16]) {
            for (const offset of [-1.25, 0, 1.25, 2.25]) {
              const x = 8 + 0.6 * t - 0.8 * offset;
              const y = 8 + 0.8 * t + 0.6 * offset;
              const expected = Math.min(0, ...cuts.map(c => referenceCutZ(c, x, y)));
              expect(Math.abs(sampleSolidTopZ(solid, x, y) - expected), `${t},${offset}`).toBeLessThan(0.01);
            }
          }
        } finally { dispose(); }
      }
    });
    it.each(['flat', 'ball', 'bullnose', 'vbit', 'drill'] as const)('parallel slots: %s', async toolType => {
      const cuts = [ball(32, 13, -5, 28, -5), ball(28, 17, -6, 32, -6)]
        .map(m => ({ ...m, toolType, cornerRadiusMm: toolType === 'bullnose' ? 1 : undefined }));
      const { solid, dispose } = await strictStepRoundTrip(cuts);
      try {
        for (const y of [13, 14, 15, 16, 17]) {
          const expected = Math.min(...cuts.map(m => referenceCutZ(m, 30, y)));
          expect(Math.abs(sampleSolidTopZ(solid, 30, y) - expected), `y=${y}`).toBeLessThanOrEqual(0.01);
        }
      } finally {
        dispose();
      }
    });
    const ball = (x: number, y: number, z: number, endX: number, endZ: number): BRepToolVolumeSpec => ({
      p0: { x, y, z }, p1: { x: endX, y, z: endZ }, radiusMm: 2.5, lengthMm: 25, toolType: 'ball',
    });
    const b8 = ball(32, 13, -5, 28, -7.165);
    const b19 = ball(24, 17, -8.165, 28, -8.165);
    const b20 = ball(28, 17, -8.165, 32, -6);

    const vbit = (x: number, y: number, z: number, endX: number, endZ: number): BRepToolVolumeSpec => ({
      p0: { x, y, z }, p1: { x: endX, y, z: endZ }, radiusMm: 4, lengthMm: 60, toolType: 'vbit', tipAngleDeg: 90,
    });
    const ramp = vbit(15, 12, -3, 18, -5);
    const adjacent = vbit(19, 12, -6, 25, -8);
    const parallel = vbit(20, 17, -4, 12, -6);
    const steep = vbit(12, 14, -8, 13, -6);
    const link = { ...steep, p0: { x: 16, y: 9, z: -7 }, p1: steep.p0 };

    it.each([
      { name: 'Ball matching depths', cuts: [b8, ball(28, 17, -7.165, 32, -5)] },
      { name: 'Ball 8', cuts: [b8] },
      { name: 'Ball 20', cuts: [b20] },
      { name: 'Ball 19 + 20', cuts: [b19, b20] },
      { name: 'Ball 8 + 20', cuts: [b8, b20] },
      { name: 'Ball 8 + 19 + 20', cuts: [b8, b19, b20] },
      { name: 'V-bit diagonal link into steep climb', cuts: [link, steep, vbit(11, 19, -6, 8, -9)] },
      { name: 'V-bit overlapping ramps', cuts: [ramp, adjacent, parallel] },
      { name: 'V-bit reverse order', cuts: [parallel, adjacent, ramp] },
      { name: 'V-bit separated by distant passes', cuts: [
        ramp, vbit(8, 5, -3, 12, -4), adjacent, vbit(10, 25, -5, 20, -6), parallel,
      ] },
    ])('$name', async ({ cuts }) => {
      const { solid, dispose } = await strictStepRoundTrip(cuts);
      try {
        for (const { p0, p1, radiusMm } of cuts) {
          const x = (p0.x + p1.x) / 2;
          const midY = (p0.y + p1.y) / 2;
          for (const y of [midY, midY - radiusMm / 2, midY + radiusMm / 2]) {
            const expected = Math.min(...cuts.map(m => referenceCutZ(m, x, y)));
            const actual = sampleSolidTopZ(solid, x, y);
            expect(Math.abs(actual - expected), `x=${x} y=${y}`).toBeLessThanOrEqual(0.01);
          }
        }
      } finally {
        dispose();
      }
    });
  });

  it(
    'round-trips a synthetic sinusoidal parallel ball raster (~27 cuts) against analytic envelope',
    async () => {
      const r = 2.5;
      const ys = [9, 13, 17, 21];
      const xs = [8, 12, 16, 20, 24, 28, 32];
      const surfaceZ = (x: number, y: number) => round3(
        -5.5 + 2.5 * Math.sin(((x - 8) / 24) * 2 * Math.PI) + 1.0 * Math.cos(((y - 9) / 12) * Math.PI),
      );
      const cuts: BRepToolVolumeSpec[] = [];
      for (let row = 0; row < ys.length; row++) {
        const y = ys[row]!;
        const rowXs = row % 2 === 0 ? xs : [...xs].reverse();
        if (row > 0) {
          const prevY = ys[row - 1]!;
          const x = rowXs[0]!;
          cuts.push({
            p0: { x, y: prevY, z: surfaceZ(x, prevY) },
            p1: { x, y, z: surfaceZ(x, y) },
            radiusMm: r, lengthMm: 25, toolType: 'ball',
          });
        }
        for (let i = 0; i < rowXs.length - 1; i++) {
          const x0 = rowXs[i]!, x1 = rowXs[i + 1]!;
          cuts.push({
            p0: { x: x0, y, z: surfaceZ(x0, y) },
            p1: { x: x1, y, z: surfaceZ(x1, y) },
            radiusMm: r, lengthMm: 25, toolType: 'ball',
          });
        }
      }
      expect(cuts.length).toBe(27);

      const { solid, stepText, dispose } = await strictStepRoundTrip(cuts);
      try {
        expect(stepText).toContain('SPHERICAL_SURFACE');
        expect(stepText).toContain('CYLINDRICAL_SURFACE');

        const res = verifyBallRasterStep(solid, cuts, STOCK.max.z, STOCK);
        expect(res.outside, res.worst).toBe(0);
        expect(res.missing, res.worst).toBe(0);
        expect(res.checked, res.worst).toBeGreaterThanOrEqual(cuts.length * 4);
        expect(res.maxDeviation, res.worst).toBeLessThanOrEqual(0.01);

        // Verify inter-row scallop crests between every pair of adjacent raster rows.
        for (let row = 0; row < ys.length - 1; row++) {
          const seamY = 0.5 * (ys[row]! + ys[row + 1]!);
          for (const seamX of [10, 16, 22, 28]) {
            const expected = ballRasterEnvelopeZ(cuts, STOCK.max.z, seamX, seamY);
            const measured = sampleSolidTopZ(solid, seamX, seamY);
            expect(expected).toBeLessThan(STOCK.max.z - 0.1);
            expect(Number.isFinite(measured)).toBe(true);
            expect(Math.abs(measured - expected), `seam (${seamX},${seamY})`).toBeLessThanOrEqual(0.01);
          }
        }
      } finally {
        dispose();
      }
    },
    30000,
  );

  it.each([10, 25, 50, 75, 95, 100])(
    'round-trips parallel sloped ball passes at %i%% stepover',
    async (stepoverPct) => {
      const r = 2.5;
      const stepoverMm = (2 * r * stepoverPct) / 100;
      const y0 = round3(15 - stepoverMm / 2);
      const y1 = round3(15 + stepoverMm / 2);
      const row = (y: number, reverse: boolean): BRepToolVolumeSpec[] => {
        const pts = [
          { x: 10, y, z: -5 },
          { x: 20, y, z: -7.5 },
          { x: 30, y, z: -5.5 },
        ];
        if (reverse) pts.reverse();
        return [
          { p0: pts[0]!, p1: pts[1]!, radiusMm: r, lengthMm: 25, toolType: 'ball' },
          { p0: pts[1]!, p1: pts[2]!, radiusMm: r, lengthMm: 25, toolType: 'ball' },
        ];
      };
      const cuts = [...row(y0, false), ...row(y1, true)];

      const { solid, dispose } = await strictStepRoundTrip(cuts);
      try {
        const res = verifyBallRasterStep(solid, cuts, STOCK.max.z, STOCK);
        expect(res.outside, `stepover=${stepoverPct}% ${res.worst}`).toBe(0);
        expect(res.missing, `stepover=${stepoverPct}% ${res.worst}`).toBe(0);
        expect(res.checked, `stepover=${stepoverPct}% ${res.worst}`).toBeGreaterThanOrEqual(cuts.length * 4);
        expect(res.maxDeviation, `stepover=${stepoverPct}% ${res.worst}`).toBeLessThanOrEqual(0.01);

        // Probe the inter-row cusp/seam across both slopes (offset slightly off the zero-width tangent line at 100%).
        const seamOffsets = stepoverPct === 100 ? [-0.15, 0.15] : [0];
        for (const dy of seamOffsets) {
          const probeY = 15 + dy;
          for (const probeX of [14, 20, 26]) {
            const expected = ballRasterEnvelopeZ(cuts, STOCK.max.z, probeX, probeY);
            const measured = sampleSolidTopZ(solid, probeX, probeY);
            expect(expected).toBeLessThan(STOCK.max.z - 0.1);
            expect(Number.isFinite(measured)).toBe(true);
            expect(
              Math.abs(measured - expected),
              `stepover=${stepoverPct}% seam (${probeX},${probeY})`,
            ).toBeLessThanOrEqual(0.01);
          }
        }
      } finally {
        dispose();
      }
    },
    30000,
  );

  it(
    'round-trips a short 90° V-bit ramp sequence (downhill, level, steep/shallow uphill, overlap)',
    async () => {
      const vbit = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): BRepToolVolumeSpec => ({
        p0: { x: x0, y: y0, z: z0 },
        p1: { x: x1, y: y1, z: z1 },
        radiusMm: 3,
        lengthMm: 20,
        toolType: 'vbit',
        tipAngleDeg: 90,
      });
      const cuts: BRepToolVolumeSpec[] = [
        // Row 1 (y = 13): downhill -> level -> steep uphill (slope 1.25 > 1)
        vbit(8, 13, -2, 16, 13, -6),
        vbit(16, 13, -6, 24, 13, -6),
        vbit(24, 13, -6, 28, 13, -1),
        // Row 2 (y = 17, 4 mm stepover = 67%): overlapping downhill -> shallow uphill
        vbit(28, 17, -2, 20, 17, -6.5),
        vbit(20, 17, -6.5, 8, 17, -3.5),
      ];

      const { solid, stepText, dispose } = await strictStepRoundTrip(cuts);
      try {
        expect(stepText).toContain('CONICAL_SURFACE');

        const probes: Array<[string, number, number]> = [];
        for (let i = 0; i < cuts.length; i++) {
          const { p0, p1 } = cuts[i]!;
          const mx = 0.5 * (p0.x + p1.x), my = 0.5 * (p0.y + p1.y);
          probes.push([`cut ${i + 1} start`, p0.x, p0.y]);
          probes.push([`cut ${i + 1} mid`, mx, my]);
          probes.push([`cut ${i + 1} end`, p1.x, p1.y]);
          probes.push([`cut ${i + 1} wall-`, mx, my - 1.5]);
          probes.push([`cut ${i + 1} wall+`, mx, my + 1.5]);
        }
        // Inter-row overlap seam along y = 15
        for (const sx of [12, 18, 24]) {
          probes.push([`seam x=${sx}`, sx, 15]);
        }

        let maxError = 0;
        let worst = '';
        for (const [label, x, y] of probes) {
          const expected = Math.min(STOCK.max.z, ...cuts.map(m => referenceCutZ(m, x, y)));
          const measured = sampleSolidTopZ(solid, x, y);
          expect(Number.isFinite(measured), `${label} (${x},${y})`).toBe(true);
          const err = Math.abs(measured - expected);
          if (err > maxError) {
            maxError = err;
            worst = `${label} (${x},${y}) exp=${expected.toFixed(5)} got=${measured.toFixed(5)} err=${err.toFixed(5)}`;
          }
        }
        expect(maxError, worst).toBeLessThanOrEqual(0.01);
      } finally {
        dispose();
      }
    },
    30000,
  );
});

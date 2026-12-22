import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import type { BRepToolVolumeSpec } from '@kmxcnc/plugin-sdk';
import { checkBoundary } from './step-section.test-helper.js';
import { createOcctCadKernelService, type OcctInstance, type OcctShape } from './occt-kernel.js';
import { sampleSolidTopZ } from './ball-raster-verify.js';
import { referenceCutZ } from './sweep-reference.js';

const wasmUrl = createRequire(import.meta.url).resolve('replicad-opencascadejs/src/replicad_single.wasm');
const order = process.env.KMX_STRESS_ORDER;
const stock = { type: 'box' as const, min: { x: 0, y: 0, z: -16 }, max: { x: 40, y: 32, z: 0 } };

const cases = [
  [2, 1, 3, 0], [1.5, 0.4, 0.5, 0], [3, 2, 5, 1], [4, 1, 2, 1],
] as const;
const jobs = cases.flatMap(([radiusMm, cornerRadiusMm, rise, diagonal]) =>
  ['up', 'down', 'valley', 'asymmetric'].map(path => ({ radiusMm, cornerRadiusMm, rise, diagonal, path })));
if (order === 'reverse') jobs.reverse();

it.skipIf(!order).each(jobs)('bullnose $path R$radiusMm corner $cornerRadiusMm rise $rise', async job => {
  const { radiusMm, cornerRadiusMm, rise, diagonal, path } = job;
  const ux = diagonal ? 0.8 : 1, uy = diagonal ? 0.6 : 0;
  const at = (t: number, side = 0) => ({ x: 10 + t * ux - side * uy, y: 10 + t * uy + side * ux });
  const valley = path === 'valley' || path === 'asymmetric';
  const points = [0, 10, 20].map(t => {
    const fraction = valley ? Math.abs(t - 10) / 10 : t / 20;
    return { ...at(t), z: -8 + rise * fraction * (path === 'asymmetric' && t === 20 ? 0.5 : 1) };
  });
  if (path === 'down') points.reverse();
  const cuts: BRepToolVolumeSpec[] = points.slice(1).map((p1, i) => ({
    p0: points[i]!, p1, toolType: 'bullnose', radiusMm, cornerRadiusMm, lengthMm: 24,
  }));
  const samples = [-radiusMm / 2, 0, 5, 9.9, 10, 10.1, 15, 20, 20 + radiusMm / 2].flatMap(t =>
    [0, radiusMm - cornerRadiusMm / 2, -radiusMm * 0.7, radiusMm + 0.25].map(side => {
      const { x, y } = at(t, side);
      return { x, y, z: Math.min(0, ...cuts.map(c => referenceCutZ(c, x, y))) };
    }));
  const probe = {
    rowSize: 4, buildMs: 0, booleanMs: 0, checkMs: 0, attempts: 0, coreFuses: 0,
    reversedRamps: 0, wasmBytes: 0,
    inspectImport(oc: OcctInstance, shape: OcctShape) {
      for (const p of samples) checkBoundary(oc, shape, p, 'z', 1, 0.01);
    },
  };
  const service = createOcctCadKernelService({ wasmUrl, sweepProbe: probe });
  const ids = [await service.createStockSolid!(stock)];
  try {
    const cut = await service.booleanSubtract!(ids[0]!, cuts, { strict: true });
    ids.push(cut);
    expect(probe.coreFuses).toBe(valley ? 1 : 0);
    expect(probe.attempts).toBe(1);
    const bytes = await service.exportStep(cut);
    const solid = await service.importStep(new Uint8Array(bytes).buffer, { linearDeflectionMm: 0.005 });
    ids.push(solid.solidId);
    const errors = samples.map(p => Math.abs(sampleSolidTopZ(solid, p.x, p.y) - p.z));
    const maxError = Math.max(...errors);
    console.info('stress', JSON.stringify({ order, ...job, ...probe, maxError }));
    expect(maxError, JSON.stringify(samples[errors.indexOf(maxError)])).toBeLessThan(0.01);
  } finally { for (const id of ids.reverse()) service.disposeSolid(id); }
}, 30000);

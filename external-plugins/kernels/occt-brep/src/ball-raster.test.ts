import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import type { BRepImportResult, BRepToolVolumeSpec } from '@kmxcnc/plugin-sdk';
import { createOcctCadKernelService } from './occt-kernel.js';
import { referenceCutZ } from './sweep-reference.js';
import {
  analyticFaceZ,
  ballMoveEnvelopeZ,
  ballRasterEnvelopeZ,
  sampleSolidTopZ,
  verifyBallRasterStep,
  type BallMove,
} from './ball-raster-verify.js';

const wasmUrl = createRequire(import.meta.url).resolve('replicad-opencascadejs/src/replicad_single.wasm');

it('verifies analytic ball envelope, face heights, and both undercut and overcut', () => {
  const brute = (m: BallMove, x: number, y: number) => {
    let best = Infinity;
    for (let i = 0; i <= 10000; i++) {
      const t = i / 10000;
      const rho2 = (x - (m.p0.x + t * (m.p1.x - m.p0.x))) ** 2 + (y - (m.p0.y + t * (m.p1.y - m.p0.y))) ** 2;
      if (rho2 <= m.radiusMm ** 2) best = Math.min(best, m.p0.z + t * (m.p1.z - m.p0.z) + m.radiusMm - Math.sqrt(m.radiusMm ** 2 - rho2));
    }
    return best;
  };
  const ramp: BallMove = { p0: { x: 0, y: 0, z: -5 }, p1: { x: 6, y: 8, z: -1 }, radiusMm: 3 };
  const plunge: BallMove = { p0: { x: 2, y: 2, z: 5 }, p1: { x: 2, y: 2, z: -4 }, radiusMm: 1.5 };
  for (const [m, x, y] of [[ramp, 3, 4], [ramp, 0, 0], [ramp, 6, 8], [ramp, 4, 2], [plunge, 2.5, 2]] as const) {
    expect(ballMoveEnvelopeZ(m, x, y)).toBeCloseTo(brute(m, x, y), 5);
  }
  const parallel: BallMove[] = [10, 15].map((y) => ({ p0: { x: 0, y, z: -3 }, p1: { x: 20, y, z: -3 }, radiusMm: 3 }));
  expect(ballRasterEnvelopeZ(parallel, 5, 10, 12.5)).toBeCloseTo(-3 + 3 - Math.sqrt(9 - 6.25), 10);
  expect(analyticFaceZ({ faceId: 0, surfaceType: 'sphere', center: { x: 0, y: 0, z: 0 }, radius: 3, minZ: -3, maxZ: 0 }, 1.5, 0, -2.5))
    .toBeCloseTo(-Math.sqrt(6.75), 10);
  expect(analyticFaceZ({ faceId: 1, surfaceType: 'cylinder', center: { x: 0, y: 0, z: 0 }, axis: { x: 0.6, y: 0, z: 0.8 }, radius: 3, minZ: -5, maxZ: 5 }, 3, 1.5, -1))
    .toBeCloseTo(4 - Math.sqrt(6.75) / 0.6, 10);

  const cut: BallMove = { p0: { x: 10, y: 15, z: -3 }, p1: { x: 30, y: 15, z: -3 }, radiusMm: 3 };
  const makeSolid = (dz: number): BRepImportResult => ({
    solidId: 's', bounds: { min: { x: 0, y: 0, z: -10 }, max: { x: 40, y: 30, z: 5 } },
    faces: [{ faceId: 0, surfaceType: 'cylinder', center: { x: 10, y: 15, z: dz }, axis: { x: 1, y: 0, z: 0 }, radius: 3, minZ: -3 + dz, maxZ: dz }],
    mesh: {
      positions: new Float32Array([10, 12, -2 + dz, 30, 12, -2 + dz, 30, 18, -2 + dz, 10, 18, -2 + dz]),
      normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
      indices: new Uint32Array([0, 1, 2, 0, 2, 3]), faceIds: new Uint32Array([0, 0]),
    },
  });
  expect(verifyBallRasterStep(makeSolid(0), [cut], 5).maxDeviation).toBeLessThan(1e-9);
  expect(verifyBallRasterStep(makeSolid(+0.05), [cut], 5)).toMatchObject({ maxUndercut: expect.closeTo(0.05, 6), maxOvercut: 0 });
  expect(verifyBallRasterStep(makeSolid(-0.05), [cut], 5)).toMatchObject({ maxOvercut: expect.closeTo(0.05, 6), maxUndercut: 0 });
});

const stockBox = {
  type: 'box' as const,
  min: { x: 0, y: -10, z: -16 },
  max: { x: 40, y: 20, z: 0 },
};
const line = (y: number, x0: number, z0: number, x1: number, z1: number, radiusMm = 3): BRepToolVolumeSpec => ({
  p0: { x: x0, y, z: z0 }, p1: { x: x1, y, z: z1 }, radiusMm, lengthMm: 60, toolType: 'ball',
});
// Opposing sloped passes with a ridge at the overlap.
const reproductions = [2, 3, 4].flatMap(radius => [0.6, 0.9].map(fraction => ({
  label: `R${radius}, ${fraction * 100}% stepover`,
  cuts: [line(0, 8, -4, 28, -8, radius), line(2 * radius * fraction, 28, -8, 8, -4, radius)],
})));

it.each(reproductions)('cuts overlapping ball sweeps cleanly: $label', async ({ cuts }) => {
  const kernel = createOcctCadKernelService({ wasmUrl });
  const stock = await kernel.createStockSolid!(stockBox);
  const handles = [stock];
  try {
    const id = await kernel.booleanSubtract!(stock, cuts, { strict: true });
    handles.push(id);
    const output = await kernel.importStep(new Uint8Array(await kernel.exportStep(id)).buffer, { linearDeflectionMm: 0.005 });
    handles.push(output.solidId);
    expect(output.bounds.max.z).toBeLessThanOrEqual(stockBox.max.z + 1e-5);
    expect(output.bounds.min.z).toBeGreaterThanOrEqual(stockBox.min.z - 1e-5);
    const res = verifyBallRasterStep(output, cuts, stockBox.max.z, stockBox);
    // Confirm every cut and lateral probe stayed inside stock and was actually verified.
    expect(res.outside, res.worst).toBe(0);
    expect(res.checked, res.worst).toBeGreaterThanOrEqual(cuts.length * 4);
    expect(res.missing, res.worst).toBe(0);
    expect(res.maxDeviation, res.worst).toBeLessThanOrEqual(0.01);
    // Probe the actual inter-row overlap seam (also catches non-5/6 stepover variations).
    const ys = [...new Set(cuts.map((c) => c.p0.y))];
    expect(ys).toHaveLength(2);
    const rowRange = (y: number) => {
      const xs = cuts.filter((c) => c.p0.y === y).flatMap((c) => [c.p0.x, c.p1.x]);
      return [Math.min(...xs), Math.max(...xs)] as const;
    };
    const [a0, a1] = rowRange(ys[0]!), [b0, b1] = rowRange(ys[1]!);
    const seamX = 0.5 * (Math.max(a0, b0) + Math.min(a1, b1));
    const seamY = 0.5 * (ys[0]! + ys[1]!);
    const expectedSeamZ = ballRasterEnvelopeZ(cuts, stockBox.max.z, seamX, seamY);
    expect(expectedSeamZ).toBeLessThan(stockBox.max.z - 0.1);
    const measuredSeamZ = sampleSolidTopZ(output, seamX, seamY);
    expect(Number.isFinite(measuredSeamZ)).toBe(true);
    expect(Math.abs(measuredSeamZ - expectedSeamZ)).toBeLessThanOrEqual(0.01);
  } finally {
    for (const handle of handles) kernel.disposeSolid(handle);
  }
}, 30000);

it.each([1, 10])('round-trips an uphill 90° V-bit ramp rising %i mm', async rise => {
  const kernel = createOcctCadKernelService({ wasmUrl });
  const stock = await kernel.createStockSolid!(stockBox);
  const handles = [stock];
  try {
    const cut = { ...line(0, 10, -12, 15, -12 + rise, 4), toolType: 'vbit' as const, tipAngleDeg: 90 };
    const id = await kernel.booleanSubtract!(stock, [cut], { strict: true });
    handles.push(id);
    const solid = await kernel.importStep(new Uint8Array(await kernel.exportStep(id)).buffer, { linearDeflectionMm: 0.005 });
    handles.push(solid.solidId);
    // At the midpoint a steep ramp is cut deeper by the starting cone.
    expect(sampleSolidTopZ(solid, 12.5, 0)).toBeCloseTo(-12 + Math.min(rise / 2, 2.5), 1);
  } finally {
    for (const handle of handles) kernel.disposeSolid(handle);
  }
}, 30000);

it('round-trips five adjacent V-bit ramps along a parabola', async () => {
  const points = Array.from({ length: 6 }, (_, i) => [8 + 3 * i, -3 - i ** 2 / 4] as const);
  const cuts = points.slice(1).map(([x, z], i) => ({
    ...line(5, points[i]![0], points[i]![1], x, z, 4), toolType: 'vbit' as const, tipAngleDeg: 90,
  }));
  const kernel = createOcctCadKernelService({ wasmUrl });
  const stock = await kernel.createStockSolid!(stockBox);
  const handles = [stock];
  try {
    const id = await kernel.booleanSubtract!(stock, cuts, { strict: true });
    handles.push(id);
    const output = await kernel.importStep(new Uint8Array(await kernel.exportStep(id)).buffer, { linearDeflectionMm: 0.005 });
    handles.push(output.solidId);
    for (const { p0, p1 } of cuts) {
      const x = (p0.x + p1.x) / 2;
      for (const y of [p0.y, p0.y - 1, p0.y + 1]) {
        const expected = Math.min(...cuts.map(m => referenceCutZ(m, x, y)));
        expect(Math.abs(sampleSolidTopZ(output, x, y) - expected), `x=${x}, y=${y}`).toBeLessThanOrEqual(0.01);
      }
    }
  } finally {
    for (const handle of handles) kernel.disposeSolid(handle);
  }
}, 10000);

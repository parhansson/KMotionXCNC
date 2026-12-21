import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import { generateSurface3dIgm, optimizeBRepCuts25D, type BRepExportFidelity } from '@kmxcnc/cam-engine';
import type { BRepImportResult, BRepToolVolumeSpec } from '@kmxcnc/plugin-sdk';
import { transformMeshGeometry } from '@kmxcnc/viewer-3d';
import { createOcctCadKernelService } from './occt-kernel.js';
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

const reproStock = {
  type: 'box' as const,
  min: { x: 0, y: -69.55, z: -45 },
  max: { x: 100, y: 55.45, z: 5 },
};
const line = (y: number, x0: number, z0: number, x1: number, z1: number, radiusMm = 3): BRepToolVolumeSpec => ({
  p0: { x: x0, y, z: z0 }, p1: { x: x1, y, z: z1 }, radiusMm, lengthMm: 60, toolType: 'ball',
});
const scaleCuts = (cuts: readonly BRepToolVolumeSpec[], k: number, ax: number, ay: number): BRepToolVolumeSpec[] =>
  cuts.map((c) => ({
    ...c,
    radiusMm: +(c.radiusMm * k).toFixed(4),
    p0: { x: +(ax + (c.p0.x - ax) * k).toFixed(3), y: +(ay + (c.p0.y - ay) * k).toFixed(3), z: +(c.p0.z * k).toFixed(3) },
    p1: { x: +(ax + (c.p1.x - ax) * k).toFixed(3), y: +(ay + (c.p1.y - ay) * k).toFixed(3), z: +(c.p1.z * k).toFixed(3) },
  }));
const shiftRowY = (cuts: readonly BRepToolVolumeSpec[], fromY: number, dy: number): BRepToolVolumeSpec[] =>
  cuts.map((c) => (Math.abs(c.p0.y - fromY) < 1e-6
    ? { ...c, p0: { ...c.p0, y: +(c.p0.y + dy).toFixed(3) }, p1: { ...c.p1, y: +(c.p1.y + dy).toFixed(3) } }
    : c));

const cuts78 = [
  line(-53.713, 37.648, -2.898, 38.246, -3.515),
  line(-48.713, 54.397, -23.948, 36.451, -4.774),
  line(-48.713, 36.451, -4.774, 35.853, -4.099),
];
const move529 = line(-18.713, 40.639, -27.647, 27.479, -13.586);
const cuts426 = [line(-23.713, 22.095, -4.768, 43.63, -27.776), move529];

const reproductions = [
  { label: '78 + 99–100', cuts: cuts78 },
  { label: '157 + 222–223', cuts: [
    line(-43.713, 31.666, -2.674, 32.264, -3.246),
    line(-38.713, 52.603, -28.148, 30.47, -4.516),
    line(-38.713, 30.47, -4.516, 29.871, -3.787),
  ] },
  { label: '426 + 529', cuts: cuts426 },
  { label: '529 + 550', cuts: [move529, line(-13.713, 38.246, -28.141, 38.844, -28.636)] },
  // Scale/radius and stepover variations of representative overlapping reproductions
  { label: '78 + 99–100 (0.5× R1.5, 2.5 mm stepover)', cuts: scaleCuts(cuts78, 0.5, 38, -51) },
  { label: '426 + 529 (4/3× R4, 6.67 mm stepover)', cuts: scaleCuts(cuts426, 4 / 3, 33, -21) },
  { label: '78 + 99–100 (R3, 3.5 mm stepover)', cuts: shiftRowY(cuts78, -48.713, -1.5) },
  { label: '426 + 529 (R3, 5.6 mm stepover)', cuts: shiftRowY(cuts426, -18.713, +0.6) },
];

it.each(reproductions)('cuts overlapping ball sweeps cleanly: $label', async ({ cuts }) => {
  const kernel = createOcctCadKernelService({ wasmUrl });
  const stock = await kernel.createStockSolid!(reproStock);
  const handles = [stock];
  try {
    const id = await kernel.booleanSubtract!(stock, cuts, { strict: true });
    handles.push(id);
    const output = await kernel.importStep(new Uint8Array(await kernel.exportStep(id)).buffer, { linearDeflectionMm: 0.005 });
    handles.push(output.solidId);
    expect(output.bounds.max.z).toBeLessThanOrEqual(reproStock.max.z + 1e-5);
    expect(output.bounds.min.z).toBeGreaterThanOrEqual(reproStock.min.z - 1e-5);
    const res = verifyBallRasterStep(output, cuts, reproStock.max.z, reproStock);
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
    const expectedSeamZ = ballRasterEnvelopeZ(cuts, reproStock.max.z, seamX, seamY);
    expect(expectedSeamZ).toBeLessThan(reproStock.max.z - 0.1);
    const measuredSeamZ = sampleSolidTopZ(output, seamX, seamY);
    expect(Number.isFinite(measuredSeamZ)).toBe(true);
    expect(Math.abs(measuredSeamZ - expectedSeamZ)).toBeLessThanOrEqual(0.01);
  } finally {
    for (const handle of handles) kernel.disposeSolid(handle);
  }
}, 30000);

// Local, untracked fixture pair. Supply the common path without extensions.
// Filter by fidelity or job with e.g. `vitest -t 'exact'` or `vitest -t '734.*standard'`.
const fixture = process.env.KMX_RASTER_FIXTURE;
const fidelities: readonly BRepExportFidelity[] = ['fast', 'standard', 'exact'];
const jobs = [
  { name: '734-cut Ø6 / 5 mm stepover', toolDiameterMm: 6, stepOverMm: 5, expectedCuts: 734, expectedChecked: 2919 },
  { name: '791-cut Ø3 / 4 mm stepover', toolDiameterMm: 3, stepOverMm: 4, expectedCuts: 791, expectedChecked: 3142 },
] as const;
const fixtureCases = jobs.flatMap((job) => fidelities.map((fidelity) => ({ ...job, fidelity })));

it.skipIf(!fixture).each(fixtureCases)(
  'verifies $name [$fidelity] ball raster after STEP round-trip',
  async ({ toolDiameterMm, stepOverMm, expectedCuts, expectedChecked, fidelity }) => {
    const kernel = createOcctCadKernelService({ wasmUrl });
    const doc = JSON.parse(readFileSync(`${fixture}.igm.json`, 'utf8')).document;
    const model = await kernel.importStep(new Uint8Array(readFileSync(`${fixture}.step`)).buffer, { linearDeflectionMm: 0.1 });
    const handles = [model.solidId];
    try {
      const mesh = transformMeshGeometry(model.mesh, doc.solids[0].transform);
      const { segments } = generateSurface3dIgm(mesh, {
        toolDiameterMm, toolShape: 'ball', stepOverMm, sampleStepMm: 0.6, stockTopZ: doc.stock.max.z, strategy: 'parallel',
      });
      const point = ({ x, y, z }: { x: number; y: number; z: number }) => ({ x: +x.toFixed(3), y: +y.toFixed(3), z: +z.toFixed(3) });
      const cuts = segments.filter((s) => s.kind === 'cut').map((s) => ({
        p0: point(s.start), p1: point(s.end), toolType: 'ball' as const, radiusMm: toolDiameterMm / 2, lengthMm: 60,
      }));
      expect(cuts).toHaveLength(expectedCuts);
      const optimized = optimizeBRepCuts25D(cuts, { stockMaxZ: doc.stock.max.z, fidelity });
      const stock = await kernel.createStockSolid!(doc.stock);
      handles.push(stock);
      const id = await kernel.booleanSubtract!(stock, optimized.cuts, { strict: fidelity === 'exact' });
      handles.push(id);
      const output = await kernel.importStep(new Uint8Array(await kernel.exportStep(id)).buffer, { linearDeflectionMm: 0.005 });
      handles.push(output.solidId);
      expect(output.bounds.max.z).toBeLessThanOrEqual(doc.stock.max.z + 1e-5);
      expect(output.bounds.min.z).toBeGreaterThanOrEqual(doc.stock.min.z - 1e-5);
      const res = verifyBallRasterStep(output, cuts, doc.stock.max.z, doc.stock);
      const info = `checked=${res.checked} missing=${res.missing} undercut=${res.maxUndercut.toFixed(5)} overcut=${res.maxOvercut.toFixed(5)} maxDev=${res.maxDeviation.toFixed(5)} worst=${res.worst}`;
      console.info(`Raster ${expectedCuts} (${fidelity}): outside=${res.outside} ${info}`);
      expect(res.checked, info).toBe(expectedChecked);
      expect(res.missing, info).toBe(0);
      expect(res.maxDeviation, info).toBeLessThanOrEqual(0.01);
    } finally {
      for (const handle of handles) kernel.disposeSolid(handle);
    }
  },
  180000,
);

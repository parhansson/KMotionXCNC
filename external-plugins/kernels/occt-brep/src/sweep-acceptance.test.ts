import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { generateSurface3dIgm, optimizeBRepCuts25D } from '@kmxcnc/cam-engine';
import { createEmptyDocument } from '@kmxcnc/igm';
import { extractBRepToolVolumesFromIgm, evaluateToolProfileZ } from '@kmxcnc/viewer-3d';
import { createOcctCadKernelService } from './occt-kernel.js';
import { sampleSolidTopZ } from './ball-raster-verify.js';
import { referenceCutZ } from './sweep-reference.js';

const wasmUrl = createRequire(import.meta.url).resolve('replicad-opencascadejs/src/replicad_single.wasm');
const kernel = createOcctCadKernelService({ wasmUrl });
// A tilted rectangular face with room for both cutter caps inside the stock.
const mesh = {
  positions: new Float32Array([10, 10, -6, 22, 10, -3, 22, 15, -4, 10, 15, -7]),
  indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
};
const box = { type: 'box' as const, min: { x: 0, y: 0, z: -12 }, max: { x: 32, y: 25, z: 0 } };
const jobs = [
  { toolShape: 'ball', diameter: 3 },
  { toolShape: 'ball', diameter: 6 },
  { toolShape: 'ball', diameter: 8 },
  { toolShape: 'vbit', diameter: 8 },
] as const;

const point = (x: number, y = 12, z = -4) => ({ x, y, z });
const paths = [
  { name: 'level', points: [6, 11, 16, 21, 26].map(x => point(x)) },
  { name: 'ramp', points: [6, 11, 16, 21, 26].map((x, i) => point(x, 12, -2 - i)) },
  { name: 'valley', points: [6, 11, 16, 21, 26].map((x, i) => point(x, 12, -4 + Math.abs(i - 2))) },
  { name: 'corner', points: [point(6), point(11), point(16), point(16, 16), point(16, 20)] },
  // Two independent passes. Never sweep the uncut gap between their endpoints.
  { name: 'overlap', points: [point(6), point(11), point(16), point(21, 14.5), point(16, 14.5), point(11, 14.5)] },
];

describe.skipIf(process.env.KMX_SWEEP_INTEGRATION !== '1')('Synthetic CAM → STEP', () => {
  const profiles = ['flat', 'ball', 'bullnose'] as const;
  it.each(paths.flatMap(path => profiles.map(type => ({ ...path, type }))))(
    'positive sweep: $name $type, sequential vs pairs vs full row', async ({ name, points, type }) => {
    const doc = createEmptyDocument(true);
    const tool = { type, number: 1, diameter: 4, length: 20, cornerRadius: 1 };
    doc.stock = box;
    doc.tools = [tool];
    doc.layers.push({ id: 'ops', name: 'Ops', visible: true,
      segments: (name === 'overlap' ? [0, 1, 3, 4] : [0, 1, 2, 3]).map(i => ({
        type: 'line', kind: 'cut', layer: 'ops', toolNumber: 1, start: points[i]!, end: points[i + 1]!,
      })) });
    const { cuts } = extractBRepToolVolumesFromIgm(doc, { strict: true });
    expect(cuts).toHaveLength(4);
    for (const rowSize of [1, 2, 4]) {
      const experimentSewnCore = process.env.KMX_SEWN_CORE === '1';
      const sweepProbe = { rowSize, buildMs: 0, booleanMs: 0, checkMs: 0, attempts: 0, coreFuses: 0, reversedRamps: 0, wasmBytes: 0, experimentSewnCore };
      const service = createOcctCadKernelService({ wasmUrl, sweepProbe });
      const ids = [await service.createStockSolid!(box)];
      try {
        const id = await service.booleanSubtract!(ids[0]!, cuts, { strict: true });
        ids.push(id);
        const bytes = await service.exportStep(id);
        const solid = await service.importStep(new Uint8Array(bytes).buffer, { linearDeflectionMm: 0.002 });
        ids.push(solid.solidId);
        const rows = Math.max(4 / rowSize, name === 'level' || name === 'ramp' ? 1 : 2);
        const fused = type === 'bullnose' && (!experimentSewnCore || rows > 1) && (name === 'ramp' || name === 'valley');
        expect(sweepProbe.coreFuses).toBe((fused ? 3 * rows : 0) + 3 * sweepProbe.reversedRamps);
        if (name === 'valley' && type === 'ball') {
          // A ball row can include changes of slope in one continuous envelope.
          expect(sweepProbe.attempts).toBe(4 / rowSize);
        } else expect(sweepProbe.attempts).toBe(rows + 2 * sweepProbe.reversedRamps);
        let maxError = 0;
        for (const x of [4.5, 6, 10.9, 11, 11.1, 14.5, 15.9, 16, 16.1, 17.5, 18.5, 21, 26, 27.5]) {
          for (const y of [10.5, 12, 12.75, 13.25, 13.75, 14.5, 15.9, 16.1, 20, 21.5]) {
            const r = Math.hypot(Math.max(6 - x, 0, x - 26), y - 12);
            const expected = name === 'level' ? (r > 2 ? 0 : -4 + evaluateToolProfileZ(tool, r))
              : Math.min(0, ...cuts.map(c => referenceCutZ(c, x, y)));
            const error = Math.abs(sampleSolidTopZ(solid, x, y) - expected);
            expect(error, `${name} ${type} row=${rowSize} ${x},${y}`).toBeLessThan(0.01);
            maxError = Math.max(maxError, error);
          }
        }
        console.info('positive sweep', name, type, JSON.stringify({ ...sweepProbe, maxError }));
      } finally {
        for (const id of ids.reverse()) service.disposeSolid(id);
      }
    }
  }, 60000);

  // A level turnaround at the high end of a ramp can produce an invalid
  // OCCT solid. Exact must reject that result rather than export it.
  it('rejects invalid topology at a level Ø3 turnaround', async () => {
    const level = { ...mesh, positions: new Float32Array([10, 10, -6, 22, 10, -3, 22, 15, -3, 10, 15, -6]) };
    const { segments } = generateSurface3dIgm(level, {
      toolShape: 'ball', toolDiameterMm: 3, strategy: 'parallel', stepOverMm: 5, sampleStepMm: 3, stockTopZ: 0,
    });
    const cuts = segments.filter(s => s.kind === 'cut').map(s => ({
      p0: s.start, p1: s.end, toolType: 'ball' as const, radiusMm: 1.5, lengthMm: 20,
    }));
    const stock = await kernel.createStockSolid!(box);
    try {
      await expect(kernel.booleanSubtract!(stock, cuts, { strict: true }))
        .rejects.toThrow(/STEP cut 4\/6: .*Invalid solid after cut/);
    } finally {
      kernel.disposeSolid(stock);
    }
  });

  for (const { toolShape, diameter } of jobs) {
    const name = toolShape === 'vbit' ? 'V-bit' : 'Ball';
    it.each(['fast', 'standard', 'exact'] as const)(`${name} Ø${diameter} %s`, async fidelity => {
      const { segments } = generateSurface3dIgm(mesh, {
        toolShape, toolDiameterMm: diameter, strategy: 'parallel', tipAngleDeg: 90,
        stepOverMm: 5, sampleStepMm: 3, stockTopZ: 0,
      });
      const cuts = segments.filter(s => s.kind === 'cut').map(s => ({
        p0: s.start, p1: s.end, toolType: toolShape, radiusMm: diameter / 2, lengthMm: 20,
        tipAngleDeg: toolShape === 'vbit' ? 90 : undefined,
      }));
      expect(cuts.length).toBeGreaterThanOrEqual(3);
      expect(cuts.some(c => c.p0.z !== c.p1.z)).toBe(true);
      const optimized = optimizeBRepCuts25D(cuts, { stockMaxZ: 0, fidelity });
      const stock = await kernel.createStockSolid!(box);
      const handles = [stock];
      try {
        const id = await kernel.booleanSubtract!(stock, optimized.cuts, { strict: fidelity === 'exact' });
        handles.push(id);
        const solid = await kernel.importStep(new Uint8Array(await kernel.exportStep(id)).buffer,
          { linearDeflectionMm: 0.005 });
        handles.push(solid.solidId);
        for (const axis of ['x', 'y', 'z'] as const) {
          expect(solid.bounds.min[axis]).toBeGreaterThanOrEqual(box.min[axis] - 1e-5);
          expect(solid.bounds.max[axis]).toBeLessThanOrEqual(box.max[axis] + 1e-5);
        }
        for (const { p0, p1 } of cuts) {
          for (const t of [0, 0.5, 1]) {
            const x = p0.x + t * (p1.x - p0.x);
            const y = p0.y + t * (p1.y - p0.y);
            const expected = Math.min(0, ...cuts.map(c => referenceCutZ(c, x, y)));
            expect(Math.abs(sampleSolidTopZ(solid, x, y) - expected), `${x},${y}`).toBeLessThanOrEqual(0.01);
          }
        }
      } finally {
        for (const id of handles) kernel.disposeSolid(id);
      }
    });
  }
});

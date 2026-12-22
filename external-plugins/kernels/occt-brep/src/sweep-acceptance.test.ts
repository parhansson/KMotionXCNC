import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { evaluateCamGeometry, evaluateCamPreview, evaluateIgmProgram, generateCamCode, generateSurface3dIgm, optimizeBRepCuts25D } from '@kmxcnc/cam-engine';
import { createEmptyDocument, parseIgmProject } from '@kmxcnc/igm';
import { MillPostProcessor, parseGcodeToIgm } from '@kmxcnc/dialect-rs274';
import demo from '../../../../doc/samples/undercut-demo.igm.json?raw';
import { checkBoundary } from './step-section.test-helper.js';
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
  it.each([1, 1.25])('measures %s turns of a descending flat helix after STEP reimport', async turns => {
    const sign = turns === 1 ? 1 : -1;
    const axis = (value: number) => ({ value: { type: 'number' as const, value } });
    const sourceRef = { source: 'heidenhain', key: 'CP', line: 42 };
    const { document: doc } = evaluateIgmProgram({
      version: 1, units: 'mm', subroutines: [],
      tools: [{ number: 1, type: 'flat', diameter: 2, length: 20 }],
      stock: { type: 'box', min: point(-10, -10, -10), max: point(10, 10, 0) },
      main: [
        { type: 'tool_change', tool: 1 },
        { type: 'rapid', axes: { x: axis(3), y: axis(0), z: axis(-1) } },
        { type: 'pole', x: axis(0), y: axis(0) },
        { type: 'polar_arc', angle: { ...axis(sign * 720), incremental: true },
          z: axis(-5), clockwise: sign < 0, sourceRef },
      ],
    });
    const arcs = doc.layers.flatMap(l => l.segments.filter(s => s.type === 'arc'));
    expect(arcs.map(s => s.end.z)).toEqual([-3, -5]);
    expect(arcs.map(s => s.sourceRef)).toEqual([sourceRef, sourceRef]);
    const { stock, cuts } = extractBRepToolVolumesFromIgm(doc, { strict: true, progress: turns / 2 });
    const ids = [await kernel.createStockSolid!(stock)];
    let inspected = false;
    const reader = createOcctCadKernelService({ wasmUrl, sweepProbe: {
      rowSize: 1, buildMs: 0, booleanMs: 0, checkMs: 0, attempts: 0, coreFuses: 0, reversedRamps: 0, wasmBytes: 0,
      inspectImport(oc, shape) {
        // At radius 3 the last contact is 2 asin(1/6) beyond the radial ray.
        for (const t of [turns > 1 ? 1.125 : 0.125, 0.5, 0.75, turns]) {
          const a = sign * 2 * Math.PI * t;
          const z = -1 - 2 * Math.min(turns, t + Math.asin(1 / 6) / Math.PI);
          checkBoundary(oc, shape, point(3 * Math.cos(a), 3 * Math.sin(a), z), 'z', 1);
        }
        for (const x of [-4, -2]) checkBoundary(oc, shape, point(x, 0, -0.5), 'x', -3);
        inspected = true;
      },
    } });
    try {
      const id = await kernel.booleanSubtract!(ids[0]!, cuts, { strict: true, unifySameDomain: true });
      ids.push(id);
      const result = await reader.importStep(new Uint8Array(await kernel.exportStep(id)).buffer);
      reader.disposeSolid(result.solidId);
      expect(inspected).toBe(true);
    } finally {
      for (const id of ids.reverse()) kernel.disposeSolid(id);
    }
  }, 90000);

  it.each(['tslot', 'dovetail'] as const)('measures circular %s roofs, walls and partial caps on reimport', async type => {
    const doc = createEmptyDocument(true);
    doc.stock = { type: 'box', min: point(-20, -20, -12), max: point(20, 20, 0) };
    doc.tools = [{ number: 1, type, diameter: 8, headHeight: 3, neckDiameter: 4, length: 25 }];
    const start = point(10, 0, -8);
    for (const clockwise of [false, true]) {
      doc.layers = [{ id: 'ring', name: 'ring', visible: true, segments: [{
        type: 'arc', kind: 'cut', layer: 'ring', toolNumber: 1, start, end: start,
        center: { x: 0, y: 0 }, plane: 'XY', clockwise,
      }] }];
      for (const progress of [0.5, 1]) {
        const { stock, cuts } = extractBRepToolVolumesFromIgm(doc, { strict: true, progress });
        const job = optimizeBRepCuts25D(cuts, { fidelity: 'exact', stockMaxZ: 0 });
        expect(job.cuts).toHaveLength(1);
        const sign = clockwise ? -1 : 1;
        let inspected = false;
        const reader = createOcctCadKernelService({ wasmUrl, sweepProbe: {
          rowSize: 1, buildMs: 0, booleanMs: 0, checkMs: 0, attempts: 0, coreFuses: 0, reversedRamps: 0, wasmBytes: 0,
          inspectImport(oc, shape) {
            const wall = type === 'tslot' ? 4 : 3;
            for (const side of [-1, 1]) {
              const y = sign * (10 + side * 3);
              checkBoundary(oc, shape, point(0, y, -8), 'z', -7);
              checkBoundary(oc, shape, point(0, y, type === 'tslot' ? -5 : -6.5), 'z', -7);
              checkBoundary(oc, shape, point(0, y, 0), 'z', 1);
              checkBoundary(oc, shape, point(0, sign * (10 + side * wall), -6.5), 'y', sign * 10);
              if (progress === 0.5) {
                checkBoundary(oc, shape, point(side * 10, -sign * wall, -6.5), 'y', 0);
              }
            }
            if (progress === 1) checkBoundary(oc, shape, point(0, -sign * 10, -8), 'z', -7);
            inspected = true;
          },
        } });
        const ids = [await kernel.createStockSolid!(stock)];
        try {
          const id = await kernel.booleanSubtract!(ids[0]!, job.cuts, { strict: true, unifySameDomain: true });
          ids.push(id);
          const result = await reader.importStep(new Uint8Array(await kernel.exportStep(id)).buffer);
          reader.disposeSolid(result.solidId);
          expect(inspected).toBe(true);
        } finally {
          for (const id of ids.reverse()) kernel.disposeSolid(id);
        }
      }
    }
  }, 30000);

  it.each(['mid-cut', 'mid-helix', 'final'])('undercut demo → mill NC → Exact STEP: %s', async stage => {
    const { document, cam } = parseIgmProject(demo);
    const operations = cam!.operations!;
    const jobDefaults = { clearanceZ: 5, cutZ: -1, passCount: 1, feedRate: 600, plungeFeedRate: 120,
      spindleSpeed: 0, ...cam?.jobDefaults };
    const { optimizedIgm, positionedIgm } = evaluateCamGeometry({
      workingIgm: document, operations, jobDefaults, toolTable: document.tools, optimize: cam?.optimize,
    });
    const generatedCode = generateCamCode({ optimizedIgm, postProcessor: new MillPostProcessor(), jobDefaults });
    const { previewIgm } = evaluateCamPreview({ generatedCode, optimizedIgm, positionedIgm, operations,
      cutZ: jobDefaults.cutZ, toolTable: document.tools, parseOutputToIgm: parseGcodeToIgm });
    const moves = previewIgm.layers.filter(l => l.visible).flatMap(l => l.segments.filter(s => s.kind === 'cut'));
    const blind = moves.findIndex(m => m.toolNumber === 2 && m.start.y === 70 && m.start.x === 0 && m.end.x === 42);
    expect(blind).toBeGreaterThan(0);
    const final = stage === 'final';
    const helix = moves.findIndex(m => m.type === 'arc' && m.center.y === 160 && m.end.z === -2 && m.start.z > -2);
    expect(helix).toBeGreaterThan(blind);
    const progress = final ? 1 : ((stage === 'mid-helix' ? helix : blind) + 0.5) / moves.length;
    const { stock, cuts } = extractBRepToolVolumesFromIgm(previewIgm, { progress, strict: true });
    const optimized = optimizeBRepCuts25D(cuts, { stockMaxZ: 0, fidelity: 'exact' });
    const ids = [await kernel.createStockSolid!(stock)];
    let inspected = false;
    // Keep probes out of the production Boolean path. Measure the reloaded
    // solid, not the visual triangulation or the cutter implementation.
    const reader = createOcctCadKernelService({ wasmUrl, sweepProbe: {
      rowSize: 1, buildMs: 0, booleanMs: 0, checkMs: 0, attempts: 0, coreFuses: 0, reversedRamps: 0, wasmBytes: 0,
      inspectImport(oc, shape) {
        inspected = true;
        const height = (y: number, z: number, air = 1, x = 30) =>
          checkBoundary(oc, shape, { x, y, z }, 'z', air);
        if (stage === 'mid-helix') {
          // 3/4 of the first turn. R3 covers the pole throughout the R2.5 path.
          height(160, -1.375);
          height(157.5, -1.375);
          height(160, 0, 1, 35);
          return;
        }
        for (const sign of [-1, 1]) {
          for (const y of [10, 30, 50, 70]) {
            checkBoundary(oc, shape, { x: 15, y: y + sign * 3, z: -2 }, 'y', y);
          }
          // Head Ø12, neck Ø4, height 3: at r=4 the taper rises 1.5 mm.
          for (const y of [10, 30, 70]) {
            const side = y + sign * 4;
            height(side, 0, 1, 15);
            height(side, y === 30 ? -6.5 : -5, -7, 15);
            height(side, -8, -7, 15);
          }
          height(50 + sign * 4, 0); // T4 remains disabled.
          if (final) {
            for (const r of [2, 3.5, 4.5]) {
              height(90 + sign * r, -1 - Math.sqrt(25 - r * r));
              height(110 + sign * r, -4 - Math.sqrt(4 - Math.max(0, r - 3) ** 2));
            }
          }
        }
        // At Y74, the leading edge is a chord of the R6 head, not its tip.
        checkBoundary(oc, shape, { x: (final ? 42 : 21) + Math.sqrt(36 - 16), y: 74, z: -7 }, 'x', 15);
        height(50, -8);
        height(90, final ? -6 : 0);
        height(110, final ? -6 : 0);
        height(130, 0);
        height(160, final ? -6 : 0);
        if (final) {
          for (const sign of [-1, 1]) {
            checkBoundary(oc, shape, point(30 + sign * 5.5, 160, -3), 'x', 30);
            height(160, -5, -7, 12 + sign * 4);
            height(160, -6.5, -7, 48 + sign * 4);
          }
        }
      },
    } });
    try {
      const id = await kernel.booleanSubtract!(ids[0]!, optimized.cuts, { strict: true, unifySameDomain: true });
      ids.push(id);
      const bytes = await kernel.exportStep(id);
      const result = await reader.importStep(new Uint8Array(bytes).buffer);
      reader.disposeSolid(result.solidId);
      expect(inspected).toBe(true);
    } finally {
      for (const id of ids.reverse()) kernel.disposeSolid(id);
    }
  }, 90000);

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
      const sweepProbe = { rowSize, buildMs: 0, booleanMs: 0, checkMs: 0, attempts: 0, coreFuses: 0, reversedRamps: 0, wasmBytes: 0 };
      const service = createOcctCadKernelService({ wasmUrl, sweepProbe });
      const ids = [await service.createStockSolid!(box)];
      try {
        const id = await service.booleanSubtract!(ids[0]!, cuts, { strict: true });
        ids.push(id);
        const bytes = await service.exportStep(id);
        const solid = await service.importStep(new Uint8Array(bytes).buffer, { linearDeflectionMm: 0.002 });
        ids.push(solid.solidId);
        const valley = type === 'bullnose' && name === 'valley' && rowSize === 4;
        const rows = Math.max(4 / rowSize, name === 'level' || name === 'ramp' || valley ? 1 : 2);
        const fused = type === 'bullnose' && rows > 1 && (name === 'ramp' || name === 'valley');
        expect(sweepProbe.coreFuses).toBe((valley ? 1 : fused ? 3 * rows : 0) + 3 * sweepProbe.reversedRamps);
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

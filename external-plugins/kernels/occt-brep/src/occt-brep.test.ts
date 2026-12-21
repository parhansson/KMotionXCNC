import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createEmptyDocument } from '@kmxcnc/igm';
import { createOcctCadKernelService } from './occt-kernel.js';

const require = createRequire(import.meta.url);
const wasmPath = path.join(
  path.dirname(require.resolve('replicad-opencascadejs/package.json')),
  'src/replicad_single.wasm',
);

describe('occt-brep CadKernelService', () => {
  it('distinguishes an already cleared ball pass from material left inside the sweep', async () => {
    const kernel = createOcctCadKernelService({ wasmUrl: wasmPath });
    const stock = await kernel.createStockSolid!({
      type: 'box', min: { x: 0, y: -69.55, z: -45 }, max: { x: 100, y: 55.45, z: 5 },
    });
    const ramp = {
      p0: { x: 22.095, y: -23.713, z: -4.768 }, p1: { x: 43.63, y: -23.713, z: -27.776 },
      radiusMm: 3, lengthMm: 60, toolType: 'ball' as const,
    };
    const handles = [stock];
    try {
      const id = await kernel.booleanSubtract!(stock, [ramp, ramp], { strict: true });
      handles.push(id);
      // Separate calls have no shared raster history. OCCT used to accept this
      // second pass without actually clearing the ball centre line.
      await expect(kernel.booleanSubtract!(id, [{
        ...ramp, p0: { x: 40.639, y: -18.713, z: -27.647 }, p1: { x: 27.479, y: -18.713, z: -13.586 },
      }], { strict: true })).rejects.toThrow(/Material remains inside ball sweep/);
    } finally {
      for (const handle of handles) kernel.disposeSolid(handle);
    }
  }, 30000);

  it.each(['flat', 'bullnose'] as const)('cuts a straight %s run as one continuous sweep', async toolType => {
    const kernel = createOcctCadKernelService({ wasmUrl: wasmPath });
    const stock = await kernel.createStockSolid!({
      type: 'box', min: { x: 0, y: 0, z: -10 }, max: { x: 50, y: 30, z: 0 },
    });
    const point = (x: number) => ({ x, y: 10, z: -4 });
    const cuts = [10, 15, 20, 25].map(x => ({
      p0: point(x), p1: point(x + 5), toolType, radiusMm: 3, lengthMm: 20, cornerRadiusMm: 1,
    }));
    const progress: number[] = [];
    const handles = [stock];
    try {
      const id = await kernel.booleanSubtract!(stock, cuts, {
        strict: true, unifySameDomain: false, onProgress: f => progress.push(f),
      });
      handles.push(id);
      expect(progress).toEqual([1]);
      const imported = await kernel.importStep(new Uint8Array(await kernel.exportStep(id)).buffer);
      handles.push(imported.solidId);
      const ends = imported.faces.filter(f => f.surfaceType === 'cylinder' && f.radius === 3);
      expect([...new Set(ends.map(f => f.center?.x))].sort()).toEqual([10, 30]);
    } finally {
      for (const id of handles) kernel.disposeSolid(id);
    }
  }, 30000);

  it('retains both ends of a ball raster when the crest needs overlapping sweeps', async () => {
    const kernel = createOcctCadKernelService({ wasmUrl: wasmPath });
    const stock = await kernel.createStockSolid!({
      type: 'box', min: { x: 0, y: -69.55, z: -45 }, max: { x: 100, y: 55.45, z: 5 },
    });
    // A plunge, six short rising G1s and one descending G1. Subtracting the
    // final move separately can silently leave the stock unchanged.
    const path = [
      [27.479, 5.5], [27.479, -5.36], [28.077, -4.064], [28.675, -3.21],
      [29.273, -2.565], [29.871, -2.133], [30.47, -1.869], [31.068, -1.794], [31.666, -2.049],
    ].map(([x, z]) => ({ x: x!, y: -63.713, z: z! }));
    const cuts = path.slice(1).map((p1, i) => ({
      p0: path[i]!, p1, toolType: 'ball' as const, radiusMm: 1.5, lengthMm: 60,
    }));
    const handles = [stock];
    try {
      const id = await kernel.booleanSubtract!(stock, cuts, { strict: true });
      handles.push(id);
      const bytes = await kernel.exportStep(id);
      const solid = await kernel.importStep(new Uint8Array(bytes).buffer);
      handles.push(solid.solidId);
      const ends = solid.faces.filter(f => f.surfaceType === 'sphere');
      // The sweep extends far above the stock, the subtraction must not.
      expect(solid.bounds.max.z).toBeCloseTo(5, 6);
      expect(solid.bounds.min.z).toBeCloseTo(-45, 6);
      for (const p of [path[1]!, path[8]!]) {
        expect(ends.some(f => f.center && f.radius &&
          Math.abs(f.center.x - p.x) < 1e-6 && Math.abs(f.center.z - f.radius - p.z) < 1e-6)).toBe(true);
      }
    } finally {
      for (const id of handles) kernel.disposeSolid(id);
    }
  }, 30000);

  it('cuts short descending R1.5 ball passes without artificial steps', async () => {
    const kernel = createOcctCadKernelService({ wasmUrl: wasmPath });
    const stock = await kernel.createStockSolid!({
      type: 'box', min: { x: 20, y: -70, z: -6 }, max: { x: 40, y: -55, z: 0 },
    });
    const point = (i: number) => ({
      x: 31.068 + i * 0.598, y: -63.713, z: -1.794 - i * 0.255,
    });
    // Synthetic lead-in, then the reported eighth move.
    const cuts = Array.from({ length: 8 }, (_, i) => ({
      p0: point(i - 7), p1: point(i - 6), radiusMm: 1.5, lengthMm: 20, toolType: 'ball' as const,
    }));
    const warnings: string[] = [];
    try {
      const id = await kernel.booleanSubtract!(stock, cuts, {
        onProgress: (_, message) => { if (message) warnings.push(message); },
      });
      try {
        const bytes = await kernel.exportStep(id);
        const imported = await kernel.importStep(new Uint8Array(bytes).buffer);
        try {
          const tips = imported.faces.filter(f => f.surfaceType === 'sphere' && f.center && f.radius);
          expect(Math.min(...tips.map(f => f.center!.z - f.radius!))).toBeCloseTo(-2.049, 6);
          const slope = 0.255 / Math.hypot(0.598, 0.255);
          expect(imported.faces.some(f => f.surfaceType === 'cylinder' && f.axis &&
            Math.abs(Math.abs(f.axis.z) - slope) < 1e-6 && Math.abs((f.radius ?? 0) - 1.5) < 1e-6))
            .toBe(true);
          expect(warnings.join(' ')).not.toContain('stepped');
        } finally {
          kernel.disposeSolid(imported.solidId);
        }
      } finally {
        kernel.disposeSolid(id);
      }
    } finally {
      kernel.disposeSolid(stock);
    }
  }, 30000);

  it('reports an empty result after bounded retries and leaves the original stock usable', async () => {
    const kernel = createOcctCadKernelService({ wasmUrl: wasmPath });
    const stock = await kernel.createStockSolid!({
      type: 'box', min: { x: -1, y: -1, z: -1 }, max: { x: 1, y: 1, z: 0 },
    });
    const plunge = {
      p0: { x: 0, y: 0, z: 1 }, p1: { x: 0, y: 0, z: -2 },
      radiusMm: 3, lengthMm: 4, toolType: 'flat' as const,
    };
    try {
      await expect(kernel.booleanSubtract!(stock, [plunge])).rejects.toThrow(
        /STEP cut 1\/1: Boolean subtraction failed after 3 attempts: No stock faces remain.*flat.*part 1\/1/,
      );
      await expect(kernel.booleanSubtract!(stock, [plunge], { strict: true }))
        .rejects.toThrow(/after 2 attempts/);
      const id = await kernel.booleanSubtract!(stock, [{ ...plunge, radiusMm: 0.25 }]);
      try {
        expect(new TextDecoder().decode(await kernel.exportStep(id))).toContain('CYLINDRICAL_SURFACE');
      } finally {
        kernel.disposeSolid(id);
      }
    } finally {
      kernel.disposeSolid(stock);
    }
  });

  it('limits complex fillets in Fast, rounds them in Standard and rejects a strict fallback', async () => {
    const kernel = createOcctCadKernelService({ wasmUrl: wasmPath });
    const stock = await kernel.createStockSolid!({
      type: 'box', min: { x: 0, y: 0, z: -10 }, max: { x: 50, y: 30, z: 0 },
    });
    const outer = Array.from({ length: 16 }, (_, i) => ({
      x: 25 + 10 * Math.cos(i * Math.PI / 8), y: 15 + 10 * Math.sin(i * Math.PI / 8),
    }));
    const cut = (maxFilletEdges: number) => ({
      p0: { x: 15, y: 15, z: -3 }, p1: { x: 35, y: 15, z: -3 },
      radiusMm: 3, lengthMm: 20, toolType: 'bullnose' as const, cornerRadiusMm: 1,
      region2d: { zBottom: -3, height: 20, outer, cornerRadiusMm: 1, maxFilletEdges },
    });
    try {
      for (const limit of [12, 250]) {
        const warnings: string[] = [];
        const id = await kernel.booleanSubtract!(stock, [cut(limit)], {
          onProgress: (_, message) => { if (message) warnings.push(message); },
        });
        const text = new TextDecoder().decode(await kernel.exportStep(id));
        kernel.disposeSolid(id);
        expect(warnings.length).toBe(limit === 12 ? 1 : 0);
        expect(text.includes('CYLINDRICAL_SURFACE')).toBe(limit === 250);
      }
      await expect(kernel.booleanSubtract!(stock, [cut(12)], { strict: true })).rejects.toThrow(/12 edges/);
    } finally {
      kernel.disposeSolid(stock);
    }
  }, 30000);

  it.each(['flat', 'bullnose', 'ball'] as const)('sweeps a %s around a quarter circle', async (toolType) => {
    const kernel = createOcctCadKernelService({ wasmUrl: wasmPath });
    const stock = await kernel.createStockSolid!({
      type: 'box', min: { x: 0, y: 0, z: -10 }, max: { x: 50, y: 30, z: 0 },
    });
    const id = await kernel.booleanSubtract!(stock, [{
      p0: { x: 25, y: 10, z: -4 }, p1: { x: 15, y: 20, z: -4 },
      arc: { center: { x: 15, y: 10, z: -4 }, clockwise: false },
      radiusMm: 3, lengthMm: 20, toolType, cornerRadiusMm: 1,
    }], { strict: true });
    const text = new TextDecoder().decode(await kernel.exportStep(id));
    kernel.disposeSolid(id);
    kernel.disposeSolid(stock);
    expect(text.includes('TOROIDAL_SURFACE')).toBe(toolType !== 'flat');
  }, 30000);

  it.each(['plunge', 'clockwise', 'full circle'] as const)('preserves R1 bullnose on a %s', async mode => {
    const kernel = createOcctCadKernelService({ wasmUrl: wasmPath });
    const stock = await kernel.createStockSolid!({
      type: 'box', min: { x: 0, y: 0, z: -10 }, max: { x: 40, y: 40, z: 0 },
    });
    const center = { x: 20, y: 20, z: -4 };
    const end = { ...center, x: 30 };
    const handles = [stock];
    try {
      const id = await kernel.booleanSubtract!(stock, [{
        p0: mode === 'plunge' ? { ...end, z: 1 } : mode === 'clockwise' ? { ...center, y: 30 } : end,
        p1: end, radiusMm: 3, lengthMm: 20, toolType: 'bullnose', cornerRadiusMm: 1,
        ...(mode === 'plunge' ? {} : { arc: { center, clockwise: true } }),
      }], { strict: true });
      handles.push(id);
      const bytes = await kernel.exportStep(id);
      const text = new TextDecoder().decode(bytes);
      const radii = Array.from(text.matchAll(/TOROIDAL_SURFACE\([^,]*,[^,]*,([^,]+),([^)]+)\)/g),
        m => [Number(m[1]), Number(m[2])]);
      const expected = mode === 'plunge' ? [2] : mode === 'clockwise' ? [2, 8, 12] : [8, 12];
      for (const major of expected) expect(radii).toContainEqual([major, 1]);
      const imported = await kernel.importStep(new Uint8Array(bytes).buffer);
      handles.push(imported.solidId);
      expect(imported.faces.some(f => f.surfaceType === 'plane' &&
        Math.abs(f.minZ + 4) < 1e-6 && Math.abs(f.maxZ + 4) < 1e-6)).toBe(true);
    } finally {
      for (const handle of handles) kernel.disposeSolid(handle);
    }
  }, 30000);

  it.each(['flat', 'bullnose', 'ball'] as const)('preserves the %s profile on a diagonal G1', async toolType => {
    const kernel = createOcctCadKernelService({ wasmUrl: wasmPath });
    const stock = await kernel.createStockSolid!({
      type: 'box', min: { x: 0, y: 0, z: -10 }, max: { x: 40, y: 40, z: 0 },
    });
    const handles = [stock];
    try {
      const id = await kernel.booleanSubtract!(stock, [{
        p0: { x: 25, y: 30, z: -5 }, p1: { x: 10, y: 10, z: -5 },
        radiusMm: 3, lengthMm: 20, toolType, cornerRadiusMm: 2,
      }], { strict: true });
      handles.push(id);
      const bytes = await kernel.exportStep(id);
      const solid = await kernel.importStep(new Uint8Array(bytes).buffer);
      handles.push(solid.solidId);
      const shoulders = solid.faces.filter(f => f.surfaceType === 'cylinder' && f.axis &&
        Math.abs(Math.abs(f.axis.x) - 0.6) < 1e-6 && Math.abs(Math.abs(f.axis.y) - 0.8) < 1e-6);
      expect(shoulders).toHaveLength(toolType === 'flat' ? 0 : toolType === 'ball' ? 1 : 2);
      for (const face of shoulders) expect(face.radius).toBeCloseTo(toolType === 'ball' ? 3 : 2, 6);
      expect(solid.faces.some(f => f.surfaceType === 'plane' &&
        Math.abs(f.minZ + 5) < 1e-6 && Math.abs(f.maxZ + 5) < 1e-6)).toBe(toolType !== 'ball');
    } finally {
      for (const handle of handles) kernel.disposeSolid(handle);
    }
  }, 30000);

  it.each([true, false])('retains bullnose scallop height with unifySameDomain=%s', async unifySameDomain => {
    const kernel = createOcctCadKernelService({ wasmUrl: wasmPath });
    const stock = await kernel.createStockSolid!({
      type: 'box', min: { x: 0, y: 0, z: -10 }, max: { x: 50, y: 30, z: 0 },
    });
    const cuts = [10, 15].map(y => ({
      p0: { x: 10, y, z: -3 }, p1: { x: 35, y, z: -3 },
      radiusMm: 3, lengthMm: 20, toolType: 'bullnose' as const, cornerRadiusMm: 1,
    }));
    const id = await kernel.booleanSubtract!(stock, cuts, { strict: true, unifySameDomain });
    const bytes = await kernel.exportStep(id);
    const solid = await kernel.importStep(new Uint8Array(bytes).buffer);
    try {
      // Half the stepover minus the flat radius is 0.5 mm on the R1 corner.
      const ridgeZ = -2 - Math.sqrt(1 - 0.5 ** 2);
      const p = solid.mesh.positions;
      expect(p.some((v, i) => i % 3 === 0 && v >= 9.999 && v <= 35.001 &&
        Math.abs(p[i + 1]! - 12.5) < 0.001 && Math.abs(p[i + 2]! - ridgeZ) < 0.001)).toBe(true);
    } finally {
      for (const handle of [solid.solidId, id, stock]) kernel.disposeSolid(handle);
    }
  }, 30000);

  it('round-trips bullnose plunge and G1 with toroidal ends and cylindrical shoulders', async () => {
    const kernel = createOcctCadKernelService({ wasmUrl: wasmPath });
    const stock = await kernel.createStockSolid!({
      type: 'box', min: { x: 0, y: 0, z: -10 }, max: { x: 50, y: 30, z: 0 },
    });
    const slot = {
      p0: { x: 10, y: 10, z: -3 }, p1: { x: 35, y: 10, z: -3 },
      radiusMm: 3, lengthMm: 20, toolType: 'bullnose' as const, cornerRadiusMm: 1,
    };
    const plunge = { ...slot, p0: { ...slot.p0, z: 2 }, p1: slot.p0 };
    try {
      const id = await kernel.booleanSubtract!(stock, [plunge, slot], { strict: true });
      const bytes = await kernel.exportStep(id);
      kernel.disposeSolid(id);
      const text = new TextDecoder().decode(bytes);
      expect(text.match(/TOROIDAL_SURFACE/g)?.length).toBeGreaterThanOrEqual(2);
      expect(text.match(/CYLINDRICAL_SURFACE/g)?.length).toBeGreaterThanOrEqual(4);
      const imported = await kernel.importStep(new Uint8Array(bytes).buffer);
      expect(imported.faces.length).toBeGreaterThan(10);
      for (const y of [8, 12]) {
        expect(imported.faces.some(f => f.surfaceType === 'cylinder' && f.axis && f.center &&
          Math.abs(f.axis.x) > 0.999999 && Math.abs(f.center.y - y) < 1e-6 &&
          Math.abs(f.center.z + 2) < 1e-6 && Math.abs((f.radius ?? 0) - 1) < 1e-6)).toBe(true);
      }
      expect(text.match(/TOROIDAL_SURFACE\([^,]*,[^,]*,\s*2\.0*,\s*1\.0*\)/g)?.length)
        .toBeGreaterThanOrEqual(2);
      kernel.disposeSolid(imported.solidId);
      const ramp = { ...slot, p1: { ...slot.p1, z: -4 } };
      const sloped = await kernel.booleanSubtract!(stock, [ramp], { strict: true });
      const rampBytes = await kernel.exportStep(sloped);
      kernel.disposeSolid(sloped);
      const rampSolid = await kernel.importStep(new Uint8Array(rampBytes).buffer);
      expect(rampSolid.faces.length).toBeGreaterThan(10);
      kernel.disposeSolid(rampSolid.solidId);
      await expect(kernel.booleanSubtract!(stock, [plunge, { ...slot, cornerRadiusMm: 3 }], { strict: true }))
        .rejects.toThrow(/corner radius/);
      const warnings: string[] = [];
      const approximate = await kernel.booleanSubtract!(stock, [ramp], {
        onProgress: (_, message) => { if (message) warnings.push(message); },
      });
      expect(warnings).toHaveLength(1);
      kernel.disposeSolid(approximate);
    } finally {
      kernel.disposeSolid(stock);
    }
  }, 120000);

  it('extrudes an IGM contour with hole to B-Rep, exports STEP, and re-imports with faceIds and contours', async () => {
    const kernel = createOcctCadKernelService({ wasmUrl: wasmPath });

    const doc = createEmptyDocument(false);
    const layer = { id: 'l1', name: 'Contour', visible: true, segments: [] as typeof doc.layers[number]['segments'] };
    doc.layers.push(layer);
    // Outer 40x30 mm rectangle
    layer.segments.push(
      { id: 'o1', type: 'line', kind: 'geometry', layer: 'l1', start: { x: 0, y: 0, z: 0 }, end: { x: 40, y: 0, z: 0 } },
      { id: 'o2', type: 'line', kind: 'geometry', layer: 'l1', start: { x: 40, y: 0, z: 0 }, end: { x: 40, y: 30, z: 0 } },
      { id: 'o3', type: 'line', kind: 'geometry', layer: 'l1', start: { x: 40, y: 30, z: 0 }, end: { x: 0, y: 30, z: 0 } },
      { id: 'o4', type: 'line', kind: 'geometry', layer: 'l1', start: { x: 0, y: 30, z: 0 }, end: { x: 0, y: 0, z: 0 } },
      // Inner 10x10 mm square hole
      { id: 'h1', type: 'line', kind: 'geometry', layer: 'l1', start: { x: 15, y: 10, z: 0 }, end: { x: 25, y: 10, z: 0 } },
      { id: 'h2', type: 'line', kind: 'geometry', layer: 'l1', start: { x: 25, y: 10, z: 0 }, end: { x: 25, y: 20, z: 0 } },
      { id: 'h3', type: 'line', kind: 'geometry', layer: 'l1', start: { x: 25, y: 20, z: 0 }, end: { x: 15, y: 20, z: 0 } },
      { id: 'h4', type: 'line', kind: 'geometry', layer: 'l1', start: { x: 15, y: 20, z: 0 }, end: { x: 15, y: 10, z: 0 } },
    );

    const extrudedId = await kernel.extrudeIgmToSolid(doc, { thicknessMm: 12 });
    const stepBytes = await kernel.exportStep(extrudedId);
    kernel.disposeSolid(extrudedId);

    const stepText = new TextDecoder().decode(stepBytes);
    expect(stepText).toContain('ISO-10303-21');
    expect(stepText).toContain('END-ISO-10303-21');

    const stepBuf = new Uint8Array(stepBytes.byteLength);
    stepBuf.set(stepBytes);
    const imported = await kernel.importStep(stepBuf.buffer, { linearDeflectionMm: 0.2 });
    try {
      // 6 outer faces + 4 inner hole wall faces = 10 planar faces
      expect(imported.faces.length).toBeGreaterThanOrEqual(10);
      expect(imported.faces.every((f) => f.surfaceType === 'plane')).toBe(true);

      const triCount = (imported.mesh.indices?.length ?? imported.mesh.positions.length / 3) / 3;
      expect(triCount).toBeGreaterThan(10);
      expect(imported.mesh.faceIds?.length).toBe(triCount);

      expect(imported.bounds.min.x).toBeCloseTo(0, 1);
      expect(imported.bounds.max.x).toBeCloseTo(40, 1);
      expect(imported.bounds.min.y).toBeCloseTo(0, 1);
      expect(imported.bounds.max.y).toBeCloseTo(30, 1);
      expect(imported.bounds.min.z).toBeCloseTo(-12, 1);
      expect(imported.bounds.max.z).toBeCloseTo(0, 1);

      // Extract exact contours from the top face (minZ ≈ 0, maxZ ≈ 0)
      const topFace = imported.faces.find(
        (f) => f.surfaceType === 'plane' && Math.abs(f.minZ) < 0.1 && Math.abs(f.maxZ) < 0.1,
      );
      expect(topFace).toBeDefined();
      expect(Math.abs(topFace!.normal?.z ?? 0)).toBeGreaterThan(0.99);
      const contours = await kernel.extractFaceContours(imported.solidId, topFace!.faceId);
      // 4 outer edges + 4 hole edges = 8 exact line segments
      expect(contours.length).toBe(8);
    } finally {
      kernel.disposeSolid(imported.solidId);
    }
  }, 30000);

  it('extrudes multiple disjoint outer contours and exports valid STEP', async () => {
    const kernel = createOcctCadKernelService({ wasmUrl: wasmPath });
    const doc = createEmptyDocument(false);
    doc.layers.push({
      id: 'l1',
      name: 'TwoParts',
      visible: true,
      segments: [
        // Part A: 10x10 at (0,0)
        { id: 'a1', type: 'line', kind: 'geometry', layer: 'l1', start: { x: 0, y: 0, z: 0 }, end: { x: 10, y: 0, z: 0 } },
        { id: 'a2', type: 'line', kind: 'geometry', layer: 'l1', start: { x: 10, y: 0, z: 0 }, end: { x: 10, y: 10, z: 0 } },
        { id: 'a3', type: 'line', kind: 'geometry', layer: 'l1', start: { x: 10, y: 10, z: 0 }, end: { x: 0, y: 10, z: 0 } },
        { id: 'a4', type: 'line', kind: 'geometry', layer: 'l1', start: { x: 0, y: 10, z: 0 }, end: { x: 0, y: 0, z: 0 } },
        // Part B: 10x10 at (30,0)
        { id: 'b1', type: 'line', kind: 'geometry', layer: 'l1', start: { x: 30, y: 0, z: 0 }, end: { x: 40, y: 0, z: 0 } },
        { id: 'b2', type: 'line', kind: 'geometry', layer: 'l1', start: { x: 40, y: 0, z: 0 }, end: { x: 40, y: 10, z: 0 } },
        { id: 'b3', type: 'line', kind: 'geometry', layer: 'l1', start: { x: 40, y: 10, z: 0 }, end: { x: 30, y: 10, z: 0 } },
        { id: 'b4', type: 'line', kind: 'geometry', layer: 'l1', start: { x: 30, y: 10, z: 0 }, end: { x: 30, y: 0, z: 0 } },
      ],
    });

    const solidId = await kernel.extrudeIgmToSolid(doc, { thicknessMm: 5 });
    try {
      const stepBytes = await kernel.exportStep(solidId);
      const buf = new Uint8Array(stepBytes.byteLength);
      buf.set(stepBytes);
      const reimported = await kernel.importStep(buf.buffer);
      try {
        expect(reimported.faces.length).toBeGreaterThanOrEqual(12);
        expect(reimported.bounds.max.x).toBeCloseTo(40, 1);
      } finally {
        kernel.disposeSolid(reimported.solidId);
      }
    } finally {
      kernel.disposeSolid(solidId);
    }
  }, 30000);

  it('preserves exact analytical CYLINDRICAL_SURFACE faces when extruding 2D arcs and circular holes to STEP', async () => {
    const kernel = createOcctCadKernelService({ wasmUrl: wasmPath });
    const doc = createEmptyDocument(false);
    doc.layers.push({
      id: 'l1',
      name: 'FilletedPlate',
      visible: true,
      segments: [
        // Outer 40x30 plate with R5 fillet at top-right corner (40, 30) -> center (35, 25)
        { id: 'o1', type: 'line', kind: 'geometry', layer: 'l1', start: { x: 0, y: 0, z: 0 }, end: { x: 40, y: 0, z: 0 } },
        { id: 'o2', type: 'line', kind: 'geometry', layer: 'l1', start: { x: 40, y: 0, z: 0 }, end: { x: 40, y: 25, z: 0 } },
        {
          id: 'o3',
          type: 'arc',
          kind: 'geometry',
          layer: 'l1',
          start: { x: 40, y: 25, z: 0 },
          end: { x: 35, y: 30, z: 0 },
          center: { x: 35, y: 25, z: 0 },
          clockwise: false,
          plane: 'XY',
        },
        { id: 'o4', type: 'line', kind: 'geometry', layer: 'l1', start: { x: 35, y: 30, z: 0 }, end: { x: 0, y: 30, z: 0 } },
        { id: 'o5', type: 'line', kind: 'geometry', layer: 'l1', start: { x: 0, y: 30, z: 0 }, end: { x: 0, y: 0, z: 0 } },
        // Full circular hole: R4 at (15, 15)
        {
          id: 'h1',
          type: 'arc',
          kind: 'geometry',
          layer: 'l1',
          start: { x: 19, y: 15, z: 0 },
          end: { x: 19, y: 15, z: 0 },
          center: { x: 15, y: 15, z: 0 },
          clockwise: false,
          plane: 'XY',
        },
      ],
    });

    const solidId = await kernel.extrudeIgmToSolid(doc, { thicknessMm: 10 });
    try {
      const stepBytes = await kernel.exportStep(solidId);
      const stepText = new TextDecoder().decode(stepBytes);
      expect(stepText).toContain('CYLINDRICAL_SURFACE');

      const buf = new Uint8Array(stepBytes.byteLength);
      buf.set(stepBytes);
      const reimported = await kernel.importStep(buf.buffer, { linearDeflectionMm: 0.2 });
      try {
        const cylFaces = reimported.faces.filter((f) => f.surfaceType === 'cylinder');
        // At least 1 fillet cylinder + 2 half-circle hole cylinders
        expect(cylFaces.length).toBeGreaterThanOrEqual(2);
      } finally {
        kernel.disposeSolid(reimported.solidId);
      }
    } finally {
      kernel.disposeSolid(solidId);
    }
  }, 30000);

  it('subtracts exact swept linear slots, drilled holes, and circular arcs from stock and exports valid analytical STEP', async () => {
    const kernel = createOcctCadKernelService({ wasmUrl: wasmPath });
    const stockId = await kernel.createStockSolid!({
      type: 'box',
      min: { x: 0, y: 0, z: -12 },
      max: { x: 60, y: 40, z: 0 },
    });

    const progressUpdates: number[] = [];
    let cutSolidId: string | null = null;
    try {
      cutSolidId = await kernel.booleanSubtract!(
        stockId,
        [
          // Horizontal linear slot (exact stadium prism)
          {
            p0: { x: 10, y: 12, z: -5 },
            p1: { x: 30, y: 12, z: -5 },
            radiusMm: 3,
            lengthMm: 20,
            toolType: 'flat',
          },
          // Overlapping crossing slot (verifies overlapping tool volumes never corrupt B-Rep bounds)
          {
            p0: { x: 20, y: 6, z: -5 },
            p1: { x: 20, y: 20, z: -5 },
            radiusMm: 3,
            lengthMm: 25,
            toolType: 'flat',
          },
          // Vertical drilled hole (exact cylinder)
          {
            p0: { x: 48, y: 12, z: 2 },
            p1: { x: 48, y: 12, z: -14 },
            radiusMm: 2.5,
            lengthMm: 20,
            toolType: 'drill',
          },
          // Planar XY circular arc slot (exact annular prism)
          {
            p0: { x: 30, y: 20, z: -4 },
            p1: { x: 20, y: 30, z: -4 },
            radiusMm: 2,
            lengthMm: 20,
            toolType: 'flat',
            arc: { center: { x: 20, y: 20, z: -4 }, clockwise: false },
          },
          // Pre-merged 2.5D region with an island hole (single extruded prism)
          {
            p0: { x: 5, y: 26, z: -3 },
            p1: { x: 5, y: 26, z: -3 },
            radiusMm: 1,
            lengthMm: 10,
            toolType: 'flat',
            region2d: {
              zBottom: -3,
              height: 10,
              outer: [
                { x: 4, y: 25 },
                { x: 14, y: 25 },
                { x: 14, y: 36 },
                { x: 4, y: 36 },
              ],
              holes: [
                [
                  { x: 7, y: 28 },
                  { x: 7, y: 33 },
                  { x: 11, y: 33 },
                  { x: 11, y: 28 },
                ],
              ],
            },
          },
        ],
        {
          onProgress: (f) => progressUpdates.push(f),
          unifySameDomain: true,
        },
      );

      expect(progressUpdates.length).toBeGreaterThan(0);
      expect(progressUpdates[progressUpdates.length - 1]).toBe(1);

      const stepBytes = await kernel.exportStep(cutSolidId);
      const stepText = new TextDecoder().decode(stepBytes);
      expect(stepText).toContain('ISO-10303-21;');
      expect(stepText).toContain('CYLINDRICAL_SURFACE');

      const buf = new Uint8Array(stepBytes.byteLength);
      buf.set(stepBytes);
      const reimported = await kernel.importStep(buf.buffer);
      try {
        const planes = reimported.faces.filter((f) => f.surfaceType === 'plane');
        const cylinders = reimported.faces.filter((f) => f.surfaceType === 'cylinder');
        // Stock walls + slot walls/floors + hole + arc caps/walls
        expect(planes.length).toBeGreaterThanOrEqual(8);
        expect(cylinders.length).toBeGreaterThanOrEqual(5);
        // Drilled hole radius 2.5 mm should be preserved analytically
        expect(cylinders.some((c) => Math.abs((c.radius ?? 0) - 2.5) < 0.05)).toBe(true);
        // Result MUST remain strictly within stock bounds (never leave tool solids above Z=0!)
        expect(reimported.bounds.max.z).toBeLessThanOrEqual(0.05);
        expect(reimported.bounds.min.z).toBeGreaterThanOrEqual(-12.05);
      } finally {
        kernel.disposeSolid(reimported.solidId);
      }
    } finally {
      if (cutSolidId && cutSolidId !== stockId) kernel.disposeSolid(cutSolidId);
      kernel.disposeSolid(stockId);
    }
  }, 30000);

  it('fits exact analytical CYLINDRICAL_SURFACE arcs and bullnose bottom fillets on region2d cuts', async () => {
    const kernel = createOcctCadKernelService({ wasmUrl: wasmPath });
    const stockId = await kernel.createStockSolid!({
      type: 'box',
      min: { x: 0, y: 0, z: -12 },
      max: { x: 50, y: 40, z: 0 },
    });

    // Exact 4-vertex Cavalier bulge stadium (2 straight walls + 2 exact R=4.5 mm semicircles)
    const r = 4.5;
    const outer: Array<{ x: number; y: number; bulge?: number }> = [
      { x: 18, y: 20 - r },
      { x: 32, y: 20 - r, bulge: 1 },
      { x: 32, y: 20 + r },
      { x: 18, y: 20 + r, bulge: 1 },
    ];

    let cutSolidId: string | null = null;
    try {
      cutSolidId = await kernel.booleanSubtract!(stockId, [
        {
          p0: { x: 18, y: 20, z: -6 },
          p1: { x: 32, y: 20, z: -6 },
          radiusMm: r,
          lengthMm: 16,
          toolType: 'bullnose',
          cornerRadiusMm: 2,
          region2d: {
            zBottom: -6,
            height: 16,
            outer,
            cornerRadiusMm: 2,
          },
        },
      ]);

      const stepBytes = await kernel.exportStep(cutSolidId);
      const stepText = new TextDecoder().decode(stepBytes);
      expect(stepText).toContain('CYLINDRICAL_SURFACE');
      expect(stepText).toContain('TOROIDAL_SURFACE');

      const buf = new Uint8Array(stepBytes.byteLength);
      buf.set(stepBytes);
      const reimported = await kernel.importStep(buf.buffer);
      try {
        const cylinders = reimported.faces.filter((f) => f.surfaceType === 'cylinder');
        const toruses = reimported.faces.filter((f) => f.surfaceType === 'torus');
        // Rounded stadium ends should be fitted as exact R=4.5 mm analytical cylinders
        expect(cylinders.some((c) => Math.abs((c.radius ?? 0) - 4.5) < 0.08)).toBe(true);
        // Bullnose bottom corner fillet should produce exact analytical torus faces!
        expect(toruses.length).toBeGreaterThanOrEqual(2);
      } finally {
        kernel.disposeSolid(reimported.solidId);
      }
    } finally {
      if (cutSolidId && cutSolidId !== stockId) kernel.disposeSolid(cutSolidId);
      kernel.disposeSolid(stockId);
    }
  }, 30000);
});

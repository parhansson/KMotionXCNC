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

    // Build a stadium polygon (like Clipper2 outputs for a linear slot with R=4.5 mm rounded ends)
    const outer: Array<{ x: number; y: number }> = [];
    const r = 4.5;
    const steps = 12;
    // Right semicircle around (32, 20)
    for (let i = 0; i <= steps; i++) {
      const a = -Math.PI / 2 + (Math.PI * i) / steps;
      outer.push({ x: 32 + Math.cos(a) * r, y: 20 + Math.sin(a) * r });
    }
    // Left semicircle around (18, 20)
    for (let i = 0; i <= steps; i++) {
      const a = Math.PI / 2 + (Math.PI * i) / steps;
      outer.push({ x: 18 + Math.cos(a) * r, y: 20 + Math.sin(a) * r });
    }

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

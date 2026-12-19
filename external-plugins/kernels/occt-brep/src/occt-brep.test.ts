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
});

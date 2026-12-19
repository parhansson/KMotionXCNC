import { describe, expect, it, vi } from 'vitest';
import { createEmptyDocument } from '@kmxcnc/igm';
import { createExternalPluginSdk, PluginRegistry, type CadKernelService } from '@kmxcnc/plugin-sdk';
import createStepPlugin from './index.js';

describe('format-step plugin (decoupled from occt-brep)', () => {
  it('imports and exports STEP exclusively via the registered cad-kernel service', async () => {
    const registry = new PluginRegistry();
    const mockKernel: CadKernelService = {
      id: 'mock-kernel',
      name: 'Mock Kernel',
      importStep: vi.fn(async () => ({
        solidId: 'solid-1',
        mesh: {
          positions: new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0]),
          normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
          indices: new Uint32Array([0, 1, 2]),
          faceIds: new Uint32Array([0]),
        },
        faces: [
          {
            faceId: 0,
            surfaceType: 'plane' as const,
            normal: { x: 0, y: 0, z: 1 },
            minZ: 0,
            maxZ: 0,
          },
        ],
        bounds: { min: { x: 0, y: 0, z: -5 }, max: { x: 10, y: 10, z: 0 } },
      })),
      exportStep: vi.fn(async () => new TextEncoder().encode('ISO-10303-21;\nEND-ISO-10303-21;\n')),
      extrudeIgmToSolid: vi.fn(async () => 'solid-2'),
      extractFaceContours: vi.fn(async () => [
        {
          id: 'seg-1',
          type: 'line' as const,
          kind: 'geometry' as const,
          layer: 'step-contours',
          start: { x: 0, y: 0, z: 0 },
          end: { x: 10, y: 0, z: 0 },
        },
      ]),
      booleanSubtract: vi.fn(async () => 'cut-1'),
      disposeSolid: vi.fn(),
    };

    registry.registerService('cad-kernel', mockKernel);
    const sdk = createExternalPluginSdk({ registry });
    const plugin = createStepPlugin(sdk);

    // Test import
    const importer = plugin.importers![0]!;
    const importRes = await importer.import(new TextEncoder().encode('ISO-10303-21;').buffer);
    expect(mockKernel.importStep).toHaveBeenCalledTimes(1);
    expect(importRes.document.solids).toHaveLength(1);
    expect(importRes.document.layers[0]?.segments).toHaveLength(1);

    // Test export
    const exporter = plugin.exporters![0]!;
    const exported = await exporter.export(createEmptyDocument(false), { thicknessMm: 15 });
    expect(mockKernel.extrudeIgmToSolid).toHaveBeenCalledWith(expect.anything(), { thicknessMm: 15 });
    expect(mockKernel.exportStep).toHaveBeenCalledWith('solid-2');
    expect(mockKernel.disposeSolid).toHaveBeenCalledWith('solid-2');
    expect(exported).toContain('ISO-10303-21');
  });
});

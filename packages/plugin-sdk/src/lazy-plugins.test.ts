import { describe, expect, it, vi } from 'vitest';
import { createEmptyDocument } from '@kmxcnc/igm';
import {
  PluginRegistry,
  createExternalPluginSdk,
  loadExternalEsmPlugin,
} from './index.js';

describe('Lazy plugin platform (manifests, importers, exporters, generators, external ESM)', () => {
  it('registers lazy manifests synchronously and loads module once on demand (deduplicating concurrent calls)', async () => {
    const registry = new PluginRegistry();
    const loader = vi.fn(async () => ({
      id: 'ext-cad',
      name: 'External CAD Pack',
      version: '1.0.0',
      importers: [
        {
          id: 'step',
          name: 'STEP',
          extensions: ['.stp', '.step'],
          inputKind: 'binary' as const,
          import: () => ({ document: createEmptyDocument(false) }),
        },
      ],
      exporters: [
        {
          id: 'step-out',
          name: 'STEP (.step)',
          extension: '.step',
          mimeType: 'application/step',
          export: () => 'ISO-10303-21;',
        },
      ],
      generators: [
        {
          id: 'bracket-gen',
          name: 'L-Bracket',
          params: [],
          generate: () => ({ svg: '<svg/>', igm: createEmptyDocument(false) }),
        },
      ],
    }));

    registry.registerLazyPlugin(
      {
        id: 'ext-cad',
        name: 'External CAD Pack',
        version: '1.0.0',
        importers: [{ id: 'step', name: 'STEP', extensions: ['.stp', '.step'], inputKind: 'binary' }],
        exporters: [
          { id: 'step-out', name: 'STEP (.step)', extension: '.step', mimeType: 'application/step' },
        ],
        generators: [{ id: 'bracket-gen', name: 'L-Bracket' }],
      },
      loader,
    );

    // Synchronously discoverable before module is ever loaded
    expect(registry.isPluginLoaded('ext-cad')).toBe(false);
    expect(loader).toHaveBeenCalledTimes(0);
    expect(registry.detectImporterManifest('fixture.STEP')?.id).toBe('step');
    expect(registry.getExporterManifests().map((e) => e.id)).toContain('step-out');
    expect(registry.getGeneratorManifests().map((g) => g.id)).toContain('bracket-gen');

    // Concurrent loads invoke loader exactly once
    const [imp, exp, gen] = await Promise.all([
      registry.loadImporter('step'),
      registry.loadExporter('step-out'),
      registry.loadGenerator('bracket-gen'),
    ]);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(registry.isPluginLoaded('ext-cad')).toBe(true);
    expect(imp?.id).toBe('step');
    expect(await exp?.export(createEmptyDocument(false))).toBe('ISO-10303-21;');
    expect(gen?.id).toBe('bracket-gen');
  });

  it('loads a third-party ESM plugin with host-injected SDK and enforces trustedPrefixes', async () => {
    const sdk = createExternalPluginSdk();

    await expect(
      loadExternalEsmPlugin('https://evil.example/plugin.mjs', sdk, {
        trustedPrefixes: ['/plugins/', 'http://192.168.1.50/plugins/'],
      }),
    ).rejects.toThrow(/Refused to load untrusted external plugin URL/);

    const plugin = await loadExternalEsmPlugin('/plugins/box-gen.mjs', sdk, {
      trustedPrefixes: ['/plugins/'],
      importModule: async () => ({
        default: (hostSdk) => ({
          id: 'third-party-box',
          name: 'Third-Party Box Generator',
          version: '1.0.0',
          generators: [
            {
              id: 'tp-box',
              name: 'Box',
              params: [],
              generate: () => {
                const doc = hostSdk.igm.createEmptyDocument(false);
                doc.layers.push({
                  id: 'box',
                  name: 'Box',
                  visible: true,
                  segments: [
                    {
                      id: hostSdk.igm.createSegmentId(),
                      type: 'line',
                      kind: 'geometry',
                      start: { x: 0, y: 0, z: 0 },
                      end: { x: 25, y: 0, z: 0 },
                      layer: 'box',
                    },
                  ],
                });
                doc.bounds = hostSdk.igm.computeBounds(doc.layers);
                return { svg: '<svg/>', igm: doc };
              },
            },
          ],
        }),
      }),
    });

    const registry = new PluginRegistry();
    registry.register(plugin);
    const gen = await registry.loadGenerator('tp-box');
    const res = await gen!.generate({});
    expect(res.igm?.bounds.max.x).toBe(25);
  });
});

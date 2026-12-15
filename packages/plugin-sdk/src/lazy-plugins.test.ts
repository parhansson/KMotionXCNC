import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createEmptyDocument } from '@kmxcnc/igm';
import {
  PluginRegistry,
  createExternalPluginSdk,
  createIsolatedWorkerPlugin,
  loadExternalEsmPlugin,
  registerExternalPluginFromManifestUrl,
  resolvePluginEntryUrl,
  type ExternalPluginManifestFile,
  type PluginWorkerEndpoint,
  type PluginWorkerRequest,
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

  it('executes an external plugin inside an isolated worker endpoint with timeout protection', async () => {
    const listeners = new Set<(ev: { data: unknown }) => void>();
    const terminated = vi.fn();
    const mockWorker: PluginWorkerEndpoint = {
      postMessage(raw) {
        const req = raw as PluginWorkerRequest;
        if (req.kind === 'export' && req.targetId === 'csv-out') {
          queueMicrotask(() => {
            for (const fn of listeners) {
              fn({ data: { id: req.id, ok: true, result: 'x,y\n0,0\n' } });
            }
          });
        }
      },
      addEventListener(_type, fn) {
        listeners.add(fn);
      },
      removeEventListener(_type, fn) {
        listeners.delete(fn);
      },
      terminate: terminated,
    };

    const { plugin, dispose } = createIsolatedWorkerPlugin(
      {
        id: 'worker-csv',
        name: 'Worker CSV Exporter',
        version: '1.0.0',
        exporters: [{ id: 'csv-out', name: 'CSV (.csv)', extension: '.csv', mimeType: 'text/csv' }],
      },
      mockWorker,
    );

    const registry = new PluginRegistry();
    registry.register(plugin);
    const exp = await registry.loadExporter('csv-out');
    expect(await exp!.export(createEmptyDocument(false))).toBe('x,y\n0,0\n');

    dispose();
    expect(terminated).toHaveBeenCalledTimes(1);
  });

  it('loads the standalone examples/plugins/cipher-wheel plugin.json + cipher-wheel.mjs lazily via manifest URL', async () => {
    expect(
      resolvePluginEntryUrl('/plugins/cipher-wheel/plugin.json', './cipher-wheel.mjs'),
    ).toBe('/plugins/cipher-wheel/cipher-wheel.mjs');
    expect(
      resolvePluginEntryUrl(
        'https://cdn.jsdelivr.net/gh/org/repo@v1.0.0/examples/plugins/cipher-wheel/plugin.json',
        './cipher-wheel.mjs',
      ),
    ).toBe(
      'https://cdn.jsdelivr.net/gh/org/repo@v1.0.0/examples/plugins/cipher-wheel/cipher-wheel.mjs',
    );

    const exampleDir = resolve(__dirname, '../../../examples/plugins/cipher-wheel/dist');
    const manifestJson = JSON.parse(
      readFileSync(resolve(exampleDir, 'plugin.json'), 'utf8'),
    ) as ExternalPluginManifestFile;

    const registry = new PluginRegistry();
    const sdk = createExternalPluginSdk();
    const importSpy = vi.fn(async (url: string) => {
      const fileName = url.split('/').pop()!;
      return (await import(pathToFileURL(resolve(exampleDir, fileName)).href)) as {
        default: (s: typeof sdk) => ReturnType<typeof registry.getPlugin> extends infer P ? NonNullable<P> : never;
      };
    });

    await registerExternalPluginFromManifestUrl(
      '/plugins/cipher-wheel/plugin.json',
      registry,
      sdk,
      {
        trustedPrefixes: ['/plugins/'],
        fetchManifest: async () => manifestJson,
        importModule: importSpy,
      },
    );

    // Manifest is registered synchronously; .mjs has NOT been imported yet
    expect(registry.isPluginLoaded('cipher-wheel')).toBe(false);
    expect(importSpy).toHaveBeenCalledTimes(0);
    expect(registry.getGeneratorManifests().map((g) => g.id)).toContain('cipher-wheel');

    // First use triggers lazy ESM load and executes with host-injected sdk.igm
    const gen = await registry.loadGenerator('cipher-wheel');
    expect(importSpy).toHaveBeenCalledTimes(1);
    expect(gen).toBeDefined();

    const result = await gen!.generate({
      outerRadius: 60,
      innerRadius: 20,
      alphabet: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
      rings: 2,
      includeKeyCutout: false,
    });
    expect(result.igm?.bounds.max.x).toBeCloseTo(60, 2);
    expect(result.igm?.bounds.min.x).toBeCloseTo(-60, 2);
    expect(result.igm?.layers.some((l) => l.id === 'cipher-labels' && l.segments.length > 0)).toBe(true);
    expect(result.svg).toContain('id="cipher-labels"');
  });
});

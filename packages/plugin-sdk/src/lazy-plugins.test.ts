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
          generate: () => ({ igm: createEmptyDocument(false) }),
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
                return { igm: doc };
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

  it('loads the standalone external-plugins/generators/cipher-wheel plugin.json + cipher-wheel.mjs lazily via manifest URL', async () => {
    expect(
      resolvePluginEntryUrl('/plugins/generators/cipher-wheel/plugin.json', './cipher-wheel.mjs'),
    ).toBe('/plugins/generators/cipher-wheel/cipher-wheel.mjs');
    expect(
      resolvePluginEntryUrl(
        'https://cdn.jsdelivr.net/gh/org/repo@v1.0.0/external-plugins/generators/cipher-wheel/plugin.json',
        './cipher-wheel.mjs',
      ),
    ).toBe(
      'https://cdn.jsdelivr.net/gh/org/repo@v1.0.0/external-plugins/generators/cipher-wheel/cipher-wheel.mjs',
    );

    const exampleDir = resolve(__dirname, '../../../external-plugins/generators/cipher-wheel/dist');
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
    expect(result.igm.layers.some((l) => l.id === 'cipher-labels' && l.segments.length > 0)).toBe(true);
    expect('svg' in result).toBe(false);
  });

  it('registers and lazily loads the built standalone prototrak.mjs dialect & postprocessor plugin', async () => {
    const exampleDir = resolve(__dirname, '../../../external-plugins/dialects/prototrak/dist');
    const manifestJson = JSON.parse(
      readFileSync(resolve(exampleDir, 'plugin.json'), 'utf8'),
    ) as ExternalPluginManifestFile;

    const registry = new PluginRegistry();
    const createStreamLanguage = vi.fn(() => ['mock-cm6-extension']);
    const sdk = createExternalPluginSdk({ editor: { createStreamLanguage } });
    const importSpy = vi.fn(async (url: string) => {
      const fileName = url.split('/').pop()!;
      return (await import(pathToFileURL(resolve(exampleDir, fileName)).href)) as {
        default: (s: typeof sdk) => ReturnType<typeof registry.getPlugin> extends infer P ? NonNullable<P> : never;
      };
    });

    await registerExternalPluginFromManifestUrl(
      '/plugins/prototrak/plugin.json',
      registry,
      sdk,
      {
        trustedPrefixes: ['/plugins/'],
        fetchManifest: async () => manifestJson,
        importModule: importSpy,
      },
    );

    expect(registry.isPluginLoaded('prototrak')).toBe(false);
    expect(registry.detectDialectManifest('part.MX3')?.id).toBe('prototrak');
    expect(registry.getPostProcessorManifests().map((p) => p.id)).toContain('prototrak');

    const dialect = await registry.loadDialectForFile('part.mx3');
    expect(importSpy).toHaveBeenCalledTimes(1);
    expect(dialect?.id).toBe('prototrak');
    expect(dialect?.editorLanguage?.('dark')).toEqual(['mock-cm6-extension']);
    expect(createStreamLanguage).toHaveBeenCalledTimes(1);

    const parsed = dialect!.parseToIgm('PN100 G21;\nN1 G100 XA10.0 YA20.0 ZR2.0 ZE-5.0 FZ100 T1;\nN2 M02;\n%');
    expect(parsed.document.layers.flatMap((l) => l.segments).length).toBeGreaterThan(0);

    const post = await registry.loadPostProcessor('prototrak');
    expect(post?.id).toBe('prototrak');
    const emitted = post!.process(parsed.document);
    expect(emitted).toContain('PN');
    expect(emitted).toContain('M02');
  });

  it('registers and lazily loads the built standalone pdf-importer.mjs plugin with pluginBaseUrl', async () => {
    const exampleDir = resolve(__dirname, '../../../external-plugins/formats/pdf-importer/dist');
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
      'https://cdn.example.com/plugins/pdf-importer/plugin.json',
      registry,
      sdk,
      {
        trustedPrefixes: ['https://cdn.example.com/plugins/'],
        fetchManifest: async () => manifestJson,
        importModule: importSpy,
      },
    );

    expect(registry.isPluginLoaded('pdf-importer')).toBe(false);
    expect(registry.detectImporterManifest('blueprint.AI')?.id).toBe('pdf');
    expect(registry.detectImporterManifest('drawing.pdf')?.id).toBe('pdf');

    const importer = await registry.loadImporter('pdf');
    expect(importSpy).toHaveBeenCalledTimes(1);
    expect(importer?.id).toBe('pdf');
    expect(importer?.supportsCustomFont).toBe(true);
    expect(importer?.optionsSchema?.map((f) => f.name)).toEqual([
      'pageNumber',
      'rotation',
      'includeText',
    ]);
  });

  it('registers and lazily loads the built standalone heidenhain.mjs dialect & postprocessor plugin', async () => {
    const exampleDir = resolve(__dirname, '../../../external-plugins/dialects/heidenhain/dist');
    const manifestJson = JSON.parse(
      readFileSync(resolve(exampleDir, 'plugin.json'), 'utf8'),
    ) as ExternalPluginManifestFile;

    const registry = new PluginRegistry();
    const createStreamLanguage = vi.fn(() => ['mock-hh-cm6']);
    const sdk = createExternalPluginSdk({ editor: { createStreamLanguage } });
    const importSpy = vi.fn(async (url: string) => {
      const fileName = url.split('/').pop()!;
      return (await import(pathToFileURL(resolve(exampleDir, fileName)).href)) as {
        default: (s: typeof sdk) => ReturnType<typeof registry.getPlugin> extends infer P ? NonNullable<P> : never;
      };
    });

    await registerExternalPluginFromManifestUrl(
      '/plugins/dialects/heidenhain/plugin.json',
      registry,
      sdk,
      {
        trustedPrefixes: ['/plugins/'],
        fetchManifest: async () => manifestJson,
        importModule: importSpy,
      },
    );

    expect(registry.isPluginLoaded('heidenhain')).toBe(false);
    const detected = registry.detectDialectManifest('bracket.H');
    expect(detected?.id).toBe('heidenhain');
    expect(detected?.stockSupport?.shapes).toEqual(['box', 'cylinder']);
    expect(registry.getPostProcessorManifests().map((p) => p.id)).toContain('heidenhain');

    const dialect = await registry.loadDialectForFile('bracket.h');
    expect(importSpy).toHaveBeenCalledTimes(1);
    expect(dialect?.id).toBe('heidenhain');
    expect(dialect?.editorLanguage?.('dark')).toEqual(['mock-hh-cm6']);

    const parsed = dialect!.parseToIgm(
      '0 BEGIN PGM TEST MM\n1 L X+10 Y+20 F500\n2 END PGM TEST MM',
    );
    expect(parsed.document.layers.flatMap((l) => l.segments).length).toBeGreaterThan(0);

    const post = await registry.loadPostProcessor('heidenhain');
    expect(post?.supportsNativeMirroring).toBe(true);
    expect(post!.process(parsed.document)).toContain('BEGIN PGM');
  });
});

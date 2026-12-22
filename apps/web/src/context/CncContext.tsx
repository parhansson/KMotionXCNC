import React, {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  HttpFileStorage,
  HttpWsTransport,
  MockFileStorage,
  MockTransport,
} from '@kmxcnc/kmx-protocol';
import {
  CncController,
  createCncStore,
  createKeyboardAdapter,
  type CncStoreState,
} from '@kmxcnc/cnc-core';
import {
  type IgmDocument,
  type IgmTool,
  type PreflightResult,
} from '@kmxcnc/igm';
import { StreamLanguage, HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import {
  VIEWER_LIGHTING,
  VIEWER_LINE_STYLE,
  VIEWER_THEME_PALETTES,
  CAD_EDGE_WIDTH_PX,
  buildParametricAxialProfile,
  buildToolRenderParts,
  computeViewerGridSpec,
  evaluateAxialProfileRadius,
  extractFaceSubmesh,
  pickReferenceMeshFace,
} from '@kmxcnc/viewer-3d/theme';
import { HEIGHTMAP_25D_ENGINE } from '@kmxcnc/viewer-3d/heightmap';
import {
  PluginRegistry,
  createExternalPluginSdk,
  type KmxExternalPluginSdk,
  evaluateNcProgram,
  registerExternalPluginFromManifestUrl,
  type ExternalStreamStringReader,
} from '@kmxcnc/plugin-sdk';
import { rs274Plugin, parseGcodeToIgm } from '@kmxcnc/dialect-rs274';
import { kflopPlugin } from '@kmxcnc/plugin-kflop';
import { localMachiningDataPlugin } from '../lib/local-machining-data';
import { registerBuiltinLazyPlugins } from '../lib/builtin-lazy-plugins';
import type { ConnectionSettings } from '../components/modals/ConnectionModal';

const CONN_STORAGE_KEY = 'kmxcnc:connection-settings:v1';

function loadSavedConnectionSettings(): ConnectionSettings | null {
  try {
    const raw = localStorage.getItem(CONN_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<ConnectionSettings>;
      if (
        parsed.mode === 'simulator' ||
        parsed.mode === 'same-origin' ||
        parsed.mode === 'custom-lan'
      ) {
        return {
          mode: parsed.mode,
          baseUrl: parsed.baseUrl ?? '',
          authToken: parsed.authToken ?? '',
        };
      }
    }
  } catch {
    // ignore
  }
  return null;
}

async function detectSameOriginBackend(): Promise<boolean> {
  if (typeof window === 'undefined' || !window.location.protocol.startsWith('http')) {
    return false;
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 1500);
  try {
    const res = await fetch('/api/kmx/capabilities', {
      method: 'GET',
      cache: 'no-store',
      signal: ac.signal,
    });
    if (!res.ok) return false;
    const ct = res.headers.get('content-type') ?? '';
    if (!ct.includes('json')) return false;
    const data = (await res.json()) as Record<string, unknown>;
    return typeof data.apiVersion === 'number' || typeof data.maxAxes === 'number';
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export type ExternalPluginKind =
  | 'dialect'
  | 'postProcessor'
  | 'generator'
  | 'importer'
  | 'exporter'
  | 'simulator'
  | 'kinematics'
  | 'machiningData'
  | 'renderer';

export interface ExternalPluginEntry {
  url: string;
  id?: string;
  name?: string;
  version?: string;
  description?: string;
  source?: 'discovered' | 'user' | 'builtin';
  kinds?: readonly ExternalPluginKind[];
  categories?: readonly string[];
}

function extractManifestKinds(manifest: {
  dialects?: readonly unknown[];
  postProcessors?: readonly unknown[];
  generators?: readonly unknown[];
  importers?: readonly unknown[];
  exporters?: readonly unknown[];
  stockSimEngines?: readonly unknown[];
  kinematicsModels?: readonly unknown[];
  machiningDataProviders?: readonly unknown[];
  renderers?: readonly unknown[];
}): ExternalPluginKind[] {
  const kinds: ExternalPluginKind[] = [];
  if (manifest.dialects?.length) kinds.push('dialect');
  if (manifest.postProcessors?.length) kinds.push('postProcessor');
  if (manifest.generators?.length) kinds.push('generator');
  if (manifest.importers?.length) kinds.push('importer');
  if (manifest.exporters?.length) kinds.push('exporter');
  if (manifest.stockSimEngines?.length) kinds.push('simulator');
  if (manifest.kinematicsModels?.length) kinds.push('kinematics');
  if (manifest.machiningDataProviders?.length) kinds.push('machiningData');
  if (manifest.renderers?.length) kinds.push('renderer');
  return kinds;
}

function extractManifestCategories(manifest: {
  generators?: readonly { category?: string }[];
}): string[] {
  const seen = new Set<string>();
  for (const gen of manifest.generators ?? []) {
    const cat = gen.category?.trim();
    if (cat) seen.add(cat);
  }
  return Array.from(seen);
}

export interface CncRuntimeContextValue {
  controller: CncController;
  pluginRegistry: PluginRegistry;
  builtinPlugins: readonly ExternalPluginEntry[];
  connectionSettings: ConnectionSettings;
  applyConnection: (settings: ConnectionSettings) => Promise<void>;
  discoveredExternalPlugins: ExternalPluginEntry[];
  externalPlugins: ExternalPluginEntry[];
  addExternalPluginUrl: (url: string) => Promise<void>;
  removeExternalPluginUrl: (url: string) => void;
  keyboardEnabled: boolean;
  setKeyboardEnabled: React.Dispatch<React.SetStateAction<boolean>>;
  igm: IgmDocument | null;
  rawIgm: IgmDocument | null;
  hasRadiusComp: boolean;
  compWarnings: string[];
  preflight: PreflightResult | null;
  activeTool: IgmTool | null;
}

const CncRuntimeContext = createContext<CncRuntimeContextValue | null>(null);

export const CncProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [connectionSettings, setConnectionSettings] = useState<ConnectionSettings>(
    () => loadSavedConnectionSettings() ?? { mode: 'simulator', baseUrl: '', authToken: '' },
  );
  const [keyboardEnabled, setKeyboardEnabled] = useState(false);
  const [discoveredExternalPlugins, setDiscoveredExternalPlugins] = useState<ExternalPluginEntry[]>(
    [],
  );
  const [externalPlugins, setExternalPlugins] = useState<ExternalPluginEntry[]>(() => {
    try {
      const raw = localStorage.getItem('kmxcnc.externalPlugins');
      const parsed = raw ? (JSON.parse(raw) as unknown) : [];
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
        .map((url) => ({ url: url.trim() }));
    } catch {
      return [];
    }
  });
  const externalSdk = useMemo(
    () =>
      createExternalPluginSdk({
        editor: {
          createStreamLanguage(tokenizer, theme) {
            const lang = StreamLanguage.define({
              token: (stream) => tokenizer(stream as unknown as ExternalStreamStringReader),
            });
            const style =
              theme === 'dark'
                ? HighlightStyle.define([
                    { tag: tags.comment, color: '#6b7280', fontStyle: 'italic' },
                    { tag: tags.keyword, color: '#a78bfa', fontWeight: '700' },
                    { tag: tags.typeName, color: '#fbbf24', fontWeight: '700' },
                    { tag: tags.atom, color: '#f472b6', fontWeight: '700' },
                    { tag: tags.variableName, color: '#38bdf8' },
                    { tag: tags.propertyName, color: '#fb923c', fontWeight: '600' },
                    { tag: tags.number, color: '#34d399' },
                    { tag: tags.meta, color: '#64748b' },
                  ])
                : HighlightStyle.define([
                    { tag: tags.comment, color: '#6b7280', fontStyle: 'italic' },
                    { tag: tags.keyword, color: '#7c3aed', fontWeight: '700' },
                    { tag: tags.typeName, color: '#b45309', fontWeight: '700' },
                    { tag: tags.atom, color: '#be185d', fontWeight: '700' },
                    { tag: tags.variableName, color: '#0369a1' },
                    { tag: tags.propertyName, color: '#c2410c', fontWeight: '600' },
                    { tag: tags.number, color: '#047857' },
                    { tag: tags.meta, color: '#94a3b8' },
                  ]);
            return [lang, syntaxHighlighting(style)];
          },
        },
        viewer3d: {
          buildParametricAxialProfile,
          evaluateAxialProfileRadius,
          heightmap25dEngine: HEIGHTMAP_25D_ENGINE,
          themePalettes: VIEWER_THEME_PALETTES,
          cadEdgeWidthPx: CAD_EDGE_WIDTH_PX,
          lighting: VIEWER_LIGHTING,
          lineStyle: VIEWER_LINE_STYLE,
          buildToolRenderParts: buildToolRenderParts as NonNullable<
            KmxExternalPluginSdk['viewer3d']
          >['buildToolRenderParts'],
          computeViewerGridSpec: computeViewerGridSpec as NonNullable<
            KmxExternalPluginSdk['viewer3d']
          >['computeViewerGridSpec'],
          pickReferenceMeshFace: pickReferenceMeshFace as NonNullable<
            KmxExternalPluginSdk['viewer3d']
          >['pickReferenceMeshFace'],
          extractFaceSubmesh: extractFaceSubmesh as NonNullable<
            KmxExternalPluginSdk['viewer3d']
          >['extractFaceSubmesh'],
        },
      }),
    [],
  );

  const { pluginRegistry, builtinPlugins } = useMemo(() => {
    const reg = new PluginRegistry();
    reg.register(rs274Plugin);
    reg.register(kflopPlugin);
    reg.register(localMachiningDataPlugin);
    registerBuiltinLazyPlugins(reg);
    const builtinPlugins = reg.listPluginDescriptors().map(plugin => ({
      source: 'builtin' as const, id: plugin.id, name: plugin.name, version: plugin.version,
      url: `builtin:${plugin.id}`, kinds: extractManifestKinds(plugin),
      description: plugin.description,
    }));
    return { pluginRegistry: reg, builtinPlugins };
  }, []);

  const persistExternalPluginUrls = (entries: ExternalPluginEntry[]) => {
    try {
      localStorage.setItem(
        'kmxcnc.externalPlugins',
        JSON.stringify(entries.map((e) => e.url)),
      );
    } catch {
      // ignore storage quota errors
    }
  };

  const addExternalPluginUrl = async (rawUrl: string) => {
    const trimmed = rawUrl.trim();
    if (!trimmed) throw new Error('Plugin manifest URL must not be empty.');
    const resolved = /^https?:\/\//i.test(trimmed)
      ? trimmed
      : new URL(trimmed, document.baseURI).href;
    const manifest = await registerExternalPluginFromManifestUrl(
      resolved,
      pluginRegistry,
      externalSdk,
    );
    setExternalPlugins((prev) => {
      const meta: ExternalPluginEntry = {
        url: trimmed,
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        description: manifest.description,
        source: 'user',
        kinds: extractManifestKinds(manifest),
        categories: extractManifestCategories(manifest),
      };
      const next = prev.some((e) => e.url === trimmed)
        ? prev.map((e) => (e.url === trimmed ? meta : e))
        : [...prev, meta];
      persistExternalPluginUrls(next);
      return next;
    });
  };

  const removeExternalPluginUrl = (url: string) => {
    setExternalPlugins((prev) => {
      const target = prev.find((e) => e.url === url);
      if (target?.id) {
        pluginRegistry.unregister(target.id);
      }
      const next = prev.filter((e) => e.url !== url);
      persistExternalPluginUrls(next);
      return next;
    });
  };

  // Discover external manifest-based plugins from generic plugins/index.json + user-saved URLs
  useEffect(() => {
    let cancelled = false;
    const indexUrl = new URL('plugins/index.json', document.baseURI).href;

    const discoverAndRegister = async () => {
      const discoveredUrls: string[] = [];
      try {
        const res = await fetch(indexUrl);
        if (res.ok) {
          const data = (await res.json()) as { plugins?: unknown };
          if (Array.isArray(data.plugins)) {
            for (const item of data.plugins) {
              if (typeof item === 'string' && item.trim()) {
                discoveredUrls.push(new URL(item.trim(), indexUrl).href);
              }
            }
          }
        }
      } catch {
        // Optional discovery index — ignore when no local plugins/index.json is served
      }

      if (cancelled) return;
      for (const url of discoveredUrls) {
        void registerExternalPluginFromManifestUrl(url, pluginRegistry, externalSdk)
          .then((manifest) => {
            if (cancelled) return;
            const entry: ExternalPluginEntry = {
              url,
              id: manifest.id,
              name: manifest.name,
              version: manifest.version,
              description: manifest.description,
              source: 'discovered',
              kinds: extractManifestKinds(manifest),
              categories: extractManifestCategories(manifest),
            };
            setDiscoveredExternalPlugins((prev) =>
              prev.some((e) => e.id === entry.id || e.url === entry.url)
                ? prev.map((e) => (e.id === entry.id || e.url === entry.url ? entry : e))
                : [...prev, entry],
            );
          })
          .catch((err) => {
            console.warn(`[CncContext] External plugin "${url}" unavailable:`, err);
          });
      }

      for (const entry of externalPlugins) {
        const resolved = /^https?:\/\//i.test(entry.url)
          ? entry.url
          : new URL(entry.url, document.baseURI).href;
        void registerExternalPluginFromManifestUrl(resolved, pluginRegistry, externalSdk)
          .then((manifest) => {
            if (cancelled) return;
            setExternalPlugins((prev) =>
              prev.map((e) =>
                e.url === entry.url
                  ? {
                      ...e,
                      id: manifest.id,
                      name: manifest.name,
                      version: manifest.version,
                      description: manifest.description,
                      source: 'user',
                      kinds: extractManifestKinds(manifest),
                      categories: extractManifestCategories(manifest),
                    }
                  : e,
              ),
            );
          })
          .catch((err) => {
            console.warn(`[CncContext] External plugin "${entry.url}" unavailable:`, err);
          });
      }
    };

    void discoverAndRegister();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pluginRegistry, externalSdk]);

  const controllerRef = useRef<CncController | null>(null);
  if (!controllerRef.current) {
    const storage = new MockFileStorage();
    const transport = new MockTransport({ storage, tickIntervalMs: 100 });
    const store = createCncStore({ mode: 'mock', baseUrl: '' });
    controllerRef.current = new CncController({
      transport,
      storage,
      store,
      detectDialect: (fn) => pluginRegistry.detectDialectManifest(fn)?.id ?? 'gcode',
    });
  }
  const controller = controllerRef.current;

  const loadMachineFlavours = async (storage: {
    listDir: (dir: string) => Promise<{ files: Array<{ name: string; isDirectory: boolean }> }>;
    readFile: (path: string) => Promise<string>;
  }) => {
    try {
      const listing = await storage.listDir('settings/dialects');
      const flavourFiles = listing.files.filter(
        (f) => !f.isDirectory && f.name.toLowerCase().endsWith('.flavour.json'),
      );
      for (const file of flavourFiles) {
        try {
          const text = await storage.readFile(`settings/dialects/${file.name}`);
          pluginRegistry.loadJsonFlavour(text);
        } catch (err) {
          console.warn(`[CncContext] Failed to load dialect flavour "${file.name}":`, err);
        }
      }
    } catch {
      // Optional directory — ignore when machine has no custom settings/dialects/
    }
  };

  const applyConnection = async (settings: ConnectionSettings, persist = true) => {
    setConnectionSettings(settings);
    if (persist) {
      try {
        localStorage.setItem(CONN_STORAGE_KEY, JSON.stringify(settings));
      } catch {
        // ignore
      }
    }

    if (settings.mode === 'simulator') {
      const storage = new MockFileStorage();
      const transport = new MockTransport({ storage, tickIntervalMs: 100 });
      controller.store.getState().setConnectionConfig({ mode: 'mock', baseUrl: '' });
      await controller.setTransport(transport, storage);
      await controller.connect();
      void loadMachineFlavours(storage);
      return;
    }

    const baseUrl = settings.mode === 'custom-lan' ? settings.baseUrl : '';
    const authToken = settings.authToken || undefined;
    const storage = new HttpFileStorage({ baseUrl, authToken });
    const transport = new HttpWsTransport({ baseUrl, authToken, useWorker: false });
    controller.store.getState().setConnectionConfig({
      mode: settings.mode === 'custom-lan' ? 'lan' : 'local',
      baseUrl,
      authToken,
    });
    await controller.setTransport(transport, storage);
    await controller.connect();
    void loadMachineFlavours(storage);
  };

  // Connect on initial mount: respect saved setting, or auto-detect same-origin kmxWeb before falling back to Simulator
  useEffect(() => {
    let cancelled = false;
    const init = async () => {
      const saved = loadSavedConnectionSettings();
      let initial: ConnectionSettings;
      if (saved) {
        initial = saved;
      } else {
        const hasSameOrigin = await detectSameOriginBackend();
        if (cancelled) return;
        initial = hasSameOrigin
          ? { mode: 'same-origin', baseUrl: '', authToken: '' }
          : { mode: 'simulator', baseUrl: '', authToken: '' };
      }

      try {
        await applyConnection(initial, false);
      } catch {
        if (!cancelled && initial.mode !== 'simulator') {
          await applyConnection({ mode: 'simulator', baseUrl: '', authToken: '' }, false);
        }
      }
    };
    void init();
    return () => {
      cancelled = true;
      controller.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keyboard jogging adapter
  const keyboardEnabledRef = useRef(keyboardEnabled);
  keyboardEnabledRef.current = keyboardEnabled;

  useEffect(() => {
    return createKeyboardAdapter(controller, {
      isEnabled: () => keyboardEnabledRef.current,
    });
  }, [controller]);

  // Reactive dialect-aware Program -> IGM -> Preflight (+ Heidenhain RS274 transpiler) pipeline
  const gcodeText = useSyncExternalStore(
    controller.store.subscribe,
    () => controller.store.getState().gcode.text,
  );
  const dialect = useSyncExternalStore(
    controller.store.subscribe,
    () => controller.store.getState().gcode.dialect,
  );
  const transpileMode = useSyncExternalStore(
    controller.store.subscribe,
    () => controller.store.getState().gcode.transpileMode,
  );
  const blockDelete = useSyncExternalStore(
    controller.store.subscribe,
    () => controller.store.getState().blockDelete,
  );
  const machineConfig = useSyncExternalStore(
    controller.store.subscribe,
    () => controller.store.getState().machineConfig,
  );
  const toolTable = useSyncExternalStore(
    controller.store.subscribe,
    () => controller.store.getState().toolTable,
  );
  const activeToolNumber = useSyncExternalStore(
    controller.store.subscribe,
    () => controller.store.getState().modalState.activeTool,
  );

  const [pluginRev, setPluginRev] = useState(0);
  useEffect(() => pluginRegistry.subscribe(() => setPluginRev((n) => n + 1)), [pluginRegistry]);

  // Auto-load lazy/external dialect plugins when a file with a matching dialect is opened
  useEffect(() => {
    if (!dialect || dialect === 'gcode') return;
    if (pluginRegistry.getDialect(dialect)) return;
    void pluginRegistry.loadDialect(dialect).catch((err) => {
      console.warn(`[CncContext] Failed to lazy-load dialect "${dialect}":`, err);
    });
  }, [dialect, pluginRegistry, pluginRev]);

  const { igm, rawIgm, hasRadiusComp, compWarnings, preflight, compiled } = useMemo(
    () =>
      evaluateNcProgram({
        source: gcodeText,
        dialect,
        transpileMode,
        blockDelete,
        toolTable,
        machineConfig,
        pluginRegistry,
        parseRs274: parseGcodeToIgm,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      gcodeText,
      dialect,
      transpileMode,
      blockDelete,
      machineConfig,
      toolTable,
      pluginRegistry,
      pluginRev,
    ],
  );

  // Log cutter radius compensation warnings to the Logs panel (deduplicated per unique warning set)
  const lastCompWarnKeyRef = useRef('');
  useEffect(() => {
    const key = compWarnings.join('\n');
    if (key === lastCompWarnKeyRef.current) return;
    lastCompWarnKeyRef.current = key;
    if (compWarnings.length === 0) return;
    const store = controller.store.getState();
    for (const warning of compWarnings) {
      store.appendLog('error', `[Radius Comp] ${warning}`);
    }
  }, [controller, compWarnings]);

  // Sync compiled non-RS274 dialect output into controller store outside render
  useEffect(() => {
    if (dialect === 'gcode') return;
    if (!compiled) {
      controller.setCompiledProgram({ compiledGcode: '', lineMap: {}, warnings: [] });
      return;
    }
    controller.setCompiledProgram({
      compiledGcode: compiled.compiledGcode,
      lineMap: compiled.lineMap,
      warnings: compiled.warnings,
    });
  }, [controller, dialect, compiled]);

  // Resolve active tool geometry from merged IGM tools / tool table
  const activeTool = useMemo<IgmTool | null>(() => {
    const tools = igm?.tools ?? toolTable;
    if (!tools || tools.length === 0) return null;
    return tools.find((t) => t.number === activeToolNumber) ?? tools[0] ?? null;
  }, [igm?.tools, toolTable, activeToolNumber]);

  const value = useMemo<CncRuntimeContextValue>(
    () => ({
      controller,
      pluginRegistry,
      builtinPlugins,
      connectionSettings,
      applyConnection,
      discoveredExternalPlugins,
      externalPlugins,
      addExternalPluginUrl,
      removeExternalPluginUrl,
      keyboardEnabled,
      setKeyboardEnabled,
      igm,
      rawIgm,
      hasRadiusComp,
      compWarnings,
      preflight,
      activeTool,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      controller,
      pluginRegistry,
      connectionSettings,
      discoveredExternalPlugins,
      externalPlugins,
      keyboardEnabled,
      igm,
      rawIgm,
      hasRadiusComp,
      compWarnings,
      preflight,
      activeTool,
    ],
  );

  return <CncRuntimeContext.Provider value={value}>{children}</CncRuntimeContext.Provider>;
};

export function useCncRuntime(): CncRuntimeContextValue {
  const ctx = useContext(CncRuntimeContext);
  if (!ctx) throw new Error('useCncRuntime must be used inside CncProvider');
  return ctx;
}

export function useCncStore<T>(selector: (state: CncStoreState) => T): T {
  const { controller } = useCncRuntime();
  return useSyncExternalStore(controller.store.subscribe, () =>
    selector(controller.store.getState()),
  );
}

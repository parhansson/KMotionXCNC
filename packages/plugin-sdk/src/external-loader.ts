import * as machiningGeometry from '@kmxcnc/machining-geometry';
import {
  IgmModalTracker,
  STROKE_GLYPHS,
  buildCenteredStrokeTextSegments,
  computeBounds,
  createEmptyDocument,
  createLineSourceRef,
  createSegmentId,
  ensureSegmentIds,
  flattenCurves,
  flattenSegment,
  formatSourceRefLabel,
  getMCodeTiming,
  numExpr,
  partitionMCodesByTiming,
  sampleBezier,
  sampleSpline,
  solveCornerFillet,
  sourceRefEquals,
} from '@kmxcnc/igm';
import {
  PostWriter,
  compiledDocumentToProgram,
  createFormat,
  evalIgmExpr,
  evaluateIgmProgram,
  getSourceLine,
  lowerIgmProgram,
  resolvePostJobDefaults,
  resolvePostProgramName,
  resolvePostToolNumber,
} from '@kmxcnc/cam-engine';
import { defineDialectPlugin } from './dialect-converter.js';
import type { PluginRegistry } from './registry.js';
import type { KmxPlugin, KmxPluginManifest } from './types.js';

/**
 * Host-injected SDK passed to external third-party `.mjs` plugins:
 * `export default function createPlugin(sdk: KmxExternalPluginSdk): KmxPlugin`
 *
 * Covers the full runtime surface needed by external generators, importers, exporters,
 * and dialects/postprocessors so third-party `.mjs` files stay tiny (~2-10 KB) with
 * zero bundled copies of `@kmxcnc/igm`, `@kmxcnc/cam-engine`, or `@kmxcnc/plugin-sdk`.
 */
export interface ExternalStreamStringReader {
  sol(): boolean;
  eol(): boolean;
  peek(): string | undefined;
  next(): string | undefined;
  skipToEnd(): void;
  eatSpace(): boolean;
  match(
    pattern: string | RegExp,
    consume?: boolean,
    caseInsensitive?: boolean,
  ): boolean | RegExpMatchArray | null;
}

export interface KmxExternalEditorSdk {
  /** Builds a CodeMirror 6 syntax-highlighting extension from a lightweight stream tokenizer. */
  createStreamLanguage(
    tokenizer: (stream: ExternalStreamStringReader) => string | null,
    theme: 'dark' | 'light',
  ): unknown;
}

export interface KmxExternalViewer3dSdk {
  /** Instantiates a host ThreeToolpathRenderer, optionally using a custom backend (e.g. WebGPURenderer). */
  createThreeToolpathRenderer?(options?: Record<string, unknown>): unknown;
  /** Evaluates a tool's revolved axial radius profile R(z) in mm for 3D stock simulators. */
  evaluateAxialProfileRadius?: (
    profile: { radius: number; height?: number; axialRadiusSamples?: Float32Array },
    zAboveTip: number,
    effectiveRadius?: number,
  ) => number;
  /** Builds a parametric axial radius envelope R(z) for built-in tool types. */
  buildParametricAxialProfile?: (
    tool: unknown,
    radius: number,
    fluteLen: number,
    numBins?: number,
  ) => Float32Array | null;
  /** Built-in 2.5D heightmap fallback engine for GPU simulators running in CPU-only environments. */
  heightmap25dEngine?: unknown;
  /** Shared dark/light theme palettes from `@kmxcnc/viewer-3d/theme`. */
  themePalettes?: Record<'dark' | 'light', unknown>;
  cadEdgeWidthPx?: Readonly<{ normal: number; selected: number }>;
  /** Shared 3-point CNC workshop lighting config from `@kmxcnc/viewer-3d/theme`. */
  lighting?: unknown;
  /** Shared toolpath line style config from `@kmxcnc/viewer-3d/theme`. */
  lineStyle?: unknown;
  /** Shared multi-part 3D tool mesh builder from `@kmxcnc/viewer-3d/theme`. */
  buildToolRenderParts?: (tool: unknown, customMesh?: unknown) => Array<{ mesh: unknown; role: string }>;
  /** Shared metric grid spec helper from `@kmxcnc/viewer-3d/theme`. */
  computeViewerGridSpec?: (bounds: unknown, datum?: unknown, coordSys?: unknown) => unknown;
  /** Pure ray-triangle B-Rep face picker for reference models carrying `faceIds`. */
  pickReferenceMeshFace?: (
    mesh: unknown,
    origin: { x: number; y: number; z: number },
    dir: { x: number; y: number; z: number },
  ) => { faceId: number; distance: number; point: { x: number; y: number; z: number } } | null;
  /** Extracts triangles belonging to a single B-Rep `faceId` for highlight rendering. */
  extractFaceSubmesh?: (mesh: unknown, faceId: number | null | undefined) => unknown;
}

export interface KmxExternalPluginSdk {
  readonly sdkVersion: 1;
  /** Base directory URL of the loaded external plugin (trailing slash), e.g. for resolving sidecar assets (`standard_fonts/`, workers). */
  readonly pluginBaseUrl?: string;
  readonly machiningGeometry?: typeof machiningGeometry;
  readonly igm: {
    createEmptyDocument: typeof createEmptyDocument;
    computeBounds: typeof computeBounds;
    createSegmentId: typeof createSegmentId;
    ensureSegmentIds: typeof ensureSegmentIds;
    STROKE_GLYPHS: typeof STROKE_GLYPHS;
    buildCenteredStrokeTextSegments: typeof buildCenteredStrokeTextSegments;
    flattenCurves: typeof flattenCurves;
    flattenSegment: typeof flattenSegment;
    createLineSourceRef: typeof createLineSourceRef;
    sourceRefEquals: typeof sourceRefEquals;
    formatSourceRefLabel: typeof formatSourceRefLabel;
    numExpr: typeof numExpr;
    IgmModalTracker: typeof IgmModalTracker;
    getMCodeTiming: typeof getMCodeTiming;
    partitionMCodesByTiming: typeof partitionMCodesByTiming;
    sampleBezier: typeof sampleBezier;
    sampleSpline: typeof sampleSpline;
    solveCornerFillet: typeof solveCornerFillet;
  };
  readonly cam: {
    PostWriter: typeof PostWriter;
    createFormat: typeof createFormat;
    getSourceLine: typeof getSourceLine;
    evalIgmExpr: typeof evalIgmExpr;
    lowerIgmProgram: typeof lowerIgmProgram;
    evaluateIgmProgram: typeof evaluateIgmProgram;
    compiledDocumentToProgram: typeof compiledDocumentToProgram;
    resolvePostJobDefaults: typeof resolvePostJobDefaults;
    resolvePostProgramName: typeof resolvePostProgramName;
    resolvePostToolNumber: typeof resolvePostToolNumber;
  };
  readonly defineDialectPlugin: typeof defineDialectPlugin;
  /** Optional editor integration helpers injected by the web host (e.g. CodeMirror 6 stream language). */
  readonly editor?: KmxExternalEditorSdk;
  /** Optional 3D viewer helpers injected by the web host (e.g. shared ThreeToolpathRenderer factory). */
  readonly viewer3d?: KmxExternalViewer3dSdk;
  /** Optional dialect-family helpers injected by host (e.g. `families.rs274`). */
  readonly families?: Record<string, unknown>;
  /** Optional shared plugin service lookup (e.g. `'cad-kernel'` for STEP/B-Rep plugins). */
  readonly getService?: <T = unknown>(serviceId: string) => T | undefined;
  /** Optional async lazy loader for shared plugin services (e.g. `'cad-kernel'`). */
  readonly loadService?: <T = unknown>(serviceId: string) => Promise<T | undefined>;
  readonly loadKinematicsModel?: PluginRegistry['loadKinematicsModel'];
}

export interface CreateExternalPluginSdkOptions {
  families?: Record<string, unknown>;
  editor?: KmxExternalEditorSdk;
  viewer3d?: KmxExternalViewer3dSdk;
  /** Optional plugin registry enabling `sdk.getService` and `sdk.loadService`. */
  registry?: PluginRegistry;
}

export function createExternalPluginSdk(
  familiesOrOptions?: Record<string, unknown> | CreateExternalPluginSdkOptions,
): KmxExternalPluginSdk {
  const isOpts =
    familiesOrOptions &&
    ('families' in familiesOrOptions ||
      'editor' in familiesOrOptions ||
      'viewer3d' in familiesOrOptions ||
      'registry' in familiesOrOptions);
  const families = isOpts
    ? (familiesOrOptions as CreateExternalPluginSdkOptions).families
    : (familiesOrOptions as Record<string, unknown> | undefined);
  const editor = isOpts
    ? (familiesOrOptions as CreateExternalPluginSdkOptions).editor
    : undefined;
  const viewer3d = isOpts
    ? (familiesOrOptions as CreateExternalPluginSdkOptions).viewer3d
    : undefined;
  const registry = isOpts
    ? (familiesOrOptions as CreateExternalPluginSdkOptions).registry
    : undefined;
  return {
    sdkVersion: 1,
    machiningGeometry,
    igm: {
      createEmptyDocument,
      computeBounds,
      createSegmentId,
      ensureSegmentIds,
      STROKE_GLYPHS,
      buildCenteredStrokeTextSegments,
      flattenCurves,
      flattenSegment,
      createLineSourceRef,
      sourceRefEquals,
      formatSourceRefLabel,
      numExpr,
      IgmModalTracker,
      getMCodeTiming,
      partitionMCodesByTiming,
      sampleBezier,
      sampleSpline,
      solveCornerFillet,
    },
    cam: {
      PostWriter,
      createFormat,
      getSourceLine,
      evalIgmExpr,
      lowerIgmProgram,
      evaluateIgmProgram,
      compiledDocumentToProgram,
      resolvePostJobDefaults,
      resolvePostProgramName,
      resolvePostToolNumber,
    },
    defineDialectPlugin,
    ...(editor ? { editor } : {}),
    ...(viewer3d ? { viewer3d } : {}),
    ...(families ? { families } : {}),
    ...(registry
      ? {
          getService: <T = unknown>(serviceId: string) => registry.getService<T>(serviceId),
          loadService: <T = unknown>(serviceId: string) => registry.loadService<T>(serviceId),
          loadKinematicsModel: registry.loadKinematicsModel.bind(registry),
        }
      : {}),
  };
}

export type ExternalPluginModule = {
  default: KmxPlugin | ((sdk: KmxExternalPluginSdk) => KmxPlugin | Promise<KmxPlugin>);
};

export interface ExternalPluginManifestFile extends KmxPluginManifest {
  /** Relative or absolute ESM entry point URL (e.g. `'./cipher-wheel.mjs'`). */
  entry: string;
}

export interface LoadExternalPluginOptions {
  /** Allowed URL prefixes (e.g. `['/plugins/', 'https://cdn.jsdelivr.net/gh/']`). Non-matching URLs are rejected. */
  trustedPrefixes?: readonly string[];
  /** Custom dynamic importer for testing or Worker-based sandboxing. */
  importModule?: (url: string) => Promise<ExternalPluginModule>;
  /** Custom fetch function for loading `plugin.json` manifests (defaults to global `fetch`). */
  fetchManifest?: (url: string) => Promise<ExternalPluginManifestFile>;
}

function assertTrustedUrl(url: string, trustedPrefixes?: readonly string[]): void {
  const prefixes = trustedPrefixes ?? [];
  if (prefixes.length > 0 && !prefixes.some((p) => url.startsWith(p))) {
    throw new Error(
      `Refused to load untrusted external plugin URL "${url}". Allowed prefixes: ${prefixes.join(', ')}`,
    );
  }
}

/**
 * Resolves a relative plugin `entry` (e.g. `'./cipher-wheel.mjs'`) against its `manifestUrl`,
 * preserving relative paths like `/plugins/cipher-wheel/plugin.json` -> `/plugins/cipher-wheel/cipher-wheel.mjs`
 * as well as full HTTP(S) URLs (GitHub Pages, jsDelivr, LAN).
 */
export function resolvePluginEntryUrl(manifestUrl: string, entry: string): string {
  if (/^https?:\/\//i.test(entry) || entry.startsWith('/')) {
    return entry;
  }
  if (/^https?:\/\//i.test(manifestUrl)) {
    return new URL(entry, manifestUrl).href;
  }
  const baseDir = manifestUrl.replace(/[^/]+$/, '');
  const cleanEntry = entry.replace(/^\.\//, '');
  return `${baseDir}${cleanEntry}`;
}

export function resolvePluginBaseUrl(entryUrl: string): string {
  const baseDir = entryUrl.replace(/[^/]+$/, '');
  if (/^https?:\/\//i.test(baseDir)) {
    return baseDir;
  }
  if (typeof document !== 'undefined' && document.baseURI) {
    return new URL(baseDir, document.baseURI).href;
  }
  return baseDir;
}

/**
 * Validates that an external `.mjs` plugin URL matches an explicitly trusted prefix,
 * loads the ES module, invokes its default factory with the host-injected `KmxExternalPluginSdk`,
 * and returns a validated `KmxPlugin`.
 */
export async function loadExternalEsmPlugin(
  url: string,
  sdk: KmxExternalPluginSdk,
  options: LoadExternalPluginOptions = {},
): Promise<KmxPlugin> {
  const trimmed = url.trim();
  if (!trimmed) {
    throw new Error('External plugin URL must be non-empty.');
  }
  assertTrustedUrl(trimmed, options.trustedPrefixes);

  const importer =
    options.importModule ??
    ((u: string) => import(/* @vite-ignore */ u) as Promise<ExternalPluginModule>);
  const mod = await importer(trimmed);
  if (!mod || !('default' in mod) || !mod.default) {
    throw new Error(`External plugin "${trimmed}" must have a default export.`);
  }

  const scopedSdk: KmxExternalPluginSdk = {
    ...sdk,
    pluginBaseUrl: resolvePluginBaseUrl(trimmed),
  };

  const plugin =
    typeof mod.default === 'function' ? await mod.default(scopedSdk) : mod.default;
  if (!plugin || typeof plugin !== 'object' || typeof plugin.id !== 'string' || !plugin.id.trim()) {
    throw new Error(`External plugin "${trimmed}" returned an invalid KmxPlugin object.`);
  }
  return plugin;
}

/**
 * Fetches an external `plugin.json` manifest (local `/plugins/...`, LAN, GitHub Pages, or jsDelivr),
 * registers its lightweight manifest synchronously in `registry`, and defers loading its `.mjs`
 * entry module until first use (`loadGenerator` / `loadImporter` / `loadExporter` / `loadDialect`).
 */
export async function registerExternalPluginFromManifestUrl(
  manifestUrl: string,
  registry: PluginRegistry,
  sdk: KmxExternalPluginSdk,
  options: LoadExternalPluginOptions = {},
): Promise<ExternalPluginManifestFile> {
  const trimmed = manifestUrl.trim();
  if (!trimmed) {
    throw new Error('External plugin manifest URL must be non-empty.');
  }
  assertTrustedUrl(trimmed, options.trustedPrefixes);

  const manifest: ExternalPluginManifestFile = options.fetchManifest
    ? await options.fetchManifest(trimmed)
    : await (async () => {
        const res = await fetch(trimmed);
        if (!res.ok) {
          throw new Error(`Failed to fetch plugin manifest "${trimmed}": HTTP ${res.status}`);
        }
        return (await res.json()) as ExternalPluginManifestFile;
      })();

  if (
    !manifest ||
    typeof manifest.id !== 'string' ||
    !manifest.id.trim() ||
    typeof manifest.entry !== 'string' ||
    !manifest.entry.trim()
  ) {
    throw new Error(`Invalid external plugin manifest at "${trimmed}": missing id or entry.`);
  }

  const entryUrl = resolvePluginEntryUrl(trimmed, manifest.entry);
  assertTrustedUrl(entryUrl, options.trustedPrefixes);

  const enrichedManifest: ExternalPluginManifestFile = {
    ...manifest,
    entryUrl,
    kinematicsModels: manifest.kinematicsModels?.map(m => ({ ...m, entryUrl })),
  };

  const sdkWithServices: KmxExternalPluginSdk =
    sdk.getService && sdk.loadService && sdk.loadKinematicsModel
      ? sdk
      : {
          ...sdk,
          loadKinematicsModel: sdk.loadKinematicsModel ?? registry.loadKinematicsModel.bind(registry),
          getService: sdk.getService ?? (<T = unknown>(id: string) => registry.getService<T>(id)),
          loadService:
            sdk.loadService ?? (<T = unknown>(id: string) => registry.loadService<T>(id)),
        };

  registry.registerLazyPlugin(enrichedManifest, async () => {
    const plugin = await loadExternalEsmPlugin(entryUrl, sdkWithServices, options);
    const loaded = plugin.kinematicsModels ? {
      ...plugin, kinematicsModels: plugin.kinematicsModels.map(m => ({ ...m, entryUrl })),
    } : plugin;
    if (loaded.stockSimEngines?.length) {
      return {
        ...loaded,
        stockSimEngines: loaded.stockSimEngines.map((e) => ({
          ...e,
          entryUrl: e.entryUrl ?? entryUrl,
        })),
      };
    }
    return loaded;
  });
  return enrichedManifest;
}

import {
  buildCenteredStrokeTextSegments,
  computeBounds,
  createEmptyDocument,
  createLineSourceRef,
  createSegmentId,
  ensureSegmentIds,
  flattenCurves,
  flattenSegment,
  formatSourceRefLabel,
  igmToSvg,
  sourceRefEquals,
} from '@kmxcnc/igm';
import {
  PostWriter,
  compiledDocumentToProgram,
  createFormat,
  evaluateIgmProgram,
  getSourceLine,
  lowerIgmProgram,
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
export interface KmxExternalPluginSdk {
  readonly sdkVersion: 1;
  readonly igm: {
    createEmptyDocument: typeof createEmptyDocument;
    computeBounds: typeof computeBounds;
    createSegmentId: typeof createSegmentId;
    ensureSegmentIds: typeof ensureSegmentIds;
    igmToSvg: typeof igmToSvg;
    buildCenteredStrokeTextSegments: typeof buildCenteredStrokeTextSegments;
    flattenCurves: typeof flattenCurves;
    flattenSegment: typeof flattenSegment;
    createLineSourceRef: typeof createLineSourceRef;
    sourceRefEquals: typeof sourceRefEquals;
    formatSourceRefLabel: typeof formatSourceRefLabel;
  };
  readonly cam: {
    PostWriter: typeof PostWriter;
    createFormat: typeof createFormat;
    getSourceLine: typeof getSourceLine;
    lowerIgmProgram: typeof lowerIgmProgram;
    evaluateIgmProgram: typeof evaluateIgmProgram;
    compiledDocumentToProgram: typeof compiledDocumentToProgram;
  };
  readonly defineDialectPlugin: typeof defineDialectPlugin;
  /** Optional dialect-family helpers injected by host (e.g. `families.rs274`). */
  readonly families?: Record<string, unknown>;
}

export function createExternalPluginSdk(
  families?: Record<string, unknown>,
): KmxExternalPluginSdk {
  return {
    sdkVersion: 1,
    igm: {
      createEmptyDocument,
      computeBounds,
      createSegmentId,
      ensureSegmentIds,
      igmToSvg,
      buildCenteredStrokeTextSegments,
      flattenCurves,
      flattenSegment,
      createLineSourceRef,
      sourceRefEquals,
      formatSourceRefLabel,
    },
    cam: {
      PostWriter,
      createFormat,
      getSourceLine,
      lowerIgmProgram,
      evaluateIgmProgram,
      compiledDocumentToProgram,
    },
    defineDialectPlugin,
    ...(families ? { families } : {}),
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

  const plugin =
    typeof mod.default === 'function' ? await mod.default(sdk) : mod.default;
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

  registry.registerLazyPlugin(manifest, () => loadExternalEsmPlugin(entryUrl, sdk, options));
  return manifest;
}

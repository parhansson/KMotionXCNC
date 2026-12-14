import {
  computeBounds,
  createEmptyDocument,
  createLineSourceRef,
  createSegmentId,
  ensureSegmentIds,
  formatSourceRefLabel,
  sourceRefEquals,
} from '@kmxcnc/igm';
import { defineDialectPlugin } from './dialect-converter.js';
import type { KmxPlugin } from './types.js';

/**
 * Host-injected SDK passed to external third-party `.mjs` plugins:
 * `export default function createPlugin(sdk: KmxExternalPluginSdk): KmxPlugin`
 *
 * Allows third-party flavours, generators, importers, and exporters to stay tiny
 * (~1-5 KB) without bundling `@kmxcnc/igm` or `@kmxcnc/plugin-sdk`.
 */
export interface KmxExternalPluginSdk {
  readonly sdkVersion: 1;
  readonly igm: {
    createEmptyDocument: typeof createEmptyDocument;
    computeBounds: typeof computeBounds;
    createSegmentId: typeof createSegmentId;
    ensureSegmentIds: typeof ensureSegmentIds;
    createLineSourceRef: typeof createLineSourceRef;
    sourceRefEquals: typeof sourceRefEquals;
    formatSourceRefLabel: typeof formatSourceRefLabel;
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
      createLineSourceRef,
      sourceRefEquals,
      formatSourceRefLabel,
    },
    defineDialectPlugin,
    ...(families ? { families } : {}),
  };
}

export type ExternalPluginModule = {
  default: KmxPlugin | ((sdk: KmxExternalPluginSdk) => KmxPlugin | Promise<KmxPlugin>);
};

export interface LoadExternalPluginOptions {
  /** Allowed origin prefixes (e.g. `['http://192.168.1.50', '/plugins/']`). Non-matching URLs are rejected. */
  trustedPrefixes?: readonly string[];
  /** Custom dynamic importer for testing or Worker-based sandboxing. */
  importModule?: (url: string) => Promise<ExternalPluginModule>;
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
  const prefixes = options.trustedPrefixes ?? [];
  if (prefixes.length > 0 && !prefixes.some((p) => trimmed.startsWith(p))) {
    throw new Error(
      `Refused to load untrusted external plugin URL "${trimmed}". Allowed prefixes: ${prefixes.join(', ')}`,
    );
  }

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

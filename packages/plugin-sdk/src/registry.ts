import type {
  FlavourBaseFactory,
  FormFieldSchema,
  KmxPlugin,
  PluginDialect,
  PluginFilterOptions,
  PluginGenerator,
  PluginPanel,
  PluginPostProcessor,
  PluginRoute,
  PluginSettingsSection,
} from './types.js';
import { parseFlavourManifest, type FlavourManifest } from './flavour-manifest.js';

export type WithPluginId<T> = T & { pluginId: string };

/**
 * Extracts a default parameter map from a declarative FormFieldSchema / ParamField array.
 */
export function getDefaultParams(
  fields: readonly FormFieldSchema[],
): Record<string, number | string | boolean> {
  const result: Record<string, number | string | boolean> = {};
  for (const field of fields) {
    result[field.name] = field.defaultValue;
  }
  return result;
}

/**
 * Framework-agnostic registry for KmxPlugin instances with capability & enablement filtering.
 */
export class PluginRegistry {
  private readonly plugins = new Map<string, KmxPlugin>();
  private readonly flavourBases = new Map<string, FlavourBaseFactory>();
  private readonly listeners = new Set<() => void>();

  register(plugin: KmxPlugin): void {
    if (!plugin.id.trim()) {
      throw new Error('Plugin id must be a non-empty string');
    }
    this.plugins.set(plugin.id, plugin);
    if (plugin.flavourBases) {
      for (const [baseId, factory] of Object.entries(plugin.flavourBases)) {
        this.flavourBases.set(baseId.trim().toLowerCase(), factory);
      }
    }
    this.notify();
  }

  /** Registers a base dialect family factory (e.g. `'rs274'`) for instantiating `*.flavour.json` manifests. */
  registerFlavourBase(baseId: string, factory: FlavourBaseFactory): void {
    const key = baseId.trim().toLowerCase();
    if (!key) throw new Error('Flavour base id must be a non-empty string');
    this.flavourBases.set(key, factory);
  }

  listFlavourBases(): string[] {
    return Array.from(this.flavourBases.keys());
  }

  /**
   * Validates a declarative `*.flavour.json` string or manifest object, instantiates it via
   * the matching registered flavour base, and registers the resulting `KmxPlugin`.
   */
  loadJsonFlavour(input: string | FlavourManifest): KmxPlugin {
    const manifest = parseFlavourManifest(input);
    const key = manifest.base.trim().toLowerCase();
    const factory = this.flavourBases.get(key);
    if (!factory) {
      const known = this.listFlavourBases();
      throw new Error(
        `Unknown flavour base "${manifest.base}". Registered bases: ${known.length > 0 ? known.join(', ') : '(none)'}`,
      );
    }
    const plugin = factory(manifest);
    this.register(plugin);
    return plugin;
  }

  unregister(pluginId: string): boolean {
    const removed = this.plugins.delete(pluginId);
    if (removed) {
      this.notify();
    }
    return removed;
  }

  getPlugin(pluginId: string): KmxPlugin | undefined {
    return this.plugins.get(pluginId);
  }

  hasPlugin(pluginId: string): boolean {
    return this.plugins.has(pluginId);
  }

  listPlugins(filter?: PluginFilterOptions): KmxPlugin[] {
    const all = Array.from(this.plugins.values());
    if (!filter) {
      return all;
    }

    const enabledSet = filter.enabledPluginIds
      ? new Set(filter.enabledPluginIds)
      : null;
    const capSet = filter.capabilities ? new Set(filter.capabilities) : null;

    return all.filter((plugin) => {
      if (enabledSet && !enabledSet.has(plugin.id)) {
        return false;
      }
      if (capSet && plugin.capabilities && plugin.capabilities.length > 0) {
        return plugin.capabilities.every((cap) => capSet.has(cap));
      }
      return true;
    });
  }

  getRoutes(filter?: PluginFilterOptions): WithPluginId<PluginRoute>[] {
    const routes: WithPluginId<PluginRoute>[] = [];
    for (const plugin of this.listPlugins(filter)) {
      for (const route of plugin.routes ?? []) {
        routes.push({ ...route, pluginId: plugin.id });
      }
    }
    return routes.sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
  }

  getPanels(filter?: PluginFilterOptions): WithPluginId<PluginPanel>[] {
    const panels: WithPluginId<PluginPanel>[] = [];
    for (const plugin of this.listPlugins(filter)) {
      for (const panel of plugin.panels ?? []) {
        panels.push({ ...panel, pluginId: plugin.id });
      }
    }
    return panels;
  }

  getGenerators(filter?: PluginFilterOptions): WithPluginId<PluginGenerator>[] {
    const generators: WithPluginId<PluginGenerator>[] = [];
    for (const plugin of this.listPlugins(filter)) {
      for (const generator of plugin.generators ?? []) {
        generators.push({ ...generator, pluginId: plugin.id });
      }
    }
    return generators;
  }

  getPostProcessors(
    filter?: PluginFilterOptions,
  ): WithPluginId<PluginPostProcessor>[] {
    const postProcessors: WithPluginId<PluginPostProcessor>[] = [];
    for (const plugin of this.listPlugins(filter)) {
      for (const pp of plugin.postProcessors ?? []) {
        const cloned = Object.assign(
          Object.create(Object.getPrototypeOf(pp) as object | null),
          pp,
          { pluginId: plugin.id },
        ) as WithPluginId<PluginPostProcessor>;
        postProcessors.push(cloned);
      }
    }
    return postProcessors;
  }

  getDialects(filter?: PluginFilterOptions): WithPluginId<PluginDialect>[] {
    const dialects: WithPluginId<PluginDialect>[] = [];
    for (const plugin of this.listPlugins(filter)) {
      for (const dialect of plugin.dialects ?? []) {
        const cloned = Object.assign(
          Object.create(Object.getPrototypeOf(dialect) as object | null),
          dialect,
          { pluginId: plugin.id },
        ) as WithPluginId<PluginDialect>;
        dialects.push(cloned);
      }
    }
    return dialects;
  }

  getDialect(
    id: string,
    filter?: PluginFilterOptions,
  ): WithPluginId<PluginDialect> | undefined {
    return this.getDialects(filter).find((d) => d.id === id);
  }

  detectDialect(
    filename: string,
    filter?: PluginFilterOptions,
  ): WithPluginId<PluginDialect> | undefined {
    const lower = filename.trim().toLowerCase();
    if (!lower) return undefined;
    for (const dialect of this.getDialects(filter)) {
      for (const ext of dialect.extensions) {
        const normalized = ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
        if (lower.endsWith(normalized)) {
          return dialect;
        }
      }
    }
    return undefined;
  }

  getSettingsSections(
    filter?: PluginFilterOptions,
  ): WithPluginId<PluginSettingsSection>[] {
    const sections: WithPluginId<PluginSettingsSection>[] = [];
    for (const plugin of this.listPlugins(filter)) {
      for (const section of plugin.settingsSections ?? []) {
        sections.push({ ...section, pluginId: plugin.id });
      }
    }
    return sections.sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

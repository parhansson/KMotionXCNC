import type {
  FlavourBaseFactory,
  FormFieldSchema,
  KmxPlugin,
  KmxPluginManifest,
  KinematicsModelRef,
  PluginKinematicsManifest,
  PluginKinematicsModel,
  PluginMachiningDataManifest,
  PluginMachiningDataProvider,
  LazyPluginLoader,
  PluginDialect,
  PluginDialectManifest,
  PluginExporter,
  PluginExporterManifest,
  PluginFilterOptions,
  PluginGenerator,
  PluginGeneratorManifest,
  PluginImporter,
  PluginImporterManifest,
  PluginPanel,
  PluginPostProcessor,
  PluginPostProcessorManifest,
  PluginRendererManifest,
  PluginRendererProvider,
  PluginRoute,
  PluginSettingsSection,
  PluginStockSimEngine,
  PluginStockSimManifest,
} from './types.js';
import { parseFlavourManifest, type FlavourManifest } from './flavour-manifest.js';

export type WithPluginId<T> = T & { pluginId: string };

const machiningKinds = new Set<PluginMachiningDataManifest['kinds'][number]>([
  'material', 'machine', 'tool', 'recipe', 'recommendation',
]);

function checkMachiningData(plugin: KmxPluginManifest | KmxPlugin, loaded: boolean) {
  const ids = new Set<string>();
  for (const p of plugin.machiningDataProviders ?? []) {
    if (!p.id.trim() || ids.has(p.id)) {
      throw new Error(`Invalid or duplicate machining data id: ${plugin.id}/${p.id}`);
    }
    ids.add(p.id);
    const { kinds, writable = [] } = p;
    const hasSave = 'save' in p && typeof p.save === 'function';
    if (!p.name.trim() || typeof p.offline !== 'boolean' ||
        !Array.isArray(kinds) || !kinds.length || kinds.some(k => !machiningKinds.has(k)) ||
        new Set(kinds).size !== kinds.length || !Array.isArray(writable) ||
        new Set(writable).size !== writable.length || writable.some(k => !kinds.includes(k)) ||
        (loaded && (!('list' in p) || typeof p.list !== 'function' || hasSave !== !!writable.length))) {
      throw new Error(`Invalid machining data capabilities: ${plugin.id}/${p.id}`);
    }
  }
}

function sameCapabilities(a: readonly string[] = [], b: readonly string[] = []) {
  return a.length === b.length && a.every(kind => b.includes(kind));
}

function matchesFilter(plugin: KmxPluginManifest | KmxPlugin, filter?: PluginFilterOptions) {
  const { enabledPluginIds, capabilities } = filter ?? {};
  return (!enabledPluginIds || enabledPluginIds.includes(plugin.id)) &&
    (!capabilities || !plugin.capabilities || plugin.capabilities.every(cap => capabilities.includes(cap)));
}

function checkModels(plugin: KmxPluginManifest | KmxPlugin, loaded: boolean) {
  if (!plugin.kinematicsModels) return;
  const ids = new Set<string>();
  for (const model of plugin.kinematicsModels) {
    if (!model.id.trim() || ids.has(model.id)) {
      throw new Error(`Invalid or duplicate kinematics id: ${plugin.id}/${model.id}`);
    }
    ids.add(model.id);
    const hasPose = 'getToolPose' in model && typeof model.getToolPose === 'function';
    const hasLinks = 'getLinkSegments' in model && typeof model.getLinkSegments === 'function';
    const caps = model.capabilities;
    if (!Array.isArray(model.parameterDefs) || model.parameterDefs.some(p => !p?.key || !Number.isFinite(p.defaultValue)) ||
        caps?.toolPose !== true || typeof caps.links !== 'boolean' || caps.input !== 'workpiece-tip' ||
        !Array.isArray(caps.axes) || !Number.isInteger(caps.simultaneousAxes) ||
        caps.simultaneousAxes < 1 || caps.simultaneousAxes > caps.axes.length ||
        new Set(caps.axes.map(a => a.name)).size !== caps.axes.length ||
        caps.axes.some(a => !/^[xyzabcuv]$/.test(a.name) || !['linear', 'rotary'].includes(a.kind) ||
          !['tool', 'head', 'table'].includes(a.target)) ||
        (loaded && (!hasPose || model.capabilities.links !== hasLinks))) {
      throw new Error(`Invalid kinematics capabilities: ${plugin.id}/${model.id}`);
    }
  }
}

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
  private readonly externalLoadedIds = new Set<string>();
  private readonly lazyPlugins = new Map<
    string,
    { manifest: KmxPluginManifest; loader: LazyPluginLoader; inflight?: Promise<KmxPlugin> }
  >();
  private readonly flavourBases = new Map<string, FlavourBaseFactory>();
  private readonly services = new Map<string, unknown>();
  private readonly listeners = new Set<() => void>();

  register(plugin: KmxPlugin): void {
    if (!plugin.id.trim()) {
      throw new Error('Plugin id must be a non-empty string');
    }
    checkModels(plugin, true);
    checkMachiningData(plugin, true);
    this.plugins.set(plugin.id, plugin);
    this.lazyPlugins.delete(plugin.id);
    if (plugin.flavourBases) {
      for (const [baseId, factory] of Object.entries(plugin.flavourBases)) {
        this.flavourBases.set(baseId.trim().toLowerCase(), factory);
      }
    }
    if (plugin.services) {
      for (const [serviceName, service] of Object.entries(plugin.services)) {
        this.services.set(serviceName.trim().toLowerCase(), service);
      }
    }
    this.notify();
  }

  /**
   * Registers a lightweight plugin manifest synchronously while deferring module loading
   * until `ensurePluginLoaded(id)` or `loadDialect/loadGenerator/loadImporter/loadExporter` is called.
   */
  registerLazyPlugin(manifest: KmxPluginManifest, loader: LazyPluginLoader): void {
    if (!manifest.id.trim()) {
      throw new Error('Lazy plugin manifest id must be a non-empty string');
    }
    if (this.plugins.has(manifest.id)) return;
    checkModels(manifest, false);
    checkMachiningData(manifest, false);
    this.lazyPlugins.set(manifest.id, { manifest, loader });
    this.notify();
  }

  /** Loads a lazy plugin if not already loaded (deduplicates concurrent loads). */
  async ensurePluginLoaded(pluginId: string): Promise<KmxPlugin | undefined> {
    const existing = this.plugins.get(pluginId);
    if (existing) return existing;
    const entry = this.lazyPlugins.get(pluginId);
    if (!entry) return undefined;
    if (!entry.inflight) {
      entry.inflight = entry.loader().then((loaded) => {
        const declaredProviders = entry.manifest.machiningDataProviders ?? [];
        const providers = loaded.machiningDataProviders ?? [];
        if (declaredProviders.length || providers.length) {
          if (loaded.id !== pluginId || providers.length !== declaredProviders.length ||
              !sameCapabilities(entry.manifest.capabilities, loaded.capabilities)) {
            throw new Error(`Machining data manifest mismatch: ${pluginId}`);
          }
          for (const declared of declaredProviders) {
            const p = providers.find(candidate => candidate.id === declared.id);
            if (!p || p.name !== declared.name || p.offline !== declared.offline ||
                !sameCapabilities(declared.kinds, p.kinds) || !sameCapabilities(declared.writable, p.writable)) {
              throw new Error(`Machining data manifest mismatch: ${pluginId}/${declared.id}`);
            }
          }
        }
        if (entry.manifest.kinematicsModels || loaded.kinematicsModels) {
          if (loaded.id !== pluginId) throw new Error(`Unexpected kinematics provider: ${loaded.id}`);
          for (const declared of entry.manifest.kinematicsModels ?? []) {
            const model = loaded.kinematicsModels?.find(m => m.id === declared.id);
            const caps = model?.capabilities;
            const expected = declared.capabilities;
            if (!caps || caps.links !== expected.links || caps.simultaneousAxes !== expected.simultaneousAxes ||
                caps.axes?.length !== expected.axes.length || expected.axes.some((axis, i) =>
                  axis.name !== caps.axes[i]?.name || axis.kind !== caps.axes[i]?.kind ||
                  axis.target !== caps.axes[i]?.target)) {
              throw new Error(`Kinematics manifest mismatch: ${pluginId}/${declared.id}`);
            }
          }
        }
        this.register(loaded);
        return loaded;
      });
    }
    return entry.inflight;
  }

  isPluginLoaded(pluginId: string): boolean {
    return this.plugins.has(pluginId) || this.externalLoadedIds.has(pluginId);
  }

  /**
   * Marks a lazy plugin as loaded when its code was imported in an isolated runtime
   * (e.g. a dedicated Web Worker) without duplicating module parsing on the main thread.
   */
  markPluginLoaded(pluginId: string): void {
    if (!pluginId || this.isPluginLoaded(pluginId)) return;
    this.externalLoadedIds.add(pluginId);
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

  /** Registers a named shared service (e.g. `'cad-kernel'`) consumable by other plugins without cross-imports. */
  registerService<T = unknown>(name: string, service: T): void {
    const key = name.trim().toLowerCase();
    if (!key) throw new Error('Service name must be a non-empty string');
    this.services.set(key, service);
    this.notify();
  }

  /** Returns an already-loaded service by name, or `undefined` if not yet loaded. */
  getService<T = unknown>(name: string): T | undefined {
    return this.services.get(name.trim().toLowerCase()) as T | undefined;
  }

  /** True if a service is already registered OR advertised by a lazy plugin manifest. */
  hasService(name: string): boolean {
    const key = name.trim().toLowerCase();
    if (this.services.has(key)) return true;
    for (const { manifest } of this.lazyPlugins.values()) {
      if (manifest.services?.some((s) => s.trim().toLowerCase() === key)) {
        return true;
      }
    }
    return false;
  }

  /** Lists all available service names (loaded + lazy-manifest advertised). */
  listServices(): string[] {
    const names = new Set<string>(this.services.keys());
    for (const { manifest } of this.lazyPlugins.values()) {
      for (const s of manifest.services ?? []) {
        const key = s.trim().toLowerCase();
        if (key) names.add(key);
      }
    }
    return Array.from(names);
  }

  /** Lazily loads the plugin advertising `name` (if needed) and returns the service instance. */
  async loadService<T = unknown>(name: string): Promise<T | undefined> {
    const key = name.trim().toLowerCase();
    const existing = this.services.get(key);
    if (existing !== undefined) return existing as T;
    for (const [pluginId, { manifest }] of this.lazyPlugins.entries()) {
      if (manifest.services?.some((s) => s.trim().toLowerCase() === key)) {
        await this.ensurePluginLoaded(pluginId);
        return this.services.get(key) as T | undefined;
      }
    }
    return undefined;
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
    const removedLoaded = this.plugins.delete(pluginId);
    const removedLazy = this.lazyPlugins.delete(pluginId);
    const removedExt = this.externalLoadedIds.delete(pluginId);
    if (removedLoaded || removedLazy || removedExt) {
      this.notify();
    }
    return removedLoaded || removedLazy || removedExt;
  }

  getPlugin(pluginId: string): KmxPlugin | undefined {
    return this.plugins.get(pluginId);
  }

  hasPlugin(pluginId: string): boolean {
    return this.plugins.has(pluginId);
  }

  /** Inventory without executing lazy loaders. */
  listPluginDescriptors(): readonly (KmxPlugin | KmxPluginManifest)[] {
    return [...this.plugins.values(), ...Array.from(this.lazyPlugins.values(), entry => entry.manifest)];
  }

  listPlugins(filter?: PluginFilterOptions): KmxPlugin[] {
    const all = Array.from(this.plugins.values());
    if (!filter) {
      return all;
    }

    return all.filter(plugin => matchesFilter(plugin, filter));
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

  getImporters(filter?: PluginFilterOptions): WithPluginId<PluginImporter>[] {
    const importers: WithPluginId<PluginImporter>[] = [];
    for (const plugin of this.listPlugins(filter)) {
      for (const imp of plugin.importers ?? []) {
        importers.push({ ...imp, pluginId: plugin.id });
      }
    }
    return importers;
  }

  getExporters(filter?: PluginFilterOptions): WithPluginId<PluginExporter>[] {
    const exporters: WithPluginId<PluginExporter>[] = [];
    for (const plugin of this.listPlugins(filter)) {
      for (const exp of plugin.exporters ?? []) {
        exporters.push({ ...exp, pluginId: plugin.id });
      }
    }
    return exporters;
  }

  /** Lists all importer manifests across both loaded and lazy-registered plugins. */
  getImporterManifests(filter?: PluginFilterOptions): WithPluginId<PluginImporterManifest>[] {
    const out: WithPluginId<PluginImporterManifest>[] = [];
    const seen = new Set<string>();
    for (const imp of this.getImporters(filter)) {
      seen.add(imp.id);
      out.push({
        id: imp.id,
        name: imp.name,
        ...(imp.description ? { description: imp.description } : {}),
        extensions: imp.extensions,
        inputKind: imp.inputKind,
        pluginId: imp.pluginId,
      });
    }
    for (const { manifest } of this.lazyPlugins.values()) {
      for (const imp of manifest.importers ?? []) {
        if (!seen.has(imp.id)) {
          seen.add(imp.id);
          out.push({ ...imp, pluginId: manifest.id });
        }
      }
    }
    return out;
  }

  /** Lists all exporter manifests across both loaded and lazy-registered plugins. */
  getExporterManifests(filter?: PluginFilterOptions): WithPluginId<PluginExporterManifest>[] {
    const out: WithPluginId<PluginExporterManifest>[] = [];
    const seen = new Set<string>();
    for (const exp of this.getExporters(filter)) {
      seen.add(exp.id);
      out.push({
        id: exp.id,
        name: exp.name,
        ...(exp.description ? { description: exp.description } : {}),
        extension: exp.extension,
        mimeType: exp.mimeType,
        pluginId: exp.pluginId,
      });
    }
    for (const { manifest } of this.lazyPlugins.values()) {
      for (const exp of manifest.exporters ?? []) {
        if (!seen.has(exp.id)) {
          seen.add(exp.id);
          out.push({ ...exp, pluginId: manifest.id });
        }
      }
    }
    return out;
  }

  /** Lists all generator manifests across both loaded and lazy-registered plugins. */
  getGeneratorManifests(filter?: PluginFilterOptions): WithPluginId<PluginGeneratorManifest>[] {
    const out: WithPluginId<PluginGeneratorManifest>[] = [];
    const seen = new Set<string>();
    for (const gen of this.getGenerators(filter)) {
      seen.add(gen.id);
      out.push({
        id: gen.id,
        name: gen.name,
        ...(gen.description ? { description: gen.description } : {}),
        ...(gen.category ? { category: gen.category } : {}),
        pluginId: gen.pluginId,
      });
    }
    for (const { manifest } of this.lazyPlugins.values()) {
      for (const gen of manifest.generators ?? []) {
        if (!seen.has(gen.id)) {
          seen.add(gen.id);
          out.push({ ...gen, pluginId: manifest.id });
        }
      }
    }
    return out;
  }

  /** Lists all dialect manifests across both loaded and lazy-registered plugins. */
  getDialectManifests(filter?: PluginFilterOptions): WithPluginId<PluginDialectManifest>[] {
    const out: WithPluginId<PluginDialectManifest>[] = [];
    const seen = new Set<string>();
    for (const d of this.getDialects(filter)) {
      seen.add(d.id);
      out.push({
        id: d.id,
        name: d.name,
        ...(d.badge ? { badge: d.badge } : {}),
        ...(d.nativeTarget !== undefined ? { nativeTarget: d.nativeTarget } : {}),
        extensions: d.extensions,
        ...(d.stockSupport ? { stockSupport: d.stockSupport } : {}),
        pluginId: d.pluginId,
      });
    }
    for (const { manifest } of this.lazyPlugins.values()) {
      for (const d of manifest.dialects ?? []) {
        if (!seen.has(d.id)) {
          seen.add(d.id);
          out.push({ ...d, pluginId: manifest.id });
        }
      }
    }
    return out;
  }

  /** Lists all postprocessor manifests across both loaded and lazy-registered plugins. */
  getPostProcessorManifests(
    filter?: PluginFilterOptions,
  ): WithPluginId<PluginPostProcessorManifest>[] {
    const out: WithPluginId<PluginPostProcessorManifest>[] = [];
    const seen = new Set<string>();
    for (const pp of this.getPostProcessors(filter)) {
      seen.add(pp.id);
      out.push({
        id: pp.id,
        name: pp.name,
        ...(pp.description ? { description: pp.description } : {}),
        ...(pp.dialect ? { dialect: pp.dialect } : {}),
        ...(pp.processType ? { processType: pp.processType } : {}),
        ...(pp.supportsNativeMirroring !== undefined
          ? { supportsNativeMirroring: pp.supportsNativeMirroring }
          : {}),
        ...(pp.fileExtension ? { fileExtension: pp.fileExtension } : {}),
        pluginId: pp.pluginId,
      });
    }
    for (const { manifest } of this.lazyPlugins.values()) {
      for (const pp of manifest.postProcessors ?? []) {
        if (!seen.has(pp.id)) {
          seen.add(pp.id);
          out.push({ ...pp, pluginId: manifest.id });
        }
      }
    }
    return out;
  }

  detectDialectManifest(
    filename: string,
    filter?: PluginFilterOptions,
  ): WithPluginId<PluginDialectManifest> | undefined {
    const lower = filename.trim().toLowerCase();
    if (!lower) return undefined;
    for (const dialect of this.getDialectManifests(filter)) {
      for (const ext of dialect.extensions) {
        const normalized = ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
        if (lower.endsWith(normalized)) return dialect;
      }
    }
    return undefined;
  }

  detectImporterManifest(
    filename: string,
    filter?: PluginFilterOptions,
  ): WithPluginId<PluginImporterManifest> | undefined {
    const lower = filename.trim().toLowerCase();
    if (!lower) return undefined;
    for (const imp of this.getImporterManifests(filter)) {
      for (const ext of imp.extensions) {
        const normalized = ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
        if (lower.endsWith(normalized)) return imp;
      }
    }
    return undefined;
  }

  async loadImporter(id: string): Promise<WithPluginId<PluginImporter> | undefined> {
    const loaded = this.getImporters().find((i) => i.id === id);
    if (loaded) return loaded;
    const manifest = this.getImporterManifests().find((i) => i.id === id);
    if (!manifest) return undefined;
    await this.ensurePluginLoaded(manifest.pluginId);
    return this.getImporters().find((i) => i.id === id);
  }

  async loadExporter(id: string): Promise<WithPluginId<PluginExporter> | undefined> {
    const loaded = this.getExporters().find((e) => e.id === id);
    if (loaded) return loaded;
    const manifest = this.getExporterManifests().find((e) => e.id === id);
    if (!manifest) return undefined;
    await this.ensurePluginLoaded(manifest.pluginId);
    return this.getExporters().find((e) => e.id === id);
  }

  async loadGenerator(id: string): Promise<WithPluginId<PluginGenerator> | undefined> {
    const loaded = this.getGenerators().find((g) => g.id === id);
    if (loaded) return loaded;
    const manifest = this.getGeneratorManifests().find((g) => g.id === id);
    if (!manifest) return undefined;
    await this.ensurePluginLoaded(manifest.pluginId);
    return this.getGenerators().find((g) => g.id === id);
  }

  async loadDialect(id: string): Promise<WithPluginId<PluginDialect> | undefined> {
    const loaded = this.getDialect(id);
    if (loaded) return loaded;
    const manifest = this.getDialectManifests().find((d) => d.id === id);
    if (!manifest) return undefined;
    await this.ensurePluginLoaded(manifest.pluginId);
    return this.getDialect(id);
  }

  async loadDialectForFile(filename: string): Promise<WithPluginId<PluginDialect> | undefined> {
    const loaded = this.detectDialect(filename);
    if (loaded) return loaded;
    const manifest = this.detectDialectManifest(filename);
    if (!manifest) return undefined;
    await this.ensurePluginLoaded(manifest.pluginId);
    return this.getDialect(manifest.id);
  }

  async loadPostProcessor(id: string): Promise<WithPluginId<PluginPostProcessor> | undefined> {
    const loaded = this.getPostProcessors().find((p) => p.id === id);
    if (loaded) return loaded;
    const manifest = this.getPostProcessorManifests().find((p) => p.id === id);
    if (!manifest) return undefined;
    await this.ensurePluginLoaded(manifest.pluginId);
    return this.getPostProcessors().find((p) => p.id === id);
  }

  getMachiningDataManifests(filter?: PluginFilterOptions): WithPluginId<PluginMachiningDataManifest>[] {
    const out: WithPluginId<PluginMachiningDataManifest>[] = [];
    const append = (plugin: KmxPlugin | KmxPluginManifest) => {
      if (!matchesFilter(plugin, filter)) return;
      for (const { id, name, kinds, offline, writable } of plugin.machiningDataProviders ?? []) {
        out.push({ pluginId: plugin.id, id, name, kinds, offline, ...(writable ? { writable } : {}) });
      }
    };
    for (const plugin of this.plugins.values()) append(plugin);
    for (const { manifest } of this.lazyPlugins.values()) append(manifest);
    return out;
  }

  async loadMachiningDataProvider(
    { pluginId, id }: { pluginId: string; id: string },
    filter?: PluginFilterOptions,
  ): Promise<PluginMachiningDataProvider | undefined> {
    const plugin = this.plugins.get(pluginId) ?? this.lazyPlugins.get(pluginId)?.manifest;
    if (!plugin || !matchesFilter(plugin, filter) ||
        !plugin.machiningDataProviders?.some(p => p.id === id)) return undefined;
    const loaded = await this.ensurePluginLoaded(pluginId);
    return loaded?.machiningDataProviders?.find(p => p.id === id);
  }

  /** Metadata only, including unloaded models. Never copy callbacks into worker messages. */
  getKinematicsManifests(): WithPluginId<PluginKinematicsManifest>[] {
    const out: WithPluginId<PluginKinematicsManifest>[] = [];
    const append = (plugin: KmxPlugin | KmxPluginManifest) => {
      for (const m of plugin.kinematicsModels ?? []) {
        const { id, label, shortLabel, description, category, parameterDefs, capabilities } = m;
        out.push({ pluginId: plugin.id, id, label, shortLabel, description, category, parameterDefs, capabilities,
          ...(m.entryUrl ? { entryUrl: m.entryUrl } : {}) });
      }
    };
    for (const plugin of this.plugins.values()) append(plugin);
    for (const { manifest } of this.lazyPlugins.values()) append(manifest);
    return out;
  }

  /** Resolve once per job, not per sample. Never substitute a different model. */
  async loadKinematicsModel({ pluginId, id }: KinematicsModelRef): Promise<PluginKinematicsModel> {
    const lazy = this.lazyPlugins.get(pluginId);
    if (lazy && !lazy.manifest.kinematicsModels?.some(m => m.id === id)) {
      throw new Error(`Unknown kinematics model: ${pluginId}/${id}`);
    }
    const plugin = await this.ensurePluginLoaded(pluginId);
    const model = plugin?.kinematicsModels?.find(m => m.id === id);
    if (!model) throw new Error(`Unknown kinematics model: ${pluginId}/${id}`);
    return model;
  }

  getStockSimEngines(
    filter?: PluginFilterOptions,
  ): WithPluginId<PluginStockSimEngine>[] {
    const engines: WithPluginId<PluginStockSimEngine>[] = [];
    for (const plugin of this.listPlugins(filter)) {
      for (const engine of plugin.stockSimEngines ?? []) {
        engines.push({ ...engine, pluginId: plugin.id });
      }
    }
    return engines;
  }

  getStockSimEngine(id: string): WithPluginId<PluginStockSimEngine> | undefined {
    return this.getStockSimEngines().find((e) => e.id === id);
  }

  getStockSimManifests(
    filter?: PluginFilterOptions,
  ): WithPluginId<PluginStockSimManifest>[] {
    const seen = new Set<string>();
    const out: WithPluginId<PluginStockSimManifest>[] = [];
    for (const plugin of this.listPlugins(filter)) {
      for (const engine of plugin.stockSimEngines ?? []) {
        if (seen.has(engine.id)) continue;
        seen.add(engine.id);
        out.push({
          id: engine.id,
          label: engine.label,
          shortLabel: engine.shortLabel,
          description: engine.description,
          capabilities: engine.capabilities,
          qualityResolutions: engine.qualityResolutions,
          ...(engine.entryUrl ? { entryUrl: engine.entryUrl } : {}),
          pluginId: plugin.id,
        });
      }
    }
    for (const { manifest } of this.lazyPlugins.values()) {
      for (const engine of manifest.stockSimEngines ?? []) {
        if (seen.has(engine.id)) continue;
        seen.add(engine.id);
        out.push({
          ...engine,
          ...(engine.entryUrl ?? manifest.entryUrl
            ? { entryUrl: engine.entryUrl ?? manifest.entryUrl }
            : {}),
          pluginId: manifest.id,
        });
      }
    }
    return out;
  }

  async loadStockSimEngine(
    id: string,
  ): Promise<WithPluginId<PluginStockSimEngine> | undefined> {
    const loaded = this.getStockSimEngine(id);
    if (loaded) return loaded;
    const manifest = this.getStockSimManifests().find((e) => e.id === id);
    if (!manifest) return undefined;
    await this.ensurePluginLoaded(manifest.pluginId);
    return this.getStockSimEngine(id);
  }

  getRenderers(
    filter?: PluginFilterOptions,
  ): WithPluginId<PluginRendererProvider>[] {
    const renderers: WithPluginId<PluginRendererProvider>[] = [];
    for (const plugin of this.listPlugins(filter)) {
      for (const renderer of plugin.renderers ?? []) {
        renderers.push({ ...renderer, pluginId: plugin.id });
      }
    }
    return renderers;
  }

  getRenderer(id: string): WithPluginId<PluginRendererProvider> | undefined {
    return this.getRenderers().find((r) => r.id === id);
  }

  getRendererManifests(
    filter?: PluginFilterOptions,
  ): WithPluginId<PluginRendererManifest>[] {
    const seen = new Set<string>();
    const out: WithPluginId<PluginRendererManifest>[] = [];
    for (const plugin of this.listPlugins(filter)) {
      for (const r of plugin.renderers ?? []) {
        if (seen.has(r.id)) continue;
        seen.add(r.id);
        out.push({
          id: r.id,
          label: r.label,
          shortLabel: r.shortLabel,
          description: r.description,
          backend: r.backend,
          status: r.status,
          pluginId: plugin.id,
        });
      }
    }
    for (const { manifest } of this.lazyPlugins.values()) {
      for (const r of manifest.renderers ?? []) {
        if (seen.has(r.id)) continue;
        seen.add(r.id);
        out.push({ ...r, pluginId: manifest.id });
      }
    }
    return out;
  }

  async loadRenderer(
    id: string,
  ): Promise<WithPluginId<PluginRendererProvider> | undefined> {
    const loaded = this.getRenderer(id);
    if (loaded) return loaded;
    const manifest = this.getRendererManifests().find((r) => r.id === id);
    if (!manifest) return undefined;
    await this.ensurePluginLoaded(manifest.pluginId);
    return this.getRenderer(id);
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

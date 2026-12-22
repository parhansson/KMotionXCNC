import { expect, it, vi } from 'vitest';
import { PluginRegistry } from './registry.js';
import type { KmxPlugin, PluginMachiningDataManifest, PluginMachiningDataProvider } from './types.js';

const data: PluginMachiningDataManifest = {
  id: 'catalog', name: 'Catalog', kinds: ['tool', 'recipe', 'recommendation'],
  writable: ['recipe', 'recommendation'], offline: true,
};
const provider: PluginMachiningDataProvider = {
  ...data, list: async () => [], save: async () => {},
};
const plugin = { id: 'shop', name: 'Shop', version: '1', capabilities: ['mill'] };
const manifest = { ...plugin, machiningDataProviders: [data] };
const loaded = { ...plugin, machiningDataProviders: [provider] };
const ref = { pluginId: plugin.id, id: data.id };

it('discovers metadata only and loads the qualified provider once', async () => {
  const registry = new PluginRegistry();
  const loader = vi.fn(async () => loaded);
  registry.registerLazyPlugin(manifest, loader);
  expect(registry.listPluginDescriptors()).toEqual([manifest]);
  const expected = [{ ...data, pluginId: plugin.id }];
  expect(registry.getMachiningDataManifests()).toStrictEqual(expected);
  expect(await registry.loadMachiningDataProvider({ ...ref, id: 'missing' })).toBeUndefined();
  for (const filter of [{ enabledPluginIds: [] }, { capabilities: ['laser'] }]) {
    expect(registry.getMachiningDataManifests(filter)).toEqual([]);
    expect(await registry.loadMachiningDataProvider(ref, filter)).toBeUndefined();
  }
  expect(loader).not.toHaveBeenCalled();
  const results = await Promise.all([registry.loadMachiningDataProvider(ref), registry.loadMachiningDataProvider(ref)]);
  expect(loader).toHaveBeenCalledTimes(1);
  for (const result of results) expect(result).toBe(provider);
  expect(registry.getMachiningDataManifests()).toStrictEqual(expected);
  expect(await registry.loadMachiningDataProvider(ref, { enabledPluginIds: [] })).toBeUndefined();
  const other = { ...provider };
  registry.register({ ...plugin, id: 'other', machiningDataProviders: [other] });
  expect(registry.listPluginDescriptors().map(p => p.id)).toEqual(['shop', 'other']);
  expect(registry.getMachiningDataManifests()).toHaveLength(2);
  expect(await registry.loadMachiningDataProvider({ ...ref, pluginId: 'other' })).toBe(other);
});

it('rejects duplicate ids, malformed kinds and inconsistent write support', () => {
  const registry = new PluginRegistry();
  expect(() => registry.registerLazyPlugin({ ...plugin, machiningDataProviders: [data, data] },
    async () => loaded)).toThrow(/duplicate/);
  expect(() => registry.register({ ...plugin, machiningDataProviders: [provider, provider] })).toThrow(/duplicate/);
  for (const patch of [
    { kinds: [] }, { kinds: ['recipe', 'recipe'] }, { kinds: ['unknown'] },
    { writable: ['material'] }, { writable: [] }, { save: undefined }, { list: undefined },
  ]) {
    const invalid = { ...provider, ...patch } as PluginMachiningDataProvider;
    expect(() => registry.register({ ...plugin, machiningDataProviders: [invalid] })).toThrow(/capabilities/);
  }
});

it('rejects lazy identity and capability drift before registration', async () => {
  const variants: KmxPlugin[] = [
    { ...loaded, id: 'wrong' }, { ...loaded, capabilities: [] }, plugin,
    { ...loaded, machiningDataProviders: [provider, { ...provider, id: 'extra' }] },
    ...[{ id: 'wrong' }, { offline: false }, { kinds: ['recipe', 'recommendation'] as const },
      { writable: ['tool'] as const }].map(patch => ({
      ...plugin, machiningDataProviders: [{ ...provider, ...patch }],
    })),
  ];
  for (const variant of variants) {
    const registry = new PluginRegistry();
    registry.registerLazyPlugin(manifest, async () => variant);
    await expect(registry.loadMachiningDataProvider(ref)).rejects.toThrow(/manifest mismatch/);
    expect(registry.listPlugins()).toEqual([]);
  }
});

import { DEFAULT_MILL_PRESETS, EXAMPLE_RECIPES, cuttingPresetSchema } from '@kmxcnc/cam-engine';
import { PluginRegistry } from '@kmxcnc/plugin-sdk';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadCuttingPresets, saveCuttingPresets, saveGlobalToolLibrary } from './global-tool-library-storage';
import { localMachiningDataPlugin } from './local-machining-data';

const provider = localMachiningDataPlugin.machiningDataProviders![0]!;
const machine = {
  id: 'test', name: 'Test', revision: 'initial',
  data: { maxRpm: 1000, maxFeed: 200, coolant: [] },
};

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory());
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('advertises an offline provider through the registry', async () => {
  const registry = new PluginRegistry();
  registry.register(localMachiningDataPlugin);
  const [manifest] = registry.getMachiningDataManifests();
  expect(manifest).toMatchObject({
    offline: true, kinds: ['material', 'machine', 'tool', 'recipe', 'recommendation'],
    writable: ['material', 'machine', 'recommendation'],
  });
  expect(await registry.loadMachiningDataProvider(manifest!)).toBe(provider);
});

it('upgrades v2 without restoring deleted materials or losing machine settings', async () => {
  const material = { id: 'hardwood', name: 'Oak', revision: 'edited', data: { group: 'Wood' } };
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open('kmxcnc-machining-data', 2);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('material', { keyPath: 'id' }).add(material);
      request.result.createObjectStore('machine', { keyPath: 'id' }).add({
        ...machine, data: { ...machine.data, coolant: ['off', 'mist'] },
      });
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => { request.result.close(); resolve(); };
  });
  expect(await provider.list('material')).toEqual([material]);
  // Read storage directly: the schema also strips 'off' on read.
  const stored = await new Promise<unknown>((resolve, reject) => {
    const request = indexedDB.open('kmxcnc-machining-data', 3);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const read = request.result.transaction('machine').objectStore('machine').get(machine.id);
      read.onsuccess = () => resolve(read.result);
      read.onerror = () => reject(read.error);
      request.result.close();
    };
  });
  expect(stored).toEqual({ ...machine, data: { ...machine.data, coolant: ['mist'] } });
  expect(await provider.list('recommendation')).toHaveLength(6);
});

it('seeds editable Ø6 recommendations once with the original cutting inputs', async () => {
  const rows = await provider.list('recommendation');
  expect(rows).toHaveLength(6);
  for (const recipe of EXAMPLE_RECIPES) {
    expect(rows).toContainEqual(expect.objectContaining({ data: expect.objectContaining({
      material: recipe.material, cutterMaterial: recipe.cutterMaterial, toolType: 'flat',
      minDiameter: 6, maxDiameter: 6, vc: expect.any(Number), fz: expect.any(Number),
    }) }));
  }
  const first = rows[0] as { id: string; revision: string; data: { vc: number; fz: number } };
  expect(first.data).toMatchObject({ material: 'Aluminum 6061', cutterMaterial: 'carbide', vc: 150, fz: 0.04 });
  await provider.save!('recommendation', { ...first, data: { ...first.data, vc: 120 } });
  expect((await provider.list('recommendation'))[0]).toMatchObject({ data: { vc: 120 }, revision: expect.not.stringMatching(/^1$/) });
  await provider.remove!('recommendation', first.id);
  expect(await provider.list('recommendation')).toHaveLength(5);
});

it('persists edits by id and issues fresh revisions', async () => {
  expect(await provider.list('machine')).toEqual([]);
  const materials = await provider.list('material');
  expect(materials.length).toBeGreaterThan(0);
  const first = materials[0] as { id: string; revision: string };
  await provider.save!('material', { ...first, name: 'Edited' });
  const updated = await provider.list('material');
  expect(updated).toHaveLength(materials.length);
  expect(updated[0]).toMatchObject({ id: first.id, name: 'Edited', revision: expect.any(String) });
  expect(updated[0]).not.toMatchObject({ revision: first.revision });
  await provider.save!('machine', machine);
  expect(await provider.list('machine')).toEqual([{ ...machine, revision: expect.any(String) }]);
  await provider.remove!('machine', machine.id);
  expect(await provider.list('machine')).toEqual([]);
  await expect(provider.remove!('recipe', 'a')).rejects.toThrow(/read-only/i);
});

it('upgrades a v2 library once without replacing laser settings, edits or re-adding deleted recipes', async () => {
  const laser = cuttingPresetSchema.parse({ id: 'my-laser', name: 'Paper', processType: 'laser', material: 'Paper',
    laserPpi: 407, laserPowerPct: 72, feedRate: 992, passes: 2 });
  const edited = { ...EXAMPLE_RECIPES[0]!, feedRate: 123 };
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open('kmxcnc-tool-library', 2);
    request.onupgradeneeded = () => request.result.createObjectStore('presets').put([laser, edited], 'global');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => { request.result.close(); resolve(); };
  });
  expect(await loadCuttingPresets()).toEqual([laser, edited, ...EXAMPLE_RECIPES.slice(1)]);
  await saveCuttingPresets([laser]);
  expect(await loadCuttingPresets()).toEqual([laser]);
});

it('rejects invalid records, read-only writes and cancelled reads', async () => {
  await expect(provider.save!('machine', { ...machine, data: {} })).rejects.toThrow();
  await expect(provider.save!('tool', machine)).rejects.toThrow(/read-only/i);
  await expect(provider.list('recipe', AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
  expect(await provider.list('machine')).toEqual([]);
});

it('reports failed commits and unavailable storage', async () => {
  const put = IDBObjectStore.prototype.put;
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (this: IDBObjectStore, value) {
    const request = put.call(this, value);
    request.onsuccess = () => this.transaction.abort();
    return request;
  });
  await expect(provider.save!('machine', machine)).rejects.toThrow();
  expect(await provider.list('machine')).toEqual([]);
  vi.stubGlobal('indexedDB', undefined);
  await expect(provider.save!('machine', machine)).rejects.toThrow(/IndexedDB/);
  await expect(provider.list('material')).rejects.toThrow(/IndexedDB/);
});

it('reads global tools with stable content revisions and respects an intentionally empty preset library', async () => {
  const defaults = await provider.list('recipe');
  expect(defaults).toHaveLength(DEFAULT_MILL_PRESETS.length);
  await saveCuttingPresets(DEFAULT_MILL_PRESETS);
  expect(await provider.list('recipe')).toEqual(defaults);
  await saveCuttingPresets([]);
  expect(await provider.list('recipe')).toEqual([]);
  const tool = { number: 7, type: 'flat' as const, diameter: 6, length: 40 };
  await saveGlobalToolLibrary([tool]);
  const original = await provider.list('tool');
  expect(original).toEqual([{ id: '7', name: 'T7', revision: expect.any(String), data: tool }]);
  expect(await provider.list('tool')).toEqual(original);
  await saveGlobalToolLibrary([{ ...tool, diameter: 8 }]);
  const [changed] = await provider.list('tool');
  expect(changed).not.toMatchObject({ revision: (original[0] as { revision: string }).revision });
});

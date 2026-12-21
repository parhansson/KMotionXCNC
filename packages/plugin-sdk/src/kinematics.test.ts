import { expect, it, vi } from 'vitest';
import {
  PluginRegistry, createExternalPluginSdk, type PluginKinematicsManifest, type PluginKinematicsModel,
} from './index.js';

const manifest: PluginKinematicsManifest = {
  id: 'Cartesian', category: 'custom', label: 'Fixture', shortLabel: 'F',
  description: 'Synthetic orientation', parameterDefs: [],
  capabilities: { toolPose: true, links: false, input: 'workpiece-tip', simultaneousAxes: 1,
    axes: [{ name: 'x', kind: 'linear', target: 'tool' }] },
};
const model: PluginKinematicsModel = {
  ...manifest, getToolPose: tip => ({ tip, axis: { x: 1, y: 0, z: 0 } }),
};
const provider = { id: 'fixture', name: 'Fixture', version: '1' };
const ref = { pluginId: provider.id, id: manifest.id };

it('discovers serializable metadata and resolves a lazy provider once via the host SDK', async () => {
  const registry = new PluginRegistry();
  const load = vi.fn(async () => ({ ...provider, kinematicsModels: [model] }));
  registry.registerLazyPlugin({ ...provider, kinematicsModels: [manifest] }, load);
  const sdk = createExternalPluginSdk({ registry });
  const before = structuredClone(registry.getKinematicsManifests());
  expect(before).toEqual([{ ...manifest, pluginId: provider.id }]);
  await expect(sdk.loadKinematicsModel!({ ...ref, id: 'missing' })).rejects.toThrow(/Unknown/);
  expect(load).not.toHaveBeenCalled();
  const [a, b] = await Promise.all([sdk.loadKinematicsModel!(ref), sdk.loadKinematicsModel!(ref)]);
  expect(a).toBe(b);
  expect(load).toHaveBeenCalledTimes(1);
  expect(structuredClone(registry.getKinematicsManifests())).toEqual(before);
});

it('keeps matching ids separate and never falls back to another provider', async () => {
  const registry = new PluginRegistry();
  registry.register({ ...provider, kinematicsModels: [model] });
  registry.register({ ...provider, id: 'other', kinematicsModels: [{ ...model, label: 'Other' }] });
  expect((await registry.loadKinematicsModel(ref)).label).toBe('Fixture');
  await expect(registry.loadKinematicsModel({ ...ref, pluginId: 'absent' })).rejects.toThrow(/Unknown/);
  expect(() => registry.register({ ...provider, kinematicsModels: [model, model] })).toThrow(/duplicate/);
  expect(() => registry.register({ ...provider, kinematicsModels: [{
    ...model, capabilities: { ...model.capabilities, links: true },
  }] })).toThrow(/capabilities/);
});

it('rejects a lazy model missing from the loaded module before registering it', async () => {
  const registry = new PluginRegistry();
  registry.registerLazyPlugin({ ...provider, kinematicsModels: [manifest] }, async () => provider);
  await expect(registry.loadKinematicsModel(ref)).rejects.toThrow(/mismatch/);
  expect(registry.isPluginLoaded(provider.id)).toBe(false);
});

it('rejects duplicate axes and more simultaneous axes than declared', () => {
  const registry = new PluginRegistry();
  for (const patch of [{ axes: [...manifest.capabilities.axes, ...manifest.capabilities.axes] }, { simultaneousAxes: 2 }]) {
    expect(() => registry.register({ ...provider, kinematicsModels: [{
      ...model, capabilities: { ...manifest.capabilities, ...patch },
    }] })).toThrow(/capabilities/);
  }
});

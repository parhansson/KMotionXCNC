import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { createExternalPluginSdk, PluginRegistry, type KmxPlugin } from './index.js';

it('loads the built simulation provider without a machine plugin or connection', async () => {
  const path = resolve('apps/web/public/plugins/kinematics/generic');
  const manifest = JSON.parse(readFileSync(resolve(path, 'plugin.json'), 'utf8'));
  const registry = new PluginRegistry();
  const sdk = createExternalPluginSdk({ registry });
  registry.registerLazyPlugin(manifest, async () => {
    const mod = await import(/* @vite-ignore */ pathToFileURL(resolve(path, manifest.entry)).href);
    return mod.default(sdk) as KmxPlugin;
  });
  const ref = registry.getKinematicsManifests().find(m => m.id === 'table-ac')!;
  expect(ref.capabilities.simultaneousAxes).toBe(5);
  const model = await sdk.loadKinematicsModel!(ref);
  const { prepareMotion, evaluateMotion } = sdk.machiningGeometry!;
  const start = { x: 1, y: 2, z: 3, a: 0 };
  const motion = prepareMotion({
    type: 'line', layer: 'test', kind: 'cut', start, end: { ...start, a: 1080 },
  });
  expect(model.getToolPose(evaluateMotion(motion, 1 / 12), {}).axis.y).toBeCloseTo(1);
  expect(model.getToolPose(evaluateMotion(motion, 0.5), {}).axis.z).toBeCloseTo(-1);
});

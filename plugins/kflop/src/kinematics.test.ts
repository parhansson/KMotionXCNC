import { expect, it } from 'vitest';
import { KINEMATICS_MODELS, createDefaultKinematicsConfig, getKinematicsToolPose } from '@kmxcnc/cnc-core';
import { PluginRegistry, createExternalPluginSdk } from '@kmxcnc/plugin-sdk';
import { kflopPlugin } from './plugin.js';

it('advertises every native model and preserves its parameters, poses and optional links', async () => {
  const registry = new PluginRegistry();
  registry.register(kflopPlugin);
  const manifests = structuredClone(registry.getKinematicsManifests());
  expect(manifests.map(m => m.id)).toEqual(KINEMATICS_MODELS.map(m => m.id));
  const pos = { x: 100, y: 80, z: 2, a: 31, b: -42, c: 72 };
  for (const native of KINEMATICS_MODELS) {
    const ref = manifests.find(m => m.id === native.id)!;
    const model = await registry.loadKinematicsModel(ref);
    const config = createDefaultKinematicsConfig(native.id);
    expect(ref.parameterDefs).toEqual(native.parameterDefs);
    expect(ref.capabilities.links).toBe(!!native.getLinkSegments);
    expect(model.getToolPose(pos, config.params)).toEqual(getKinematicsToolPose(config, pos));
    expect(model.getLinkSegments?.(pos, config.params)).toEqual(native.getLinkSegments?.(pos, config.params));
  }
});

it('evaluates a table at an intermediate angle even though the endpoint axes coincide', async () => {
  const registry = new PluginRegistry();
  registry.register(kflopPlugin);
  const sdk = createExternalPluginSdk({ registry });
  const model = await sdk.loadKinematicsModel!({ pluginId: kflopPlugin.id, id: '5AxisTableAC' });
  const { prepareMotion, evaluateMotion } = sdk.machiningGeometry!;
  const pos = { x: 12, y: 5, z: -4 };
  const motion = prepareMotion({
    type: 'line', layer: 'test', kind: 'cut', start: { ...pos, a: 0 }, end: { ...pos, a: 1080 },
  });
  const pose = (t: number) => model.getToolPose(evaluateMotion(motion, t), {});
  expect(pose(0).axis.z).toBeCloseTo(1);
  expect(pose(1 / 12).axis.y).toBeCloseTo(1);
  expect(pose(0.5).axis.z).toBeCloseTo(-1);
  expect(pose(1).axis.z).toBeCloseTo(1);
});

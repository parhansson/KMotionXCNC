import { afterEach, expect, it, vi } from 'vitest';
import type { PluginKinematicsManifest, WithPluginId } from '@kmxcnc/plugin-sdk';
import { loadViewer3dPrefs } from '../../lib/ui-preferences';
import { resolveCamModel } from './cam-model';

const xyz: WithPluginId<PluginKinematicsManifest> = {
  pluginId: 'offline', id: 'linear', category: 'cartesian', label: 'Linear', shortLabel: 'L',
  description: '', parameterDefs: [],
  capabilities: {
    toolPose: true, links: false, input: 'workpiece-tip', simultaneousAxes: 3,
    axes: (['z', 'x', 'y'] as const).map(name => ({ name, kind: 'linear', target: 'tool' })),
  },
};
const ref = { pluginId: xyz.pluginId, id: xyz.id };
afterEach(() => vi.unstubAllGlobals());

it.each([undefined, null, '', 'Unassigned', { id: 'linear' }])(
  'resolves missing or legacy preference %j only for non-rotary jobs', camModel => {
    vi.stubGlobal('window', { localStorage: { getItem: () => JSON.stringify({ camModel }) } });
    const saved = loadViewer3dPrefs().camModel;
    const models = [
      { ...xyz, id: 'robot', category: 'robot' },
      { ...xyz, id: 'partial', capabilities: { ...xyz.capabilities, axes: xyz.capabilities.axes.slice(1) } },
      xyz,
    ];
    expect(resolveCamModel(models, saved, [], false)).toEqual({ selection: ref, cartesian: true });
    expect(resolveCamModel(models, saved, ['a'], false).selection).toBeUndefined();
  });

it('preserves explicit provider identity and never treats rotary cuts as fixed XYZ', () => {
  const missing = { ...ref, pluginId: 'missing' };
  expect(resolveCamModel([xyz], missing, [], false)).toEqual({ selection: missing, cartesian: false });
  expect(resolveCamModel([xyz], ref, ['b'], false)).toEqual({ selection: ref, cartesian: false });
  expect(resolveCamModel([], undefined, [], false).selection).toBeUndefined();
});

it('suspends workpiece selection during explicit cylindrical wrapping', () => {
  expect(resolveCamModel([xyz], ref, ['a'], true).selection).toBeUndefined();
  expect(resolveCamModel([xyz], ref, [], false).selection).toEqual(ref);
});

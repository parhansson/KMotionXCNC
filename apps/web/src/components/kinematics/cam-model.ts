import type { KinematicsModelRef, PluginKinematicsManifest, WithPluginId } from '@kmxcnc/plugin-sdk';

type Model = WithPluginId<PluginKinematicsManifest>;

// Other three-linear-axis models can describe schematic robots or cable machines.
function isCartesian({ category, capabilities: c }: Model) {
  return category === 'cartesian' && c.toolPose && c.input === 'workpiece-tip' &&
    c.axes.length === 3 && ['x', 'y', 'z'].every(name =>
      c.axes.some(axis => axis.kind === 'linear' && axis.name === name));
}

/** Resolve legacy empty preferences per job. Never substitute for a missing saved provider. */
export function resolveCamModel(models: readonly Model[], saved: KinematicsModelRef | undefined,
  rotary: readonly string[], wrapping: boolean) {
  if (wrapping) return { selection: undefined, cartesian: false };
  const model = saved
    ? models.find(m => m.pluginId === saved.pluginId && m.id === saved.id)
    : rotary.length ? undefined : models.find(isCartesian);
  return {
    selection: saved ?? (model && { pluginId: model.pluginId, id: model.id }),
    cartesian: !!model && isCartesian(model) && !rotary.length,
  };
}

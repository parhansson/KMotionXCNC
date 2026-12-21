import { useEffect, useMemo, useState } from 'react';
import type { KinematicsModelRef, PluginKinematicsModel, PluginRegistry } from '@kmxcnc/plugin-sdk';
import { useKinematicsModels } from './useKinematicsModels';

/** Resolve only the requested provider. Never use a previous model while loading. */
export function useKinematicsModel(registry: PluginRegistry, ref?: KinematicsModelRef) {
  const models = useKinematicsModels(registry);
  const selected = models.find(m => m.id === ref?.id && m.pluginId === ref.pluginId);
  const [result, setResult] = useState<{ selection: typeof selected; model?: PluginKinematicsModel }>();
  useEffect(() => {
    if (!selected) return;
    let active = true;
    registry.loadKinematicsModel(selected).then(
      model => { if (active) setResult({ selection: selected, model }); },
      () => { if (active) setResult({ selection: selected }); },
    );
    return () => { active = false; };
  }, [selected, registry]);

  const model = selected && result?.selection === selected ? result.model : undefined;
  const params = useMemo(() => Object.fromEntries((model?.parameterDefs ?? []).map(p =>
    [p.key, p.defaultValue])), [model]);
  const status = !ref ? 'unassigned' : !selected ? 'unavailable'
    : result?.selection !== selected ? 'loading' : model ? 'ready' : 'unavailable';
  return { status, model, params };
}

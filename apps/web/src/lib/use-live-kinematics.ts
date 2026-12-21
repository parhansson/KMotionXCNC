import { useEffect, useMemo, useState } from 'react';
import type { KinematicsModelRef, PluginKinematicsModel, Vec8 } from '@kmxcnc/plugin-sdk';
import { useCncRuntime, useCncStore } from '../context/CncContext';
import { loadViewer3dPrefs, saveViewer3dPrefs, subscribeViewer3dPrefs } from './ui-preferences';

/** Local display preference only. No machine settings, tokens or plugin callbacks are persisted. */
export function useLiveModelSelection() {
  const { pluginRegistry } = useCncRuntime();
  const connection = useCncStore(s => s.connectionConfig);
  const name = useCncStore(s => s.machineConfig?.name);
  const type = useCncStore(s => s.kinematics.type);
  const scope = useMemo(() => {
    const { mode, baseUrl } = connection;
    try {
      const url = new URL(baseUrl || '/', window.location.href);
      return JSON.stringify([mode, url.origin, url.pathname, name, type]);
    } catch { return null; }
  }, [connection, name, type]);
  const [matches, setMatches] = useState(() => loadViewer3dPrefs().liveModels);
  const [revision, setRevision] = useState(0);
  useEffect(() => subscribeViewer3dPrefs(({ liveModels }) => setMatches(liveModels)), []);
  useEffect(() => pluginRegistry.subscribe(() => setRevision(n => n + 1)), [pluginRegistry]);
  const models = useMemo(() => pluginRegistry.getKinematicsManifests(), [pluginRegistry, revision]);
  const ref = scope ? matches?.[scope] : undefined;
  const selected = models.find(m => m.id === ref?.id && m.pluginId === ref.pluginId);
  function select(next?: KinematicsModelRef) {
    if (!scope) return;
    const liveModels = { ...loadViewer3dPrefs().liveModels };
    if (next) liveModels[scope] = { pluginId: next.pluginId, id: next.id };
    else delete liveModels[scope];
    saveViewer3dPrefs({ liveModels });
  }
  return { models, selected, ref, select, available: !!scope, pluginRegistry };
}

export function useLiveOrientation(position: Vec8) {
  const { selected, ref, pluginRegistry } = useLiveModelSelection();
  const [result, setResult] = useState<{ selection: typeof selected; model?: PluginKinematicsModel }>();
  useEffect(() => {
    if (!selected) return;
    let active = true;
    pluginRegistry.loadKinematicsModel(selected).then(
      model => { if (active) setResult({ selection: selected, model }); },
      () => { if (active) setResult({ selection: selected }); },
    );
    return () => { active = false; };
  }, [selected, pluginRegistry]);

  const model = result?.model;
  const params = useMemo(() => Object.fromEntries((model?.parameterDefs ?? []).map(p =>
    [p.key, p.defaultValue])), [model]);
  return useMemo(() => {
    const unavailable = { label: 'Live: model unavailable', axis: null, links: null };
    if (!selected) return ref ? unavailable : { ...unavailable, label: 'Live: unassigned' };
    if (result?.selection !== selected) return { ...unavailable, label: 'Live: loading' };
    if (!model) return unavailable;
    try {
      // XYZ comes from the backend DRO and fixture offset, never from a preview plugin.
      const { axis } = model.getToolPose({ ...position }, params);
      if (!(Math.abs(Math.hypot(axis.x, axis.y, axis.z) - 1) < 1e-5)) return unavailable;
      const links = model.getLinkSegments?.({ ...position }, params) ?? null;
      return { label: `Live: ${model.shortLabel}`, axis, links };
    } catch { return unavailable; }
  }, [selected, ref, result, model, params, position]);
}

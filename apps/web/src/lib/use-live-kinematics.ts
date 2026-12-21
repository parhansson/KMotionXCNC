import { useEffect, useMemo, useState } from 'react';
import type { KinematicsModelRef, Vec8 } from '@kmxcnc/plugin-sdk';
import { useCncRuntime, useCncStore } from '../context/CncContext';
import { useKinematicsModel } from '../components/kinematics/useKinematicsModel';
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
  useEffect(() => subscribeViewer3dPrefs(({ liveModels }) => setMatches(liveModels)), []);
  const ref = scope ? matches?.[scope] : undefined;
  function select(next?: KinematicsModelRef) {
    if (!scope) return;
    const liveModels = { ...loadViewer3dPrefs().liveModels };
    if (next) liveModels[scope] = { pluginId: next.pluginId, id: next.id };
    else delete liveModels[scope];
    saveViewer3dPrefs({ liveModels });
  }
  return { ref, select, available: !!scope, pluginRegistry };
}

export function useLiveOrientation(position: Vec8) {
  const { ref, pluginRegistry } = useLiveModelSelection();
  const { status, model, params } = useKinematicsModel(pluginRegistry, ref);
  return useMemo(() => {
    const unavailable = { label: 'Live: model unavailable', axis: null, links: null };
    if (!model) return status === 'unavailable' ? unavailable : { ...unavailable, label: `Live: ${status}` };
    try {
      // XYZ comes from the backend DRO and fixture offset, never from a preview plugin.
      const { axis } = model.getToolPose({ ...position }, params);
      if (!(Math.abs(Math.hypot(axis.x, axis.y, axis.z) - 1) < 1e-5)) return unavailable;
      const links = model.getLinkSegments?.({ ...position }, params) ?? null;
      return { label: `Live: ${model.shortLabel}`, axis, links };
    } catch { return unavailable; }
  }, [status, model, params, position]);
}

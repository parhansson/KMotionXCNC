import { useEffect, useMemo, useState } from 'react';
import type { PluginRegistry } from '@kmxcnc/plugin-sdk';

/** Manifest discovery must work offline, without mounting a controller provider. */
export function useKinematicsModels(registry: PluginRegistry) {
  const [revision, setRevision] = useState(0);
  useEffect(() => registry.subscribe(() => setRevision(n => n + 1)), [registry]);
  return useMemo(() => registry.getKinematicsManifests(), [registry, revision]);
}

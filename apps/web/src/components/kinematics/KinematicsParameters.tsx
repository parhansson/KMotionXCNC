import React from 'react';
import type { KinematicsParamDef } from '@kmxcnc/plugin-sdk';

/** Display the actual model defaults until a consumer supports custom values. */
export function KinematicsParameters({ definitions }: { definitions: readonly KinematicsParamDef[] }) {
  if (!definitions.length) return null;
  return (
    <details>
      <summary>Simulation defaults</summary>
      {definitions.map(p => <div key={p.key} title={p.description}>{p.label}: {p.defaultValue} {p.unit}</div>)}
    </details>
  );
}

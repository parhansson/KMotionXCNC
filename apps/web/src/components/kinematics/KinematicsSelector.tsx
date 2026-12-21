import React from 'react';
import type { KinematicsModelRef, PluginKinematicsManifest, WithPluginId } from '@kmxcnc/plugin-sdk';
import { KinematicsCapabilities } from './KinematicsCapabilities';
import { KinematicsParameters } from './KinematicsParameters';

type Model = WithPluginId<PluginKinematicsManifest>;

/** Controlled selector. The caller owns selection scope and persistence. */
export interface KinematicsSelectorProps {
  label: string;
  models: readonly Model[];
  value?: KinematicsModelRef;
  disabled?: boolean;
  onChange: (selection?: KinematicsModelRef) => void;
}

function key({ pluginId, id }: KinematicsModelRef) {
  return JSON.stringify([pluginId, id]);
}

export function KinematicsSelector({ label, models, value, disabled, onChange }: KinematicsSelectorProps) {
  const choice = value ? key(value) : '';
  const selected = models.find(m => key(m) === choice);
  return (
    <>
      <label className="flex flex-wrap items-center gap-3 font-semibold">
        {label}
        <select
          className="rounded border border-[var(--border-default)] bg-[var(--bg-panel)] p-2"
          disabled={disabled}
          value={choice}
          onChange={event => {
            const next = event.target.value;
            if (!next) return onChange(undefined);
            const model = models.find(m => key(m) === next);
            if (model) onChange({ pluginId: model.pluginId, id: model.id });
          }}
        >
          <option value="">Unassigned</option>
          {value && !selected && <option value={choice} disabled>Model unavailable: {value.pluginId}/{value.id}</option>}
          {models.map(m => (
            <option key={key(m)} value={key(m)}>
              {m.label} · {m.capabilities.axes.length} axes · {m.pluginId}
            </option>
          ))}
        </select>
      </label>
      {selected && <>
        <KinematicsCapabilities model={selected} />
        <KinematicsParameters definitions={selected.parameterDefs} />
      </>}
    </>
  );
}

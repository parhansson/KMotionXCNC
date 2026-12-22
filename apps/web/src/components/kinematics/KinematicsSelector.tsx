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
  emptyLabel?: string;
  onChange: (selection?: KinematicsModelRef) => void;
}

function key({ pluginId, id }: KinematicsModelRef) {
  return JSON.stringify([pluginId, id]);
}

export function KinematicsSelector({ label, models, value, disabled, emptyLabel = 'Unassigned', onChange }: KinematicsSelectorProps) {
  const choice = value ? key(value) : '';
  const selected = models.find(m => key(m) === choice);
  const providers = [...new Set(models.map(m => m.pluginId))];
  return (
    <>
      <label className="flex min-w-0 flex-col gap-2 font-semibold [overflow-wrap:anywhere]">
        {label}
        <select
          className="box-border min-h-11 w-full min-w-0 max-w-full truncate rounded border border-[var(--border-default)] bg-[var(--bg-panel)] px-2 text-sm"
          disabled={disabled}
          value={choice}
          onChange={event => {
            const next = event.target.value;
            if (!next) return onChange(undefined);
            const model = models.find(m => key(m) === next);
            if (model) onChange({ pluginId: model.pluginId, id: model.id });
          }}
        >
          <option value="">{emptyLabel}</option>
          {value && !selected && <option value={choice} disabled>Model unavailable</option>}
          {providers.map(provider => (
            <optgroup key={provider} label={provider}>
              {models.filter(m => m.pluginId === provider).map(m => (
                <option key={key(m)} value={key(m)}>{m.label}</option>
              ))}
            </optgroup>
          ))}
        </select>
      </label>
      {value && <p className="text-[var(--text-muted)] [overflow-wrap:anywhere]">
        {selected ? `${selected.label} · ${selected.pluginId}` : `Model unavailable: ${value.pluginId}/${value.id}`}
      </p>}
      {selected && <>
        <KinematicsCapabilities model={selected} />
        <KinematicsParameters definitions={selected.parameterDefs} />
      </>}
    </>
  );
}

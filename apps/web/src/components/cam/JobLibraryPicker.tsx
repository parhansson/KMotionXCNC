import React, { useEffect, useState } from 'react';
import { Settings } from 'lucide-react';
import { LibrarySelect } from '../ui/LibrarySelect';
import { toolScope, toolTarget, type LibraryTarget } from '../../lib/library-target';
import { parseMachiningRecord, recipeConflicts } from '@kmxcnc/cam-engine';
import type { IgmTool, MachiningDataKind, MachiningSetup, MachiningSnapshot } from '@kmxcnc/igm';
import type { PluginRegistry } from '@kmxcnc/plugin-sdk';
import { LibraryRow } from '../modals/LibraryLayout';

type Source = ReturnType<PluginRegistry['getMachiningDataManifests']>[number];
const sourceKey = (s: Source) => JSON.stringify([s.pluginId, s.id]);
const field = 'min-w-0 flex-1 rounded border border-[var(--border-default)] bg-[var(--bg-input)] p-1.5';
const labels = { machine: 'Machine profile', material: 'Workpiece material', tool: 'Default tool', recipe: 'Cutting recipe' };

export async function loadJobLibrary<K extends MachiningDataKind>(
  registry: PluginRegistry, source: Source, kind: K, signal: AbortSignal,
): Promise<MachiningSnapshot<K>[]> {
  const provider = await registry.loadMachiningDataProvider(source);
  signal.throwIfAborted();
  if (!provider) throw new Error('Library unavailable');
  const rows = await provider.list(kind, signal);
  signal.throwIfAborted();
  return rows.map(raw => ({
    ...parseMachiningRecord(kind, raw), pluginId: source.pluginId, providerId: source.id,
  })).filter(row => kind !== 'recipe' || ('processType' in row.data && row.data.processType === 'mill'));
}

interface Props {
  registry: PluginRegistry;
  setup: MachiningSetup;
  projectTools: readonly IgmTool[];
  onChange: (setup: MachiningSetup) => void;
  manage: (kind: MachiningDataKind, target?: LibraryTarget) => void;
  paused: boolean;
  showRecipe?: boolean;
}

export function useLibraryRows<K extends MachiningDataKind>(registry: PluginRegistry, kind: K,
  paused: boolean, saved?: MachiningSnapshot<K>) {
  const sources = registry.getMachiningDataManifests().filter(s => s.kinds.includes(kind));
  const [choice, setChoice] = useState<string>();
  const source = choice ? sources.find(s => sourceKey(s) === choice)
    : sources.find(s => s.pluginId === saved?.pluginId && s.id === saved.providerId) ??
      sources.find(s => s.offline) ?? sources[0];
  const [rows, setRows] = useState<MachiningSnapshot<K>[]>([]);
  const [loaded, setLoaded] = useState<string>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (paused) return;
    setLoaded(undefined);
    setRows([]);
    setError('');
    if (!source) return;
    const request = new AbortController();
    void loadJobLibrary(registry, source, kind, request.signal).then(result => {
      if (!request.signal.aborted) { setRows(result); setLoaded(sourceKey(source)); }
    }).catch(err => { if (!request.signal.aborted) setError(String(err)); });
    return () => request.abort();
  }, [registry, kind, source?.pluginId, source?.id, paused]);
  return { rows, error, loaded, sourcePicker: sources.length > 1 && <LibraryRow label="Library">
    <select className={field} value={source ? sourceKey(source) : ''} onChange={e => setChoice(e.target.value)}>
      {sources.map(s => <option key={sourceKey(s)} value={sourceKey(s)}>{s.name}</option>)}
    </select>
  </LibraryRow> };
}

function Choice<K extends keyof MachiningSetup>({ kind, registry, setup, onChange, manage, paused, projectTools }: Props & { kind: K }) {
  const saved = setup[kind];
  const { rows, error, loaded, sourcePicker } = useLibraryRows(registry, kind, paused, saved);
  const choices: MachiningSnapshot<MachiningDataKind>[] = [...rows];
  if (kind === 'tool') {
    for (const data of projectTools) choices.unshift({ ...toolTarget('project', data.number), name: data.name || `T${data.number}`,
      revision: 'snapshot', data: structuredClone(data) });
  }
  const visible = choices.filter(row => {
    if (saved && row.pluginId === saved.pluginId && row.providerId === saved.providerId &&
        row.id === saved.id && row.revision === saved.revision && JSON.stringify(row.data) === JSON.stringify(saved.data)) return false;
    return true;
  });
  const live = saved && choices.find(row => row.pluginId === saved.pluginId &&
    row.providerId === saved.providerId && row.id === saved.id);
  const missing = saved && !live && (toolScope(saved) === 'project' ||
    loaded === JSON.stringify([saved.pluginId, saved.providerId]));
  function display(row: MachiningSnapshot<MachiningDataKind>) {
    const d = row.data;
    if ('diameter' in d) return `${toolScope(row) ?? row.providerId} · T${d.number} · ${row.name} · Ø${d.diameter} ${d.cutterMaterial ?? d.type}`;
    if ('maxRpm' in d) return `${row.name} · ${d.maxRpm} rpm max`;
    if ('processType' in d) {
      const conflicts = recipeConflicts(d, setup, setup.tool?.data);
      return `${row.name} · Ø${d.toolDiameter} · F${d.feedRate}${conflicts.length ? ` · Check: ${conflicts.join(', ')}` : ''}`;
    }
    return row.name;
  }
  return <>
    {sourcePicker}
    <LibraryRow searchable label={labels[kind]}>
      <span className="flex min-w-0 items-center gap-2">
        <LibrarySelect label={labels[kind]} value={saved ? 'saved' : ''} options={[
          { value: '', label: 'None' },
          ...(saved ? [{ value: 'saved', label: display(saved) }] : []),
          ...visible.map((row, i) => ({ value: String(i), label: display(row),
            keywords: 'group' in row.data ? `${row.data.group} ${row.data.grade ?? ''}` :
              'processType' in row.data ? `${row.data.material} ${row.data.cutterMaterial ?? ''}` : '' })),
        ]} choose={key => {
          if (key === 'saved') return;
          const next = { ...setup };
          if (key === '') delete next[kind];
          else Object.assign(next, { [kind]: visible[Number(key)] });
          onChange(next);
        }} />
        <button type="button" aria-label={`Manage ${labels[kind]}`} onClick={() => manage(kind, saved)}><Settings size={16} /></button>
      </span>
    </LibraryRow>
    {missing && <p className="text-amber-500">Not in library. Using saved project copy.</p>}
    {live && visible.includes(live) && <p className="text-amber-500">Library entry changed. Select the new version to use it.</p>}
    {error && <p role="alert" className="text-amber-500">{error}</p>}
  </>;
}

export function JobLibraryPicker(props: Props) {
  return <>
    {(['machine','material','tool'] as const).map(kind => <Choice key={kind} kind={kind} {...props} />)}
    {props.showRecipe && <Choice kind="recipe" {...props} />}
    {Object.values(props.setup).some(Boolean) && <details className="py-2 text-[var(--text-muted)]">
      <summary>Source details</summary>
      {Object.values(props.setup).map((s, i) => s && <div key={i}>{s.name} · {s.pluginId}/{s.providerId}/{s.id} · rev {s.revision}</div>)}
    </details>}
  </>;
}

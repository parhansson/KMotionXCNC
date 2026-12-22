import React, { useEffect, useState } from 'react';
import { Settings } from 'lucide-react';
import { LibrarySelect } from '../ui/LibrarySelect';
import { projectToolTarget, type LibraryTarget } from '../../lib/library-target';
import { parseMachiningRecord, recipeConflicts, resolveJobTool } from '@kmxcnc/cam-engine';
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

type SnapshotKind = Exclude<keyof MachiningSetup, 'toolNumber'>;

function Choice({ kind, registry, setup, onChange, manage, paused, projectTools }: Props & { kind: SnapshotKind }) {
  const saved = setup[kind];
  const { rows, error, loaded, sourcePicker } = useLibraryRows<SnapshotKind>(registry, kind, paused, saved);
  const choices: MachiningSnapshot<MachiningDataKind>[] = rows;
  const tool = resolveJobTool(setup, projectTools);
  const visible = choices.filter(row => {
    if (saved && row.pluginId === saved.pluginId && row.providerId === saved.providerId &&
        row.id === saved.id && row.revision === saved.revision && JSON.stringify(row.data) === JSON.stringify(saved.data)) return false;
    return true;
  });
  const live = saved && choices.find(row => row.pluginId === saved.pluginId &&
    row.providerId === saved.providerId && row.id === saved.id);
  const missing = saved && !live && loaded === JSON.stringify([saved.pluginId, saved.providerId]);
  function display(row: MachiningSnapshot<MachiningDataKind>) {
    const d = row.data;
    if ('maxRpm' in d) return `${row.name} · ${d.maxRpm} rpm max`;
    if ('processType' in d) {
      const conflicts = recipeConflicts(d, setup, tool);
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
  const { setup, projectTools, manage, onChange } = props;
  const { toolNumber, ...snapshots } = setup;
  const tool = resolveJobTool(setup, projectTools);
  return <>
    {(['machine','material'] as const).map(kind => <Choice key={kind} kind={kind} {...props} />)}
    <LibraryRow searchable label={labels.tool}>
      <span className="flex min-w-0 items-center gap-2">
        <LibrarySelect label={labels.tool} value={String(toolNumber ?? '')} options={[
          { value: '', label: 'None' },
          ...(toolNumber !== undefined && !tool ? [{ value: String(toolNumber), label: `T${toolNumber} · Missing`, disabled: true }] : []),
          ...projectTools.map(t => ({ value: String(t.number),
            label: [`T${t.number}`, t.name, `Ø${t.diameter}`, t.cutterMaterial ?? t.type].filter(Boolean).join(' · ') })),
        ]} choose={key => onChange(key === '' ? snapshots : { ...snapshots, toolNumber: Number(key) })} />
        {!projectTools.length && <button type="button" className="underline"
          onClick={() => manage('tool', { pluginId: 'project', providerId: 'add', id: '' })}>Add from library</button>}
        <button type="button" aria-label={`Manage ${labels.tool}`}
          onClick={() => manage('tool', toolNumber === undefined ? undefined : projectToolTarget(toolNumber))}>
          <Settings size={16} />
        </button>
      </span>
    </LibraryRow>
    {props.showRecipe && <Choice kind="recipe" {...props} />}
    {Object.values(snapshots).some(Boolean) && <details className="py-2 text-[var(--text-muted)]">
      <summary>Source details</summary>
      {Object.values(snapshots).map((s, i) => s && <div key={i}>{s.name} · {s.pluginId}/{s.providerId}/{s.id} · rev {s.revision}</div>)}
    </details>}
  </>;
}

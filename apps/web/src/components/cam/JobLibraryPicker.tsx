import React, { useLayoutEffect, useRef, useState } from 'react';
import { parseMachiningRecord } from '@kmxcnc/cam-engine';
import type { MachiningDataKind, MachiningSetup } from '@kmxcnc/igm';
import type { PluginRegistry } from '@kmxcnc/plugin-sdk';

export interface JobLibraryPickerProps {
  registry: PluginRegistry;
  revision: number;
  setup: MachiningSetup;
  onChange: (setup: MachiningSetup) => void;
}

type Source = ReturnType<PluginRegistry['getMachiningDataManifests']>[number];
const sourceKey = (source: Source) => JSON.stringify([source.pluginId, source.id]);
const field = 'min-w-0 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1 py-0.5';
const button = 'rounded border border-[var(--border-default)] px-2 disabled:opacity-50';

export async function loadJobLibrary(
  registry: PluginRegistry, source: Source, kind: MachiningDataKind, signal: AbortSignal,
  draft?: FormData,
) {
  const provider = await registry.loadMachiningDataProvider(source);
  signal.throwIfAborted();
  if (!provider) throw new Error('Library unavailable');
  if (draft) {
    if (!provider.save || !provider.writable?.includes(kind) || (kind !== 'machine' && kind !== 'material')) {
      throw new Error('Read-only library');
    }
    const text = (key: string) => String(draft.get(key) ?? '').trim();
    const data = kind === 'material'
      ? { group: text('group'), grade: text('grade') || undefined }
      : {
          minRpm: Number(text('minRpm')), maxRpm: Number(text('maxRpm')),
          maxFeed: Number(text('maxFeed')), coolant: draft.getAll('coolant'),
          powerKw: text('powerKw') ? Number(text('powerKw')) : undefined,
        };
    await provider.save(kind, parseMachiningRecord(kind, {
      id: crypto.randomUUID(), revision: '1', name: text('name'), data,
    }));
    signal.throwIfAborted();
  }
  // Providers can assign their own revision on save. Only offer persisted records.
  const rows = await provider.list(kind, signal);
  signal.throwIfAborted();
  return rows.map(raw => ({
    ...parseMachiningRecord(kind, raw), pluginId: source.pluginId, providerId: source.id,
  })).filter(row => kind !== 'recipe' || ('processType' in row.data && row.data.processType === 'mill'));
}

function LibraryActions({ registry, source, kind, select }: {
  registry: PluginRegistry;
  source: Source;
  kind: MachiningDataKind;
  select: (row: Awaited<ReturnType<typeof loadJobLibrary>>[number]) => void;
}) {
  const request = useRef<AbortController | null>(null);
  const [rows, setRows] = useState<Awaited<ReturnType<typeof loadJobLibrary>>>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(false);
  useLayoutEffect(() => () => request.current?.abort(), [registry]);

  async function load(draft?: FormData) {
    request.current?.abort();
    const { signal } = request.current = new AbortController();
    setBusy(true);
    setError('');
    setRows(undefined);
    try {
      const result = await loadJobLibrary(registry, source, kind, signal, draft);
      if (!signal.aborted) {
        setRows(result);
        setCreating(false);
      }
    } catch (e) {
      if (!signal.aborted) setError(String(e));
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  return <>
    <button type="button" className={button} disabled={busy || creating} onClick={() => load()}>
      {busy ? 'Loading…' : 'List'}
    </button>
    {(kind === 'material' || kind === 'machine') && source.writable?.includes(kind) &&
      <button type="button" className={button} disabled={busy} onClick={() => setCreating(!creating)}>
        {creating ? 'Cancel' : `New ${kind}`}
      </button>}
    {creating && <form className="grid w-full gap-1" onSubmit={event => {
      event.preventDefault();
      event.stopPropagation();
      void load(new FormData(event.currentTarget));
    }}>
      <label>Name <input className={field} name="name" required /></label>
      {kind === 'material' ? <>
        <label>Group <input className={field} name="group" required /></label>
        <label>Grade <input className={field} name="grade" /></label>
      </> : <>
        <label>Min rpm <input className={field} type="number" name="minRpm" min="0" required /></label>
        <label>Max rpm <input className={field} type="number" name="maxRpm" min="1" required /></label>
        <label>Max feed (mm/min) <input className={field} type="number" name="maxFeed" min="0" step="any" required /></label>
        <label>Power (kW) <input className={field} type="number" name="powerKw" min="0" step="any" /></label>
        <fieldset className="flex gap-2">
          <legend>Supported coolant</legend>
          {['off', 'mist', 'flood'].map(mode => <label key={mode}>
            <input type="checkbox" name="coolant" value={mode} defaultChecked={mode === 'off'} /> {mode}
          </label>)}
        </fieldset>
      </>}
      <button className={button} disabled={busy}>Save to library</button>
    </form>}
    {error && <span role="alert" className="w-full break-words">{error}</span>}
    {!creating && rows && (rows.length
      ? <select className={`${field} w-full`} aria-label={`Choose ${kind}`} value=""
          onChange={event => {
            const row = rows[Number(event.target.value)];
            if (row) select(row);
          }}>
          <option value="" disabled>Choose {kind}…</option>
          {rows.map((row, i) => <option key={i} value={i}>{row.name} · rev {row.revision}</option>)}
        </select>
      : <span>No matching records</span>)}
  </>;
}

function KindPicker({ registry, setup, onChange, kind }: JobLibraryPickerProps & { kind: MachiningDataKind }) {
  const saved = setup[kind];
  const sources = registry.getMachiningDataManifests().filter(s => s.kinds.includes(kind));
  const [choice, setChoice] = useState<string>();
  const source = choice === undefined
    ? sources.find(s => s.pluginId === saved?.pluginId && s.id === saved.providerId) ?? sources[0]
    : sources.find(s => sourceKey(s) === choice);
  return <fieldset className="flex min-w-0 flex-wrap gap-1">
    <legend className="font-bold capitalize">{kind}</legend>
    {saved && <div className="flex w-full items-center gap-1">
      <span className="min-w-0 flex-1 break-all">
        {saved.name}
        {kind === 'tool' && setup.tool && ` · T${setup.tool.data.number} ${setup.tool.data.type} Ø${setup.tool.data.diameter} mm ${setup.tool.data.cutterMaterial ?? ''}`}
        {kind === 'machine' && setup.machine && ` · ${setup.machine.data.maxRpm} rpm · ${setup.machine.data.maxFeed} mm/min max`}
        {kind === 'recipe' && setup.recipe && ` · ${setup.recipe.data.material} Ø${setup.recipe.data.toolDiameter} mm`}
        {' · '}{saved.pluginId}/{saved.providerId}/{saved.id} · rev {saved.revision}
      </span>
      <button type="button" className={button} aria-label={`Clear ${kind}`} onClick={() => {
        const next = { ...setup };
        delete next[kind];
        onChange(next);
      }}>Clear</button>
    </div>}
    <select className={`${field} flex-1`} aria-label={`${kind} provider`} disabled={!sources.length}
      value={source ? sourceKey(source) : ''} onChange={e => setChoice(e.target.value)}>
      {!source && <option value="" disabled>{sources.length ? 'Choose provider' : 'No provider'}</option>}
      {sources.map(s => <option key={sourceKey(s)} value={sourceKey(s)}>{s.name} ({s.pluginId}/{s.id})</option>)}
    </select>
    {source && <LibraryActions key={sourceKey(source)} registry={registry}
      source={source} kind={kind} select={row => onChange({ ...setup, [kind]: row })} />}
  </fieldset>;
}

export function JobLibraryPicker(props: JobLibraryPickerProps) {
  return <div className="space-y-2 text-[11px]">
    {(['material', 'machine', 'tool', 'recipe'] as const).map(kind =>
      <KindPicker key={kind} {...props} kind={kind} />)}
  </div>;
}

import React, { useEffect, useState } from 'react';
import { ZodError } from 'zod';
import { parseMachiningRecord } from '@kmxcnc/cam-engine';
import type { MachiningRecord } from '@kmxcnc/igm';
import type { PluginMachiningDataProvider, PluginRegistry } from '@kmxcnc/plugin-sdk';
import { useCncRuntime } from '../../context/CncContext';
import { LibraryLayout, LibraryRow } from './LibraryLayout';

type Kind = 'material' | 'machine';
type Profile = MachiningRecord<Kind>;
type Source = ReturnType<PluginRegistry['getMachiningDataManifests']>[number];
const keyOf = (source: Source) => JSON.stringify([source.pluginId, source.id]);
const field = 'min-w-0 rounded border border-[var(--border-default)] bg-[var(--bg-input)] p-1.5';
const button = 'btn-workshop !min-h-7 !px-2.5 !text-xs disabled:opacity-40';

export function profileFromForm(kind: Kind, form: FormData, original?: Profile) {
  const text = (key: string) => String(form.get(key) ?? '').trim();
  const number = (key: string) => text(key) ? Number(text(key)) : undefined;
  return parseMachiningRecord(kind, {
    id: original?.id ?? crypto.randomUUID(),
    revision: original?.revision ?? '1',
    name: text('name'),
    data: kind === 'material'
      ? { group: text('group'), grade: text('grade') || undefined }
      : {
          minRpm: number('minRpm'), maxRpm: number('maxRpm'), maxFeed: number('maxFeed'),
          powerKw: number('powerKw'), coolant: form.getAll('coolant'),
        },
  });
}

export function ProfileLibraryTab({ kind }: { kind: Kind }) {
  const { pluginRegistry } = useCncRuntime();
  const [choices, setChoices] = useState<Partial<Record<Kind, string>>>({});
  const sources = pluginRegistry.getMachiningDataManifests().filter(s => s.kinds.includes(kind));
  const source = sources.find(s => keyOf(s) === choices[kind]) ?? sources[0];
  if (!source) return <p className="p-4 text-sm">No {kind} library available.</p>;
  return <Profiles key={kind + keyOf(source)} registry={pluginRegistry} kind={kind}
    pluginId={source.pluginId} id={source.id}
    sourcePicker={sources.length > 1 && (
      <label>Source <select className={field} value={keyOf(source)}
        onChange={event => setChoices({ ...choices, [kind]: event.target.value })}>
        {sources.map(s => <option key={keyOf(s)} value={keyOf(s)}>{s.name} ({s.pluginId}/{s.id})</option>)}
      </select></label>
    )} />;
}

function Profiles({ registry, kind, pluginId, id, sourcePicker }: {
  registry: PluginRegistry; kind: Kind; pluginId: string; id: string; sourcePicker: React.ReactNode;
}) {
  const [provider, setProvider] = useState<PluginMachiningDataProvider>();
  const [rows, setRows] = useState<Profile[]>([]);
  const [selectedId, select] = useState<string>();
  const [mode, setMode] = useState<'view' | 'new' | 'edit' | 'duplicate'>('view');
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const selected = rows.find(row => row.id === selectedId) ?? rows[0];
  const current = mode === 'new' ? undefined : selected;
  const material = current && 'group' in current.data ? current.data : undefined;
  const machine = current && 'maxFeed' in current.data ? current.data : undefined;
  const editing = mode !== 'view';
  const writable = provider?.writable?.includes(kind);

  useEffect(() => {
    const request = new AbortController();
    const { signal } = request;
    async function load() {
      setBusy(true);
      setError('');
      setProvider(undefined);
      setRows([]);
      try {
        const next = await registry.loadMachiningDataProvider({ pluginId, id });
        if (signal.aborted) return;
        if (!next) throw new Error('Library unavailable');
        const records = await next.list(kind, signal);
        if (signal.aborted) return;
        setRows(records.map(raw => parseMachiningRecord(kind, raw)));
        setProvider(next);
      } catch (e) {
        if (!signal.aborted) setError(String(e));
      } finally {
        if (!signal.aborted) setBusy(false);
      }
    }
    void load();
    return () => request.abort();
  }, [registry, pluginId, id, kind, reload]);

  async function write(form?: FormData) {
    if (!provider || !writable || busy) return;
    setBusy(true);
    setError('');
    try {
      if (form && provider.save) {
        const record = profileFromForm(kind, form, mode === 'edit' ? selected : undefined);
        await provider.save(kind, record);
        select(record.id);
      } else if (!form && selected && provider.remove) {
        await provider.remove(kind, selected.id);
        select(undefined);
      }
      setMode('view');
      setReload(n => n + 1);
    } catch (e) {
      const issue = e instanceof ZodError ? e.issues[0] : undefined;
      setError(issue ? `${issue.path.join('.')}: ${issue.message}` : String(e));
      setBusy(false);
    }
  }

  return <LibraryLayout items={rows} selectedId={current?.id}
    onSelect={id => { if (!editing && !busy) select(id); }}
    actions={<>
      <fieldset disabled={busy || editing}>{sourcePicker}</fieldset>
      {busy && <span role="status">Working…</span>}
      {!provider && !busy && <button type="button" className={button} onClick={() => setReload(n => n + 1)}>Retry</button>}
      {provider && !writable && <span>Read-only</span>}
      {!editing && writable && provider?.save && <>
        <button type="button" className={button} disabled={busy} onClick={() => setMode('new')}>New {kind}</button>
        <button type="button" className={button} disabled={busy || !selected} onClick={() => setMode('edit')}>Edit</button>
        <button type="button" className={button} disabled={busy || !selected} onClick={() => setMode('duplicate')}>Duplicate</button>
      </>}
      {!editing && writable && provider?.remove &&
        <button type="button" className={button} disabled={busy || !selected} onClick={() => {
          if (selected && window.confirm(`Delete ${selected.name}?`)) void write();
        }}>Delete</button>}
    </>}>
    {error && <p role="alert" className="break-words text-red-400">{error}</p>}
    {(current || editing) && <form key={JSON.stringify([mode, current?.id])} onSubmit={event => {
      event.preventDefault();
      event.stopPropagation();
      if (editing) void write(new FormData(event.currentTarget));
    }}>
      <fieldset disabled={busy || !editing}>
        <LibraryRow label="Name"><input className={field} name="name" required
          defaultValue={mode === 'duplicate' ? `${current?.name} copy` : current?.name} /></LibraryRow>
        {kind === 'material' ? <>
          <LibraryRow label="Group"><input className={field} name="group" required defaultValue={material?.group} /></LibraryRow>
          <LibraryRow label="Grade"><input className={field} name="grade" defaultValue={material?.grade} /></LibraryRow>
        </> : <>
          {([
            ['minRpm', 'Minimum RPM', false], ['maxRpm', 'Maximum RPM', true],
            ['maxFeed', 'Maximum feed (mm/min)', true], ['powerKw', 'Power (kW)', false],
          ] as const).map(([name, label, required]) => (
            <LibraryRow key={name} label={label}>
              <input className={field} type="number" step="any" min="0" name={name}
                required={required} defaultValue={machine?.[name]} />
            </LibraryRow>
          ))}
          {(['off', 'flood', 'mist'] as const).map(value => (
            <LibraryRow key={value} label={`Coolant: ${value}`}>
              <input className="justify-self-start" type="checkbox" name="coolant" value={value}
                defaultChecked={machine?.coolant.includes(value) ?? value === 'off'} />
            </LibraryRow>
          ))}
        </>}
      </fieldset>
      {editing && <div className="mt-3 flex gap-2">
        <button type="submit" className={button} disabled={busy}>Save</button>
        <button type="button" className={button} disabled={busy}
          onClick={() => { setError(''); setMode('view'); }}>Cancel</button>
      </div>}
    </form>}
  </LibraryLayout>;
}

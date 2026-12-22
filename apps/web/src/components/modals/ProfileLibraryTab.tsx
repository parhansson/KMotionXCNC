import React, { useEffect, useRef, useState } from 'react';
import { LibraryTextSelect } from '../ui/LibrarySelect';
import type { LibraryTarget } from '../../lib/library-target';
import { ZodError } from 'zod';
import { parseMachiningRecord } from '@kmxcnc/cam-engine';
import type { MachiningRecord } from '@kmxcnc/igm';
import type { PluginMachiningDataProvider, PluginRegistry } from '@kmxcnc/plugin-sdk';
import { useCncRuntime } from '../../context/CncContext';
import { LibraryLayout, LibraryRow } from './LibraryLayout';

type Kind = 'material' | 'machine' | 'recommendation';
type Profile = MachiningRecord<Kind>;
type Source = ReturnType<PluginRegistry['getMachiningDataManifests']>[number];
const keyOf = (source: Source) => JSON.stringify([source.pluginId, source.id]);
const field = 'min-w-0 rounded border border-[var(--border-default)] bg-[var(--bg-input)] p-1.5';
const button = 'btn-workshop !min-h-7 !px-2.5 !text-xs disabled:opacity-40';

export function profileFromForm(kind: Kind, form: FormData, original?: Pick<Profile, 'id' | 'revision'>) {
  const text = (key: string) => String(form.get(key) ?? '').trim();
  const number = (key: string) => text(key) ? Number(text(key)) : undefined;
  return parseMachiningRecord(kind, {
    id: original?.id ?? crypto.randomUUID(),
    revision: original?.revision ?? '1',
    name: text('name'),
    data: kind === 'material'
      ? { group: text('group'), grade: text('grade') || undefined }
      : kind === 'recommendation' ? {
          material: text('material'), materialGroup: form.has('materialGroup') || undefined,
          toolType: text('toolType'), cutterMaterial: text('cutterMaterial'), coating: text('coating') || undefined,
          minDiameter: number('minDiameter'), maxDiameter: number('maxDiameter'),
          vc: number('vc'), fz: number('fz'), coolant: text('coolant') || undefined, notes: text('notes') || undefined,
        } : {
          minRpm: number('minRpm'), maxRpm: number('maxRpm'), maxFeed: number('maxFeed'),
          powerKw: number('powerKw'), coolant: form.getAll('coolant'),
        },
  });
}

export function ProfileLibraryTab({ kind, target }: { kind: Kind; target?: LibraryTarget }) {
  const { pluginRegistry } = useCncRuntime();
  const [choices, setChoices] = useState<Partial<Record<Kind, string>>>({});
  const sources = pluginRegistry.getMachiningDataManifests().filter(s => s.kinds.includes(kind));
  const requested = sources.find(s => s.pluginId === target?.pluginId && s.id === target.providerId);
  const source = sources.find(s => keyOf(s) === choices[kind]) ?? (target ? requested : sources[0]);
  if (!source) return <p className="p-4 text-sm">No {kind} library available.</p>;
  return <Profiles key={kind + keyOf(source)} registry={pluginRegistry} kind={kind}
    initialId={requested === source ? target?.id : undefined}
    pluginId={source.pluginId} id={source.id}
    sourcePicker={sources.length > 1 && (
      <label>Source <select className={field} value={keyOf(source)}
        onChange={event => setChoices({ ...choices, [kind]: event.target.value })}>
        {sources.map(s => <option key={keyOf(s)} value={keyOf(s)}>{s.name} ({s.pluginId}/{s.id})</option>)}
      </select></label>
    )} />;
}

// A reopened tab must wait for the previous editor's final flush.
const writes = new Map<string, Promise<void>>();
export function profileWriter(key: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: (() => Promise<void>) | undefined;
  function flush() {
    clearTimeout(timer);
    const task = pending;
    pending = undefined;
    if (!task) return writes.get(key) ?? Promise.resolve();
    const result = (writes.get(key) ?? Promise.resolve()).then(task);
    const tail = result.catch(() => {}).finally(() => {
      if (writes.get(key) === tail) writes.delete(key);
    });
    writes.set(key, tail);
    return result;
  }
  return {
    flush,
    schedule(task?: () => Promise<void>) {
      clearTimeout(timer);
      pending = task;
      if (task) timer = setTimeout(() => void flush(), 300);
    },
  };
}

function Profiles({ registry, kind, pluginId, id, sourcePicker, initialId }: {
  initialId?: string;
  registry: PluginRegistry; kind: Kind; pluginId: string; id: string; sourcePicker: React.ReactNode;
}) {
  const [provider, setProvider] = useState<PluginMachiningDataProvider>();
  const [rows, setRows] = useState<Profile[]>([]);
  const [selectedId, select] = useState<string | undefined>(initialId);
  const [newId, setNewId] = useState<string>();
  const [writer] = useState(() => profileWriter(JSON.stringify([pluginId, id, kind])));
  const [saving, setSaving] = useState(false);
  const version = useRef(0);
  const failed = useRef<Profile | undefined>(undefined);
  const lastSaved = useRef<Profile | undefined>(undefined);
  const [materials, setMaterials] = useState<MachiningRecord<'material'>[]>([]);
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const selected = selectedId ? rows.find(row => row.id === selectedId) : rows[0];
  const current = newId ? rows.find(row => row.id === newId) : selected;
  const material = current && 'group' in current.data ? current.data : undefined;
  const machine = current && 'maxFeed' in current.data ? current.data : undefined;
  const writable = provider?.writable?.includes(kind) && !!provider.save;

  useEffect(() => {
    if (kind !== 'recommendation') return;
    const request = new AbortController();
    const sources = registry.getMachiningDataManifests().filter(s => s.kinds.includes('material'));
    void Promise.allSettled(sources.map(async source => {
      const library = await registry.loadMachiningDataProvider(source);
      const records = await library?.list('material', request.signal);
      return records?.map(raw => parseMachiningRecord('material', raw)) ?? [];
    })).then(results => {
      if (!request.signal.aborted) setMaterials(results.flatMap(r => r.status === 'fulfilled' ? r.value : []));
    });
    return () => request.abort();
  }, [registry, kind]);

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
        await writer.flush();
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
    return () => { request.abort(); void writer.flush(); };
  }, [registry, pluginId, id, kind, reload, writer]);

  function save(record: Profile) {
    if (!provider?.save || !writable) return;
    const token = ++version.current;
    failed.current = undefined;
    setError('');
    setSaving(true);
    writer.schedule(async () => {
      try {
        await provider.save!(kind, record);
        lastSaved.current = record;
        setRows(old => old.some(row => row.id === record.id)
          ? old.map(row => row.id === record.id ? record : row) : [...old, record]);
        select(record.id);
        setNewId(undefined);
      } catch (e) {
        if (token === version.current) {
          failed.current = record;
          setError(`Could not save: ${String(e)}`);
        }
      } finally {
        if (token === version.current) setSaving(false);
      }
    });
  }

  function change(form: FormData) {
    try {
      save(profileFromForm(kind, form, current ?? { id: newId!, revision: '1' }));
    } catch (e) {
      ++version.current;
      writer.schedule();
      failed.current = undefined;
      setSaving(false);
      const issue = e instanceof ZodError ? e.issues[0] : undefined;
      setError(issue ? `${issue.path.join('.')}: ${issue.message}` : String(e));
    }
  }

  async function navigate(action: () => void | Promise<void>) {
    if (busy || (error && !window.confirm('Discard unsaved changes?'))) return;
    setBusy(true);
    failed.current = undefined;
    setError('');
    try {
      await writer.flush();
      if (!failed.current) await action();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  return <LibraryLayout items={rows} selectedId={current?.id}
    onSelect={id => { if (id !== current?.id) void navigate(() => { setNewId(undefined); select(id); }); }}
    onNew={writable ? () => void navigate(() => setNewId(crypto.randomUUID())) : undefined}
    onDuplicate={writable ? id => void navigate(() => {
      // The handler's rows can predate the flush in navigate().
      const row = lastSaved.current?.id === id ? lastSaved.current : rows.find(row => row.id === id)!;
      const copy = parseMachiningRecord(kind, { ...row, name: `${row.name.slice(0, 507)} copy`, id: crypto.randomUUID(), revision: '1' });
      save(copy);
      return writer.flush();
    }) : undefined}
    onDelete={provider?.writable?.includes(kind) && provider.remove ? id => {
      const row = rows.find(row => row.id === id)!;
      if (busy || !window.confirm(`Delete ${row.name}?`)) return;
      setBusy(true);
      void writer.flush();
      writer.schedule(() => provider.remove!(kind, id));
      void writer.flush().then(() => {
        setRows(old => old.filter(item => item.id !== id));
        if (id === current?.id) {
          select(undefined);
          failed.current = undefined;
          setError('');
        }
      }).catch(e => setError(`Could not delete: ${String(e)}`)).finally(() => setBusy(false));
    } : undefined}
    actions={<>
      <fieldset disabled={busy || saving}>{sourcePicker}</fieldset>
      {(busy || saving) && <span role="status">{saving ? 'Saving…' : 'Working…'}</span>}
      {!provider && !busy && <button type="button" className={button} onClick={() => setReload(n => n + 1)}>Retry</button>}
      {provider && !writable && <span>Read-only</span>}
      {failed.current && <button type="button" className={button} onClick={() => save(failed.current!)}>Retry</button>}
    </>}>
    {error && <p role="alert" className="break-words text-red-400">{error}</p>}
    {selectedId && !current && !busy && !newId && <p>Saved entry not found in this library.</p>}
    {(current || newId) && <form key={newId ?? current?.id} onChange={event => change(new FormData(event.currentTarget))} onSubmit={event => {
      event.preventDefault();
      event.stopPropagation();
      void writer.flush();
    }}>
      <fieldset disabled={busy || !writable}>
        <LibraryRow label="Name"><input className={field} name="name" required
          defaultValue={current?.name} /></LibraryRow>
        {kind === 'material' ? <>
          <LibraryRow label="Group"><input className={field} name="group" required defaultValue={material?.group} /></LibraryRow>
          <LibraryRow label="Grade"><input className={field} name="grade" defaultValue={material?.grade} /></LibraryRow>
        </> : kind === 'recommendation' ? <RecommendationFields materials={materials} change={change}
          data={current && 'vc' in current.data ? current.data : undefined} /> : <>
          {([
            ['minRpm', 'Minimum RPM', false], ['maxRpm', 'Maximum RPM', true],
            ['maxFeed', 'Maximum feed (mm/min)', true], ['powerKw', 'Power (kW)', false],
          ] as const).map(([name, label, required]) => (
            <LibraryRow key={name} label={label}>
              <input className={field} type="number" step="any" min="0" name={name}
                required={required} defaultValue={machine?.[name]} />
            </LibraryRow>
          ))}
          {(['flood', 'mist'] as const).map(value => (
            <LibraryRow key={value} label={`Coolant: ${value}`}>
              <input className="justify-self-start" type="checkbox" name="coolant" value={value}
                defaultChecked={machine?.coolant.includes(value) ?? false} />
            </LibraryRow>
          ))}
        </>}
      </fieldset>
    </form>}
  </LibraryLayout>;
}

function RecommendationFields({ data, materials, change }: {
  change: (form: FormData) => void;
  data?: MachiningRecord<'recommendation'>['data'];
  materials: MachiningRecord<'material'>[];
}) {
  const [group, setGroup] = useState(!!data?.materialGroup);
  const [material, setMaterial] = useState(data?.material ?? '');
  const input = useRef<HTMLInputElement>(null);
  const suggestions = new Set(materials.map(row => group ? row.data.group : row.name));
  return <>
    <LibraryRow label="Match material group">
      <input className="justify-self-start" type="checkbox" name="materialGroup" checked={group}
        onChange={event => setGroup(event.target.checked)} />
    </LibraryRow>
    <LibraryRow searchable label={group ? 'Material group' : 'Material grade'}>
      <LibraryTextSelect label={group ? 'Material group' : 'Material grade'} suggestions={[...suggestions]}
        value={material} choose={next => {
          setMaterial(next);
          const form = new FormData(input.current!.form!);
          form.set('material', next);
          change(form);
        }} />
      <input type="hidden" name="material" ref={input} value={material} />
    </LibraryRow>
    {([
      ['toolType', 'Tool type', ['flat', 'ball', 'bullnose', 'vbit', 'drill', 'laser', 'custom', 'tslot', 'dovetail']],
      ['cutterMaterial', 'Cutter material', ['carbide', 'hss', 'ceramic', 'pcd', 'other']],
      ['coolant', 'Coolant', ['', 'off', 'mist', 'flood']],
    ] as const).map(([name, label, options]) => <LibraryRow key={name} label={label}>
      <select className={field} name={name} defaultValue={data?.[name] ?? options[0]}>
        {options.map(value => <option key={value} value={value}>{value || 'Unspecified'}</option>)}
      </select>
    </LibraryRow>)}
    <LibraryRow label="Coating"><input className={field} name="coating" defaultValue={data?.coating} /></LibraryRow>
    {([
      ['minDiameter', 'Minimum diameter (mm)'], ['maxDiameter', 'Maximum diameter (mm)'],
      ['vc', 'Cutting speed Vc (m/min)'], ['fz', 'Feed per tooth fz (mm/tooth)'],
    ] as const).map(([name, label]) => <LibraryRow key={name} label={label}>
      <input className={field} type="number" step="any" min="0" name={name} required defaultValue={data?.[name]} />
    </LibraryRow>)}
    <LibraryRow label="Notes"><textarea className={field} name="notes" defaultValue={data?.notes} /></LibraryRow>
  </>;
}

import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { cuttingPresetSchema, DEFAULT_MILL_PRESETS, type CuttingPreset, type CuttingPresetProcessType } from '@kmxcnc/cam-engine';
import { useCncRuntime } from '../../context/CncContext';
import { loadJobLibrary } from '../cam/JobLibraryPicker';
import { LibraryLayout, LibraryRow } from './LibraryLayout';
import {
  parseCuttingPresetsFile,
  serializeCuttingPresetsJson,
} from '../../lib/global-tool-library-storage';
import { NumberInput } from '../ui/NumberInput';

export interface CuttingPresetsTabProps {
  presets: readonly CuttingPreset[];
  postName?: string;
  postProcessType?: CuttingPresetProcessType;
  postDefaultPresets?: readonly CuttingPreset[];
  onChangePresets: (next: CuttingPreset[]) => void;
  onStatus: (msg: string | null) => void;
  onError: (msg: string | null) => void;
}

const PROCESS_TYPES: { value: CuttingPresetProcessType; label: string }[] = [
  { value: 'mill', label: 'Mill' },
  { value: 'laser', label: 'Laser' },
  { value: 'lathe', label: 'Lathe' },
  { value: 'plasma', label: 'Plasma' },
];

function triggerDownload(filename: string, data: BlobPart, mime: string) {
  const blob = new Blob([data], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}


const field = 'w-full min-w-0 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 text-xs';
const button = 'btn-workshop !min-h-7 !px-2 !text-xs disabled:opacity-40';

function useLibraryNames(kind: 'machine' | 'material') {
  const { pluginRegistry, externalPlugins } = useCncRuntime();
  const [names, setNames] = useState<string[]>([]);
  useEffect(() => {
    const request = new AbortController();
    const sources = pluginRegistry.getMachiningDataManifests().filter(s => s.kinds.includes(kind));
    // loadJobLibrary validates provider records with parseMachiningRecord.
    void Promise.allSettled(sources.map(source =>
      loadJobLibrary(pluginRegistry, source, kind, request.signal),
    )).then(results => {
      if (request.signal.aborted) return;
      const valid = results.flatMap(r => r.status === 'fulfilled' ? r.value.map(row => row.name) : []);
      setNames([...new Set(valid)].sort());
    });
    return () => request.abort();
  }, [pluginRegistry, externalPlugins, kind]);
  return names;
}

export const CuttingPresetsTab: React.FC<CuttingPresetsTabProps> = ({
  presets,
  postName,
  postProcessType,
  postDefaultPresets,
  onChangePresets,
  onStatus,
  onError,
}) => {
  const [filter, setFilter] = useState<'all' | CuttingPresetProcessType>(
    postProcessType ?? 'all',
  );
  const [selectedId, setSelectedId] = useState<string | null>(() => presets[0]?.id ?? null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const visiblePresets = useMemo(
    () => (filter === 'all' ? presets : presets.filter((p) => p.processType === filter)),
    [presets, filter],
  );

  const selectedPreset = useMemo(() => {
    if (visiblePresets.length === 0) return null;
    return visiblePresets.find((p) => p.id === selectedId) ?? visiblePresets[0] ?? null;
  }, [visiblePresets, selectedId]);

  const suggestedDefaults = useMemo(() => {
    const src =
      postDefaultPresets && postDefaultPresets.length > 0
        ? postDefaultPresets
        : postProcessType === 'mill' || !postProcessType
          ? DEFAULT_MILL_PRESETS
          : [];
    const existingIds = new Set(presets.map((p) => p.id));
    return src.filter((p) => !existingIds.has(p.id));
  }, [postDefaultPresets, postProcessType, presets]);

  const materials = useLibraryNames('material');
  const machines = useLibraryNames('machine');
  const listId = useId();
  const [draft, setDraft] = useState<CuttingPreset>();
  const recipe = draft ?? selectedPreset;
  const laser = recipe?.processType === 'laser';
  const update = (patch: Partial<CuttingPreset>) => {
    if (recipe) setDraft(current => ({ ...(current ?? recipe), ...patch }));
  };
  const save = () => {
    if (!draft) return;
    const result = cuttingPresetSchema.safeParse({ ...draft, name: draft.name.trim(),
      material: draft.material.trim(), machineName: draft.machineName?.trim() || undefined });
    if (!result.success) {
      const issue = result.error.issues[0];
      onError(issue ? `${issue.path.join('.')}: ${issue.message}` : 'Invalid recipe');
      return;
    }
    const saved = result.data;
    onChangePresets(presets.some(p => p.id === saved.id)
      ? presets.map(p => p.id === saved.id ? saved : p) : [...presets, saved]);
    if (filter !== 'all') setFilter(saved.processType);
    setSelectedId(saved.id);
    setDraft(undefined);
    onError(null);
    onStatus(`Saved recipe "${saved.name}"`);
  };

  const handleAddPreset = () => {
    onError(null);
    const proc: CuttingPresetProcessType =
      filter !== 'all' ? filter : (postProcessType ?? 'mill');
    const id = `custom-${proc}-${Date.now().toString(36)}`;
    const next: CuttingPreset =
      proc === 'laser'
        ? {
            id,
            name: 'New laser recipe',
            material: 'Custom',
            processType: 'laser',
            toolDiameter: 0.15,
            feedRate: 250,
            spindleSpeed: 0,
            plungeFeed: 120,
            stepDown: 2,
            stepOverPct: 50,
            laserPpi: 500,
            laserPowerPct: 100,
            passes: 1,
            thickness: 3,
          }
        : {
            id,
            name: 'New recipe',
            material: 'Custom',
            processType: proc,
            toolDiameter: 6,
            feedRate: 600,
            spindleSpeed: 12000,
            plungeFeed: 120,
            stepDown: 2,
            stepOverPct: 45,
            clockwise: false,
            finishAllowance: 0,
          };
    setDraft(next);
  };

  const handleDuplicate = (preset: CuttingPreset) => {
    const id = `custom-${preset.processType}-${Date.now().toString(36)}`;
    const clone: CuttingPreset = { ...preset, id, name: `${preset.name} Copy` };
    setDraft(clone);
  };

  const handleDelete = (id: string) => {
    const next = presets.filter((p) => p.id !== id);
    onChangePresets(next);
    if (selectedPreset?.id === id) {
      setSelectedId(next[0]?.id ?? null);
    }
    onStatus('Deleted recipe');
  };

  const handleAddDefaults = () => {
    if (suggestedDefaults.length === 0) return;
    onChangePresets([...presets, ...suggestedDefaults.map((p) => ({ ...p }))]);
    setFilter('all');
    setSelectedId(suggestedDefaults[0]?.id ?? selectedId);
    onStatus(`Added ${suggestedDefaults.length} default recipe(s)`);
  };

  const handleSaveFile = () => {
    const json = serializeCuttingPresetsJson(presets);
    triggerDownload('kmxcnc-cutting-presets.presets.json', json, 'application/json');
    onStatus(`Saved ${presets.length} recipe(s) to .presets.json`);
  };

  const handleLoadFile = async (file: File) => {
    onError(null);
    try {
      const text = await file.text();
      const loaded = parseCuttingPresetsFile(text);
      if (loaded.length === 0) {
        onError(`No valid recipes found in "${file.name}".`);
        return;
      }
      const byId = new Map<string, CuttingPreset>();
      for (const p of presets) byId.set(p.id, p);
      for (const p of loaded) byId.set(p.id, p);
      const merged = Array.from(byId.values());
      onChangePresets(merged);
      setFilter('all');
      setSelectedId(loaded[0]?.id ?? null);
      onStatus(`Loaded ${loaded.length} recipe(s) from ${file.name}`);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  type NumericKey = { [K in keyof CuttingPreset]-?: NonNullable<CuttingPreset[K]> extends number ? K : never }[keyof CuttingPreset];
  function number(key: NumericKey, label: string, min = 0, max?: number, integer = false, placeholder?: string) {
    return <LibraryRow label={label}>
      <NumberInput className={field} value={recipe?.[key] ?? ''} min={min} max={max}
        integer={integer} step={integer ? 1 : 'any'} placeholder={placeholder}
        onChange={value => update({ [key]: value })}
        onClear={['toolNumber', 'flutes', 'laserPpi', 'laserPowerPct', 'passes', 'thickness', 'finishAllowance', 'peckDepth'].includes(key)
          ? () => update({ [key]: undefined }) : undefined} />
    </LibraryRow>;
  }
  function choice<K extends 'operation' | 'toolType' | 'cutterMaterial' | 'entry' | 'coolant'>(
    key: K, label: string, options: readonly NonNullable<CuttingPreset[K]>[], empty = 'Any',
  ) {
    return <LibraryRow label={label}>
      <select className={field} value={recipe?.[key] ?? ''} onChange={e => update({ [key]: e.target.value || undefined })}>
        <option value="">{empty}</option>
        {options.map(value => <option key={value} value={value}>{value}</option>)}
      </select>
    </LibraryRow>;
  }

  return <LibraryLayout items={visiblePresets} selectedId={recipe?.id}
    onSelect={id => {
      if (draft) return onError('Save or cancel the current recipe first.');
      setSelectedId(id);
    }}
    actions={<>
      <strong>Cutting Data</strong>
      <fieldset disabled={!!draft} className="flex flex-wrap items-center gap-1">
        <select aria-label="Filter by process" className={`${field} !w-auto`} value={filter}
          onChange={e => setFilter(e.target.value as typeof filter)}>
          <option value="all">All processes</option>
          {PROCESS_TYPES.map(p => <option key={p.value} value={p.value}>{p.label}</option>)}
        </select>
        <button type="button" className={button} onClick={handleAddPreset}>New recipe</button>
        <button type="button" className={button} disabled={!selectedPreset} onClick={() => selectedPreset && handleDuplicate(selectedPreset)}>Duplicate</button>
        <button type="button" className={button} disabled={!selectedPreset} onClick={() => {
          if (selectedPreset && window.confirm(`Delete recipe "${selectedPreset.name}"?`)) handleDelete(selectedPreset.id);
        }}>Delete</button>
        {!!suggestedDefaults.length && <button type="button" className={button} onClick={handleAddDefaults}>Add {postName} defaults ({suggestedDefaults.length})</button>}
        <button type="button" className={button} onClick={() => fileInputRef.current?.click()}>Load file</button>
        <button type="button" className={button} disabled={!presets.length} onClick={handleSaveFile}>Save file</button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".json"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void handleLoadFile(f);
            e.target.value = '';
          }}
        />
      </fieldset>
    </>}>
    {!recipe ? <p>Select or create a recipe.</p> : <div key={recipe.id} className="space-y-3 text-xs">
      <div className="flex items-center gap-2">
        <strong className="mr-auto">Recipe{draft && ' • unsaved'}</strong>
        <button type="button" className={button} disabled={!draft} onClick={save}>Save</button>
        <button type="button" className={button} disabled={!draft} onClick={() => { setDraft(undefined); onError(null); }}>Cancel</button>
      </div>
      <fieldset>
        <legend>Application</legend>
        <LibraryRow label="Recipe name"><input className={field} value={recipe.name} onChange={e => update({ name: e.target.value })} /></LibraryRow>
        <LibraryRow label="Process">
          <select className={field} value={recipe.processType} onChange={e => update({ processType: e.target.value as CuttingPresetProcessType,
            toolNumber: undefined, toolType: undefined, cutterMaterial: undefined, coating: undefined, flutes: undefined, operation: undefined })}>
            {PROCESS_TYPES.map(p => <option key={p.value} value={p.value}>{p.label}</option>)}
          </select>
        </LibraryRow>
        <LibraryRow label="Material">
          <input className={field} list={listId+'materials'} value={recipe.material} onChange={e => update({ material: e.target.value })} />
          <datalist id={listId+'materials'}>{materials.map(name => <option key={name} value={name} />)}</datalist>
        </LibraryRow>
        <LibraryRow label="Machine">
          <input className={field} list={listId+'machines'} placeholder="Any machine" value={recipe.machineName ?? ''} onChange={e => update({ machineName: e.target.value || undefined })} />
          <datalist id={listId+'machines'}>{machines.map(name => <option key={name} value={name} />)}</datalist>
        </LibraryRow>
        {recipe.processType === 'mill' && choice('operation', 'Operation', ['contour','pocket','helix','drill','surface3d'])}
      </fieldset>
      <fieldset>
        <legend>Tool</legend>
        {number('toolNumber', 'Tool number', 1, undefined, true, 'Generic (any number)')}
        {number('toolDiameter', laser ? 'Kerf / spot Ø (mm)' : 'Tool diameter (mm)', 0.01)}
        {!laser && <>
          {choice('toolType', 'Tool type', ['flat','ball','bullnose','vbit','drill','custom','tslot','dovetail'])}
          {choice('cutterMaterial', 'Cutter material', ['hss','carbide','ceramic','pcd','other'])}
          {number('flutes', 'Flutes', 1, undefined, true, 'Any')}
          <LibraryRow label="Coating"><input className={field} placeholder="Any" value={recipe.coating ?? ''} onChange={e => update({ coating: e.target.value || undefined })} /></LibraryRow>
        </>}
      </fieldset>
      <fieldset>
        <legend>{laser ? 'Laser' : 'Feeds and speeds'}</legend>
        {number('feedRate', 'Feed rate (mm/min)', 1)}
        {choice('coolant', laser ? 'Air assist / coolant' : 'Coolant', ['off','mist','flood'], 'Unchanged')}
        {laser ? <>
          {number('laserPpi', 'Laser PPI (P)')}
          {number('laserPowerPct', 'Power % (Q)', 0, 100)}
          {number('passes', 'Passes', 1, undefined, true)}
          {number('thickness', 'Thickness (mm)')}
          {number('stepOverPct', 'Etch stepover (%)', 5, 95)}
        </> : <>
          {number('spindleSpeed', 'Spindle (RPM)')}
          {number('plungeFeed', 'Plunge feed (mm/min)', 1)}
        </>}
      </fieldset>
      {!laser && <fieldset>
        <legend>Cut strategy</legend>
        {number('stepDown', 'Step down / DOC (mm)', 0.05)}
        {number('stepOverPct', 'Stepover (%)', 5, 95)}
        {number('finishAllowance', 'Finish allowance (mm)')}
        {choice('entry', 'Pocket entry', ['plunge','ramp','helix'], 'Unchanged')}
        {number('peckDepth', 'Drill peck depth (mm)', 0.05, undefined, false, String(recipe.stepDown))}
        <LibraryRow label="Conventional (CW)"><input type="checkbox" checked={!!recipe.clockwise} onChange={e => update({ clockwise: e.target.checked })} /></LibraryRow>
      </fieldset>}
      <LibraryRow label="Notes"><input className={field} value={recipe.notes ?? ''} onChange={e => update({ notes: e.target.value || undefined })} /></LibraryRow>
    </div>}
  </LibraryLayout>;
};

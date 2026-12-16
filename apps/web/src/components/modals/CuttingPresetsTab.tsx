import React, { useMemo, useRef, useState } from 'react';
import {
  Copy,
  FolderOpen,
  Plus,
  Save,
  Sparkles,
  Trash2,
} from 'lucide-react';
import {
  DEFAULT_MILL_PRESETS,
  type CuttingPreset,
  type CuttingPresetCoolant,
  type CuttingPresetEntry,
  type CuttingPresetProcessType,
} from '@kmxcnc/cam-engine';
import {
  parseCuttingPresetsFile,
  serializeCuttingPresetsJson,
} from '../../lib/global-tool-library-storage';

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

  const updateSelected = (patch: Partial<CuttingPreset>) => {
    if (!selectedPreset) return;
    onChangePresets(
      presets.map((p) => (p.id === selectedPreset.id ? { ...p, ...patch } : p)),
    );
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
            name: 'New Laser Material',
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
            name: 'New Mill Preset',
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
    onChangePresets([...presets, next]);
    setSelectedId(id);
    onStatus(`Added preset "${next.name}"`);
  };

  const handleDuplicate = (preset: CuttingPreset) => {
    const id = `custom-${preset.processType}-${Date.now().toString(36)}`;
    const clone: CuttingPreset = { ...preset, id, name: `${preset.name} Copy` };
    onChangePresets([...presets, clone]);
    setSelectedId(id);
    onStatus(`Duplicated "${preset.name}"`);
  };

  const handleDelete = (id: string) => {
    const next = presets.filter((p) => p.id !== id);
    onChangePresets(next);
    if (selectedId === id) {
      setSelectedId(next[0]?.id ?? null);
    }
    onStatus('Deleted cutting preset');
  };

  const handleAddDefaults = () => {
    if (suggestedDefaults.length === 0) return;
    onChangePresets([...presets, ...suggestedDefaults.map((p) => ({ ...p }))]);
    setSelectedId(suggestedDefaults[0]?.id ?? selectedId);
    onStatus(`Added ${suggestedDefaults.length} default preset(s)`);
  };

  const handleSaveFile = () => {
    const json = serializeCuttingPresetsJson(presets);
    triggerDownload('kmxcnc-cutting-presets.presets.json', json, 'application/json');
    onStatus(`Saved ${presets.length} preset(s) to .presets.json`);
  };

  const handleLoadFile = async (file: File) => {
    onError(null);
    try {
      const text = await file.text();
      const loaded = parseCuttingPresetsFile(text);
      if (loaded.length === 0) {
        onError(`No valid cutting presets found in "${file.name}".`);
        return;
      }
      const byId = new Map<string, CuttingPreset>();
      for (const p of presets) byId.set(p.id, p);
      for (const p of loaded) byId.set(p.id, p);
      const merged = Array.from(byId.values());
      onChangePresets(merged);
      setSelectedId(loaded[0]?.id ?? null);
      onStatus(`Loaded ${loaded.length} preset(s) from ${file.name}`);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* Sub-toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2 text-xs">
        <div className="flex items-center gap-1">
          {(['all', 'mill', 'laser', 'lathe', 'plasma'] as const).map((key) => {
            const count =
              key === 'all'
                ? presets.length
                : presets.filter((p) => p.processType === key).length;
            if (key !== 'all' && key !== 'mill' && key !== 'laser' && count === 0) return null;
            return (
              <button
                key={key}
                type="button"
                onClick={() => setFilter(key)}
                className={`rounded px-2 py-0.5 text-[11px] font-semibold capitalize transition ${
                  filter === key
                    ? 'bg-[var(--accent-cyan)] text-slate-950'
                    : 'border border-[var(--border-default)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                {key} ({count})
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={handleAddPreset}
            className="btn-workshop !min-h-7 !px-2.5 !text-xs !bg-[var(--accent-primary)] !text-slate-950 !border-transparent font-bold"
          >
            <Plus className="h-3.5 w-3.5" />
            Add Preset
          </button>
          {suggestedDefaults.length > 0 && (
            <button
              type="button"
              onClick={handleAddDefaults}
              className="btn-workshop !min-h-7 !px-2.5 !text-xs !border-amber-500/40 !bg-amber-500/10 !text-amber-300"
            >
              <Sparkles className="h-3.5 w-3.5" />
              Add {postName ? `${postName.split(' ')[0]} ` : ''}Defaults ({suggestedDefaults.length})
            </button>
          )}
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="btn-workshop !min-h-7 !px-2.5 !text-xs"
          >
            <FolderOpen className="h-3.5 w-3.5" />
            Load File
          </button>
          <button
            type="button"
            disabled={presets.length === 0}
            onClick={handleSaveFile}
            className="btn-workshop !min-h-7 !px-2.5 !text-xs disabled:opacity-40"
          >
            <Save className="h-3.5 w-3.5" />
            Save File
          </button>
        </div>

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
      </div>

      {/* Main split */}
      <div className="grid min-h-0 flex-1 grid-cols-1 overflow-hidden lg:grid-cols-12">
        {/* Left: Presets list */}
        <div className="flex min-h-0 flex-col overflow-auto border-b border-[var(--border-default)] lg:col-span-7 lg:border-b-0 lg:border-r">
          {visiblePresets.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center text-xs text-[var(--text-muted)]">
              <p>No cutting presets in this category yet.</p>
              <p>Click &quot;Add Preset&quot; or load defaults / a .presets.json file.</p>
            </div>
          ) : (
            <table className="w-full border-collapse text-left text-xs">
              <thead className="sticky top-0 z-10 bg-[var(--bg-panel)] text-[10px] uppercase tracking-wider text-[var(--text-muted)]">
                <tr className="border-b border-[var(--border-default)]">
                  <th className="px-3 py-2">Name</th>
                  <th className="px-2 py-2">Material</th>
                  <th className="px-2 py-2">Process</th>
                  <th className="px-2 py-2">Cutting Data</th>
                  <th className="px-2 py-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {visiblePresets.map((pr) => {
                  const isSel = selectedPreset?.id === pr.id;
                  const coolantTag =
                    pr.coolant === 'mist'
                      ? ' · M7'
                      : pr.coolant === 'flood'
                        ? ' · M8'
                        : pr.coolant === 'off'
                          ? ' · M9'
                          : '';
                  const summary =
                    pr.processType === 'laser'
                      ? `P${pr.laserPpi ?? 0} Q${pr.laserPowerPct ?? 100}% · F${pr.feedRate}${
                          pr.passes && pr.passes > 1 ? ` · ${pr.passes}p` : ''
                        }${pr.thickness ? ` · ${pr.thickness}mm` : ''}${coolantTag}`
                      : `Ø${pr.toolDiameter} · S${pr.spindleSpeed} · F${pr.feedRate} · DOC ${pr.stepDown}${coolantTag}`;
                  return (
                    <tr
                      key={pr.id}
                      onClick={() => setSelectedId(pr.id)}
                      className={`cursor-pointer border-b border-[var(--border-subtle)] transition ${
                        isSel
                          ? 'bg-[var(--accent-primary)]/15 text-[var(--text-primary)]'
                          : 'hover:bg-[var(--bg-panel)]/70'
                      }`}
                    >
                      <td className="px-3 py-2 font-semibold">{pr.name}</td>
                      <td className="px-2 py-2 text-[var(--text-secondary)]">{pr.material}</td>
                      <td className="px-2 py-2">
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-bold uppercase ${
                            pr.processType === 'laser'
                              ? 'bg-amber-500/20 text-amber-300'
                              : 'bg-cyan-500/20 text-cyan-300'
                          }`}
                        >
                          {pr.processType}
                        </span>
                      </td>
                      <td className="px-2 py-2 font-mono-tabular text-[11px] text-[var(--text-secondary)]">
                        {summary}
                      </td>
                      <td className="px-2 py-2 text-right" onClick={(e) => e.stopPropagation()}>
                        <div className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => handleDuplicate(pr)}
                            title="Duplicate preset"
                            className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                          >
                            <Copy className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDelete(pr.id)}
                            title="Delete preset"
                            className="rounded p-1 text-[var(--text-muted)] hover:bg-red-500/15 hover:text-red-400"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        {/* Right: Selected preset editor */}
        <div className="flex min-h-0 flex-col overflow-auto bg-[var(--bg-panel)]/40 p-4 text-xs lg:col-span-5">
          {!selectedPreset ? (
            <div className="flex flex-1 items-center justify-center text-[var(--text-muted)]">
              Select a cutting preset to edit its parameters.
            </div>
          ) : (
            <div className="space-y-3">
              <div className="text-xs font-bold uppercase tracking-wider text-[var(--text-secondary)]">
                Edit Cutting Preset
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <label className="col-span-2 flex flex-col gap-1">
                  <span className="text-[11px] text-[var(--text-secondary)]">Preset Name</span>
                  <input
                    type="text"
                    value={selectedPreset.name}
                    onChange={(e) => updateSelected({ name: e.target.value })}
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 text-xs"
                  />
                </label>

                <label className="flex flex-col gap-1">
                  <span className="text-[11px] text-[var(--text-secondary)]">Material</span>
                  <input
                    type="text"
                    value={selectedPreset.material}
                    onChange={(e) => updateSelected({ material: e.target.value })}
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 text-xs"
                  />
                </label>

                <label className="flex flex-col gap-1">
                  <span className="text-[11px] text-[var(--text-secondary)]">Process Type</span>
                  <select
                    value={selectedPreset.processType}
                    onChange={(e) =>
                      updateSelected({
                        processType: e.target.value as CuttingPresetProcessType,
                      })
                    }
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 text-xs"
                  >
                    {PROCESS_TYPES.map((pt) => (
                      <option key={pt.value} value={pt.value}>
                        {pt.label}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="flex flex-col gap-1">
                  <span className="text-[11px] text-[var(--text-secondary)]">
                    Feed Rate (mm/min)
                  </span>
                  <input
                    type="number"
                    min={1}
                    step="any"
                    value={selectedPreset.feedRate}
                    onChange={(e) =>
                      updateSelected({ feedRate: Math.max(1, Number(e.target.value) || 1) })
                    }
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular text-xs"
                  />
                </label>

                <label className="flex flex-col gap-1">
                  <span className="text-[11px] text-[var(--text-secondary)]">
                    {selectedPreset.processType === 'laser'
                      ? 'Kerf / Spot Ø (mm)'
                      : 'Tool Diameter (mm)'}
                  </span>
                  <input
                    type="number"
                    min={0.01}
                    step="any"
                    value={selectedPreset.toolDiameter}
                    onChange={(e) =>
                      updateSelected({
                        toolDiameter: Math.max(0.01, Number(e.target.value) || 0.15),
                      })
                    }
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular text-xs"
                  />
                </label>

                <label className="flex flex-col gap-1">
                  <span className="text-[11px] text-[var(--text-secondary)]">
                    {selectedPreset.processType === 'laser'
                      ? 'Air Assist / Coolant'
                      : 'Coolant'}
                  </span>
                  <select
                    value={selectedPreset.coolant ?? ''}
                    onChange={(e) =>
                      updateSelected({
                        coolant: e.target.value
                          ? (e.target.value as CuttingPresetCoolant)
                          : undefined,
                      })
                    }
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 text-xs"
                  >
                    <option value="">Unchanged</option>
                    <option value="off">Off (M9)</option>
                    <option value="mist">Mist / Air Assist (M7)</option>
                    <option value="flood">Flood (M8)</option>
                  </select>
                </label>

                {selectedPreset.processType === 'laser' ? (
                  <>
                    <label className="flex flex-col gap-1">
                      <span className="text-[11px] text-[var(--text-secondary)]">
                        Laser PPI (P)
                      </span>
                      <input
                        type="number"
                        min={0}
                        step={10}
                        value={selectedPreset.laserPpi ?? 300}
                        onChange={(e) =>
                          updateSelected({
                            laserPpi: Math.max(0, Number(e.target.value) || 0),
                          })
                        }
                        className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular text-xs"
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-[11px] text-[var(--text-secondary)]">
                        Power % (Q)
                      </span>
                      <input
                        type="number"
                        min={0}
                        max={100}
                        step={5}
                        value={selectedPreset.laserPowerPct ?? 100}
                        onChange={(e) =>
                          updateSelected({
                            laserPowerPct: Math.min(100, Math.max(0, Number(e.target.value) || 0)),
                          })
                        }
                        className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular text-xs"
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-[11px] text-[var(--text-secondary)]">Passes</span>
                      <input
                        type="number"
                        min={1}
                        step={1}
                        value={selectedPreset.passes ?? 1}
                        onChange={(e) =>
                          updateSelected({
                            passes: Math.max(1, Math.trunc(Number(e.target.value) || 1)),
                          })
                        }
                        className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular text-xs"
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-[11px] text-[var(--text-secondary)]">
                        Thickness (mm)
                      </span>
                      <input
                        type="number"
                        min={0}
                        step="any"
                        value={selectedPreset.thickness ?? 0}
                        onChange={(e) =>
                          updateSelected({
                            thickness: Math.max(0, Number(e.target.value) || 0),
                          })
                        }
                        className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular text-xs"
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-[11px] text-[var(--text-secondary)]">
                        Etch Stepover (%)
                      </span>
                      <input
                        type="number"
                        min={5}
                        max={95}
                        step={5}
                        value={selectedPreset.stepOverPct}
                        onChange={(e) =>
                          updateSelected({
                            stepOverPct: Math.min(95, Math.max(5, Number(e.target.value) || 50)),
                          })
                        }
                        className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular text-xs"
                      />
                    </label>
                  </>
                ) : (
                  <>
                    <label className="flex flex-col gap-1">
                      <span className="text-[11px] text-[var(--text-secondary)]">
                        Spindle (RPM)
                      </span>
                      <input
                        type="number"
                        min={0}
                        step={500}
                        value={selectedPreset.spindleSpeed}
                        onChange={(e) =>
                          updateSelected({
                            spindleSpeed: Math.max(0, Number(e.target.value) || 0),
                          })
                        }
                        className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular text-xs"
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-[11px] text-[var(--text-secondary)]">
                        Plunge Feed (mm/min)
                      </span>
                      <input
                        type="number"
                        min={1}
                        step="any"
                        value={selectedPreset.plungeFeed}
                        onChange={(e) =>
                          updateSelected({
                            plungeFeed: Math.max(1, Number(e.target.value) || 1),
                          })
                        }
                        className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular text-xs"
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-[11px] text-[var(--text-secondary)]">
                        Step Down / DOC (mm)
                      </span>
                      <input
                        type="number"
                        min={0.05}
                        step="any"
                        value={selectedPreset.stepDown}
                        onChange={(e) =>
                          updateSelected({
                            stepDown: Math.max(0.05, Number(e.target.value) || 0.5),
                          })
                        }
                        className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular text-xs"
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-[11px] text-[var(--text-secondary)]">
                        Stepover (%)
                      </span>
                      <input
                        type="number"
                        min={5}
                        max={95}
                        step={5}
                        value={selectedPreset.stepOverPct}
                        onChange={(e) =>
                          updateSelected({
                            stepOverPct: Math.min(95, Math.max(5, Number(e.target.value) || 40)),
                          })
                        }
                        className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular text-xs"
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-[11px] text-[var(--text-secondary)]">
                        Finish Allowance (mm)
                      </span>
                      <input
                        type="number"
                        min={0}
                        step="any"
                        value={selectedPreset.finishAllowance ?? 0}
                        onChange={(e) =>
                          updateSelected({
                            finishAllowance: Math.max(0, Number(e.target.value) || 0),
                          })
                        }
                        className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular text-xs"
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-[11px] text-[var(--text-secondary)]">
                        Pocket Entry
                      </span>
                      <select
                        value={selectedPreset.entry ?? ''}
                        onChange={(e) =>
                          updateSelected({
                            entry: e.target.value
                              ? (e.target.value as CuttingPresetEntry)
                              : undefined,
                          })
                        }
                        className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 text-xs"
                      >
                        <option value="">Unchanged</option>
                        <option value="plunge">Plunge</option>
                        <option value="ramp">Ramp</option>
                        <option value="helix">Helix</option>
                      </select>
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-[11px] text-[var(--text-secondary)]">
                        Drill Peck Depth (mm)
                      </span>
                      <input
                        type="number"
                        min={0.05}
                        step="any"
                        placeholder={String(selectedPreset.stepDown)}
                        value={selectedPreset.peckDepth ?? ''}
                        onChange={(e) =>
                          updateSelected({
                            peckDepth:
                              e.target.value.trim() === ''
                                ? undefined
                                : Math.max(0.05, Number(e.target.value) || 0.5),
                          })
                        }
                        className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular text-xs"
                      />
                    </label>
                    <label className="flex cursor-pointer items-center gap-2 pt-5">
                      <input
                        type="checkbox"
                        checked={Boolean(selectedPreset.clockwise)}
                        onChange={(e) => updateSelected({ clockwise: e.target.checked })}
                        className="accent-amber-500"
                      />
                      <span className="text-[11px] text-[var(--text-secondary)]">
                        Conventional (CW)
                      </span>
                    </label>
                  </>
                )}

                <label className="col-span-2 flex flex-col gap-1">
                  <span className="text-[11px] text-[var(--text-secondary)]">Notes</span>
                  <input
                    type="text"
                    value={selectedPreset.notes ?? ''}
                    placeholder="Optional notes (flutes, coolant, focal height...)"
                    onChange={(e) =>
                      updateSelected({ notes: e.target.value.trim() ? e.target.value : undefined })
                    }
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 text-xs"
                  />
                </label>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  Copy,
  Loader2,
  Plus,
  RefreshCw,
  Save,
  Trash2,
  Upload,
  Wrench,
  X,
} from 'lucide-react';
import type { IgmTool, IgmToolType } from '@kmxcnc/igm';
import type { FileStorage } from '@kmxcnc/kmx-protocol';
import { inchesToMm, mmToInches, type LengthUnit } from '@kmxcnc/cnc-core';
import {
  ToolPreviewRenderer,
  buildRevolvedProfileMesh,
  extractRadialToolProfile,
  normalizeToolMesh,
  type MeshGeometryData,
} from '@kmxcnc/viewer-3d';
import { ToolHolderControls } from '../cnc/ToolHolderControls';
import { ToolMeshSetupControls } from '../cnc/ToolMeshSetupControls';
import {
  isSupportedToolMeshFile,
  listToolImageFiles,
  loadToolShapeFromStorage,
  uploadToolImageFile,
} from '../../lib/tool-mesh-loader';
import { loadViewer3dPrefs } from '../../lib/ui-preferences';

const TOOL_TYPES: ReadonlyArray<{ value: IgmToolType; label: string }> = [
  { value: 'flat', label: 'Flat Endmill' },
  { value: 'ball', label: 'Ball Nose' },
  { value: 'bullnose', label: 'Bullnose' },
  { value: 'vbit', label: 'V-Bit' },
  { value: 'drill', label: 'Drill' },
  { value: 'laser', label: 'Laser' },
  { value: 'custom', label: 'Custom' },
];

export interface ToolTableTabProps {
  theme: 'dark' | 'light';
  unit: LengthUnit;
  tools: IgmTool[];
  storage: FileStorage;
  canSave: boolean;
  onSaveTools: (next: IgmTool[]) => Promise<void>;
  onReloadTools: () => Promise<void>;
}

function roundNum(v: number, dp = 4): number {
  return Number.isFinite(v) ? Number(v.toFixed(dp)) : 0;
}

export const ToolTableTab: React.FC<ToolTableTabProps> = ({
  theme,
  unit,
  tools,
  storage,
  canSave,
  onSaveTools,
  onReloadTools,
}) => {
  const [draft, setDraft] = useState<IgmTool[]>(tools);
  const [dirty, setDirty] = useState(false);
  const [selectedIdx, setSelectedIdx] = useState<number>(0);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [reloading, setReloading] = useState(false);

  // Available 3D files in data/ToolImages + auto-loaded mesh for selected tool
  const [availableToolImages, setAvailableToolImages] = useState<string[]>([]);
  const [selectedMesh, setSelectedMesh] = useState<MeshGeometryData | null>(null);
  const [showRevolvedProfile, setShowRevolvedProfile] = useState(false);
  const [loadingMesh, setLoadingMesh] = useState(false);
  const [meshStatus, setMeshStatus] = useState<string | null>(null);
  const meshInputRef = useRef<HTMLInputElement | null>(null);

  // 3D preview renderer mount
  const previewHostRef = useRef<HTMLDivElement | null>(null);
  const previewRendererRef = useRef<ToolPreviewRenderer | null>(null);

  useEffect(() => {
    setDraft(tools);
    setDirty(false);
  }, [tools]);

  // List available 3D models in data/ToolImages on mount / storage change
  useEffect(() => {
    let cancelled = false;
    void listToolImageFiles(storage).then((files) => {
      if (!cancelled) {
        setAvailableToolImages(files);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [storage]);

  const safeSelectedIdx =
    draft.length === 0 ? -1 : Math.min(Math.max(selectedIdx, 0), draft.length - 1);
  const selectedTool = safeSelectedIdx >= 0 ? draft[safeSelectedIdx]! : null;
  const selectedShapeFile =
    selectedTool?.type === 'custom' ? (selectedTool.shapeFile?.trim() ?? '') : '';

  // Automatically load selected tool's 3D shape from data/ToolImages/<shapeFile>
  useEffect(() => {
    if (!selectedShapeFile || !isSupportedToolMeshFile(selectedShapeFile)) {
      setSelectedMesh(null);
      setLoadingMesh(false);
      setMeshStatus(null);
      return;
    }

    let cancelled = false;
    setLoadingMesh(true);
    setMeshStatus(null);

    void loadToolShapeFromStorage(storage, selectedShapeFile)
      .then((geom) => {
        if (cancelled) return;
        setSelectedMesh(geom);
        setLoadingMesh(false);
        setMeshStatus(
          geom ? `Loaded tool model: ${selectedShapeFile}` : null,
        );
      })
      .catch(() => {
        if (cancelled) return;
        setSelectedMesh(null);
        setLoadingMesh(false);
        setMeshStatus(`Tool model not found: ${selectedShapeFile} (using parametric)`);
      });

    return () => {
      cancelled = true;
    };
  }, [storage, selectedShapeFile]);

  const toUi = (mm: number | undefined, dp = 3): number => {
    const val = mm ?? 0;
    return unit === 'in' ? roundNum(mmToInches(val), dp + 1) : roundNum(val, dp);
  };

  const fromUi = (val: number): number => {
    if (!Number.isFinite(val)) return 0;
    return unit === 'in' ? inchesToMm(val) : val;
  };

  // Mount & resize 3D preview renderer
  useEffect(() => {
    const host = previewHostRef.current;
    if (!host) return;
    let renderer: ToolPreviewRenderer | null = null;
    try {
      renderer = new ToolPreviewRenderer({
        theme,
        rendererBackend: loadViewer3dPrefs().rendererId,
      });
      renderer.mount(host);
      previewRendererRef.current = renderer;
    } catch {
      return;
    }

    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect && rect.width > 0 && rect.height > 0) {
        renderer?.resize(rect.width, rect.height);
      }
    });
    ro.observe(host);

    return () => {
      ro.disconnect();
      renderer?.unmount();
      previewRendererRef.current = null;
    };
  }, []);

  useEffect(() => {
    previewRendererRef.current?.setTheme(theme);
  }, [theme]);

  const normalizedMesh = useMemo(
    () => (selectedMesh ? normalizeToolMesh(selectedMesh, selectedTool) : null),
    [selectedMesh, selectedTool],
  );

  const previewMesh = useMemo(() => {
    if (!normalizedMesh) return null;
    if (!showRevolvedProfile) return normalizedMesh.mesh;
    const profile = extractRadialToolProfile(normalizedMesh.mesh, 96, {
      assumeCentered: true,
      maxHeightMm: selectedTool?.shapeTransform?.fluteLengthMm,
    });
    return (profile ? buildRevolvedProfileMesh(profile) : null) ?? normalizedMesh.mesh;
  }, [normalizedMesh, showRevolvedProfile, selectedTool?.shapeTransform?.fluteLengthMm]);

  useEffect(() => {
    previewRendererRef.current?.setTool(selectedTool, previewMesh);
  }, [selectedTool, previewMesh]);

  const updateToolAt = (idx: number, patch: Partial<IgmTool>) => {
    setDraft((prev) => prev.map((t, i) => (i === idx ? { ...t, ...patch } : t)));
    setDirty(true);
    setErrorMsg(null);
  };

  const handleAddTool = () => {
    const nextNum = draft.reduce((max, t) => Math.max(max, t.number), 0) + 1;
    const newTool: IgmTool = {
      number: nextNum,
      id: 1000 + nextNum,
      type: 'flat',
      diameter: 6,
      length: 40,
      xOffset: 0,
      yOffset: 0,
      feedTime: 0,
      feedDist: 0,
      name: `Tool ${nextNum}`,
    };
    setDraft((prev) => [...prev, newTool]);
    setSelectedIdx(draft.length);
    setDirty(true);
  };

  const handleDuplicateTool = (idx: number) => {
    const src = draft[idx];
    if (!src) return;
    const nextNum = draft.reduce((max, t) => Math.max(max, t.number), 0) + 1;
    const copy: IgmTool = {
      ...src,
      number: nextNum,
      id: 1000 + nextNum,
      feedTime: 0,
      feedDist: 0,
    };
    setDraft((prev) => [...prev, copy]);
    setSelectedIdx(draft.length);
    setDirty(true);
  };

  const handleDeleteTool = (idx: number) => {
    setDraft((prev) => prev.filter((_, i) => i !== idx));
    setSelectedIdx((prev) => Math.max(0, Math.min(prev, draft.length - 2)));
    setDirty(true);
  };

  const handleSave = async () => {
    if (!canSave) return;
    setSaving(true);
    setErrorMsg(null);
    try {
      await onSaveTools(draft);
      setDirty(false);
      setStatusMsg('Saved data/Default.tbl');
      setTimeout(() => setStatusMsg(null), 3000);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleReload = async () => {
    setReloading(true);
    setErrorMsg(null);
    try {
      await onReloadTools();
      setDirty(false);
      setStatusMsg('Reloaded data/Default.tbl');
      setTimeout(() => setStatusMsg(null), 2500);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setReloading(false);
    }
  };

  const handleLoadMeshFile = async (file: File) => {
    if (!selectedTool || safeSelectedIdx < 0) return;
    setLoadingMesh(true);
    setErrorMsg(null);
    try {
      const { filename, geometry } = await uploadToolImageFile(storage, file);
      setSelectedMesh(geometry);
      setMeshStatus(`Uploaded tool model: ${filename}`);
      setAvailableToolImages((prev) =>
        prev.includes(filename) ? prev : [...prev, filename].sort((a, b) => a.localeCompare(b)),
      );
      updateToolAt(safeSelectedIdx, { type: 'custom', shapeFile: filename });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingMesh(false);
    }
  };

  const selectedSummary = useMemo(() => {
    if (!selectedTool) return null;
    return {
      dia: `${toUi(selectedTool.diameter, 3)} ${unit}`,
      len: `${toUi(selectedTool.length, 3)} ${unit}`,
      xOff: `${toUi(selectedTool.xOffset, 3)} ${unit}`,
      yOff: `${toUi(selectedTool.yOffset, 3)} ${unit}`,
    };
  }, [selectedTool, unit]);

  return (
    <div className="flex h-full flex-col gap-4 overflow-y-auto p-4">
      {/* Header bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-3">
        <div>
          <h2 className="flex items-center gap-1.5 text-sm font-bold text-[var(--text-primary)]">
            <Wrench className="h-4 w-4 text-[var(--accent-primary)]" />
            Tool Table (<code>data/Default.tbl</code>)
            {dirty && (
              <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-bold text-amber-300">
                UNSAVED
              </span>
            )}
          </h2>
          <p className="text-xs text-[var(--text-muted)]">
            Displayed in <strong>{unit}</strong>, saved in KMotionX-compatible <code>Default.tbl</code> format (preserves wear counters).
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {statusMsg && (
            <span className="flex items-center gap-1 text-xs font-semibold text-emerald-400">
              <CheckCircle2 className="h-3.5 w-3.5" />
              {statusMsg}
            </span>
          )}
          {errorMsg && (
            <span className="text-xs font-semibold text-red-400">{errorMsg}</span>
          )}
          <button
            type="button"
            onClick={handleAddTool}
            className="btn-workshop !min-h-8 !px-2.5 !text-xs"
          >
            <Plus className="h-3.5 w-3.5" />
            Add Tool
          </button>
          <button
            type="button"
            disabled={reloading}
            onClick={() => void handleReload()}
            className="btn-workshop !min-h-8 !px-2.5 !text-xs"
            title="Reload data/Default.tbl from storage"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${reloading ? 'animate-spin' : ''}`} />
            Reload
          </button>
          <button
            type="button"
            disabled={!canSave || saving}
            onClick={() => void handleSave()}
            className="btn-workshop !min-h-8 !px-3 !text-xs !bg-[var(--accent-primary)] !text-slate-950 !border-transparent"
          >
            <Save className="h-3.5 w-3.5" />
            Save Default.tbl
          </button>
        </div>
      </div>

      {/* Main split: Table (left) + Live 3D Tool Preview (right) */}
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 xl:grid-cols-12">
        {/* Tool Table */}
        <div className="overflow-x-auto rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-3 xl:col-span-8">
          {draft.length === 0 ? (
            <div className="flex h-48 flex-col items-center justify-center gap-2 text-center text-xs text-[var(--text-muted)]">
              <Wrench className="h-6 w-6 opacity-40" />
              <p>No tools loaded in Default.tbl yet.</p>
              <button
                type="button"
                onClick={handleAddTool}
                className="btn-workshop !min-h-8 !px-3 !text-xs"
              >
                <Plus className="h-3.5 w-3.5" />
                Add First Tool
              </button>
            </div>
          ) : (
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-[var(--border-default)] text-[10px] uppercase tracking-wider text-[var(--text-muted)]">
                  <th className="py-1.5 pr-2">Slot (T)</th>
                  <th className="py-1.5 pr-2">ID</th>
                  <th className="py-1.5 pr-2">Type</th>
                  <th className="py-1.5 pr-2">Dia ({unit})</th>
                  <th className="py-1.5 pr-2">Len ({unit})</th>
                  <th className="py-1.5 pr-2">X Off</th>
                  <th className="py-1.5 pr-2">Y Off</th>
                  <th className="py-1.5 pr-2">Comment</th>
                  <th className="py-1.5 pr-2">Shape / Image</th>
                  <th className="py-1.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {draft.map((tool, idx) => {
                  const isSelected = idx === safeSelectedIdx;
                  return (
                    <tr
                      key={`${idx}-${tool.number}`}
                      onClick={() => setSelectedIdx(idx)}
                      className={`cursor-pointer border-b border-[var(--border-subtle)] transition-colors ${
                        isSelected
                          ? 'bg-[var(--accent-primary)]/10'
                          : 'hover:bg-[var(--bg-surface)]/60'
                      }`}
                    >
                      <td className="py-1.5 pr-2">
                        <input
                          type="number"
                          min={0}
                          step={1}
                          value={tool.number}
                          onChange={(e) =>
                            updateToolAt(idx, {
                              number: Math.max(0, Math.round(Number(e.target.value) || 0)),
                            })
                          }
                          className="w-14 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular font-bold"
                        />
                      </td>
                      <td className="py-1.5 pr-2">
                        <input
                          type="number"
                          min={0}
                          step={1}
                          value={tool.id ?? 1000 + tool.number}
                          onChange={(e) =>
                            updateToolAt(idx, {
                              id: Math.max(0, Math.round(Number(e.target.value) || 0)),
                            })
                          }
                          className="w-16 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular"
                        />
                      </td>
                      <td className="py-1.5 pr-2">
                        <select
                          value={tool.type}
                          onChange={(e) => {
                            const nextType = e.target.value as IgmToolType;
                            updateToolAt(idx, { type: nextType });
                          }}
                          className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 text-xs"
                        >
                          {TOOL_TYPES.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td className="py-1.5 pr-2">
                        <input
                          type="number"
                          min={0}
                          step="any"
                          value={toUi(tool.diameter)}
                          onChange={(e) =>
                            updateToolAt(idx, { diameter: Math.max(0, fromUi(Number(e.target.value))) })
                          }
                          className="w-20 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular"
                        />
                      </td>
                      <td className="py-1.5 pr-2">
                        <input
                          type="number"
                          min={0}
                          step="any"
                          value={toUi(tool.length)}
                          onChange={(e) =>
                            updateToolAt(idx, { length: Math.max(0, fromUi(Number(e.target.value))) })
                          }
                          className="w-20 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular"
                        />
                      </td>
                      <td className="py-1.5 pr-2">
                        <input
                          type="number"
                          step="any"
                          value={toUi(tool.xOffset)}
                          onChange={(e) =>
                            updateToolAt(idx, { xOffset: fromUi(Number(e.target.value)) })
                          }
                          className="w-16 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular"
                        />
                      </td>
                      <td className="py-1.5 pr-2">
                        <input
                          type="number"
                          step="any"
                          value={toUi(tool.yOffset)}
                          onChange={(e) =>
                            updateToolAt(idx, { yOffset: fromUi(Number(e.target.value)) })
                          }
                          className="w-16 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular"
                        />
                      </td>
                      <td className="py-1.5 pr-2">
                        <input
                          type="text"
                          value={tool.name ?? ''}
                          placeholder="e.g. 6mm Ball Nose"
                          onChange={(e) => updateToolAt(idx, { name: e.target.value })}
                          className="w-36 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1"
                        />
                      </td>
                      <td className="py-1.5 pr-2">
                        <input
                          type="text"
                          list="kmx-tool-images-list"
                          value={tool.shapeFile ?? ''}
                          placeholder="EndMill-z.wrl"
                          onChange={(e) => updateToolAt(idx, { shapeFile: e.target.value })}
                          className="w-36 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
                        />
                      </td>
                      <td className="py-1.5 text-right">
                        <div className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleDuplicateTool(idx);
                            }}
                            title="Duplicate tool"
                            className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                          >
                            <Copy className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleDeleteTool(idx);
                            }}
                            title="Delete tool"
                            className="rounded p-1 text-[var(--text-muted)] hover:bg-red-500/20 hover:text-red-400"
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

        {/* Right: 3D Tool Preview + Detail Inspector */}
        <div className="flex flex-col gap-3 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-3 xl:col-span-4">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--text-secondary)]">
                3D Tool Preview
              </h3>
              <p className="text-[11px] text-[var(--text-muted)]">
                {selectedTool
                  ? `T${selectedTool.number}${selectedTool.name ? ` — ${selectedTool.name}` : ''}`
                  : 'Select a tool row to preview'}
              </p>
            </div>
            {selectedTool && (
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  disabled={loadingMesh}
                  onClick={() => meshInputRef.current?.click()}
                  className="btn-workshop !min-h-7 !px-2 !text-[11px]"
                  title="Upload a 3D tool mesh (.wrl, .stl, .3mf, .obj) to the machine"
                >
                  {loadingMesh ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Upload className="h-3 w-3" />
                  )}
                  Upload 3D
                </button>
                {selectedTool.shapeFile && (
                  <button
                    type="button"
                    onClick={() => {
                      if (safeSelectedIdx >= 0) {
                        updateToolAt(safeSelectedIdx, { shapeFile: '' });
                      }
                      setSelectedMesh(null);
                    }}
                    className="btn-workshop !min-h-7 !px-1.5 !text-[11px]"
                    title="Clear shape file and use parametric preview"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
                <input
                  ref={meshInputRef}
                  type="file"
                  accept=".wrl,.vrml,.stl,.3mf,.obj"
                  className="hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) void handleLoadMeshFile(file);
                    e.target.value = '';
                  }}
                />
              </div>
            )}
          </div>

          {/* WebGL 3D Canvas */}
          <div
            ref={previewHostRef}
            className="relative h-64 w-full overflow-hidden rounded-md border border-[var(--border-default)] bg-[var(--bg-app)]"
          >
            {selectedSummary && (
              <div className="pointer-events-none absolute bottom-2 left-2 rounded bg-[var(--bg-panel)]/85 px-2 py-1 font-mono-tabular text-[10px] text-[var(--text-secondary)] backdrop-blur-sm">
                Ø {selectedSummary.dia} &middot; L {selectedSummary.len}
              </div>
            )}
            {meshStatus && (
              <div className="pointer-events-none absolute left-2 top-2 rounded bg-[var(--bg-panel)]/85 px-2 py-0.5 text-[10px] text-[var(--text-muted)] backdrop-blur-sm">
                {meshStatus}
              </div>
            )}
            {selectedMesh && (
              <button
                type="button"
                onClick={() => setShowRevolvedProfile((v) => !v)}
                title="Toggle between imported 3D model and revolved R(z) cutting envelope"
                className={`absolute right-2 top-2 rounded border px-2 py-0.5 text-[10px] font-medium backdrop-blur-sm transition ${
                  showRevolvedProfile
                    ? 'border-[var(--accent)] bg-[var(--accent)]/20 text-[var(--accent)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-panel)]/85 text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                {showRevolvedProfile ? 'Revolved Profile' : '3D Model'}
              </button>
            )}
          </div>

          {selectedTool && selectedIdx >= 0 && selectedTool.type !== 'laser' && (
            <ToolHolderControls
              tool={selectedTool}
              onChange={(patch) => updateToolAt(selectedIdx, patch)}
            />
          )}

          <datalist id="kmx-tool-images-list">
            {availableToolImages.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>

          {selectedTool && normalizedMesh && safeSelectedIdx >= 0 && (
            <ToolMeshSetupControls
              tool={selectedTool}
              normalized={normalizedMesh}
              onUpdateTool={(patch) => updateToolAt(safeSelectedIdx, patch)}
            />
          )}

          {/* Extra geometry parameters & wear info */}
          {selectedTool && safeSelectedIdx >= 0 && (
            <div className="space-y-2.5 text-xs">
              {(selectedTool.type === 'vbit' || selectedTool.type === 'drill') && (
                <label className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-[var(--text-secondary)]">
                    Tip Angle (deg)
                  </span>
                  <input
                    type="number"
                    min={10}
                    max={170}
                    step={1}
                    value={selectedTool.tipAngleDeg ?? (selectedTool.type === 'drill' ? 118 : 90)}
                    onChange={(e) =>
                      updateToolAt(safeSelectedIdx, {
                        tipAngleDeg: Math.max(10, Math.min(170, Number(e.target.value) || 90)),
                      })
                    }
                    className="w-24 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
                  />
                </label>
              )}

              {selectedTool.type === 'bullnose' && (
                <label className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-[var(--text-secondary)]">
                    Corner Radius ({unit})
                  </span>
                  <input
                    type="number"
                    min={0}
                    step="any"
                    value={toUi(selectedTool.cornerRadius ?? selectedTool.diameter * 0.125)}
                    onChange={(e) =>
                      updateToolAt(safeSelectedIdx, {
                        cornerRadius: Math.max(0, fromUi(Number(e.target.value))),
                      })
                    }
                    className="w-24 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
                  />
                </label>
              )}

              {selectedTool.type === 'laser' && (
                <div className="space-y-2 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="font-semibold text-[var(--text-secondary)]">
                      Laser PPI Parameters
                    </span>
                    <code className="font-mono-tabular text-[10px] text-[var(--accent-cyan)]">
                      M100 P{selectedTool.laserPpi ?? 1000} Q{selectedTool.laserPowerPct ?? 100}
                    </code>
                  </div>
                  <label className="flex items-center justify-between gap-2">
                    <span className="text-[var(--text-secondary)]">Pulses / Inch (P)</span>
                    <input
                      type="number"
                      min={1}
                      max={10000}
                      step={10}
                      value={selectedTool.laserPpi ?? 1000}
                      onChange={(e) =>
                        updateToolAt(safeSelectedIdx, {
                          laserPpi: Math.max(1, Number(e.target.value) || 1),
                        })
                      }
                      className="w-24 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
                    />
                  </label>
                  <label className="flex items-center justify-between gap-2">
                    <span className="text-[var(--text-secondary)]">Power % (Q)</span>
                    <input
                      type="number"
                      min={0}
                      max={100}
                      step={5}
                      value={selectedTool.laserPowerPct ?? 100}
                      onChange={(e) =>
                        updateToolAt(safeSelectedIdx, {
                          laserPowerPct: Math.max(0, Math.min(100, Number(e.target.value) || 0)),
                        })
                      }
                      className="w-24 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
                    />
                  </label>
                </div>
              )}

              <div className="grid grid-cols-2 gap-2 rounded bg-[var(--bg-surface)] p-2 font-mono-tabular text-[11px]">
                <div>
                  <span className="text-[var(--text-muted)]">Feed Time: </span>
                  <span className="font-bold text-[var(--text-primary)]">
                    {(selectedTool.feedTime ?? 0).toFixed(1)}
                  </span>
                </div>
                <div>
                  <span className="text-[var(--text-muted)]">Feed Dist: </span>
                  <span className="font-bold text-[var(--text-primary)]">
                    {(selectedTool.feedDist ?? 0).toFixed(1)}
                  </span>
                </div>
              </div>
              <p className="text-[10px] text-[var(--text-muted)]">
                Tip: Include <code>ball</code>, <code>bull</code>, <code>v-bit</code>, <code>drill</code>, or <code>laser</code> in the Comment to persist tool type across KMotionX reloads.
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

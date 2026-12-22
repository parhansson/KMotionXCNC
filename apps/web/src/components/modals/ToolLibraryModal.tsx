import React, { useEffect, useMemo, useRef, useState } from 'react';
import { LibraryTextSelect } from '../ui/LibrarySelect';
import { definitionOf, type LibraryScope, type LibraryTarget } from '../../lib/library-target';
import { ToolMatch } from './ToolMatch';
import { editLibraryTool, isUndercut, undercutOptions } from '../../lib/undercut-tools';
import {
  ArrowLeftRight,
  Copy,
  Download,
  FolderOpen,
  Loader2,
  Plus,
  Save,
  Sparkles,
  Trash2,
  Upload,
  Wrench,
  X,
} from 'lucide-react';
import type { IgmTool, IgmToolType, PendingTool } from '@kmxcnc/igm';
import type { CuttingPreset } from '@kmxcnc/cam-engine';
import type { FileStorage } from '@kmxcnc/kmx-protocol';
import {
  ToolPreviewRenderer,
  buildRevolvedProfileMesh,
  extractRadialToolProfile,
  normalizeToolMesh,
  type MeshGeometryData,
} from '@kmxcnc/viewer-3d';
import { ToolHolderControls } from '../cnc/ToolHolderControls';
import { ToolMeshSetupControls } from '../cnc/ToolMeshSetupControls';
import { NumberInput } from '../ui/NumberInput';
import { loadViewer3dPrefs } from '../../lib/ui-preferences';
import { CuttingPresetsTab } from './CuttingPresetsTab';
import { ProfileLibraryTab } from './ProfileLibraryTab';
import {
  deleteLibraryToolMesh,
  getLibraryToolMesh,
  cutterMaterials,
  listLibraryToolMeshes,
  loadGlobalToolLibrary,
  parseToolTemplates, serializeToolTemplates, type ToolTemplate,
  parseToolLibraryFile,
  saveGlobalToolLibrary,
  serializeToolLibraryJson,
} from '../../lib/global-tool-library-storage';
import {
  isSupportedToolMeshFile,
  listToolImageFiles,
  loadToolShapeFromStorage,
  saveToolMeshToLibrary,
} from '../../lib/tool-mesh-loader';

export interface ToolLibraryModalProps {
  initialTab?: 'tools' | 'material' | 'recommendation' | 'recipe' | 'machine';
  target?: LibraryTarget;
  pendingTools?: readonly PendingTool[];
  onAssignDefault?: (number: number) => void;
  onClose: () => void;
  theme: 'dark' | 'light';
  storage: FileStorage;
  projectTools: readonly IgmTool[];
  machineTools: readonly IgmTool[];
  postName?: string;
  postProcessType?: 'mill' | 'laser' | 'lathe' | 'plasma';
  postDefaultTools?: readonly IgmTool[];
  onChangeProjectTools: (next: IgmTool[]) => void;
  cuttingPresets: readonly CuttingPreset[];
  postDefaultPresets?: readonly CuttingPreset[];
  onChangeCuttingPresets: (next: CuttingPreset[]) => void;
}

const tabs = [
  ['tools', 'Tools'], ['material', 'Materials'], ['recommendation', 'Cutting Data'], ['recipe', 'Recipes'], ['machine', 'Machines'],
] as const;

const TOOL_TYPES: { value: IgmToolType; label: string }[] = [
  { value: 'flat', label: 'Flat Mill' },
  { value: 'ball', label: 'Ball Nose' },
  { value: 'bullnose', label: 'Bullnose' },
  ...undercutOptions,
  { value: 'vbit', label: 'V-Bit' },
  { value: 'drill', label: 'Drill' },
  { value: 'laser', label: 'Laser' },
  { value: 'custom', label: 'Custom' },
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

function nextAvailableToolNumber(list: readonly { number: number }[], preferredStart = 1): number {
  const used = new Set(list.map((t) => t.number));
  let n = Math.max(1, Math.trunc(preferredStart));
  while (used.has(n)) n++;
  return n;
}

export const ToolLibraryModal: React.FC<ToolLibraryModalProps> = ({
  initialTab = 'tools',
  target,
  pendingTools = [],
  onAssignDefault,
  onClose,
  theme,
  storage,
  projectTools,
  machineTools,
  postName,
  postProcessType,
  postDefaultTools,
  onChangeProjectTools,
  cuttingPresets,
  postDefaultPresets,
  onChangeCuttingPresets,
}) => {
  const toolRef = initialTab === 'tools' && target?.providerId === 'tools' ? target : undefined;
  const [scope, setScope] = useState<LibraryScope>('project');
  const [match, setMatch] = useState<{ slot?: PendingTool; initial?: string } | undefined>(
    onAssignDefault ? {} : target?.providerId === 'match'
      ? { slot: pendingTools.find(t => String(t.number) === target.id) } : undefined);
  const [tab, setTab] = useState(initialTab);
  const focus = tab === initialTab ? target : undefined;
  const [templates, setTemplates] = useState<ToolTemplate[]>([]);
  const [selectedIdx, setSelectedIdx] = useState<number>();
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [editRevision, setEditRevision] = useState(0);

  const [libraryMeshNames, setLibraryMeshNames] = useState<string[]>([]);
  const [machineMeshNames, setMachineMeshNames] = useState<string[]>([]);
  const [loadingMesh, setLoadingMesh] = useState(false);
  const [meshStatus, setMeshStatus] = useState<string | null>(null);
  const [loadedMesh, setLoadedMesh] = useState<MeshGeometryData | null>(null);
  const [showRevolvedProfile, setShowRevolvedProfile] = useState(false);

  const previewHostRef = useRef<HTMLDivElement | null>(null);
  const rendererRef = useRef<ToolPreviewRenderer | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const meshInputRef = useRef<HTMLInputElement | null>(null);

  const reserved = [...projectTools, ...pendingTools];
  // The shared preview/editor requires a numbered tool. Zero is UI-only, never persisted or assigned.
  const activeTools = useMemo(() => scope === 'project' ? projectTools :
    templates.map(t => ({ ...t.data, number: 0 })), [scope, templates, projectTools]);
  const safeIdx = selectedIdx === undefined && toolRef
    ? activeTools.findIndex(t => String(t.number) === toolRef.id)
    : Math.min(selectedIdx ?? 0, activeTools.length - 1);
  const selectedRow = useRef<HTMLTableRowElement>(null);
  useEffect(() => {
    if (tab === 'tools') selectedRow.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [tab, scope, safeIdx]);
  const selectedTool = safeIdx >= 0 ? activeTools[safeIdx] ?? null : null;

  const allMeshNames = useMemo(() => {
    const set = new Set<string>([...libraryMeshNames, ...machineMeshNames]);
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [libraryMeshNames, machineMeshNames]);

  const missingPostDefaults = useMemo(
    () => (postDefaultTools ?? []).filter((dt) => ![...projectTools, ...pendingTools].some((t) => t.number === dt.number)),
    [postDefaultTools, projectTools, pendingTools],
  );

  // Load global tool library + 3D mesh catalogs when modal opens
  useEffect(() => {
    let cancelled = false;
    void loadGlobalToolLibrary().then((loaded) => {
      if (!cancelled) setTemplates(loaded);
    }).catch(err => { if (!cancelled) setErrorMsg(String(err)); });
    void listLibraryToolMeshes().then((names) => {
      if (!cancelled) setLibraryMeshNames(names);
    });
    void listToolImageFiles(storage).then((names) => {
      if (!cancelled) setMachineMeshNames(names);
    });
    return () => {
      cancelled = true;
    };
  }, [storage]);

  // Mount Three.js ToolPreviewRenderer while modal is open on a tool tab
  useEffect(() => {
    if (tab !== 'tools') return;
    const host = previewHostRef.current;
    if (!host) return;
    let renderer: ToolPreviewRenderer | null = null;
    try {
      renderer = new ToolPreviewRenderer({
        theme,
        rendererBackend: loadViewer3dPrefs().rendererId,
      });
      renderer.mount(host);
      rendererRef.current = renderer;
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
      rendererRef.current = null;
    };
  }, [theme, scope, tab]);

  const normalizedMesh = useMemo(
    () => (loadedMesh ? normalizeToolMesh(loadedMesh, selectedTool) : null),
    [loadedMesh, selectedTool],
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
    if (tab !== 'tools') return;
    rendererRef.current?.setTool(selectedTool, previewMesh);
  }, [scope, selectedTool, previewMesh, tab]);

  const selectedShapeFile =
    selectedTool?.type === 'custom' ? (selectedTool.shapeFile?.trim() ?? '') : '';
  useEffect(() => {
    let cancelled = false;
    if (!selectedShapeFile || !isSupportedToolMeshFile(selectedShapeFile)) {
      setLoadedMesh(null);
      setMeshStatus(null);
      return;
    }
    setLoadingMesh(true);
    setMeshStatus(`Loading ${selectedShapeFile}…`);
    void loadToolShapeFromStorage(storage, selectedShapeFile)
      .then((geom) => {
        if (cancelled) return;
        setLoadedMesh(geom);
        setMeshStatus(geom ? `3D mesh: ${selectedShapeFile}` : `Mesh not found: ${selectedShapeFile}`);
      })
      .catch(() => {
        if (cancelled) return;
        setLoadedMesh(null);
        setMeshStatus(`Mesh not found: ${selectedShapeFile}`);
      })
      .finally(() => {
        if (!cancelled) setLoadingMesh(false);
      });
    return () => {
      cancelled = true;
    };
  }, [storage, selectedShapeFile]);

  const commitProject = (next: IgmTool[]) => {
    onChangeProjectTools([...next].sort((a, b) => a.number - b.number));
  };

  const commitTemplates = (next: ToolTemplate[]) => {
    setTemplates(next);
    void saveGlobalToolLibrary(next).catch((err) => {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    });
  };

  const template = (tool: IgmTool, id: string = crypto.randomUUID()): ToolTemplate => ({
    id, revision: crypto.randomUUID(), name: tool.name?.trim() || `${tool.type} Ø${tool.diameter} mm`,
    data: definitionOf(tool),
  });
  const appendTemplate = (tool: IgmTool) => {
    commitTemplates([...templates, template(tool)]);
    if (scope === 'global') setSelectedIdx(templates.length);
  };

  const updateToolAt = (idx: number, patch: Partial<IgmTool>) => {
    try {
      const next = activeTools.map((t, i) => (i === idx ? editLibraryTool(t, patch) : t));
      setErrorMsg(null);
      if (scope === 'global') commitTemplates(templates.map((t, i) => i === idx ? template(next[i]!, t.id) : t));
      else commitProject(next);
    } catch (err) {
      // Discard rejected NumberInput drafts so displayed dimensions match the preview.
      setEditRevision((n) => n + 1);
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleAddTool = () => {
    const preferred = postProcessType === 'laser' ? 10 : 1;
    const num = nextAvailableToolNumber(reserved, preferred);
    const created: IgmTool =
      postProcessType === 'laser'
        ? {
            number: num,
            type: 'laser',
            diameter: 0.15,
            length: 50,
            name: scope === 'project' ? `Laser T${num}` : 'Laser',
            laserPpi: 1000,
            laserPowerPct: 100,
          }
        : {
            number: num,
            type: 'flat',
            diameter: 6,
            length: 40,
            name: scope === 'project' ? `Tool T${num}` : 'Flat Mill',
          };
    if (scope === 'global') return appendTemplate(created);
    const next = [...projectTools, created].sort((a, b) => a.number - b.number);
    commitProject(next);
    setSelectedIdx(next.findIndex((t) => t.number === num));
    setStatusMsg(`Added T${num} to Project Tools`);
    setErrorMsg(null);
  };

  const handleDuplicateTool = (idx: number) => {
    const src = activeTools[idx];
    if (!src) return;
    if (scope === 'global') return appendTemplate({ ...src, name: `${src.name ?? src.type} copy` });
    const num = nextAvailableToolNumber(reserved, src.number + 1);
    const copy: IgmTool = { ...src, number: num };
    const next = [...activeTools, copy].sort((a, b) => a.number - b.number);
    commitProject(next);
    setSelectedIdx(next.findIndex((t) => t.number === num));
  };

  const handleDeleteTool = (idx: number) => {
    const next = activeTools.filter((_, i) => i !== idx);
    if (scope === 'global') commitTemplates(templates.filter((_, i) => i !== idx));
    else commitProject(next);
    setSelectedIdx(Math.max(0, Math.min(safeIdx - Number(idx < safeIdx), next.length - 1)));
  };

  const handleImportMachineDefaultTbl = () => {
    if (machineTools.length === 0) return;
    if (scope === 'global') return commitTemplates([...templates, ...machineTools.map(t => template(t))]);
    const byNum = new Map<number, IgmTool>();
    for (const t of activeTools) byNum.set(t.number, { ...t });
    let added = 0;
    for (const mt of machineTools) {
      if (!byNum.has(mt.number) && !pendingTools.some(t => t.number === mt.number)) {
        byNum.set(mt.number, { ...definitionOf(mt), number: mt.number });
        added++;
      }
    }
    commitProject(Array.from(byNum.values()));
    setStatusMsg(
      added > 0
        ? `Imported ${added} tool(s) from machine Default.tbl`
        : 'All machine Default.tbl tools are already present',
    );
    setErrorMsg(null);
  };

  const handleAddPostDefaults = () => {
    if (missingPostDefaults.length === 0) return;
    onChangeProjectTools(
      [...projectTools, ...missingPostDefaults.map((t) => ({ ...t }))].sort(
        (a, b) => a.number - b.number,
      ),
    );
    setScope('project');
    setStatusMsg(`Added ${missingPostDefaults.length} default ${postName ?? ''} tool(s) to Project`);
    setErrorMsg(null);
  };

  const handleSaveToFile = () => {
    const json = scope === 'project' ? serializeToolLibraryJson(projectTools) : serializeToolTemplates(templates);
    const filename = scope === 'project' ? 'project-tools.tools.json' : 'library.tool-templates.json';
    triggerDownload(filename, json, 'application/json;charset=utf-8');
    setStatusMsg(`Saved ${activeTools.length} tool(s) to ${filename}`);
  };

  const handleLoadFromFile = async (file: File) => {
    setErrorMsg(null);
    try {
      const text = await file.text();
      if (scope === 'global') {
        const byId = new Map(templates.map(t => [t.id, t]));
        for (const t of parseToolTemplates(text, file.name)) byId.set(t.id, t);
        commitTemplates([...byId.values()]);
        return;
      }
      const imported = parseToolLibraryFile(text, file.name);
      if (imported.length === 0) {
        setErrorMsg(`No valid tools found in "${file.name}".`);
        return;
      }
      const byNum = new Map<number, IgmTool>();
      for (const t of activeTools) byNum.set(t.number, { ...t });
      for (const t of imported) byNum.set(t.number, t);
      commitProject(Array.from(byNum.values()));
      setStatusMsg(`Loaded ${imported.length} tool(s) from ${file.name}`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleUploadMesh = async (file: File) => {
    setErrorMsg(null);
    setLoadingMesh(true);
    try {
      const { filename, geometry } = await saveToolMeshToLibrary(file);
      const updatedNames = await listLibraryToolMeshes();
      setLibraryMeshNames(updatedNames);
      if (safeIdx >= 0) {
        updateToolAt(safeIdx, { type: 'custom', shapeFile: filename });
      }
      setLoadedMesh(geometry);
      setMeshStatus(`3D mesh stored in library: ${filename}`);
      setStatusMsg(`Stored 3D model "${filename}" in IndexedDB library`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingMesh(false);
    }
  };

  const handleDownloadMesh = async (filename: string) => {
    setErrorMsg(null);
    try {
      let bytes = await getLibraryToolMesh(filename);
      if (!bytes) {
        bytes = await storage.getToolImage(filename);
      }
      if (!bytes || bytes.byteLength === 0) {
        setErrorMsg(`Could not download "${filename}" — file not found.`);
        return;
      }
      triggerDownload(filename, bytes, 'application/octet-stream');
      setStatusMsg(`Downloaded 3D model "${filename}"`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteLibraryMesh = async (filename: string) => {
    try {
      await deleteLibraryToolMesh(filename);
      setLibraryMeshNames(await listLibraryToolMeshes());
      setStatusMsg(`Removed "${filename}" from IndexedDB mesh library`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 p-3 backdrop-blur-xs sm:p-5"
      onClick={onClose}
    >
      <div
        className="flex max-h-[90vh] w-full max-w-6xl flex-col overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] bg-[var(--bg-panel)] px-4 py-3">
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2 text-sm font-bold text-[var(--text-primary)]">
              <Wrench className="h-4 w-4 text-[var(--accent-primary)]" />
              Machining Library
            </div>
            <div className="flex flex-wrap gap-1 text-xs">
              {tabs.map(([id, label]) => (
                <button key={id} type="button" aria-pressed={tab === id}
                  className="rounded px-2.5 py-1 font-semibold text-[var(--text-secondary)] aria-pressed:bg-[var(--accent-primary)] aria-pressed:text-slate-950"
                  onClick={() => { setTab(id); setStatusMsg(null); setErrorMsg(null); }}>
                  {label}
                </button>
              ))}
            </div>
          </div>
          <button type="button" onClick={onClose} aria-label="Close Machining Library"
            className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)]">
            <X className="h-4 w-4" />
          </button>
        </div>
        {tab === 'tools' && (
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 pt-3">
            <div className="flex rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] p-0.5 text-xs">
              <button
                type="button"
                onClick={() => {
                  setScope('project');
                  setMatch(undefined);
                  setSelectedIdx(0);
                }}
                className={`rounded px-2.5 py-1 font-semibold transition ${
                  scope === 'project'
                    ? 'bg-[var(--accent-primary)] text-slate-950'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                Project Tools ({reserved.length})
              </button>
              <button
                type="button"
                onClick={() => {
                  setScope('global');
                  setMatch(undefined);
                  setSelectedIdx(0);
                }}
                className={`rounded px-2.5 py-1 font-semibold transition ${
                  scope === 'global'
                    ? 'bg-[var(--accent-primary)] text-slate-950'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                Tool Library ({templates.length})
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
                {scope === 'project' && <button type="button" className="btn-workshop" onClick={() => setMatch({})}>
                  Add from library
                </button>}
                <button
                  type="button"
                  onClick={handleAddTool}
                  className="btn-workshop !min-h-7 !px-2.5 !text-xs !bg-[var(--accent-primary)] !text-slate-950 !border-transparent font-bold"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Add Tool
                </button>
                <button
                  type="button"
                  disabled={machineTools.length === 0}
                  onClick={handleImportMachineDefaultTbl}
                  title="Import tools from connected machine Default.tbl"
                  className="btn-workshop !min-h-7 !px-2.5 !text-xs disabled:opacity-40"
                >
                  <Download className="h-3.5 w-3.5" />
                  From Default.tbl
                </button>
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  title={scope === 'project' ? 'Load .tools.json or .tbl' : 'Load .tool-templates.json, .tools.json or .tbl'}
                  className="btn-workshop !min-h-7 !px-2.5 !text-xs"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  Load File
                </button>
                <button
                  type="button"
                  disabled={activeTools.length === 0}
                  onClick={handleSaveToFile}
                  title={scope === 'project' ? 'Save .tools.json' : 'Save .tool-templates.json'}
                  className="btn-workshop !min-h-7 !px-2.5 !text-xs disabled:opacity-40"
                >
                  <Save className="h-3.5 w-3.5" />
                  Save File
                </button>
            </div>
          </div>
        )}

        {tab === 'tools' && match && <ToolMatch key={`${match.slot?.number}:${match.initial}`}
          {...match} templates={templates} machine={machineTools} suggested={nextAvailableToolNumber(reserved)}
          occupied={new Set(reserved.map(t => t.number))} close={() => setMatch(undefined)}
          assign={tool => {
            const next = [...projectTools.filter(t => t.number !== tool.number), tool].sort((a,b) => a.number-b.number);
            commitProject(next);
            setScope('project');
            setSelectedIdx(next.findIndex(t => t.number === tool.number));
            setMatch(undefined);
            setStatusMsg(`Assigned ${tool.name ?? tool.type} to T${tool.number}`);
            if (!match.slot) onAssignDefault?.(tool.number);
          }} />}
        {/* Hidden file inputs */}
        <input
          ref={fileInputRef}
          type="file"
          accept=".json,.tbl"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void handleLoadFromFile(f);
            e.target.value = '';
          }}
        />
        <input
          ref={meshInputRef}
          type="file"
          accept=".wrl,.vrml,.stl,.3mf,.obj"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void handleUploadMesh(f);
            e.target.value = '';
          }}
        />

        {/* Status / Error / Post Defaults bar */}
        {(statusMsg || errorMsg || (tab === 'tools' && scope === 'project' && missingPostDefaults.length > 0)) && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-1.5 text-xs">
            <div className="flex items-center gap-2">
              {errorMsg && <span className="text-red-400">{errorMsg}</span>}
              {!errorMsg && statusMsg && <span className="text-emerald-400">{statusMsg}</span>}
            </div>
            {tab === 'tools' && scope === 'project' && missingPostDefaults.length > 0 && (
              <button
                type="button"
                onClick={handleAddPostDefaults}
                className="flex items-center gap-1.5 rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 text-[11px] font-semibold text-amber-300 hover:bg-amber-500/20"
              >
                <Sparkles className="h-3.5 w-3.5" />
                Add {missingPostDefaults.length} default {postName ? `${postName} ` : ''}tool(s)
              </button>
            )}
          </div>
        )}

        {/* Body */}
        {focus && tab === 'recipe' && (focus.pluginId !== 'local-machining-data' || focus.providerId !== 'local') ? (
          <p className="p-4">This source cannot be edited in the local library.</p>
        ) : tab === 'material' || tab === 'machine' || tab === 'recommendation' ? (
          <ProfileLibraryTab kind={tab} target={focus} />
        ) : tab === 'recipe' ? (
          <CuttingPresetsTab
            initialId={focus?.id}
            presets={cuttingPresets}
            postName={postName}
            postProcessType={postProcessType}
            postDefaultPresets={postDefaultPresets}
            onChangePresets={onChangeCuttingPresets}
            onStatus={setStatusMsg}
            onError={setErrorMsg}
          />
        ) : (
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-y-auto p-4 lg:grid-cols-12">
          {/* Left: Editable Tool Table */}
          <div className="overflow-x-auto rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-2.5 lg:col-span-8">
            {scope === 'project' && pendingTools.map(slot => <div key={slot.number}
              className="flex items-center justify-between border-b border-[var(--border-default)] p-2 text-xs text-amber-500">
              <span>T{slot.number} · {slot.name ?? slot.type ?? 'Unknown tool'} · Ø{slot.diameter ?? '?'} · L{slot.length ?? '?'}</span>
              <button type="button" className="btn-workshop" onClick={() => setMatch({ slot })}>Match T{slot.number}…</button>
            </div>)}
            {activeTools.length === 0 ? (
              <div className="flex h-48 flex-col items-center justify-center gap-2 text-center text-xs text-[var(--text-muted)]">
                <p>
                  {scope === 'project'
                    ? 'No complete project tools yet.'
                    : 'Your Tool Library is empty.'}
                </p>
                <p className="text-[11px]">
                  Click <strong>Add Tool</strong>, import from <strong>Default.tbl</strong>, load a{' '}
                  <code>.tools.json</code>/<code>.tbl</code> file, or copy from the other tab.
                </p>
              </div>
            ) : (
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-[var(--border-subtle)] text-[10px] uppercase tracking-wider text-[var(--text-muted)]">
                    {scope === 'project' && <th className="py-1.5 pr-2">T#</th>}
                    <th className="py-1.5 pr-2">Type</th>
                    <th className="py-1.5 pr-2">Ø / Kerf (mm)</th>
                    <th className="py-1.5 pr-2">Length (mm)</th>
                    <th className="py-1.5 pr-2">Name</th>
                    <th className="py-1.5 pr-2">3D Image (ref)</th>
                    <th className="py-1.5 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {activeTools.map((tool, idx) => {
                    const isSelected = idx === safeIdx;
                    return (
                      <tr
                        ref={isSelected ? selectedRow : undefined}
                        aria-selected={isSelected}
                        key={`${scope}-${scope === 'global' ? templates[idx]?.id : tool.number}-${editRevision}`}
                        onClick={() => setSelectedIdx(idx)}
                        className={`cursor-pointer border-b border-[var(--border-subtle)]/60 transition ${
                          isSelected ? 'bg-amber-500/10' : 'hover:bg-[var(--bg-hover)]'
                        }`}
                      >
                        {scope === 'project' && <td className="py-1.5 pr-2">
                          <NumberInput
                            min={1}
                            step={1}
                            integer
                            value={tool.number}
                            onChange={(n) => {
                              if (n !== tool.number && !reserved.some((t) => t.number === n)) {
                                updateToolAt(idx, { number: n });
                              }
                            }}
                            className="w-14 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular font-bold"
                          />
                        </td>}
                        <td className="py-1.5 pr-2">
                          <select
                            value={tool.type}
                            onChange={(e) =>
                              updateToolAt(idx, { type: e.target.value as IgmToolType })
                            }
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
                          <NumberInput
                            min={0.01}
                            step="any"
                            value={tool.diameter}
                            onChange={(v) => updateToolAt(idx, { diameter: v })}
                            className="w-20 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular"
                          />
                        </td>
                        <td className="py-1.5 pr-2">
                          <NumberInput
                            min={0}
                            step="any"
                            value={tool.length}
                            onChange={(v) => updateToolAt(idx, { length: v })}
                            className="w-20 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular"
                          />
                        </td>
                        <td className="py-1.5 pr-2">
                          <input
                            type="text"
                            value={tool.name ?? ''}
                            placeholder="e.g. 6mm Endmill"
                            onChange={(e) => updateToolAt(idx, { name: e.target.value })}
                            className="w-36 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1"
                          />
                        </td>
                        <td className="py-1.5 pr-2">
                          <fieldset className="w-32 min-w-0" disabled={isUndercut(tool.type)}>
                            <LibraryTextSelect label={`${scope === 'project' ? `T${tool.number}` : tool.name} 3D model`} optional="No model"
                              suggestions={allMeshNames} value={tool.shapeFile ?? ''}
                              choose={shapeFile => updateToolAt(idx, { shapeFile })} />
                          </fieldset>
                        </td>
                        <td className="py-1.5 text-right">
                          <div className="inline-flex items-center gap-1">
                            {scope === 'project' && <button type="button" className="btn-workshop"
                              title={`Match T${tool.number} from library`} onClick={() => setMatch({ slot: tool })}>Match…</button>}
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                if (scope === 'project') {
                                  appendTemplate(tool);
                                  setStatusMsg(`Copied T${tool.number} to Tool Library`);
                                } else setMatch({ initial: templates[idx]?.id });
                              }}
                              title={
                                scope === 'project'
                                  ? 'Save as new tool definition'
                                  : 'Copy tool into Active IGM Project'
                              }
                              className="flex items-center gap-1 rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--text-secondary)] hover:border-[var(--accent-primary)] hover:text-[var(--text-primary)]"
                            >
                              <ArrowLeftRight className="h-3 w-3" />
                              {scope === 'project' ? 'Library' : 'Project'}
                            </button>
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

          {/* Right: 3D Tool Preview + Parameters + IndexedDB 3D Models */}
          <div className="flex flex-col gap-3 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-3 lg:col-span-4">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--text-secondary)]">
                  3D Tool Preview
                </h3>
                <p className="text-[11px] text-[var(--text-muted)]">
                  {selectedTool
                    ? scope === 'global' ? templates[safeIdx]?.name : `T${selectedTool.number}${selectedTool.name ? ` — ${selectedTool.name}` : ''}`
                    : 'Select a tool row to preview'}
                </p>
              </div>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  disabled={loadingMesh}
                  onClick={() => meshInputRef.current?.click()}
                  title="Upload 3D model (.wrl, .stl, .3mf, .obj) to IndexedDB library"
                  className="btn-workshop !min-h-7 !px-2 !text-[11px]"
                >
                  {loadingMesh ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Upload className="h-3 w-3" />
                  )}
                  Upload 3D
                </button>
                {selectedTool?.shapeFile && (
                  <button
                    type="button"
                    onClick={() => void handleDownloadMesh(selectedTool.shapeFile!)}
                    title={`Download ${selectedTool.shapeFile}`}
                    className="btn-workshop !min-h-7 !px-2 !text-[11px]"
                  >
                    <Download className="h-3 w-3" />
                  </button>
                )}
              </div>
            </div>

            <div
              ref={previewHostRef}
              className="relative h-48 w-full overflow-hidden rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
            >
              {selectedTool && (
                <div className="pointer-events-none absolute bottom-2 left-2 rounded bg-[var(--bg-panel)]/85 px-2 py-1 font-mono-tabular text-[10px] text-[var(--text-secondary)] backdrop-blur-sm">
                  Ø {selectedTool.diameter} mm &middot; L {selectedTool.length} mm
                </div>
              )}
              {meshStatus && (
                <div className="pointer-events-none absolute left-2 top-2 rounded bg-[var(--bg-panel)]/85 px-2 py-0.5 text-[10px] text-[var(--text-muted)] backdrop-blur-sm">
                  {meshStatus}
                </div>
              )}
              {loadedMesh && (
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


            {selectedTool && normalizedMesh && safeIdx >= 0 && (
              <ToolMeshSetupControls
                tool={selectedTool}
                normalized={normalizedMesh}
                onUpdateTool={(patch) => updateToolAt(safeIdx, patch)}
              />
            )}

            {selectedTool && safeIdx >= 0 && selectedTool.type !== 'laser' && (
              <ToolHolderControls
                key={editRevision}
                tool={selectedTool}
                onChange={(patch) => updateToolAt(safeIdx, patch)}
              />
            )}

            {/* Type-specific parameters */}
            {selectedTool && safeIdx >= 0 && (
              <div className="space-y-2 text-xs">
                {selectedTool.type !== 'laser' && (
                  <>
                    <label className="flex items-center justify-between gap-2">
                      Cutter material
                      <select
                        className="w-28 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1"
                        value={selectedTool.cutterMaterial ?? ''}
                        onChange={e => updateToolAt(safeIdx, {
                          cutterMaterial: cutterMaterials.find(m => m === e.target.value),
                        })}
                      >
                        <option value="">Unknown</option>
                        {cutterMaterials.map(m => (
                          <option key={m} value={m}>{m === 'hss' || m === 'pcd' ? m.toUpperCase() : m}</option>
                        ))}
                      </select>
                    </label>
                    <label className="flex items-center justify-between gap-2">
                      Coating
                      <input
                        className="w-28 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1"
                        placeholder="Unknown"
                        value={selectedTool.coating ?? ''}
                        onChange={e => updateToolAt(safeIdx, { coating: e.target.value || undefined })}
                        onBlur={e => {
                          const coating = e.target.value.trim() || undefined;
                          if (coating !== selectedTool.coating) updateToolAt(safeIdx, { coating });
                        }}
                      />
                    </label>
                    <label className="flex items-center justify-between gap-2">
                      Flutes
                      <input
                        className="w-28 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1"
                        type="number" min={1} step={1} placeholder="Unknown"
                        value={selectedTool.flutes ?? ''}
                        onChange={e => {
                          const flutes = e.target.valueAsNumber;
                          if (!e.target.value) updateToolAt(safeIdx, { flutes: undefined });
                          else if (Number.isSafeInteger(flutes) && flutes > 0) updateToolAt(safeIdx, { flutes });
                        }}
                      />
                    </label>
                  </>
                )}
                {(selectedTool.type === 'vbit' || selectedTool.type === 'drill') && (
                  <label className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-[var(--text-secondary)]">
                      Tip Angle (deg)
                    </span>
                    <NumberInput
                      min={10}
                      max={170}
                      step={1}
                      value={selectedTool.tipAngleDeg ?? (selectedTool.type === 'drill' ? 118 : 90)}
                      onChange={(v) => updateToolAt(safeIdx, { tipAngleDeg: v })}
                      className="w-24 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
                    />
                  </label>
                )}

                {isUndercut(selectedTool.type) && (
                  <>
                    {(['headHeight', 'neckDiameter'] as const).map((field) => (
                      <label key={`${field}-${editRevision}`} className="flex items-center justify-between gap-2">
                        {field === 'headHeight' ? 'Head height' : 'Neck diameter'} (mm)
                        <NumberInput
                          min={0}
                          step="any"
                          value={selectedTool[field] ?? ''}
                          onChange={(v) => updateToolAt(safeIdx, { [field]: v })}
                          className="w-24 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
                        />
                      </label>
                    ))}
                    <label className="flex items-center justify-between gap-2">
                      Center cutting
                      <select
                        value={String(selectedTool.centerCutting ?? 'unknown')}
                        onChange={e => updateToolAt(safeIdx, {
                          centerCutting: e.target.value === 'unknown' ? undefined : e.target.value === 'true',
                        })}
                        className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1"
                      >
                        <option value="unknown">Unknown</option>
                        <option value="false">No</option>
                        <option value="true">Yes</option>
                      </select>
                    </label>
                    <label className="flex items-center gap-2">
                      <input type="checkbox" checked={selectedTool.neckLength !== undefined}
                        onChange={e => updateToolAt(safeIdx, e.target.checked ? {
                          neckLength: ((selectedTool.holder?.stickoutMm ?? selectedTool.length) - selectedTool.headHeight!) / 2,
                          shankDiameter: selectedTool.diameter,
                        } : { neckLength: undefined, shankDiameter: undefined })} />
                      Exposed shank above neck
                    </label>
                    {selectedTool.neckLength !== undefined && (['neckLength', 'shankDiameter'] as const).map(field => (
                      <label key={`${field}-${editRevision}`} className="flex items-center justify-between gap-2">
                        {field === 'neckLength' ? 'Neck length' : 'Shank diameter'} (mm)
                        <NumberInput min={0} step="any" value={selectedTool[field] ?? ''}
                          onChange={v => updateToolAt(safeIdx, { [field]: v })}
                          className="w-24 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular" />
                      </label>
                    ))}
                    <p>Only the head removes stock. Check the dimensions and center-cutting capability against the tool data sheet. Without a separate shank, the neck extends to the holder.</p>
                  </>
                )}
                {selectedTool.type === 'bullnose' && (
                  <label className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-[var(--text-secondary)]">
                      Corner Radius (mm)
                    </span>
                    <NumberInput
                      min={0}
                      step="any"
                      value={selectedTool.cornerRadius ?? selectedTool.diameter * 0.125}
                      onChange={(v) => updateToolAt(safeIdx, { cornerRadius: v })}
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
                      <NumberInput
                        min={1}
                        max={10000}
                        step={10}
                        value={selectedTool.laserPpi ?? 1000}
                        onChange={(v) => updateToolAt(safeIdx, { laserPpi: v })}
                        className="w-24 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
                      />
                    </label>
                    <label className="flex items-center justify-between gap-2">
                      <span className="text-[var(--text-secondary)]">Power % (Q)</span>
                      <NumberInput
                        min={0}
                        max={100}
                        step={5}
                        value={selectedTool.laserPowerPct ?? 100}
                        onChange={(v) => updateToolAt(safeIdx, { laserPowerPct: v })}
                        className="w-24 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
                      />
                    </label>
                  </div>
                )}
              </div>
            )}

            {/* Stored IndexedDB 3D Tool Models */}
            <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-2">
              <div className="flex items-center justify-between text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                <span>Stored 3D Models ({libraryMeshNames.length})</span>
                <span className="font-normal normal-case">IGM keeps ref only</span>
              </div>
              {libraryMeshNames.length === 0 ? (
                <div className="text-[11px] text-[var(--text-muted)]">
                  No 3D models uploaded to IndexedDB yet.
                </div>
              ) : (
                <div className="max-h-28 space-y-1 overflow-y-auto">
                  {libraryMeshNames.map((name) => (
                    <div
                      key={name}
                      className="flex items-center justify-between gap-1.5 rounded bg-[var(--bg-surface)] px-2 py-1 text-[11px]"
                    >
                      <button
                        type="button"
                        onClick={() => {
                          if (safeIdx >= 0) updateToolAt(safeIdx, { shapeFile: name });
                        }}
                        title="Assign this 3D model reference to selected tool"
                        disabled={!!selectedTool && isUndercut(selectedTool.type)}
                        className="truncate font-mono-tabular text-left text-[var(--text-primary)] hover:text-[var(--accent-primary)]"
                      >
                        {name}
                      </button>
                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          onClick={() => void handleDownloadMesh(name)}
                          title={`Download ${name}`}
                          className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        >
                          <Download className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDeleteLibraryMesh(name)}
                          title={`Delete ${name} from IndexedDB`}
                          className="rounded p-0.5 text-[var(--text-muted)] hover:text-red-400"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
        )}
      </div>
    </div>
  );
};

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Box,
  CheckSquare,
  Download,
  FilePlus2,
  FileType,
  FileUp,
  FolderOpen,
  Layers,
  Loader2,
  PenTool,
  Plus,
  Save,
  Send,
  SlidersHorizontal,
  Sparkles,
  Square,
  Trash2,
} from 'lucide-react';
import {
  getDxfInsUnitsLabel,
  parseDxfToIgm,
  parsePdfToIgm,
  parseSvgToIgm,
  type DxfUnitOverride,
} from '@kmxcnc/cad-importers';
import {
  applyLayerCamOperations,
  DEFAULT_MILL_PRESETS,
  defaultPostProcessorRegistry,
  millCuttingPresetListSchema,
  optimizeIgm,
  type LayerCamOperation,
  type MillCuttingPreset,
  type PostParamField,
  type PostProcessorParams,
} from '@kmxcnc/cam-engine';
import { parseGcodeToIgm } from '@kmxcnc/plugin-rs274';
import {
  analyzePreflight,
  createEmptyDocument,
  ensureSegmentIds,
  parseIgmProject,
  serializeIgmProject,
  type IgmDocument,
  type IgmSegment,
} from '@kmxcnc/igm';
import {
  addSegmentsToLayer,
  canRedo,
  canUndo,
  createHistory,
  createLayer,
  deleteLayer,
  deleteSegments,
  duplicateSegments,
  mergeDocumentInto,
  moveSegments,
  moveSegmentsToLayer,
  pushHistory,
  redoHistory,
  rotateSegments,
  scaleSelectionToSize,
  setArcCenter,
  setArcRadius,
  setLineAngle,
  setLineEndpoints,
  setLineLength,
  toggleArcDirection,
  toggleLayerVisibility,
  undoHistory,
  type HistoryState,
} from '@kmxcnc/cad-editor';
import type { PluginPostProcessor, PluginRegistry } from '@kmxcnc/plugin-sdk';
import type { LaserLayerOverride, LaserMaterialPreset } from '@kmxcnc/plugin-laser';
import {
  LaserPostAssistant,
  loadLaserMaterials,
} from '../components/cam/LaserPostAssistant';
import { CadCanvas2D } from '../components/cad/CadCanvas2D';
import { CadInspectorPanel } from '../components/cad/CadInspectorPanel';
import { CadGeneratorsPanel } from '../components/cad/CadGeneratorsPanel';
import { CadPocketPanel } from '../components/cad/CadPocketPanel';
import { resolveCoordinateSystem } from '@kmxcnc/cnc-core';
import { Viewer3DPanel } from '../components/cnc/Viewer3DPanel';
import { useCncRuntime, useCncStore } from '../context/CncContext';
import {
  loadCamWorkspaceSnapshot,
  saveCamWorkspaceSnapshot,
  type CamWorkspaceSaveInput,
} from '../lib/cam-workspace-storage';
import type { MachineBounds } from '@kmxcnc/viewer-3d';

const SAMPLE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80" width="120mm" height="80mm">
  <g id="outer-frame">
    <rect x="10" y="10" width="100" height="60" rx="6" fill="none" stroke="#000"/>
  </g>
  <g id="mounting-holes">
    <circle cx="22" cy="22" r="3" fill="none" stroke="#000"/>
    <circle cx="98" cy="22" r="3" fill="none" stroke="#000"/>
    <circle cx="22" cy="58" r="3" fill="none" stroke="#000"/>
    <circle cx="98" cy="58" r="3" fill="none" stroke="#000"/>
  </g>
  <g id="center-pocket">
    <circle cx="60" cy="40" r="16" fill="none" stroke="#000"/>
  </g>
</svg>`;

interface AvailablePostProcessor {
  id: string;
  name: string;
  description?: string;
  dialect: string;
  fileExtension: string;
  paramsSchema?: readonly PostParamField[];
  generate: (doc: IgmDocument, params?: Record<string, unknown>) => string;
}

function collectPostProcessors(pluginRegistry: PluginRegistry): AvailablePostProcessor[] {
  const byId = new Map<string, AvailablePostProcessor>();

  for (const pp of defaultPostProcessorRegistry.list()) {
    byId.set(pp.id, {
      id: pp.id,
      name: pp.name,
      description: pp.description,
      dialect: pp.dialect ?? 'rs274',
      fileExtension: pp.fileExtension ?? '.ngc',
      paramsSchema: pp.paramsSchema,
      generate: (doc, params) => pp.generate(doc, params as PostProcessorParams),
    });
  }

  const liveByPluginAndId = new Map<string, PluginPostProcessor>();
  for (const plugin of pluginRegistry.listPlugins()) {
    for (const livePp of plugin.postProcessors ?? []) {
      liveByPluginAndId.set(`${plugin.id}:${livePp.id}`, livePp);
    }
  }

  for (const pp of pluginRegistry.getPostProcessors()) {
    if (byId.has(pp.id)) continue;
    const live = liveByPluginAndId.get(`${pp.pluginId}:${pp.id}`) ?? pp;
    const run =
      typeof live.generate === 'function'
        ? (doc: IgmDocument, params?: Record<string, unknown>) => live.generate!(doc, params)
        : (doc: IgmDocument, params?: Record<string, unknown>) => live.process(doc, params);

    byId.set(pp.id, {
      id: live.id,
      name: live.name,
      description: live.description,
      dialect: live.dialect ?? 'rs274',
      fileExtension: live.fileExtension ?? '.ngc',
      paramsSchema: live.paramsSchema,
      generate: run,
    });
  }

  return Array.from(byId.values());
}

function downloadTextFile(filename: string, content: string, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export interface ImportCamViewProps {
  /** Whether the CAD & CAM tab is currently visible. */
  isActive?: boolean;
  theme: 'dark' | 'light';
  machineBounds: MachineBounds;
  onSendGcodeToController: (filename: string, gcode: string) => void;
  canSendMdi?: boolean;
  onSendMdi?: (command: string) => void;
}

const GCODE_EXTENSIONS = new Set(['nc', 'ngc', 'gcode', 'gco', 'tap', 'cnc', 'txt']);
const PDF_EXTENSIONS = new Set(['pdf', 'ai']);

const DXF_DRAWING_SCALES: Array<{ label: string; value: number }> = [
  { label: '1:1 (100%)', value: 1 },
  { label: '1:2 (50%)', value: 0.5 },
  { label: '1:5 (20%)', value: 0.2 },
  { label: '1:10 (10%)', value: 0.1 },
  { label: '1:20 (5%)', value: 0.05 },
  { label: '1:50 (2%)', value: 0.02 },
  { label: '1:100 (1%)', value: 0.01 },
  { label: '2:1 (200%)', value: 2 },
  { label: '5:1 (500%)', value: 5 },
  { label: '10:1 (1000%)', value: 10 },
];

const DXF_UNIT_OPTIONS: Array<{ label: string; value: DxfUnitOverride }> = [
  { label: 'Millimeters (mm) — ×1', value: 'mm' },
  { label: 'Inches (in) — ×25.4', value: 'in' },
  { label: 'Centimeters (cm) — ×10', value: 'cm' },
  { label: 'Meters (m) — ×1000', value: 'm' },
  { label: 'Feet (ft) — ×304.8', value: 'ft' },
  { label: 'Points (72 DPI / pt) — ×0.3528', value: 'pt' },
  { label: 'Pixels (96 DPI / px) — ×0.2646', value: 'px96' },
];

const MILL_PRESETS_STORAGE_KEY = 'kmxcnc:mill-presets';

function loadMillPresets(): MillCuttingPreset[] {
  try {
    const raw = window.localStorage.getItem(MILL_PRESETS_STORAGE_KEY);
    if (!raw) return [...DEFAULT_MILL_PRESETS];
    const parsed = millCuttingPresetListSchema.safeParse(JSON.parse(raw));
    if (parsed.success && parsed.data.length > 0) return parsed.data;
  } catch {
    // Ignore corrupt storage and fall back to defaults
  }
  return [...DEFAULT_MILL_PRESETS];
}

function saveMillPresets(presets: MillCuttingPreset[]): void {
  try {
    window.localStorage.setItem(MILL_PRESETS_STORAGE_KEY, JSON.stringify(presets));
  } catch {
    // Ignore storage quota errors
  }
}

const DEFAULT_JOB_DEFAULTS = {
  safeZ: 5,
  cutZ: -1,
  passCount: 1,
  feedRate: 600,
  plungeFeedRate: 120,
  spindleSpeed: 0,
};

function extractLegacyJobDefaults(
  postParamsById?: Record<string, Record<string, number | string | boolean>>,
  selectedPostId?: string,
) {
  const src =
    (selectedPostId ? postParamsById?.[selectedPostId] : undefined) ??
    postParamsById?.mill ??
    {};
  return {
    safeZ: typeof src.safeZ === 'number' ? src.safeZ : DEFAULT_JOB_DEFAULTS.safeZ,
    cutZ: typeof src.cutZ === 'number' ? src.cutZ : DEFAULT_JOB_DEFAULTS.cutZ,
    passCount: typeof src.passCount === 'number' ? Math.max(1, Math.floor(src.passCount)) : DEFAULT_JOB_DEFAULTS.passCount,
    feedRate: typeof src.feedRate === 'number' && src.feedRate > 0 ? src.feedRate : DEFAULT_JOB_DEFAULTS.feedRate,
    plungeFeedRate:
      typeof src.plungeFeedRate === 'number' && src.plungeFeedRate > 0
        ? src.plungeFeedRate
        : DEFAULT_JOB_DEFAULTS.plungeFeedRate,
    spindleSpeed:
      typeof src.spindleSpeed === 'number' && src.spindleSpeed >= 0
        ? src.spindleSpeed
        : DEFAULT_JOB_DEFAULTS.spindleSpeed,
  };
}

type SidebarTab = 'design' | 'pocket' | 'generators' | 'cam';
type ViewportMode = '2d' | '3d';

export const ImportCamView: React.FC<ImportCamViewProps> = ({
  isActive = true,
  theme,
  machineBounds,
  onSendGcodeToController,
  canSendMdi = false,
  onSendMdi,
}) => {
  const { controller, pluginRegistry } = useCncRuntime();
  const rawCoordinateSystem = useCncStore((s) => s.machineConfig?.coordinateSystem);
  const toolTable = useCncStore((s) => s.toolTable);
  const coordinateSystem = useMemo(
    () => resolveCoordinateSystem(rawCoordinateSystem),
    [rawCoordinateSystem],
  );
  const postProcessors = useMemo(() => collectPostProcessors(pluginRegistry), [pluginRegistry]);

  // --- Editable IGM Project State + Undo/Redo ---
  const [projectName, setProjectName] = useState('sample-bracket');
  const [history, setHistory] = useState<HistoryState<IgmDocument>>(() =>
    createHistory(ensureSegmentIds(parseSvgToIgm(SAMPLE_SVG))),
  );
  const workingIgm = history.present;
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [activeLayerId, setActiveLayerId] = useState<string>(
    () => workingIgm.layers[0]?.id ?? 'sketch',
  );
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>('design');
  const [viewportMode, setViewportMode] = useState<ViewportMode>('2d');
  const [importMode, setImportMode] = useState<'replace' | 'append'>('replace');
  const [dragging, setDragging] = useState(false);
  const [parseError, setParseError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  // Last DXF / PDF raw source for optional re-import with tweaked options
  const [lastDxfRaw, setLastDxfRaw] = useState<{ name: string; text: string } | null>(null);
  const [dxfUseInsUnits, setDxfUseInsUnits] = useState(true);
  const [dxfDrawingScale, setDxfDrawingScale] = useState(1);
  const [dxfUnitOverride, setDxfUnitOverride] = useState<DxfUnitOverride>('mm');

  const [lastPdfRaw, setLastPdfRaw] = useState<{ name: string; bytes: ArrayBuffer } | null>(null);
  const [pdfPage, setPdfPage] = useState(1);
  const [pdfPageCount, setPdfPageCount] = useState(1);
  const [pdfRotation, setPdfRotation] = useState<0 | 90 | 180 | 270>(0);
  const [pdfIncludeText, setPdfIncludeText] = useState(true);
  const [pdfFontBuffer, setPdfFontBuffer] = useState<ArrayBuffer | null>(null);
  const [pdfFontName, setPdfFontName] = useState<string | null>(null);
  const [pdfWarnings, setPdfWarnings] = useState<string[]>([]);
  const [pdfLoading, setPdfLoading] = useState(false);

  // Per-layer laser preset overrides, mill cutting presets, CAM job defaults & per-layer 2.5D ops
  const [laserMaterials, setLaserMaterials] = useState<LaserMaterialPreset[]>(loadLaserMaterials);
  const [millPresets, setMillPresets] = useState<MillCuttingPreset[]>(loadMillPresets);
  const [layerMillPresetIds, setLayerMillPresetIds] = useState<Record<string, string>>({});
  const [savingPresetName, setSavingPresetName] = useState<string | null>(null);
  const [layerPresetIds, setLayerPresetIds] = useState<Record<string, string>>({});
  const [layerOps, setLayerOps] = useState<Record<string, LayerCamOperation>>({});
  const [jobDefaults, setJobDefaults] = useState(DEFAULT_JOB_DEFAULTS);
  const [translateToOrigin, setTranslateToOrigin] = useState(false);
  const [joinAdjacent, setJoinAdjacent] = useState(true);
  const [shortestPath, setShortestPath] = useState(true);
  const [selectedPostId, setSelectedPostId] = useState<string>('mill');
  const [preserveExecutableZ, setPreserveExecutableZ] = useState(true);
  const [postParamsById, setPostParamsById] = useState<
    Record<string, Record<string, number | string | boolean>>
  >({});

  const projectOpenInputRef = useRef<HTMLInputElement | null>(null);
  const [autosaveHydrated, setAutosaveHydrated] = useState(false);
  const [autosaveStatus, setAutosaveStatus] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [lastAutosavedAt, setLastAutosavedAt] = useState<string | null>(null);
  const skipNextAutosaveRef = useRef(true);
  const pendingAutosaveTimerRef = useRef<number | null>(null);
  const latestSnapshotInputRef = useRef<CamWorkspaceSaveInput | null>(null);

  // Restore last autosaved CAD/CAM session from IndexedDB on mount
  useEffect(() => {
    let cancelled = false;
    void loadCamWorkspaceSnapshot().then((restored) => {
      if (cancelled) return;
      if (restored) {
        const { project, savedAt, ui } = restored;
        skipNextAutosaveRef.current = true;
        setProjectName(project.name);
        setHistory(createHistory(project.document));
        setSelectedIds(new Set());
        const targetLayer =
          ui?.activeLayerId && project.document.layers.some((l) => l.id === ui.activeLayerId)
            ? ui.activeLayerId
            : project.document.layers[0]?.id;
        if (targetLayer) setActiveLayerId(targetLayer);
        if (project.cam) {
          if (project.cam.selectedPostId) setSelectedPostId(project.cam.selectedPostId);
          if (project.cam.postParamsById) setPostParamsById(project.cam.postParamsById);
          if (project.cam.jobDefaults) {
            setJobDefaults({ ...DEFAULT_JOB_DEFAULTS, ...project.cam.jobDefaults });
          } else if (project.cam.postParamsById) {
            setJobDefaults(
              extractLegacyJobDefaults(project.cam.postParamsById, project.cam.selectedPostId),
            );
          }
          if (project.cam.layerPresetIds) setLayerPresetIds(project.cam.layerPresetIds);
          if (project.cam.layerOps) setLayerOps(project.cam.layerOps);
          if (project.cam.optimize) {
            if (project.cam.optimize.translateToOrigin !== undefined) {
              setTranslateToOrigin(project.cam.optimize.translateToOrigin);
            }
            if (project.cam.optimize.joinAdjacent !== undefined) {
              setJoinAdjacent(project.cam.optimize.joinAdjacent);
            }
            if (project.cam.optimize.shortestPath !== undefined) {
              setShortestPath(project.cam.optimize.shortestPath);
            }
          }
        }
        if (ui?.sidebarTab) setSidebarTab(ui.sidebarTab);
        if (ui?.viewportMode) setViewportMode(ui.viewportMode);
        if (ui?.layerMillPresetIds) setLayerMillPresetIds(ui.layerMillPresetIds);
        if (ui?.preserveExecutableZ !== undefined) {
          setPreserveExecutableZ(ui.preserveExecutableZ);
        }
        setLastAutosavedAt(savedAt);
        setAutosaveStatus('saved');
      }
      setAutosaveHydrated(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Debounced autosave to IndexedDB so edits survive page reloads
  useEffect(() => {
    if (!autosaveHydrated) return;

    const payload: CamWorkspaceSaveInput = {
      name: projectName,
      document: workingIgm,
      cam: {
        selectedPostId,
        jobDefaults,
        postParamsById,
        layerPresetIds,
        layerOps,
        optimize: {
          scale: 1,
          translateToOrigin,
          joinAdjacent,
          shortestPath,
        },
      },
      ui: {
        sidebarTab,
        viewportMode,
        activeLayerId,
        layerMillPresetIds,
        preserveExecutableZ,
      },
    };
    latestSnapshotInputRef.current = payload;

    if (skipNextAutosaveRef.current) {
      skipNextAutosaveRef.current = false;
      return;
    }

    setAutosaveStatus('saving');
    if (pendingAutosaveTimerRef.current !== null) {
      window.clearTimeout(pendingAutosaveTimerRef.current);
    }
    const timer = window.setTimeout(() => {
      pendingAutosaveTimerRef.current = null;
      void saveCamWorkspaceSnapshot(payload).then((savedAt) => {
        if (savedAt) {
          setLastAutosavedAt(savedAt);
          setAutosaveStatus('saved');
        } else {
          setAutosaveStatus('idle');
        }
      });
    }, 600);
    pendingAutosaveTimerRef.current = timer;

    return () => {
      if (pendingAutosaveTimerRef.current === timer) {
        window.clearTimeout(timer);
        pendingAutosaveTimerRef.current = null;
      }
    };
  }, [
    autosaveHydrated,
    projectName,
    workingIgm,
    selectedPostId,
    jobDefaults,
    postParamsById,
    layerPresetIds,
    layerOps,
    translateToOrigin,
    joinAdjacent,
    shortestPath,
    sidebarTab,
    viewportMode,
    activeLayerId,
    layerMillPresetIds,
    preserveExecutableZ,
  ]);

  // Flush any pending debounced autosave when the browser tab is backgrounded/closed
  useEffect(() => {
    const onVisibilityChange = () => {
      if (
        document.visibilityState === 'hidden' &&
        pendingAutosaveTimerRef.current !== null &&
        latestSnapshotInputRef.current
      ) {
        window.clearTimeout(pendingAutosaveTimerRef.current);
        pendingAutosaveTimerRef.current = null;
        void saveCamWorkspaceSnapshot(latestSnapshotInputRef.current);
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, []);

  // Ensure activeLayerId stays valid when layers change
  useEffect(() => {
    if (workingIgm.layers.length > 0 && !workingIgm.layers.some((l) => l.id === activeLayerId)) {
      setActiveLayerId(workingIgm.layers[0]!.id);
    }
  }, [workingIgm.layers, activeLayerId]);

  const commitDoc = (next: IgmDocument) => {
    setHistory((prev) => pushHistory(prev, next));
  };

  const handleUndo = () => {
    setHistory((prev) => undoHistory(prev));
    setSelectedIds(new Set());
  };

  const handleRedo = () => {
    setHistory((prev) => redoHistory(prev));
    setSelectedIds(new Set());
  };

  const flashNotice = (msg: string) => {
    setStatusNotice(msg);
    window.setTimeout(() => {
      setStatusNotice((cur) => (cur === msg ? null : cur));
    }, 3500);
  };

  // --- Project New / Open / Save (.igm.json) ---
  const handleNewBlank = () => {
    const empty = createEmptyDocument(false);
    const { doc, layerId } = createLayer(empty, 'Sketch');
    setProjectName('untitled');
    setHistory(createHistory(doc));
    setActiveLayerId(layerId);
    setSelectedIds(new Set());
    setLastDxfRaw(null);
    setLastPdfRaw(null);
    setParseError(null);
    setViewportMode('2d');
    flashNotice('Created new blank IGM model');
  };

  const handleSaveProject = () => {
    const json = serializeIgmProject({
      name: projectName,
      document: workingIgm,
      cam: {
        selectedPostId,
        jobDefaults,
        postParamsById,
        layerPresetIds,
        layerOps,
        optimize: {
          scale: 1,
          translateToOrigin,
          joinAdjacent,
          shortestPath,
        },
      },
    });
    const safeName = (projectName.trim() || 'untitled').replace(/\.igm\.json$/i, '');
    downloadTextFile(`${safeName}.igm.json`, json, 'application/json;charset=utf-8');
    flashNotice(`Saved ${safeName}.igm.json`);
  };

  const applyImportedDoc = (doc: IgmDocument, sourceFilename: string, mode = importMode) => {
    const base = sourceFilename.replace(/\.[^.]+$/, '');
    const normalized = ensureSegmentIds(doc);
    if (mode === 'append' && workingIgm.layers.some((l) => l.segments.length > 0)) {
      const { doc: merged, addedSegmentIds, addedLayerIds } = mergeDocumentInto(
        workingIgm,
        normalized,
        { layerNamePrefix: base },
      );
      commitDoc(merged);
      setSelectedIds(new Set(addedSegmentIds));
      if (addedLayerIds[0]) setActiveLayerId(addedLayerIds[0]);
      flashNotice(`Appended ${addedSegmentIds.length} segments from ${sourceFilename}`);
    } else {
      commitDoc(normalized);
      setProjectName(base);
      setSelectedIds(new Set());
      if (normalized.layers[0]) setActiveLayerId(normalized.layers[0].id);
      flashNotice(`Loaded ${sourceFilename} into IGM`);
    }
  };

  const runPdfImport = async (
    bytes: ArrayBuffer,
    filename: string,
    opts?: {
      page?: number;
      rotation?: 0 | 90 | 180 | 270;
      includeText?: boolean;
      fontBuffer?: ArrayBuffer | null;
      mode?: 'replace' | 'append';
    },
  ) => {
    setPdfLoading(true);
    setParseError(null);
    try {
      const loadMachineFont = async (): Promise<ArrayBuffer | null> => {
        try {
          const storage = controller.getStorage();
          const listing = await storage.listDir('settings/fonts');
          const fontFile = listing.files.find(
            (f) => !f.isDirectory && /\.(ttf|otf)$/i.test(f.name),
          );
          if (!fontFile) return null;
          return await storage.readBinary(`settings/fonts/${fontFile.name}`);
        } catch {
          return null;
        }
      };
      let cachedMachineFont: Promise<ArrayBuffer | null> | null = null;
      const fontBuf = opts?.fontBuffer ?? pdfFontBuffer;

      const res = await parsePdfToIgm(bytes, {
        pageNumber: opts?.page ?? pdfPage,
        rotation: opts?.rotation ?? pdfRotation,
        includeText: opts?.includeText ?? pdfIncludeText,
        textLayerVisible: true,
        fallbackFontBuffer: fontBuf,
        loadFont: fontBuf
          ? undefined
          : () => {
              if (!cachedMachineFont) cachedMachineFont = loadMachineFont();
              return cachedMachineFont;
            },
      });
      setPdfPageCount(res.pageCount);
      setPdfWarnings(res.warnings);
      applyImportedDoc(res.doc, filename, opts?.mode ?? importMode);
    } catch (err) {
      setParseError(err instanceof Error ? err.message : String(err));
    } finally {
      setPdfLoading(false);
    }
  };

  const loadFile = async (file: File) => {
    const lower = file.name.toLowerCase();
    const ext = lower.split('.').pop() ?? '';
    setParseError(null);

    // 1. Saved IGM project (.igm.json / .igm / .json)
    if (lower.endsWith('.igm.json') || ext === 'igm' || ext === 'json') {
      try {
        const text = await file.text();
        const proj = parseIgmProject(text, file.name.replace(/(\.igm)?\.json$/i, ''));
        setProjectName(proj.name);
        setHistory(createHistory(proj.document));
        setSelectedIds(new Set());
        if (proj.document.layers[0]) setActiveLayerId(proj.document.layers[0].id);
        if (proj.cam) {
          if (proj.cam.selectedPostId) setSelectedPostId(proj.cam.selectedPostId);
          if (proj.cam.postParamsById) setPostParamsById(proj.cam.postParamsById);
          if (proj.cam.jobDefaults) {
            setJobDefaults({ ...DEFAULT_JOB_DEFAULTS, ...proj.cam.jobDefaults });
          } else if (proj.cam.postParamsById) {
            setJobDefaults(
              extractLegacyJobDefaults(proj.cam.postParamsById, proj.cam.selectedPostId),
            );
          }
          if (proj.cam.layerPresetIds) setLayerPresetIds(proj.cam.layerPresetIds);
          if (proj.cam.layerOps) setLayerOps(proj.cam.layerOps);
          if (proj.cam.optimize) {
            if (proj.cam.optimize.translateToOrigin !== undefined) {
              setTranslateToOrigin(proj.cam.optimize.translateToOrigin);
            }
            if (proj.cam.optimize.joinAdjacent !== undefined) {
              setJoinAdjacent(proj.cam.optimize.joinAdjacent);
            }
            if (proj.cam.optimize.shortestPath !== undefined) {
              setShortestPath(proj.cam.optimize.shortestPath);
            }
          }
        }
        setLastDxfRaw(null);
        setLastPdfRaw(null);
        flashNotice(`Opened project ${proj.name}`);
      } catch (err) {
        setParseError(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    // 2. PDF / AI
    if (PDF_EXTENSIONS.has(ext)) {
      const buf = await file.arrayBuffer();
      setLastDxfRaw(null);
      setLastPdfRaw({ name: file.name, bytes: buf });
      setPdfPage(1);
      await runPdfImport(buf, file.name, { page: 1 });
      return;
    }

    // 3. Registered non-native CNC dialects (e.g. Heidenhain .h, ProtoTRAK)
    const detectedDialect = pluginRegistry.detectDialect(file.name);
    if (detectedDialect && !detectedDialect.nativeTarget) {
      try {
        const text = await file.text();
        const evalRes = detectedDialect.parseToIgm(text);
        setLastDxfRaw(null);
        setLastPdfRaw(null);
        applyImportedDoc(evalRes.document, file.name);
      } catch (err) {
        setParseError(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    // 4. SVG / DXF / G-code
    if (ext === 'svg' || ext === 'dxf' || GCODE_EXTENSIONS.has(ext)) {
      try {
        const text = await file.text();
        if (ext === 'svg') {
          setLastDxfRaw(null);
          setLastPdfRaw(null);
          applyImportedDoc(parseSvgToIgm(text), file.name);
        } else if (ext === 'dxf') {
          setLastPdfRaw(null);
          setLastDxfRaw({ name: file.name, text });
          const doc = parseDxfToIgm(text, {
            useInsUnits: dxfUseInsUnits,
            ...(dxfUseInsUnits ? { scale: dxfDrawingScale } : { units: dxfUnitOverride }),
          });
          applyImportedDoc(doc, file.name);
        } else {
          setLastDxfRaw(null);
          setLastPdfRaw(null);
          applyImportedDoc(parseGcodeToIgm(text), file.name);
        }
      } catch (err) {
        setParseError(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    const dialectExts = pluginRegistry
      .getDialects()
      .flatMap((d) => d.extensions)
      .join('/');
    setParseError(
      `Unsupported file type ".${ext || 'unknown'}". Supported: IGM Project (.igm.json), SVG, DXF, PDF/AI${dialectExts ? `, ${dialectExts}` : ''}, and G-Code.`,
    );
  };

  // --- Postprocessor & CAM pipeline ---
  const selectedPost = useMemo(
    () => postProcessors.find((p) => p.id === selectedPostId) ?? postProcessors[0],
    [postProcessors, selectedPostId],
  );
  const isLaserPost =
    selectedPost?.id === 'laser-ppi' ||
    Boolean(selectedPost?.paramsSchema?.some((f) => f.name === 'ppiMcode'));

  const activePostParams = useMemo(() => {
    const defaults: Record<string, number | string | boolean> = {};
    for (const field of selectedPost?.paramsSchema ?? []) {
      defaults[field.name] = field.defaultValue;
    }
    return {
      ...defaults,
      ...(selectedPost ? postParamsById[selectedPost.id] : undefined),
    };
  }, [selectedPost, postParamsById]);

  const updatePostParamsBatch = (patch: Record<string, number | string | boolean | undefined>) => {
    if (!selectedPost) return;
    setPostParamsById((prev) => {
      const nextForPost: Record<string, number | string | boolean> = {
        ...(prev[selectedPost.id] ?? {}),
      };
      for (const [k, v] of Object.entries(patch)) {
        if (v !== undefined) nextForPost[k] = v;
      }
      return {
        ...prev,
        [selectedPost.id]: nextForPost,
      };
    });
  };

  const updatePostParam = (name: string, value: number | string | boolean) => {
    updatePostParamsBatch({ [name]: value });
  };

  const visiblePostFields = useMemo(() => {
    const fields = selectedPost?.paramsSchema ?? [];
    return [...fields]
      .sort((a, b) => (a.order ?? 100) - (b.order ?? 100))
      .filter((field) => {
        if (!field.visibleWhen) return true;
        const depField = fields.find((f) => f.name === field.visibleWhen!.field);
        const depVal = activePostParams[field.visibleWhen.field] ?? depField?.defaultValue;
        return field.visibleWhen.values.includes(depVal as string | number | boolean);
      });
  }, [selectedPost, activePostParams]);

  const hasLayerPocketOps = useMemo(
    () => Object.values(layerOps).some((op) => op.kind === 'pocket'),
    [layerOps],
  );

  const layerOpKinds = useMemo(() => {
    const out: Record<string, 'contour' | 'pocket' | 'ignore'> = {};
    for (const [id, op] of Object.entries(layerOps)) {
      out[id] = op.kind;
    }
    return out;
  }, [layerOps]);

  const activeLayer = useMemo(
    () => workingIgm.layers.find((l) => l.id === activeLayerId) ?? workingIgm.layers[0] ?? null,
    [workingIgm.layers, activeLayerId],
  );

  const defaultToolDia =
    toolTable[0]?.diameter && toolTable[0].diameter > 0 ? toolTable[0].diameter : 6;

  const makeDefaultPocketConfig = () => ({
    toolDiameter: defaultToolDia,
    ...(toolTable[0]?.number !== undefined ? { toolNumber: toolTable[0].number } : {}),
    strategy: 'offset' as const,
    depth: 4,
    stepDown: 2,
    stepOverPct: 50,
    finishAllowance: 0,
    entry: 'plunge' as const,
    clockwise: false,
    feed: jobDefaults.feedRate,
    plungeFeed: jobDefaults.plungeFeedRate,
  });

  const handleCreatePocketLayerFromSelection = () => {
    if (selectedIds.size === 0) return;
    const { doc: withLayer, layerId } = createLayer(
      workingIgm,
      `Pocket ${workingIgm.layers.length + 1}`,
    );
    const moved = moveSegmentsToLayer(withLayer, selectedIds, layerId);
    commitDoc(moved);
    setActiveLayerId(layerId);
    setLayerOps((prev) => ({
      ...prev,
      [layerId]: { kind: 'pocket', pocket: makeDefaultPocketConfig() },
    }));
    flashNotice(`Moved ${selectedIds.size} segment(s) to new 2.5D Pocket layer`);
  };

  const applyMillPresetToLayer = (layerId: string, preset: MillCuttingPreset) => {
    const current = layerOps[layerId] ?? { kind: 'contour' as const };
    if (current.kind === 'pocket') {
      const basePocket = current.pocket ?? makeDefaultPocketConfig();
      setLayerOps((prev) => ({
        ...prev,
        [layerId]: {
          kind: 'pocket',
          pocket: {
            ...basePocket,
            toolDiameter: preset.toolDiameter,
            ...(preset.toolNumber !== undefined ? { toolNumber: preset.toolNumber } : {}),
            feed: preset.feedRate,
            plungeFeed: preset.plungeFeed,
            stepDown: preset.stepDown,
            stepOverPct: preset.stepOverPct,
            clockwise: preset.clockwise ?? false,
            finishAllowance: preset.finishAllowance ?? 0,
          },
        },
      }));
    } else if (current.kind === 'contour') {
      const baseContour = current.contour ?? {};
      setLayerOps((prev) => ({
        ...prev,
        [layerId]: {
          kind: 'contour',
          contour: {
            ...baseContour,
            toolDiameter: preset.toolDiameter,
            ...(preset.toolNumber !== undefined ? { toolNumber: preset.toolNumber } : {}),
            feed: preset.feedRate,
            clockwise: preset.clockwise ?? false,
          },
        },
      }));
    }
    if (!isLaserPost && preset.spindleSpeed > 0) {
      setJobDefaults((prev) => ({ ...prev, spindleSpeed: preset.spindleSpeed }));
    }
    setLayerMillPresetIds((prev) => ({ ...prev, [layerId]: preset.id }));
    flashNotice(
      `Applied "${preset.name}" (F${preset.feedRate}, S${preset.spindleSpeed})`,
    );
  };

  const handleSaveActiveLayerPreset = (layerId: string, rawName: string) => {
    const name = rawName.trim();
    if (!name) return;
    const current = layerOps[layerId] ?? { kind: 'contour' as const };
    const p = current.pocket;
    const c = current.contour;
    const matchedTool =
      c?.toolNumber !== undefined
        ? toolTable.find((t) => t.number === c.toolNumber)
        : undefined;
    const toolDiameter =
      current.kind === 'pocket'
        ? p?.toolDiameter ?? defaultToolDia
        : matchedTool && matchedTool.diameter > 0
          ? matchedTool.diameter
          : defaultToolDia;
    const toolNumber =
      current.kind === 'pocket' ? p?.toolNumber : c?.toolNumber;
    const feedRate =
      current.kind === 'pocket'
        ? p?.feed ?? jobDefaults.feedRate
        : c?.feed ?? jobDefaults.feedRate;
    const id = `custom-${Date.now().toString(36)}`;
    const nextPreset: MillCuttingPreset = {
      id,
      name,
      material: 'Custom',
      toolDiameter: Math.max(0.1, toolDiameter),
      ...(toolNumber && toolNumber > 0 ? { toolNumber } : {}),
      spindleSpeed: Math.max(0, jobDefaults.spindleSpeed || 12000),
      feedRate: Math.max(1, feedRate),
      plungeFeed: Math.max(1, p?.plungeFeed ?? jobDefaults.plungeFeedRate),
      stepDown: Math.max(0.05, p?.stepDown ?? 2),
      stepOverPct: Math.min(95, Math.max(5, p?.stepOverPct ?? 50)),
      clockwise: current.kind === 'pocket' ? Boolean(p?.clockwise) : Boolean(c?.clockwise),
      finishAllowance: Math.max(0, p?.finishAllowance ?? 0),
    };
    const updated = [...millPresets, nextPreset];
    setMillPresets(updated);
    saveMillPresets(updated);
    setLayerMillPresetIds((prev) => ({ ...prev, [layerId]: id }));
    setSavingPresetName(null);
    flashNotice(`Saved cutting preset "${name}"`);
  };

  const handleDeleteMillPreset = (presetId: string) => {
    const updated = millPresets.filter((item) => item.id !== presetId);
    if (updated.length === 0) return;
    setMillPresets(updated);
    saveMillPresets(updated);
    setLayerMillPresetIds((prev) => {
      const next = { ...prev };
      for (const [lid, pid] of Object.entries(next)) {
        if (pid === presetId) delete next[lid];
      }
      return next;
    });
    flashNotice('Removed cutting preset');
  };

  const { optimizedIgm, pocketWarnings } = useMemo<{
    optimizedIgm: IgmDocument;
    pocketWarnings: string[];
  }>(() => {
    const hasOps = Object.values(layerOps).some(
      (op) =>
        op.kind !== 'contour' ||
        Boolean(op.contour?.feed) ||
        Boolean(op.contour?.toolNumber) ||
        Boolean(op.contour?.clockwise) ||
        op.contour?.cutZ !== undefined ||
        op.contour?.passCount !== undefined ||
        Boolean(op.contour?.cutSide && op.contour.cutSide !== 'on'),
    );
    if (!hasOps) {
      return {
        optimizedIgm: optimizeIgm(workingIgm, {
          filterVisibleLayers: true,
          scale: 1,
          translateToOrigin,
          removeSingularities: true,
          joinAdjacent,
          shortestPath,
        }),
        pocketWarnings: [],
      };
    }

    // Apply origin translation first, then run 2.5D pocket/contour CAM operations
    const positioned = optimizeIgm(workingIgm, {
      filterVisibleLayers: true,
      scale: 1,
      translateToOrigin,
      removeSingularities: true,
      joinAdjacent: false,
      shortestPath: false,
    });
    const res = applyLayerCamOperations(positioned, layerOps, jobDefaults);
    return {
      optimizedIgm: res.document,
      pocketWarnings: res.warnings,
    };
  }, [workingIgm, layerOps, jobDefaults, translateToOrigin, joinAdjacent, shortestPath]);

  const generatedCode = useMemo(() => {
    if (!selectedPost) return '';
    const hasAnySeg = optimizedIgm.layers.some((l) => l.segments.length > 0);
    if (!hasAnySeg) return '';

    const params: Record<string, unknown> = { ...activePostParams };
    if (isLaserPost) {
      const overrides: Record<string, LaserLayerOverride> = {};
      for (const [layerId, presetId] of Object.entries(layerPresetIds)) {
        if (!presetId) continue;
        const preset = laserMaterials.find((m) => m.id === presetId);
        if (!preset) continue;
        overrides[layerId] = {
          presetName: preset.name,
          ppiMcode: preset.ppiMcode,
          feedRate: preset.feedRate,
          passes: preset.passes,
        };
      }
      if (Object.keys(overrides).length > 0) {
        params.layerOverrides = overrides;
      }
    } else {
      params.safeZ = jobDefaults.safeZ;
      params.cutZ = jobDefaults.cutZ;
      params.passCount = Math.max(1, Math.floor(jobDefaults.passCount));
      params.feedRate = jobDefaults.feedRate;
      params.plungeFeedRate = jobDefaults.plungeFeedRate;
      if (jobDefaults.spindleSpeed > 0) {
        params.spindleSpeed = jobDefaults.spindleSpeed;
      } else {
        delete params.spindleSpeed;
      }
      if (jobDefaults.passCount > 1) {
        params.materialThickness = Math.abs(jobDefaults.cutZ);
      }
    }

    if ((workingIgm.executable || hasLayerPocketOps) && preserveExecutableZ) {
      params.preserveExecutableZ = true;
    } else if (workingIgm.executable && !preserveExecutableZ) {
      params.preserveExecutableZ = false;
    }

    try {
      return selectedPost.generate(optimizedIgm, params);
    } catch {
      return '';
    }
  }, [
    optimizedIgm,
    selectedPost,
    isLaserPost,
    activePostParams,
    jobDefaults,
    layerPresetIds,
    laserMaterials,
    workingIgm.executable,
    hasLayerPocketOps,
    preserveExecutableZ,
  ]);

  const previewIgm = useMemo(() => {
    if (!generatedCode) return optimizedIgm;
    const outputDialect =
      selectedPost?.dialect && selectedPost.dialect !== 'rs274'
        ? pluginRegistry.getDialect(selectedPost.dialect)
        : undefined;
    if (outputDialect) {
      try {
        return outputDialect.parseToIgm(generatedCode).document;
      } catch {
        return optimizedIgm;
      }
    }
    try {
      return parseGcodeToIgm(generatedCode);
    } catch {
      return optimizedIgm;
    }
  }, [generatedCode, optimizedIgm, selectedPost?.dialect, pluginRegistry]);

  const preflight = useMemo(() => {
    if (!previewIgm) return null;
    return analyzePreflight(previewIgm, {
      dimX: machineBounds.maxX - machineBounds.minX,
      dimY: machineBounds.maxY - machineBounds.minY,
      dimZ: machineBounds.maxZ - machineBounds.minZ,
    });
  }, [previewIgm, machineBounds]);

  const outputExtension = selectedPost?.fileExtension ?? '.ngc';

  const handleExportFile = () => {
    if (!generatedCode) return;
    const base = (projectName.trim() || 'program').replace(/\.[^.]+$/, '');
    downloadTextFile(`${base}${outputExtension}`, generatedCode);
    flashNotice(`Exported ${base}${outputExtension}`);
  };

  const handleSendToController = () => {
    if (!generatedCode) return;
    const base = (projectName.trim() || 'program').replace(/\.[^.]+$/, '');
    onSendGcodeToController(`${base}${outputExtension}`, generatedCode);
  };

  const handleAddSegments = (segments: IgmSegment[]) => {
    const targetId = activeLayerId || 'sketch';
    commitDoc(addSegmentsToLayer(workingIgm, targetId, segments, 'Sketch'));
  };

  const handleAddLayer = () => {
    const { doc, layerId } = createLayer(workingIgm, `Layer ${workingIgm.layers.length + 1}`);
    commitDoc(doc);
    setActiveLayerId(layerId);
  };

  return (
    <div className="grid h-full grid-cols-1 gap-3 overflow-y-auto p-3 lg:grid-cols-12">
      {/* Left Sidebar: Project Bar + Mode Tabs (Design | Generators | CAM & Post) */}
      <div className="flex flex-col gap-2.5 overflow-y-auto lg:col-span-4 xl:col-span-3">
        {/* Project Header & Save/Load IGM */}
        <section className="space-y-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-2.5 text-xs">
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              aria-label="Project name"
              value={projectName}
              onChange={(e) => setProjectName(e.target.value)}
              className="min-w-0 flex-1 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular text-xs font-semibold text-[var(--text-primary)]"
              placeholder="Project name"
            />
            <button
              type="button"
              onClick={handleNewBlank}
              title="New blank IGM document"
              className="btn-workshop !min-h-7 !px-2 !text-[11px]"
            >
              <FilePlus2 className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => projectOpenInputRef.current?.click()}
              title="Open saved .igm.json project"
              className="btn-workshop !min-h-7 !px-2 !text-[11px]"
            >
              <FolderOpen className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={handleSaveProject}
              title="Save IGM project (.igm.json) to continue later"
              className="btn-workshop !min-h-7 !px-2 !text-[11px] !border-cyan-500/40 !text-cyan-300"
            >
              <Save className="h-3.5 w-3.5" />
            </button>
            <input
              ref={projectOpenInputRef}
              type="file"
              accept=".igm.json,.igm,.json"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void loadFile(f);
                e.target.value = '';
              }}
            />
          </div>

          {autosaveStatus !== 'idle' && (
            <div className="flex items-center justify-between px-0.5 text-[10px] text-[var(--text-muted)]">
              <span>
                {autosaveStatus === 'saving'
                  ? 'Autosaving locally…'
                  : lastAutosavedAt
                    ? `Autosaved locally ${new Date(lastAutosavedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
                    : 'Autosaved locally'}
              </span>
            </div>
          )}

          {/* Sidebar Section Switcher */}
          <div className="grid grid-cols-4 gap-1 rounded-md bg-[var(--bg-surface)] p-1">
            <button
              type="button"
              onClick={() => setSidebarTab('design')}
              className={`flex items-center justify-center gap-1 rounded py-1 text-[11px] font-bold transition ${
                sidebarTab === 'design'
                  ? 'bg-[var(--bg-elevated)] text-[var(--accent-primary)] shadow-sm'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              <PenTool className="h-3 w-3" />
              CAD
            </button>
            <button
              type="button"
              onClick={() => setSidebarTab('pocket')}
              className={`flex items-center justify-center gap-1 rounded py-1 text-[11px] font-bold transition ${
                sidebarTab === 'pocket'
                  ? 'bg-[var(--bg-elevated)] text-[var(--accent-primary)] shadow-sm'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              <Box className="h-3 w-3" />
              Pocket
            </button>
            <button
              type="button"
              onClick={() => {
                setSidebarTab('generators');
                setViewportMode('2d');
              }}
              className={`flex items-center justify-center gap-1 rounded py-1 text-[11px] font-bold transition ${
                sidebarTab === 'generators'
                  ? 'bg-[var(--bg-elevated)] text-[var(--accent-primary)] shadow-sm'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              <Sparkles className="h-3 w-3" />
              Gen
            </button>
            <button
              type="button"
              onClick={() => setSidebarTab('cam')}
              className={`flex items-center justify-center gap-1 rounded py-1 text-[11px] font-bold transition ${
                sidebarTab === 'cam'
                  ? 'bg-[var(--bg-elevated)] text-[var(--accent-primary)] shadow-sm'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              <SlidersHorizontal className="h-3 w-3" />
              Post
            </button>
          </div>

          {statusNotice && (
            <div className="rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-1 text-[11px] text-emerald-300">
              {statusNotice}
            </div>
          )}
          {parseError && (
            <div className="rounded border border-red-500/30 bg-red-500/10 px-2 py-1 text-[11px] text-red-300">
              {parseError}
            </div>
          )}
        </section>

        {/* TAB 1: DESIGN (Import + Layers + Geometry Inspector) */}
        {sidebarTab === 'design' && (
          <>
            {/* File Import Dropzone */}
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragging(false);
                const f = e.dataTransfer.files[0];
                if (f) void loadFile(f);
              }}
              className={`flex flex-col items-center justify-center gap-1.5 rounded-lg border-2 border-dashed p-3 text-center transition ${
                dragging
                  ? 'border-[var(--accent-primary)] bg-[var(--accent-primary)]/10'
                  : 'border-[var(--border-default)] bg-[var(--bg-panel)]'
              }`}
            >
              <FileUp className="h-5 w-5 text-[var(--accent-primary)]" />
              <div className="text-xs font-bold text-[var(--text-primary)]">
                Import SVG, DXF, PDF/AI, G-Code, .h or .igm.json
              </div>
              <div className="flex items-center gap-2 text-[11px]">
                <label className="flex cursor-pointer items-center gap-1 text-[var(--text-secondary)]">
                  <input
                    type="radio"
                    name="import-mode"
                    checked={importMode === 'replace'}
                    onChange={() => setImportMode('replace')}
                    className="accent-amber-500"
                  />
                  Replace
                </label>
                <label className="flex cursor-pointer items-center gap-1 text-[var(--text-secondary)]">
                  <input
                    type="radio"
                    name="import-mode"
                    checked={importMode === 'append'}
                    onChange={() => setImportMode('append')}
                    className="accent-amber-500"
                  />
                  Add as Layer
                </label>
                <label className="btn-workshop !min-h-6 !px-2.5 !text-[11px] cursor-pointer">
                  Browse
                  <input
                    type="file"
                    accept=".igm.json,.igm,.json,.svg,.dxf,.pdf,.ai,.h,.nc,.ngc,.gcode,.gco,.tap,.cnc,.txt"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) void loadFile(f);
                      e.target.value = '';
                    }}
                  />
                </label>
              </div>
              {pdfLoading && (
                <div className="flex items-center gap-1.5 text-xs text-[var(--accent-cyan)]">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Parsing PDF/AI…
                </div>
              )}
            </div>

            {/* Optional DXF Re-import Options */}
            {lastDxfRaw && (
              <section className="space-y-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-2.5 text-xs">
                <div className="flex items-center justify-between font-bold uppercase tracking-wider text-[var(--text-secondary)]">
                  <span className="flex items-center gap-1.5">
                    <FileType className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                    DXF Import Options
                  </span>
                </div>
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={dxfUseInsUnits}
                    onChange={(e) => setDxfUseInsUnits(e.target.checked)}
                  />
                  <span>
                    Use <code className="font-mono-tabular">$INSUNITS</code> (
                    {getDxfInsUnitsLabel(
                      typeof workingIgm.metadata?.insUnits === 'number'
                        ? workingIgm.metadata.insUnits
                        : undefined,
                    )}
                    )
                  </span>
                </label>
                {dxfUseInsUnits ? (
                  <select
                    value={dxfDrawingScale}
                    onChange={(e) => setDxfDrawingScale(Number(e.target.value))}
                    className="w-full rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 text-xs"
                  >
                    {DXF_DRAWING_SCALES.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                ) : (
                  <select
                    value={dxfUnitOverride}
                    onChange={(e) => setDxfUnitOverride(e.target.value as DxfUnitOverride)}
                    className="w-full rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 text-xs"
                  >
                    {DXF_UNIT_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                )}
                <button
                  type="button"
                  onClick={() => {
                    const doc = parseDxfToIgm(lastDxfRaw.text, {
                      useInsUnits: dxfUseInsUnits,
                      ...(dxfUseInsUnits ? { scale: dxfDrawingScale } : { units: dxfUnitOverride }),
                    });
                    applyImportedDoc(doc, lastDxfRaw.name, 'replace');
                  }}
                  className="btn-workshop w-full !min-h-7 !text-[11px]"
                >
                  Re-import DXF with Options
                </button>
              </section>
            )}

            {/* Optional PDF Re-import Options */}
            {lastPdfRaw && (
              <section className="space-y-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-2.5 text-xs">
                <div className="flex items-center gap-1.5 font-bold uppercase tracking-wider text-[var(--text-secondary)]">
                  <FileType className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                  PDF / AI Options
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <label className="flex flex-col gap-1">
                    <span className="text-[11px] text-[var(--text-secondary)]">
                      Page (1–{pdfPageCount})
                    </span>
                    <input
                      type="number"
                      min={1}
                      max={pdfPageCount}
                      value={pdfPage}
                      onChange={(e) =>
                        setPdfPage(Math.max(1, Math.min(pdfPageCount, Number(e.target.value) || 1)))
                      }
                      className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-[11px] text-[var(--text-secondary)]">Rotation</span>
                    <select
                      value={pdfRotation}
                      onChange={(e) => setPdfRotation(Number(e.target.value) as 0 | 90 | 180 | 270)}
                      className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 text-xs"
                    >
                      <option value={0}>0°</option>
                      <option value={90}>90°</option>
                      <option value={180}>180°</option>
                      <option value={270}>270°</option>
                    </select>
                  </label>
                </div>
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={pdfIncludeText}
                    onChange={(e) => setPdfIncludeText(e.target.checked)}
                  />
                  <span>Extract PDF Text layer</span>
                </label>
                {pdfIncludeText && (
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-[11px] text-[var(--text-muted)]">
                      Font: {pdfFontName ?? 'Embedded / Stroke'}
                    </span>
                    <label className="btn-workshop !min-h-6 !px-2 !text-[11px] cursor-pointer shrink-0">
                      .ttf/.otf
                      <input
                        type="file"
                        accept=".ttf,.otf"
                        className="hidden"
                        onChange={(e) => {
                          const f = e.target.files?.[0];
                          if (!f) return;
                          void f.arrayBuffer().then((buf) => {
                            setPdfFontBuffer(buf);
                            setPdfFontName(f.name);
                          });
                        }}
                      />
                    </label>
                  </div>
                )}
                {pdfWarnings.map((w, idx) => (
                  <div key={idx} className="flex items-start gap-1.5 text-[11px] text-amber-300">
                    <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>{w}</span>
                  </div>
                ))}
                <button
                  type="button"
                  disabled={pdfLoading}
                  onClick={() =>
                    void runPdfImport(lastPdfRaw.bytes, lastPdfRaw.name, { mode: 'replace' })
                  }
                  className="btn-workshop w-full !min-h-7 !text-[11px]"
                >
                  Re-import PDF with Options
                </button>
              </section>
            )}

            {/* Geometry Inspector (Lengths, Radii, Coordinates, Transforms) */}
            <CadInspectorPanel
              doc={workingIgm}
              selectedIds={selectedIds}
              onSetLineLength={(id, len, anchor) => commitDoc(setLineLength(workingIgm, id, len, anchor))}
              onSetLineAngle={(id, deg, anchor) => commitDoc(setLineAngle(workingIgm, id, deg, anchor))}
              onSetLineEndpoints={(id, s, e) => commitDoc(setLineEndpoints(workingIgm, id, s, e))}
              onSetArcRadius={(id, r) => commitDoc(setArcRadius(workingIgm, id, r))}
              onSetArcCenter={(id, cx, cy) => commitDoc(setArcCenter(workingIgm, id, cx, cy))}
              onToggleArcDirection={(id) => commitDoc(toggleArcDirection(workingIgm, id))}
              onMoveSelection={(dx, dy) => commitDoc(moveSegments(workingIgm, selectedIds, dx, dy))}
              onRotateSelection={(deg) => commitDoc(rotateSegments(workingIgm, selectedIds, deg))}
              onScaleSelectionToSize={(w, h, u) =>
                commitDoc(scaleSelectionToSize(workingIgm, selectedIds, w, h, u))
              }
              onDuplicateSelection={() => {
                const { doc, newIds } = duplicateSegments(workingIgm, selectedIds, 10, 10);
                commitDoc(doc);
                setSelectedIds(new Set(newIds));
              }}
              onMoveToLayer={(targetLayerId) =>
                commitDoc(moveSegmentsToLayer(workingIgm, selectedIds, targetLayerId))
              }
              onCreatePocketLayerFromSelection={handleCreatePocketLayerFromSelection}
              onDeleteSelection={() => {
                commitDoc(deleteSegments(workingIgm, selectedIds));
                setSelectedIds(new Set());
              }}
            />

            {/* CAM Job Defaults (Dialect-independent machining & toolpath optimization) */}
            {!isLaserPost && (
              <section className="space-y-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-3 text-xs">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-secondary)]">
                    CAM Job Defaults
                  </span>
                  <span className="text-[10px] text-[var(--text-muted)]">Shared across posts</span>
                </div>
                <div className="grid grid-cols-3 gap-1.5 text-[10px]">
                  <label className="flex flex-col gap-0.5">
                    <span className="text-[var(--text-muted)]">Safe Z</span>
                    <input
                      type="number"
                      step="any"
                      value={jobDefaults.safeZ}
                      onChange={(e) =>
                        setJobDefaults((prev) => ({ ...prev, safeZ: Number(e.target.value) || 0 }))
                      }
                      className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                    />
                  </label>
                  <label className="flex flex-col gap-0.5">
                    <span className="text-[var(--text-muted)]">Cut Z</span>
                    <input
                      type="number"
                      step="any"
                      value={jobDefaults.cutZ}
                      onChange={(e) =>
                        setJobDefaults((prev) => ({ ...prev, cutZ: Number(e.target.value) || 0 }))
                      }
                      className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                    />
                  </label>
                  <label className="flex flex-col gap-0.5">
                    <span className="text-[var(--text-muted)]">Passes</span>
                    <input
                      type="number"
                      min={1}
                      value={jobDefaults.passCount}
                      onChange={(e) =>
                        setJobDefaults((prev) => ({
                          ...prev,
                          passCount: Math.max(1, Math.floor(Number(e.target.value) || 1)),
                        }))
                      }
                      className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                    />
                  </label>
                  <label className="flex flex-col gap-0.5">
                    <span className="text-[var(--text-muted)]">Feed</span>
                    <input
                      type="number"
                      min={1}
                      value={jobDefaults.feedRate}
                      onChange={(e) =>
                        setJobDefaults((prev) => ({
                          ...prev,
                          feedRate: Math.max(1, Number(e.target.value) || 100),
                        }))
                      }
                      className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                    />
                  </label>
                  <label className="flex flex-col gap-0.5">
                    <span className="text-[var(--text-muted)]">Plunge</span>
                    <input
                      type="number"
                      min={1}
                      value={jobDefaults.plungeFeedRate}
                      onChange={(e) =>
                        setJobDefaults((prev) => ({
                          ...prev,
                          plungeFeedRate: Math.max(1, Number(e.target.value) || 50),
                        }))
                      }
                      className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                    />
                  </label>
                  <label className="flex flex-col gap-0.5">
                    <span className="text-[var(--text-muted)]">Spindle</span>
                    <input
                      type="number"
                      min={0}
                      step={500}
                      placeholder="Off"
                      value={jobDefaults.spindleSpeed}
                      onChange={(e) =>
                        setJobDefaults((prev) => ({
                          ...prev,
                          spindleSpeed: Math.max(0, Number(e.target.value) || 0),
                        }))
                      }
                      className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                    />
                  </label>
                </div>
                <div className="flex flex-wrap gap-2.5 pt-0.5 text-[11px]">
                  <label className="flex cursor-pointer items-center gap-1">
                    <input
                      type="checkbox"
                      checked={translateToOrigin}
                      onChange={(e) => setTranslateToOrigin(e.target.checked)}
                      className="accent-amber-500"
                    />
                    <span>Origin (0,0)</span>
                  </label>
                  <label className="flex cursor-pointer items-center gap-1">
                    <input
                      type="checkbox"
                      checked={joinAdjacent}
                      onChange={(e) => setJoinAdjacent(e.target.checked)}
                      className="accent-amber-500"
                    />
                    <span>Join</span>
                  </label>
                  <label className="flex cursor-pointer items-center gap-1">
                    <input
                      type="checkbox"
                      checked={shortestPath}
                      onChange={(e) => setShortestPath(e.target.checked)}
                      className="accent-amber-500"
                    />
                    <span>Shortest Path</span>
                  </label>
                </div>
              </section>
            )}

            {/* Editable IGM Layers + Active Layer Machining */}
            <section className="space-y-2.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-3">
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-[var(--text-secondary)]">
                  <Layers className="h-3.5 w-3.5 text-[var(--accent-cyan)]" />
                  IGM Layers ({workingIgm.layers.length})
                </span>
                <button
                  type="button"
                  onClick={handleAddLayer}
                  title="Add new layer"
                  className="btn-workshop !min-h-6 !px-1.5 !text-[11px]"
                >
                  <Plus className="h-3 w-3" />
                  Layer
                </button>
              </div>
              <div className="space-y-1">
                {workingIgm.layers.map((layer) => {
                  const isActive = layer.id === activeLayerId;
                  const op = layerOps[layer.id];
                  return (
                    <div
                      key={layer.id}
                      className={`flex items-center justify-between gap-1.5 rounded px-1.5 py-1 text-xs ${
                        isActive
                          ? 'bg-[var(--accent-primary)]/15 ring-1 ring-[var(--accent-primary)]/40'
                          : 'hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => commitDoc(toggleLayerVisibility(workingIgm, layer.id))}
                        title={layer.visible ? 'Hide layer' : 'Show layer'}
                        className="shrink-0"
                      >
                        {layer.visible ? (
                          <CheckSquare className="h-3.5 w-3.5 text-emerald-400" />
                        ) : (
                          <Square className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={() => setActiveLayerId(layer.id)}
                        title="Select layer to draw & configure machining"
                        className={`min-w-0 flex-1 truncate text-left ${
                          layer.visible
                            ? 'text-[var(--text-primary)]'
                            : 'text-[var(--text-muted)] line-through'
                        } ${isActive ? 'font-bold' : ''}`}
                      >
                        {layer.name || layer.id}
                      </button>
                      {op?.kind === 'pocket' && (
                        <span className="shrink-0 rounded bg-cyan-500/20 px-1 py-0.5 font-mono-tabular text-[9px] font-bold text-cyan-300">
                          PKT -{op.pocket?.depth ?? 4}
                        </span>
                      )}
                      {op?.kind === 'ignore' && (
                        <span className="shrink-0 rounded bg-slate-500/20 px-1 py-0.5 text-[9px] font-semibold text-slate-400">
                          IGN
                        </span>
                      )}
                      <span className="shrink-0 font-mono-tabular text-[10px] text-[var(--text-muted)]">
                        {layer.segments.length}
                      </span>
                      {workingIgm.layers.length > 1 && (
                        <button
                          type="button"
                          onClick={() => commitDoc(deleteLayer(workingIgm, layer.id))}
                          title="Delete layer"
                          className="shrink-0 text-[var(--text-muted)] hover:text-red-400"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Active Layer Machining Properties */}
              {activeLayer && (() => {
                const op = layerOps[activeLayer.id] ?? { kind: 'contour' as const };
                const p = op.pocket ?? makeDefaultPocketConfig();
                const c = op.contour ?? {};
                const updateActiveOp = (next: LayerCamOperation) =>
                  setLayerOps((prev) => ({ ...prev, [activeLayer.id]: next }));
                const selectedMillPresetId = layerMillPresetIds[activeLayer.id] ?? '';
                const selectedMillPreset = millPresets.find((m) => m.id === selectedMillPresetId);
                const isCustomPreset = selectedMillPresetId.startsWith('custom-');
                const postDefaultTool = Number(activePostParams.toolNumber ?? 0);
                const emptyToolLabel =
                  postDefaultTool > 0
                    ? `Post default (T${postDefaultTool})`
                    : 'No tool change (current tool)';
                const postDefaultFeed = jobDefaults.feedRate;

                return (
                  <div className="space-y-2 border-t border-[var(--border-subtle)] pt-2.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-[11px] font-bold uppercase tracking-wider text-[var(--text-secondary)]">
                        Machining: {activeLayer.name || activeLayer.id}
                      </span>
                      <select
                        aria-label="Active layer machining operation"
                        value={op.kind}
                        onChange={(e) => {
                          const nextKind = e.target.value as LayerCamOperation['kind'];
                          updateActiveOp(
                            nextKind === 'pocket'
                              ? { kind: 'pocket', pocket: p }
                              : nextKind === 'contour'
                                ? { kind: 'contour', contour: c }
                                : { kind: 'ignore' },
                          );
                        }}
                        className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 text-[11px] font-semibold"
                      >
                        <option value="contour">Contour</option>
                        <option value="pocket">2.5D Pocket</option>
                        <option value="ignore">Ignore (Ref)</option>
                      </select>
                    </div>

                    {!isLaserPost && op.kind !== 'ignore' && (
                      <div className="space-y-1.5 text-[10px]">
                        <div className="flex items-end gap-1">
                          <label className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <span className="text-[var(--text-muted)]">Cutting Preset</span>
                            <select
                              aria-label="Cutting preset"
                              value={selectedMillPresetId}
                              onChange={(e) => {
                                const found = millPresets.find((m) => m.id === e.target.value);
                                if (found) {
                                  applyMillPresetToLayer(activeLayer.id, found);
                                } else {
                                  setLayerMillPresetIds((prev) => {
                                    const next = { ...prev };
                                    delete next[activeLayer.id];
                                    return next;
                                  });
                                }
                              }}
                              className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 text-[11px]"
                            >
                              <option value="">Custom / Manual</option>
                              {millPresets.map((preset) => (
                                <option key={preset.id} value={preset.id}>
                                  {preset.name} (F{preset.feedRate})
                                </option>
                              ))}
                            </select>
                          </label>
                          <button
                            type="button"
                            onClick={() =>
                              setSavingPresetName(
                                savingPresetName === null
                                  ? `${activeLayer.name || 'Custom'} Ø${op.kind === 'pocket' ? p.toolDiameter : defaultToolDia}mm`
                                  : null,
                              )
                            }
                            title="Save current layer settings as a reusable cutting preset"
                            className="btn-workshop !min-h-6 shrink-0 !px-1.5 !text-[10px]"
                          >
                            <Save className="h-3 w-3" />
                          </button>
                          {isCustomPreset && (
                            <button
                              type="button"
                              onClick={() => handleDeleteMillPreset(selectedMillPresetId)}
                              title="Delete selected custom preset"
                              className="btn-workshop !min-h-6 shrink-0 !px-1.5 !text-[10px] hover:!text-red-400"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          )}
                        </div>
                        {selectedMillPreset?.notes && (
                          <div className="text-[10px] text-[var(--text-muted)]">
                            S{selectedMillPreset.spindleSpeed} · {selectedMillPreset.notes}
                          </div>
                        )}
                        {savingPresetName !== null && (
                          <div className="flex items-center gap-1 rounded border border-[var(--border-default)] bg-[var(--bg-surface)] p-1">
                            <input
                              type="text"
                              value={savingPresetName}
                              onChange={(e) => setSavingPresetName(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  handleSaveActiveLayerPreset(activeLayer.id, savingPresetName);
                                } else if (e.key === 'Escape') {
                                  setSavingPresetName(null);
                                }
                              }}
                              placeholder="Preset name..."
                              className="min-w-0 flex-1 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 text-[11px]"
                            />
                            <button
                              type="button"
                              onClick={() =>
                                handleSaveActiveLayerPreset(activeLayer.id, savingPresetName)
                              }
                              className="btn-workshop !min-h-6 !px-2 !text-[10px] !border-cyan-500/40 !text-cyan-300"
                            >
                              Save
                            </button>
                          </div>
                        )}
                      </div>
                    )}

                    {op.kind === 'contour' && (
                      <div className="grid grid-cols-2 gap-1.5 text-[10px]">
                        {toolTable.length > 0 && (
                          <label className="col-span-2 flex flex-col gap-0.5">
                            <span className="text-[var(--text-muted)]">Tool (optional override)</span>
                            <select
                              value={c.toolNumber ?? ''}
                              onChange={(e) => {
                                const num = e.target.value ? Number(e.target.value) : undefined;
                                const found =
                                  num !== undefined
                                    ? toolTable.find((t) => t.number === num)
                                    : undefined;
                                updateActiveOp({
                                  kind: 'contour',
                                  contour: {
                                    ...c,
                                    toolNumber: num,
                                    ...(found && found.diameter > 0
                                      ? { toolDiameter: found.diameter }
                                      : {}),
                                  },
                                });
                              }}
                              className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 text-[11px]"
                            >
                              <option value="">{emptyToolLabel}</option>
                              {toolTable.map((t) => (
                                <option key={t.number} value={t.number}>
                                  T{t.number} · Ø{t.diameter.toFixed(2)} mm {t.name ? `(${t.name})` : ''}
                                </option>
                              ))}
                            </select>
                          </label>
                        )}
                        <label className="flex flex-col gap-0.5">
                          <span className="text-[var(--text-muted)]">Cut Side</span>
                          <select
                            aria-label="Contour cut side"
                            value={c.cutSide ?? 'on'}
                            onChange={(e) => {
                              const nextSide = e.target.value as 'on' | 'inside' | 'outside';
                              updateActiveOp({
                                kind: 'contour',
                                contour: {
                                  ...c,
                                  cutSide: nextSide,
                                  ...(nextSide !== 'on' && !c.toolDiameter
                                    ? { toolDiameter: defaultToolDia }
                                    : {}),
                                },
                              });
                            }}
                            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 text-[11px]"
                          >
                            <option value="on">On Center (R0)</option>
                            <option value="outside">Outside</option>
                            <option value="inside">Inside</option>
                          </select>
                        </label>
                        <label className="flex flex-col gap-0.5">
                          <span className="text-[var(--text-muted)]">Milling Dir</span>
                          <select
                            value={c.clockwise ? 'cw' : 'ccw'}
                            onChange={(e) =>
                              updateActiveOp({
                                kind: 'contour',
                                contour: { ...c, clockwise: e.target.value === 'cw' },
                              })
                            }
                            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 text-[11px]"
                          >
                            <option value="ccw">Climb (CCW)</option>
                            <option value="cw">Conventional (CW)</option>
                          </select>
                        </label>
                        {c.cutSide && c.cutSide !== 'on' && (
                          <>
                            <label className="flex flex-col gap-0.5">
                              <span className="text-[var(--text-muted)]">Comp Mode</span>
                              <select
                                aria-label="Radius compensation mode"
                                value={c.compMode ?? 'cam'}
                                onChange={(e) =>
                                  updateActiveOp({
                                    kind: 'contour',
                                    contour: {
                                      ...c,
                                      compMode: e.target.value as 'cam' | 'controller',
                                    },
                                  })
                                }
                                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 text-[11px]"
                              >
                                <option value="cam">In CAM (Offset)</option>
                                <option value="controller">Controller (G41/RL)</option>
                              </select>
                            </label>
                            {(c.compMode ?? 'cam') === 'cam' ? (
                              <label className="flex flex-col gap-0.5">
                                <span className="text-[var(--text-muted)]">Tool Ø (mm)</span>
                                <input
                                  type="number"
                                  step="any"
                                  min={0.1}
                                  value={c.toolDiameter ?? defaultToolDia}
                                  onChange={(e) =>
                                    updateActiveOp({
                                      kind: 'contour',
                                      contour: {
                                        ...c,
                                        toolDiameter: Number(e.target.value) || 1,
                                      },
                                    })
                                  }
                                  className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                                />
                              </label>
                            ) : (
                              <div className="flex items-end pb-1 text-[10px] text-[var(--text-muted)]">
                                Emits {c.clockwise ? 'G42 / RR / TC2' : 'G41 / RL / TC1'}
                              </div>
                            )}
                          </>
                        )}
                        <label className="flex flex-col gap-0.5">
                          <span className="text-[var(--text-muted)]">Cut Z (mm)</span>
                          <input
                            type="number"
                            step="any"
                            placeholder={`Job (${jobDefaults.cutZ})`}
                            value={c.cutZ ?? ''}
                            onChange={(e) =>
                              updateActiveOp({
                                kind: 'contour',
                                contour: {
                                  ...c,
                                  cutZ: e.target.value !== '' ? Number(e.target.value) : undefined,
                                },
                              })
                            }
                            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                          />
                        </label>
                        <label className="flex flex-col gap-0.5">
                          <span className="text-[var(--text-muted)]">Passes</span>
                          <input
                            type="number"
                            min={1}
                            placeholder={`Job (${jobDefaults.passCount})`}
                            value={c.passCount ?? ''}
                            onChange={(e) =>
                              updateActiveOp({
                                kind: 'contour',
                                contour: {
                                  ...c,
                                  passCount: e.target.value
                                    ? Math.max(1, Math.floor(Number(e.target.value)))
                                    : undefined,
                                },
                              })
                            }
                            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                          />
                        </label>
                        <label className="col-span-2 flex flex-col gap-0.5">
                          <span className="text-[var(--text-muted)]">Feed (mm/min)</span>
                          <input
                            type="number"
                            min={0}
                            placeholder={`Job default (${postDefaultFeed})`}
                            value={c.feed ?? ''}
                            onChange={(e) =>
                              updateActiveOp({
                                kind: 'contour',
                                contour: {
                                  ...c,
                                  feed: e.target.value ? Number(e.target.value) : undefined,
                                },
                              })
                            }
                            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                          />
                        </label>
                      </div>
                    )}

                    {op.kind === 'pocket' && (
                      <div className="grid grid-cols-2 gap-1.5 text-[10px]">
                        {toolTable.length > 0 && (
                          <label className="col-span-2 flex flex-col gap-0.5">
                            <span className="text-[var(--text-muted)]">Tool Table Preset</span>
                            <select
                              value={p.toolNumber ?? ''}
                              onChange={(e) => {
                                const num = e.target.value ? Number(e.target.value) : undefined;
                                const found = num !== undefined ? toolTable.find((t) => t.number === num) : undefined;
                                updateActiveOp({
                                  kind: 'pocket',
                                  pocket: {
                                    ...p,
                                    toolNumber: num,
                                    ...(found && found.diameter > 0 ? { toolDiameter: found.diameter } : {}),
                                  },
                                });
                              }}
                              className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 text-[11px]"
                            >
                              <option value="">Custom tool diameter</option>
                              {toolTable.map((t) => (
                                <option key={t.number} value={t.number}>
                                  T{t.number} · Ø{t.diameter.toFixed(2)} mm {t.name ? `(${t.name})` : ''}
                                </option>
                              ))}
                            </select>
                          </label>
                        )}
                        <label className="flex flex-col gap-0.5">
                          <span className="text-[var(--text-muted)]">Strategy</span>
                          <select
                            value={p.strategy ?? 'offset'}
                            onChange={(e) =>
                              updateActiveOp({
                                kind: 'pocket',
                                pocket: { ...p, strategy: e.target.value as 'offset' | 'zigzag' },
                              })
                            }
                            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 text-[11px]"
                          >
                            <option value="offset">Offset</option>
                            <option value="zigzag">Zig-Zag</option>
                          </select>
                        </label>
                        <label className="flex flex-col gap-0.5">
                          <span className="text-[var(--text-muted)]">Direction</span>
                          <select
                            value={p.clockwise ? 'cw' : 'ccw'}
                            onChange={(e) =>
                              updateActiveOp({
                                kind: 'pocket',
                                pocket: { ...p, clockwise: e.target.value === 'cw' },
                              })
                            }
                            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 text-[11px]"
                          >
                            <option value="ccw">Climb (CCW)</option>
                            <option value="cw">Conventional (CW)</option>
                          </select>
                        </label>
                        <label className="flex flex-col gap-0.5">
                          <span className="text-[var(--text-muted)]">Entry</span>
                          <select
                            value={p.entry ?? 'plunge'}
                            onChange={(e) =>
                              updateActiveOp({
                                kind: 'pocket',
                                pocket: { ...p, entry: e.target.value as 'plunge' | 'ramp' },
                              })
                            }
                            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 text-[11px]"
                          >
                            <option value="plunge">Plunge</option>
                            <option value="ramp">Ramp</option>
                          </select>
                        </label>
                        <label className="flex flex-col gap-0.5">
                          <span className="text-[var(--text-muted)]">Tool Ø (mm)</span>
                          <input
                            type="number"
                            step="any"
                            min={0.1}
                            value={p.toolDiameter}
                            onChange={(e) =>
                              updateActiveOp({
                                kind: 'pocket',
                                pocket: { ...p, toolDiameter: Number(e.target.value) || 1 },
                              })
                            }
                            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                          />
                        </label>
                        <label className="flex flex-col gap-0.5">
                          <span className="text-[var(--text-muted)]">Depth (mm)</span>
                          <input
                            type="number"
                            step="any"
                            min={0.05}
                            value={p.depth}
                            onChange={(e) =>
                              updateActiveOp({
                                kind: 'pocket',
                                pocket: { ...p, depth: Number(e.target.value) || 1 },
                              })
                            }
                            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                          />
                        </label>
                        <label className="flex flex-col gap-0.5">
                          <span className="text-[var(--text-muted)]">Step Down</span>
                          <input
                            type="number"
                            step="any"
                            min={0.05}
                            value={p.stepDown ?? p.depth}
                            onChange={(e) =>
                              updateActiveOp({
                                kind: 'pocket',
                                pocket: { ...p, stepDown: Number(e.target.value) || 1 },
                              })
                            }
                            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                          />
                        </label>
                        <label className="flex flex-col gap-0.5">
                          <span className="text-[var(--text-muted)]">Step Over %</span>
                          <input
                            type="number"
                            min={10}
                            max={95}
                            value={p.stepOverPct ?? 50}
                            onChange={(e) =>
                              updateActiveOp({
                                kind: 'pocket',
                                pocket: { ...p, stepOverPct: Number(e.target.value) || 50 },
                              })
                            }
                            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                          />
                        </label>
                        <label className="flex flex-col gap-0.5">
                          <span className="text-[var(--text-muted)]">Finish Allow (mm)</span>
                          <input
                            type="number"
                            step="any"
                            min={0}
                            value={p.finishAllowance ?? 0}
                            onChange={(e) =>
                              updateActiveOp({
                                kind: 'pocket',
                                pocket: { ...p, finishAllowance: Math.max(0, Number(e.target.value) || 0) },
                              })
                            }
                            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                          />
                        </label>
                        <label className="flex flex-col gap-0.5">
                          <span className="text-[var(--text-muted)]">Feed (mm/min)</span>
                          <input
                            type="number"
                            min={1}
                            value={p.feed ?? 400}
                            onChange={(e) =>
                              updateActiveOp({
                                kind: 'pocket',
                                pocket: { ...p, feed: Number(e.target.value) || 100 },
                              })
                            }
                            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                          />
                        </label>
                        <label className="flex flex-col gap-0.5">
                          <span className="text-[var(--text-muted)]">Plunge (mm/min)</span>
                          <input
                            type="number"
                            min={1}
                            value={p.plungeFeed ?? 120}
                            onChange={(e) =>
                              updateActiveOp({
                                kind: 'pocket',
                                pocket: { ...p, plungeFeed: Number(e.target.value) || 50 },
                              })
                            }
                            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                          />
                        </label>
                      </div>
                    )}

                    {pocketWarnings.map((w, idx) => (
                      <div key={idx} className="flex items-start gap-1.5 text-[11px] text-amber-300">
                        <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>{w}</span>
                      </div>
                    ))}
                  </div>
                );
              })()}
            </section>
          </>
        )}

        {/* TAB 2: PARAMETRIC POCKETS (Level 1 2.5D Pocketing) */}
        {sidebarTab === 'pocket' && (
          <CadPocketPanel
            onInsertPocket={(pocketDoc, label) => {
              const { doc: merged, addedSegmentIds, addedLayerIds } = mergeDocumentInto(
                workingIgm,
                pocketDoc,
              );
              commitDoc({ ...merged, executable: true });
              setSelectedIds(new Set(addedSegmentIds));
              if (addedLayerIds[0]) setActiveLayerId(addedLayerIds[0]);
              flashNotice(`Inserted ${label} (${addedSegmentIds.length} segments)`);
            }}
          />
        )}

        {/* TAB 3: PARAMETRIC GENERATORS (inserted directly into IGM) */}
        {sidebarTab === 'generators' && (
          <CadGeneratorsPanel
            onInsertDocument={(genDoc, label, offset) => {
              const { doc: merged, addedSegmentIds, addedLayerIds } = mergeDocumentInto(
                workingIgm,
                genDoc,
                { layerNamePrefix: label, offset },
              );
              commitDoc(merged);
              setSelectedIds(new Set(addedSegmentIds));
              if (addedLayerIds[0]) setActiveLayerId(addedLayerIds[0]);
              setViewportMode('2d');
              flashNotice(`Inserted ${label} (${addedSegmentIds.length} segments)`);
            }}
          />
        )}

        {/* TAB 3: CAM & POSTPROCESSOR */}
        {sidebarTab === 'cam' && (
          <section className="space-y-3 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-3 text-xs">
            <div className="flex items-center gap-1.5 font-bold uppercase tracking-wider text-[var(--text-secondary)]">
              <SlidersHorizontal className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              Postprocessor &amp; Export
            </div>

            <div className="grid grid-cols-2 gap-2">
              <label className="col-span-2 flex flex-col gap-1">
                <span className="flex items-center justify-between text-[11px] font-semibold text-[var(--text-secondary)]">
                  <span>Postprocessor</span>
                  {selectedPost && (
                    <span className="rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono-tabular text-[10px] uppercase text-[var(--accent-cyan)]">
                      {selectedPost.dialect} · {selectedPost.fileExtension}
                    </span>
                  )}
                </span>
                <select
                  value={selectedPost?.id ?? selectedPostId}
                  onChange={(e) => setSelectedPostId(e.target.value)}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
                >
                  {postProcessors.map((pp) => (
                    <option key={pp.id} value={pp.id}>
                      {pp.name} ({pp.fileExtension})
                    </option>
                  ))}
                </select>
              </label>

              {isLaserPost ? (
                <LaserPostAssistant
                  ppiMcode={String(activePostParams.ppiMcode ?? 'M100 P1000 Q100')}
                  feedRate={Number(activePostParams.feedRate ?? 250)}
                  passes={Number(activePostParams.passes ?? 1)}
                  zStepPerPassMm={Number(activePostParams.zStepPerPassMm ?? 0)}
                  laserOnCode={String(activePostParams.laserOnCode ?? 'M3')}
                  laserOffCode={String(activePostParams.laserOffCode ?? 'M5')}
                  materials={laserMaterials}
                  onMaterialsChange={setLaserMaterials}
                  onChange={(patch) => updatePostParamsBatch(patch)}
                  canSendMdi={canSendMdi}
                  onSendMdi={onSendMdi}
                />
              ) : (
                visiblePostFields.map((field) => {
                  const val = activePostParams[field.name] ?? field.defaultValue;
                  if (field.type === 'boolean') {
                    return (
                      <label
                        key={field.name}
                        className="col-span-2 flex cursor-pointer items-center justify-between rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1"
                      >
                        <span className="text-[11px] text-[var(--text-secondary)]">{field.label}</span>
                        <input
                          type="checkbox"
                          checked={Boolean(val)}
                          onChange={(e) => updatePostParam(field.name, e.target.checked)}
                          className="accent-amber-500"
                        />
                      </label>
                    );
                  }
                  if (field.type === 'select' && field.options) {
                    return (
                      <label key={field.name} className="flex flex-col gap-1">
                        <span className="text-[11px] text-[var(--text-secondary)]">{field.label}</span>
                        <select
                          value={String(val)}
                          onChange={(e) => updatePostParam(field.name, e.target.value)}
                          className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 text-xs text-[var(--text-primary)]"
                        >
                          {field.options.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      </label>
                    );
                  }
                  return (
                    <label
                      key={field.name}
                      className={`flex flex-col gap-1 ${field.type === 'string' ? 'col-span-2' : ''}`}
                    >
                      <span className="text-[11px] text-[var(--text-secondary)]">
                        {field.label}
                        {field.unit ? ` (${field.unit})` : ''}
                      </span>
                      <input
                        type={field.type === 'number' ? 'number' : 'text'}
                        min={field.min}
                        max={field.max}
                        step={field.step ?? (field.type === 'number' ? 'any' : undefined)}
                        placeholder={field.placeholder}
                        value={String(val)}
                        onChange={(e) =>
                          updatePostParam(
                            field.name,
                            field.type === 'number' ? Number(e.target.value) : e.target.value,
                          )
                        }
                        className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
                      />
                    </label>
                  );
                })
              )}
            </div>

            {/* Per-layer Laser Presets */}
            {isLaserPost && workingIgm.layers.some((l) => l.visible) && (
              <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-2">
                <div className="text-[11px] font-semibold text-[var(--text-secondary)]">
                  Per-Layer Laser Presets
                </div>
                {workingIgm.layers
                  .filter((l) => l.visible)
                  .map((layer) => (
                    <div key={layer.id} className="flex items-center justify-between gap-2">
                      <span className="truncate text-[11px] text-[var(--text-primary)]">
                        {layer.name || layer.id}
                      </span>
                      <select
                        value={layerPresetIds[layer.id] ?? ''}
                        onChange={(e) =>
                          setLayerPresetIds((prev) => ({ ...prev, [layer.id]: e.target.value }))
                        }
                        className="w-40 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 text-[11px]"
                      >
                        <option value="">Default preset</option>
                        {laserMaterials.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.name} ({m.feedRate} mm/m)
                          </option>
                        ))}
                      </select>
                    </div>
                  ))}
              </div>
            )}

            {workingIgm.executable && (
              <label className="flex cursor-pointer items-center gap-1.5 text-[11px]">
                <input
                  type="checkbox"
                  checked={preserveExecutableZ}
                  onChange={(e) => setPreserveExecutableZ(e.target.checked)}
                  className="accent-amber-500"
                />
                <span>Preserve 3D Z depths from imported program</span>
              </label>
            )}

            {isLaserPost && (
              <div className="flex flex-wrap gap-3 pt-1">
                <label className="flex cursor-pointer items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={translateToOrigin}
                    onChange={(e) => setTranslateToOrigin(e.target.checked)}
                    className="accent-amber-500"
                  />
                  <span>Origin (0,0)</span>
                </label>
                <label className="flex cursor-pointer items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={joinAdjacent}
                    onChange={(e) => setJoinAdjacent(e.target.checked)}
                    className="accent-amber-500"
                  />
                  <span>Join Segments</span>
                </label>
                <label className="flex cursor-pointer items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={shortestPath}
                    onChange={(e) => setShortestPath(e.target.checked)}
                    className="accent-amber-500"
                  />
                  <span>Shortest Path</span>
                </label>
              </div>
            )}

            {/* Export Actions */}
            <div className="flex flex-col gap-2 pt-1">
              <button
                type="button"
                disabled={!generatedCode}
                onClick={handleExportFile}
                className="btn-workshop w-full !min-h-8 !border-cyan-500/50 !bg-cyan-500/15 !text-cyan-200 hover:!bg-cyan-500/25 disabled:opacity-40"
              >
                <Download className="h-4 w-4" />
                Export to File ({outputExtension})
              </button>
              <button
                type="button"
                disabled={!generatedCode}
                onClick={handleSendToController}
                className="btn-workshop w-full !min-h-9 !bg-emerald-600 !text-white !border-transparent hover:!bg-emerald-500 disabled:opacity-40"
              >
                <Send className="h-4 w-4" />
                Send to CNC Control ({outputExtension})
              </button>
            </div>
          </section>
        )}
      </div>

      {/* Right Main Viewport: 2D CAD Editor <-> 3D CAM Toolpath Preview */}
      <div className="flex min-h-[460px] flex-col gap-2 lg:col-span-8 xl:col-span-9">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] px-3 py-1.5 text-xs">
          <div className="flex items-center gap-2">
            <div className="flex overflow-hidden rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] p-0.5">
              <button
                type="button"
                onClick={() => setViewportMode('2d')}
                className={`flex items-center gap-1 rounded px-2.5 py-1 text-[11px] font-bold transition ${
                  viewportMode === '2d'
                    ? 'bg-[var(--accent-primary)] text-slate-950'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                <PenTool className="h-3.5 w-3.5" />
                2D CAD
              </button>
              <button
                type="button"
                onClick={() => setViewportMode('3d')}
                className={`flex items-center gap-1 rounded px-2.5 py-1 text-[11px] font-bold transition ${
                  viewportMode === '3d'
                    ? 'bg-[var(--accent-cyan)] text-slate-950'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Box className="h-3.5 w-3.5" />
                3D Toolpath Preview
              </button>
            </div>

            {!workingIgm.bounds.empty && (
              <span className="hidden font-mono-tabular text-[11px] text-[var(--text-muted)] sm:inline">
                Model: {(workingIgm.bounds.max.x - workingIgm.bounds.min.x).toFixed(1)} ×{' '}
                {(workingIgm.bounds.max.y - workingIgm.bounds.min.y).toFixed(1)} mm
              </span>
            )}
          </div>

          {preflight && (
            <div className="flex items-center gap-3 font-mono-tabular text-[11px] text-[var(--text-secondary)]">
              <span>Cut: {preflight.cutDistanceMm.toFixed(1)} mm</span>
              <span>Rapid: {preflight.rapidDistanceMm.toFixed(1)} mm</span>
              <span>Est: ~{Math.round(preflight.estimatedTimeSec)}s</span>
              <span className="text-[var(--accent-cyan)]">
                {generatedCode ? generatedCode.split('\n').length : 0} lines
              </span>
            </div>
          )}
        </div>

        <div className="relative min-h-0 flex-1 overflow-hidden rounded-lg border border-[var(--border-default)]">
          {viewportMode === '2d' ? (
            <CadCanvas2D
              isActive={isActive}
              doc={workingIgm}
              activeLayerId={activeLayerId}
              selectedIds={selectedIds}
              layerOpKinds={layerOpKinds}
              theme={theme}
              machineBounds={machineBounds}
              canUndo={canUndo(history)}
              canRedo={canRedo(history)}
              onUndo={handleUndo}
              onRedo={handleRedo}
              onSelectIds={setSelectedIds}
              onAddSegments={handleAddSegments}
              onMoveSelection={(dx, dy) =>
                commitDoc(moveSegments(workingIgm, selectedIds, dx, dy))
              }
              onDeleteSelection={() => {
                commitDoc(deleteSegments(workingIgm, selectedIds));
                setSelectedIds(new Set());
              }}
            />
          ) : (
            <Viewer3DPanel
              mode="cam"
              igm={previewIgm}
              machineBounds={machineBounds}
              coordinateSystem={coordinateSystem}
              toolPosition={{ x: 0, y: 0, z: 0 }}
              highlight={null}
              theme={theme}
              rotary4thAxis={false}
            />
          )}
        </div>
      </div>
    </div>
  );
};

export default ImportCamView;

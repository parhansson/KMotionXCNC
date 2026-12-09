import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  compileCamOperations,
  buildParametricPocketContour,
  DEFAULT_MILL_PRESETS,
  defaultPostProcessorRegistry,
  formatParametricShapeLabel,
  millCuttingPresetListSchema,
  optimizeIgm,
  resolveOperationSegments,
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
  type CamOperation,
  type CamOperationTarget,
  type IgmDocument,
  type IgmParametricShape,
  type IgmSegment,
} from '@kmxcnc/igm';
import {
  addSegmentsToLayer,
  addShapeToLayer,
  canRedo,
  canUndo,
  chamferCorner,
  createHistory,
  createLayer,
  deleteLayer,
  deleteSegments,
  deleteShapeObject,
  detachShapeObject,
  duplicateSegments,
  extendSegmentToBoundary,
  filletCorner,
  groupSegments,
  joinAdjacentSegments,
  mergeDocumentInto,
  mirrorSegments,
  moveSegments,
  moveSegmentsToLayer,
  pushHistory,
  redoHistory,
  rotateSegments,
  scaleSelectionToSize,
  setArcCenter,
  setArcRadius,
  setBezierPoint,
  setLineAngle,
  setLineEndpoints,
  setLineLength,
  setSplineControlPoint,
  toggleArcDirection,
  toggleLayerVisibility,
  toggleSplineClosed,
  trimSegmentAtPoint,
  undoHistory,
  ungroupSegments,
  updateCornerFeature,
  updateShapeObject,
  type HistoryState,
} from '@kmxcnc/cad-editor';
import type { PluginPostProcessor, PluginRegistry } from '@kmxcnc/plugin-sdk';
import type { LaserLayerOverride, LaserMaterialPreset } from '@kmxcnc/plugin-laser';
import {
  LaserPostAssistant,
  loadLaserMaterials,
} from '../components/cam/LaserPostAssistant';
import { CamOperationsPanel } from '../components/cam/CamOperationsPanel';
import {
  CadCanvas2D,
  type GhostPreviewState,
  type ParametricToolSelection,
} from '../components/cad/CadCanvas2D';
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
  /** Whether the CAD or CAM workspace is currently visible. */
  isActive?: boolean;
  /** Active top-level workspace: 'cad' (2D design & geometry) or 'cam' (operations, 3D sim & post). */
  workspaceMode?: 'cad' | 'cam';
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

type SidebarTab = 'design' | 'cam';
type ViewportMode = '2d' | '3d';

export const ImportCamView: React.FC<ImportCamViewProps> = ({
  isActive = true,
  workspaceMode = 'cad',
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
  const pluginGenerators = useMemo(() => pluginRegistry.getGenerators(), [pluginRegistry]);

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
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>(workspaceMode === 'cam' ? 'cam' : 'design');
  const [viewportMode, setViewportMode] = useState<ViewportMode>('3d');

  // Sync sidebar & parametric tool when switching between top-level CAD and CAM views
  useEffect(() => {
    setSidebarTab(workspaceMode === 'cam' ? 'cam' : 'design');
    if (workspaceMode === 'cam') {
      setActiveParametricTool(null);
      setGhostPreview(null);
    }
  }, [workspaceMode]);
  const [activeParametricTool, setActiveParametricTool] =
    useState<ParametricToolSelection | null>(null);
  const [pickedPlacement, setPickedPlacement] = useState<{
    x: number;
    y: number;
    seq: number;
  } | null>(null);
  const [ghostPreview, setGhostPreview] = useState<GhostPreviewState | null>(null);

  const handleSelectParametricTool = useCallback(
    (selection: ParametricToolSelection | null) => {
      setActiveParametricTool(selection);
      if (selection) {
        setSidebarTab('design');
        setViewportMode('2d');
      } else {
        setGhostPreview(null);
      }
    },
    [],
  );

  const handlePickPlacementPoint = useCallback((pt: { x: number; y: number }) => {
    setPickedPlacement((prev) => ({ x: pt.x, y: pt.y, seq: (prev?.seq ?? 0) + 1 }));
  }, []);

  const handlePocketPreviewChange = useCallback(
    (doc: IgmDocument | null, center: { x: number; y: number }) => {
      setGhostPreview(doc ? { doc, offset: { x: 0, y: 0 }, marker: center } : null);
    },
    [],
  );

  const handleGeneratorPreviewChange = useCallback(
    (doc: IgmDocument | null, offset: { x: number; y: number }) => {
      setGhostPreview(doc ? { doc, offset, marker: offset } : null);
    },
    [],
  );
  const [importMode, setImportMode] = useState<'replace' | 'append'>('replace');
  const [dragging, setDragging] = useState(false);
  const [importModalOpen, setImportModalOpen] = useState(false);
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

  // Per-layer laser preset overrides, mill cutting presets, CAM job defaults & ordered CAM operations
  const [laserMaterials, setLaserMaterials] = useState<LaserMaterialPreset[]>(loadLaserMaterials);
  const [millPresets, setMillPresets] = useState<MillCuttingPreset[]>(loadMillPresets);
  const [layerPresetIds, setLayerPresetIds] = useState<Record<string, string>>({});
  const [operations, setOperations] = useState<CamOperation[]>(() => [
    {
      id: 'op-center-pocket',
      name: 'Center Pocket',
      enabled: true,
      kind: 'pocket',
      target: { type: 'layer', layerId: 'center-pocket' },
      pocket: {
        toolDiameter: 6,
        strategy: 'offset',
        depth: 4,
        stepDown: 2,
        stepOverPct: 50,
        finishAllowance: 0,
        entry: 'plunge',
        clockwise: false,
        feed: DEFAULT_JOB_DEFAULTS.feedRate,
        plungeFeed: DEFAULT_JOB_DEFAULTS.plungeFeedRate,
      },
    },
    {
      id: 'op-mounting-holes',
      name: 'Mounting Holes',
      enabled: true,
      kind: 'contour',
      target: { type: 'layer', layerId: 'mounting-holes' },
      contour: { cutSide: 'inside', compMode: 'cam', toolDiameter: 3 },
    },
    {
      id: 'op-outer-frame',
      name: 'Outer Frame',
      enabled: true,
      kind: 'contour',
      target: { type: 'layer', layerId: 'outer-frame' },
      contour: { cutSide: 'outside', compMode: 'cam', toolDiameter: 6 },
    },
  ]);
  const [selectedOpId, setSelectedOpId] = useState<string | null>(null);
  const [jobDefaults, setJobDefaults] = useState(DEFAULT_JOB_DEFAULTS);
  const [translateToOrigin, setTranslateToOrigin] = useState(false);
  const [joinAdjacent, setJoinAdjacent] = useState(true);
  const [shortestPath, setShortestPath] = useState(true);
  const [camMirrorX, setCamMirrorX] = useState(false);
  const [camMirrorY, setCamMirrorY] = useState(false);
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
          if (Array.isArray(project.cam.operations)) {
            setOperations(project.cam.operations);
            setSelectedOpId(null);
          }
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
            if (project.cam.optimize.mirrorX !== undefined) {
              setCamMirrorX(project.cam.optimize.mirrorX);
            }
            if (project.cam.optimize.mirrorY !== undefined) {
              setCamMirrorY(project.cam.optimize.mirrorY);
            }
          }
        }
        if (ui?.sidebarTab) {
          setSidebarTab(ui.sidebarTab === 'cam' ? 'cam' : 'design');
        }
        if (ui?.viewportMode) setViewportMode(ui.viewportMode);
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
        operations,
        optimize: {
          scale: 1,
          translateToOrigin,
          joinAdjacent,
          shortestPath,
          mirrorX: camMirrorX,
          mirrorY: camMirrorY,
        },
      },
      ui: {
        sidebarTab,
        viewportMode,
        activeLayerId,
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
    operations,
    translateToOrigin,
    joinAdjacent,
    shortestPath,
    camMirrorX,
    camMirrorY,
    sidebarTab,
    viewportMode,
    activeLayerId,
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
    setOperations([]);
    setSelectedOpId(null);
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
        operations,
        optimize: {
          scale: 1,
          translateToOrigin,
          joinAdjacent,
          shortestPath,
          mirrorX: camMirrorX,
          mirrorY: camMirrorY,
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
      // Create default contour operations in layer order for freshly imported models
      setOperations(
        normalized.layers
          .filter((l) => l.segments.length > 0)
          .map((l, idx) => ({
            id: `op-${l.id}-${idx + 1}`,
            name: l.name || l.id,
            enabled: true,
            kind: 'contour' as const,
            target: { type: 'layer' as const, layerId: l.id },
          })),
      );
      setSelectedOpId(null);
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
        standardFontDataUrl: new URL('standard_fonts/', document.baseURI).href,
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
          setOperations(Array.isArray(proj.cam.operations) ? proj.cam.operations : []);
          setSelectedOpId(null);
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
    () => operations.some((op) => op.enabled && op.kind === 'pocket'),
    [operations],
  );

  const highlightedOpSegmentIds = useMemo(() => {
    if (!selectedOpId) return undefined;
    const op = operations.find((o) => o.id === selectedOpId);
    if (!op) return undefined;
    const segs = resolveOperationSegments(workingIgm, op.target);
    const ids = segs.map((s) => s.id!).filter(Boolean);
    return ids.length > 0 ? new Set(ids) : undefined;
  }, [workingIgm, operations, selectedOpId]);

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

  const buildTargetFromSelectionOrLayer = (): { target: CamOperationTarget; label: string } => {
    if (selectedIds.size > 0) {
      // Check if all selected segments belong to one or more IgmShapeObjects
      const shapeIds = new Set<string>();
      let allBelongToShapes = true;
      for (const layer of workingIgm.layers) {
        for (const seg of layer.segments) {
          if (!seg.id || !selectedIds.has(seg.id)) continue;
          if (seg.shapeId) shapeIds.add(seg.shapeId);
          else allBelongToShapes = false;
        }
      }
      if (allBelongToShapes && shapeIds.size > 0) {
        const ids = Array.from(shapeIds);
        const allShapes = workingIgm.layers.flatMap((l) => l.shapes ?? []);
        const label =
          ids.length === 1
            ? (allShapes.find((s) => s.id === ids[0])?.name ?? 'Shape')
            : `${ids.length} Shapes`;
        return { target: { type: 'shapes', shapeIds: ids }, label };
      }
      return {
        target: { type: 'segments', segmentIds: Array.from(selectedIds) },
        label: `Selection (${selectedIds.size})`,
      };
    }
    const targetLayer =
      workingIgm.layers.find((l) => l.id === activeLayerId) ?? workingIgm.layers[0];
    return {
      target: { type: 'layer', layerId: targetLayer?.id ?? activeLayerId },
      label: targetLayer?.name || targetLayer?.id || 'Layer',
    };
  };

  const handleAddOperation = (kind: 'pocket' | 'contour') => {
    const { target, label } = buildTargetFromSelectionOrLayer();
    const id = `op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const newOp: CamOperation =
      kind === 'pocket'
        ? {
            id,
            name: `${label} Pocket`,
            enabled: true,
            kind: 'pocket',
            target,
            pocket: makeDefaultPocketConfig(),
          }
        : {
            id,
            name: `${label} Contour`,
            enabled: true,
            kind: 'contour',
            target,
            contour: { cutSide: 'on', compMode: 'cam' },
          };
    setOperations((prev) => [...prev, newOp]);
    setSelectedOpId(id);
    flashNotice(`Added ${kind === 'pocket' ? 'Pocket' : 'Contour'} operation for ${label}`);
  };

  const handleUpdateOperation = (opId: string, updater: (op: CamOperation) => CamOperation) => {
    setOperations((prev) => prev.map((op) => (op.id === opId ? updater(op) : op)));
  };

  const handleMoveOperation = (opId: string, direction: 'up' | 'down') => {
    setOperations((prev) => {
      const idx = prev.findIndex((o) => o.id === opId);
      if (idx < 0) return prev;
      const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
      if (targetIdx < 0 || targetIdx >= prev.length) return prev;
      const next = [...prev];
      const [item] = next.splice(idx, 1);
      next.splice(targetIdx, 0, item!);
      return next;
    });
  };

  const handleDuplicateOperation = (opId: string) => {
    const orig = operations.find((o) => o.id === opId);
    if (!orig) return;
    const id = `op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const clone: CamOperation = {
      ...orig,
      id,
      name: `${orig.name} Copy`,
      ...(orig.pocket ? { pocket: { ...orig.pocket } } : {}),
      ...(orig.contour ? { contour: { ...orig.contour } } : {}),
    };
    setOperations((prev) => {
      const idx = prev.findIndex((o) => o.id === opId);
      const next = [...prev];
      next.splice(idx + 1, 0, clone);
      return next;
    });
    setSelectedOpId(id);
  };

  const handleDeleteOperation = (opId: string) => {
    setOperations((prev) => prev.filter((o) => o.id !== opId));
    setSelectedOpId((cur) => (cur === opId ? null : cur));
  };

  const handleAssignSelectionAsTarget = (opId: string) => {
    if (selectedIds.size === 0) return;
    const { target, label } = buildTargetFromSelectionOrLayer();
    handleUpdateOperation(opId, (cur) => ({ ...cur, target }));
    flashNotice(`Updated operation target to ${label}`);
  };

  const handleApplyPresetToOp = (opId: string, presetId: string) => {
    const preset = millPresets.find((m) => m.id === presetId);
    if (!preset) return;
    handleUpdateOperation(opId, (current) => {
      if (current.kind === 'pocket') {
        const basePocket = current.pocket ?? makeDefaultPocketConfig();
        return {
          ...current,
          presetId: preset.id,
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
        };
      }
      const baseContour = current.contour ?? {};
      return {
        ...current,
        presetId: preset.id,
        contour: {
          ...baseContour,
          toolDiameter: preset.toolDiameter,
          ...(preset.toolNumber !== undefined ? { toolNumber: preset.toolNumber } : {}),
          feed: preset.feedRate,
          clockwise: preset.clockwise ?? false,
        },
      };
    });
    if (!isLaserPost && preset.spindleSpeed > 0) {
      setJobDefaults((prev) => ({ ...prev, spindleSpeed: preset.spindleSpeed }));
    }
    flashNotice(`Applied "${preset.name}" (F${preset.feedRate}, S${preset.spindleSpeed})`);
  };

  const handleSavePresetFromOp = (opId: string) => {
    const op = operations.find((o) => o.id === opId);
    if (!op) return;
    const defaultLabel = `${op.name} Ø${op.kind === 'pocket' ? (op.pocket?.toolDiameter ?? defaultToolDia) : (op.contour?.toolDiameter ?? defaultToolDia)}mm`;
    const rawName = window.prompt('Save Mill Cutting Preset as:', defaultLabel);
    const name = rawName?.trim();
    if (!name) return;
    const p = op.pocket;
    const c = op.contour;
    const toolDiameter =
      op.kind === 'pocket' ? (p?.toolDiameter ?? defaultToolDia) : (c?.toolDiameter ?? defaultToolDia);
    const toolNumber = op.kind === 'pocket' ? p?.toolNumber : c?.toolNumber;
    const feedRate =
      op.kind === 'pocket' ? (p?.feed ?? jobDefaults.feedRate) : (c?.feed ?? jobDefaults.feedRate);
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
      clockwise: op.kind === 'pocket' ? Boolean(p?.clockwise) : Boolean(c?.clockwise),
      finishAllowance: Math.max(0, p?.finishAllowance ?? 0),
    };
    const updated = [...millPresets, nextPreset];
    setMillPresets(updated);
    saveMillPresets(updated);
    handleUpdateOperation(opId, (cur) => ({ ...cur, presetId: id }));
    flashNotice(`Saved cutting preset "${name}"`);
  };

  const handleDeleteMillPreset = (presetId: string) => {
    const updated = millPresets.filter((item) => item.id !== presetId);
    if (updated.length === 0) return;
    setMillPresets(updated);
    saveMillPresets(updated);
    setOperations((prev) =>
      prev.map((op) => (op.presetId === presetId ? { ...op, presetId: undefined } : op)),
    );
    flashNotice('Removed cutting preset');
  };

  const { optimizedIgm, warningsByOpId } = useMemo<{
    optimizedIgm: IgmDocument;
    warningsByOpId: Record<string, string[]>;
  }>(() => {
    const useNativeHeidenhainMirror =
      selectedPost?.dialect === 'heidenhain' &&
      activePostParams.nativeMirroring !== false &&
      (camMirrorX || camMirrorY);
    const applyCamMirrorX = camMirrorX && !useNativeHeidenhainMirror;
    const applyCamMirrorY = camMirrorY && !useNativeHeidenhainMirror;

    if (operations.length === 0) {
      return {
        optimizedIgm: optimizeIgm(workingIgm, {
          filterVisibleLayers: true,
          scale: 1,
          mirrorX: applyCamMirrorX,
          mirrorY: applyCamMirrorY,
          translateToOrigin,
          removeSingularities: true,
          joinAdjacent,
          shortestPath,
        }),
        warningsByOpId: {},
      };
    }

    // Apply mirroring & origin translation first, then compile ordered CAM operations
    const positioned = optimizeIgm(workingIgm, {
      filterVisibleLayers: true,
      scale: 1,
      mirrorX: applyCamMirrorX,
      mirrorY: applyCamMirrorY,
      translateToOrigin,
      removeSingularities: true,
      joinAdjacent: false,
      shortestPath: false,
    });
    const res = compileCamOperations(positioned, operations, jobDefaults);
    return {
      optimizedIgm: res.document,
      warningsByOpId: res.warningsByOpId,
    };
  }, [
    workingIgm,
    operations,
    jobDefaults,
    translateToOrigin,
    joinAdjacent,
    shortestPath,
    camMirrorX,
    camMirrorY,
    selectedPost?.dialect,
    activePostParams.nativeMirroring,
  ]);

  const generatedCode = useMemo(() => {
    if (!selectedPost) return '';
    const hasAnySeg = optimizedIgm.layers.some((l) => l.segments.length > 0);
    if (!hasAnySeg) return '';

    const params: Record<string, unknown> = {
      ...activePostParams,
      ...(selectedPost.dialect === 'heidenhain' && (camMirrorX || camMirrorY)
        ? { mirrorX: camMirrorX, mirrorY: camMirrorY }
        : {}),
    };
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
            <button
              type="button"
              onClick={() => setImportModalOpen(true)}
              title="Import SVG, DXF, PDF/AI, G-Code, or .h file"
              className="btn-workshop !min-h-7 !px-2 !text-[11px] !border-amber-500/40 !text-amber-300"
            >
              <FileUp className="h-3.5 w-3.5" />
              <span className="hidden xl:inline">Import</span>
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

        {/* TAB 1: DESIGN (Contextual Tool Options + Import + Layers + Geometry Inspector) */}
        {sidebarTab === 'design' && (
          <>
            {/* Contextual Tool Panel for Pocket or Plugin Generator selected in 2D Toolbar */}
            {activeParametricTool?.kind === 'pocket' && (
              <CadPocketPanel
                kind={activeParametricTool.pocketKind}
                onKindChange={(pocketKind) =>
                  setActiveParametricTool({ kind: 'pocket', pocketKind })
                }
                pickedCenter={pickedPlacement}
                onPreviewChange={handlePocketPreviewChange}
                onClose={() => handleSelectParametricTool(null)}
                onInsertPocket={(pocketDoc, label, pocketOp) => {
                  const srcLayer = pocketDoc.layers[0];
                  const srcShape = srcLayer?.shapes?.[0];
                  if (!srcLayer || !srcShape) return;
                  const targetLayerId = 'features';
                  const { doc: updatedDoc, shapeId, segmentIds } = addShapeToLayer(
                    workingIgm,
                    targetLayerId,
                    srcShape,
                    srcLayer.segments,
                    'Features',
                  );
                  commitDoc(updatedDoc);
                  setActiveLayerId(targetLayerId);
                  setSelectedIds(new Set(segmentIds));
                  const opId = `op-${shapeId}-${Date.now().toString(36)}`;
                  setOperations((prev) => [
                    ...prev,
                    {
                      id: opId,
                      name: label,
                      enabled: true,
                      kind: 'pocket',
                      target: { type: 'shapes', shapeIds: [shapeId] },
                      pocket: pocketOp,
                    },
                  ]);
                  setSelectedOpId(opId);
                  handleSelectParametricTool(null);
                  flashNotice(`Created editable ${label} + Pocket operation`);
                }}
              />
            )}

            {activeParametricTool?.kind === 'generator' && (
              <CadGeneratorsPanel
                generators={pluginGenerators}
                selectedGeneratorId={activeParametricTool.generatorId}
                onSelectGeneratorId={(generatorId) =>
                  setActiveParametricTool({ kind: 'generator', generatorId })
                }
                pickedOffset={pickedPlacement}
                onPreviewChange={handleGeneratorPreviewChange}
                onClose={() => handleSelectParametricTool(null)}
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

            {/* Geometry Inspector (Lengths, Radii, Coordinates, Editable Shapes, Transforms) */}
            {!activeParametricTool && (
              <CadInspectorPanel
                doc={workingIgm}
                selectedIds={selectedIds}
                onSetLineLength={(id, len, anchor) => commitDoc(setLineLength(workingIgm, id, len, anchor))}
                onSetLineAngle={(id, deg, anchor) => commitDoc(setLineAngle(workingIgm, id, deg, anchor))}
                onSetLineEndpoints={(id, s, e) => commitDoc(setLineEndpoints(workingIgm, id, s, e))}
                onSetArcRadius={(id, r) => commitDoc(setArcRadius(workingIgm, id, r))}
                onSetArcCenter={(id, cx, cy) => commitDoc(setArcCenter(workingIgm, id, cx, cy))}
                onToggleArcDirection={(id) => commitDoc(toggleArcDirection(workingIgm, id))}
                onSetBezierPoint={(id, handle, pt) =>
                  commitDoc(setBezierPoint(workingIgm, id, handle, pt))
                }
                onSetSplineControlPoint={(id, idx, pt) =>
                  commitDoc(setSplineControlPoint(workingIgm, id, idx, pt))
                }
                onToggleSplineClosed={(id) => commitDoc(toggleSplineClosed(workingIgm, id))}
                onUpdateCornerFeature={(id, val) =>
                  commitDoc(updateCornerFeature(workingIgm, id, val))
                }
                onMoveSelection={(dx, dy) => commitDoc(moveSegments(workingIgm, selectedIds, dx, dy))}
                onRotateSelection={(deg) => commitDoc(rotateSegments(workingIgm, selectedIds, deg))}
                onMirrorSelection={(axis, keepOriginal) => {
                  const res = mirrorSegments(workingIgm, selectedIds, { axis, keepOriginal });
                  commitDoc(res.doc);
                  if (res.mirroredIds.length > 0) {
                    setSelectedIds(new Set(res.mirroredIds));
                  }
                }}
                onGroupSelection={() => {
                  const res = groupSegments(workingIgm, selectedIds);
                  if (res.shapeId) {
                    commitDoc(res.doc);
                    flashNotice(`Grouped ${selectedIds.size} segments`);
                  }
                }}
                onUngroupSelection={() => {
                  commitDoc(ungroupSegments(workingIgm, selectedIds));
                  flashNotice('Ungrouped selection');
                }}
                onJoinCollinear={() => {
                  const res = joinAdjacentSegments(workingIgm, selectedIds);
                  if (res.mergedCount > 0) {
                    commitDoc(res.doc);
                    setSelectedIds(new Set(res.resultIds));
                    flashNotice(`Joined ${res.mergedCount} collinear line segment(s)`);
                  } else {
                    flashNotice('No collinear adjacent lines found in selection');
                  }
                }}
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
                onUpdateShapeObject={(shapeId: string, nextShape: IgmParametricShape) => {
                  const ownerLayer = workingIgm.layers.find((l) =>
                    l.shapes?.some((s) => s.id === shapeId),
                  );
                  if (!ownerLayer) return;
                  const nextLabel = formatParametricShapeLabel(nextShape);
                  const segs = buildParametricPocketContour(nextShape, ownerLayer.id);
                  const { doc: updated, segmentIds } = updateShapeObject(
                    workingIgm,
                    shapeId,
                    nextShape,
                    segs,
                    nextLabel,
                  );
                  commitDoc(updated);
                  setSelectedIds(new Set(segmentIds));
                }}
                onDetachShapeObject={(shapeId: string) => {
                  commitDoc(detachShapeObject(workingIgm, shapeId));
                  flashNotice('Detached shape to free 2D geometry');
                }}
                onSelectShapeSegments={(shapeId: string) => {
                  const segs = workingIgm.layers.flatMap((l) =>
                    l.segments.filter((s) => s.shapeId === shapeId && s.id).map((s) => s.id!),
                  );
                  setSelectedIds(new Set(segs));
                }}
                onDeleteSelection={() => {
                  commitDoc(deleteSegments(workingIgm, selectedIds));
                  setSelectedIds(new Set());
                }}
              />
            )}

            {/* GEOMETRY (CAD Layers & Named Editable Shapes) */}
            <section className="space-y-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-3">
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-[var(--text-secondary)]">
                  <Layers className="h-3.5 w-3.5 text-[var(--accent-cyan)]" />
                  Geometry ({workingIgm.layers.length})
                </span>
                <button
                  type="button"
                  onClick={handleAddLayer}
                  title="Add new CAD layer"
                  className="btn-workshop !min-h-6 !px-1.5 !text-[11px]"
                >
                  <Plus className="h-3 w-3" />
                  Layer
                </button>
              </div>
              <div className="space-y-1">
                {workingIgm.layers.map((layer) => {
                  const isActive = layer.id === activeLayerId;
                  const shapes = layer.shapes ?? [];
                  return (
                    <div key={layer.id} className="space-y-0.5">
                      <div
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
                          title="Set active CAD drawing layer"
                          className={`min-w-0 flex-1 truncate text-left ${
                            layer.visible
                              ? 'text-[var(--text-primary)]'
                              : 'text-[var(--text-muted)] line-through'
                          } ${isActive ? 'font-bold' : ''}`}
                        >
                          {layer.name || layer.id}
                        </button>
                        <span className="shrink-0 font-mono-tabular text-[10px] text-[var(--text-muted)]">
                          {layer.segments.length}
                        </span>
                        {workingIgm.layers.length > 1 && (
                          <button
                            type="button"
                            onClick={() => commitDoc(deleteLayer(workingIgm, layer.id))}
                            title="Delete CAD layer"
                            className="shrink-0 text-[var(--text-muted)] hover:text-red-400"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        )}
                      </div>

                      {shapes.length > 0 && (
                        <div className="ml-4 space-y-0.5 border-l border-[var(--border-subtle)] pl-2">
                          {shapes.map((sh) => {
                            const shapeSegIds = layer.segments
                              .filter((s) => s.shapeId === sh.id && s.id)
                              .map((s) => s.id!);
                            const isShapeSelected =
                              shapeSegIds.length > 0 &&
                              shapeSegIds.every((id) => selectedIds.has(id));
                            return (
                              <div
                                key={sh.id}
                                className={`flex items-center justify-between gap-1 rounded px-1.5 py-0.5 text-[11px] ${
                                  isShapeSelected
                                    ? 'bg-cyan-500/15 text-cyan-200 ring-1 ring-cyan-500/40'
                                    : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                                }`}
                              >
                                <button
                                  type="button"
                                  onClick={() => {
                                    setActiveLayerId(layer.id);
                                    setSelectedIds(new Set(shapeSegIds));
                                  }}
                                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                                >
                                  <Box className="h-3 w-3 shrink-0 text-cyan-400" />
                                  <span className="truncate">{sh.name}</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    commitDoc(deleteShapeObject(workingIgm, sh.id));
                                    setSelectedIds(new Set());
                                  }}
                                  title="Delete shape"
                                  className="shrink-0 text-[var(--text-muted)] hover:text-red-400"
                                >
                                  <Trash2 className="h-3 w-3" />
                                </button>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>

          </>
        )}

        {/* WORKSPACE 2: CAM (Job Defaults + Ordered CAM Operations + Postprocessor & Export) */}
        {workspaceMode === 'cam' && (
          <>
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
                  <label className="flex cursor-pointer items-center gap-1" title="CAM Mirror X (flips X on output)">
                    <input
                      type="checkbox"
                      checked={camMirrorX}
                      onChange={(e) => setCamMirrorX(e.target.checked)}
                      className="accent-amber-500"
                    />
                    <span>CAM Mirror X</span>
                  </label>
                  <label className="flex cursor-pointer items-center gap-1" title="CAM Mirror Y (flips Y on output)">
                    <input
                      type="checkbox"
                      checked={camMirrorY}
                      onChange={(e) => setCamMirrorY(e.target.checked)}
                      className="accent-amber-500"
                    />
                    <span>CAM Mirror Y</span>
                  </label>
                </div>
              </section>
            )}

            {/* Ordered CAM Operations (Execution Order + Tool/Preset/Cutting Data) */}
            {!isLaserPost && (
              <CamOperationsPanel
                doc={workingIgm}
                operations={operations}
                selectedOpId={selectedOpId}
                selectedSegmentIds={selectedIds}
                warningsByOpId={warningsByOpId}
                toolTable={toolTable}
                millPresets={millPresets}
                jobDefaults={jobDefaults}
                onSelectOp={setSelectedOpId}
                onAddOperation={handleAddOperation}
                onUpdateOperation={handleUpdateOperation}
                onMoveOperation={handleMoveOperation}
                onDuplicateOperation={handleDuplicateOperation}
                onDeleteOperation={handleDeleteOperation}
                onApplyPresetToOp={handleApplyPresetToOp}
                onSavePresetFromOp={handleSavePresetFromOp}
                onDeletePreset={handleDeleteMillPreset}
                onAssignSelectionAsTarget={handleAssignSelectionAsTarget}
              />
            )}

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
          </>
        )}
      </div>

      {/* Right Main Viewport: CAD -> 2D Editor, CAM -> 3D Toolpath Preview / 2D Target Picker */}
      <div className="flex min-h-[460px] flex-col gap-2 lg:col-span-8 xl:col-span-9">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] px-3 py-1.5 text-xs">
          <div className="flex items-center gap-2">
            {workspaceMode === 'cam' ? (
              <div className="flex overflow-hidden rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] p-0.5">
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
                  3D Toolpath &amp; Sim
                </button>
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
                  2D Target Picker
                </button>
              </div>
            ) : (
              <span className="flex items-center gap-1.5 font-bold uppercase tracking-wider text-[var(--text-secondary)]">
                <PenTool className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                2D CAD Workspace
              </span>
            )}

            {!workingIgm.bounds.empty && (
              <span className="hidden font-mono-tabular text-[11px] text-[var(--text-muted)] sm:inline">
                Model: {(workingIgm.bounds.max.x - workingIgm.bounds.min.x).toFixed(1)} ×{' '}
                {(workingIgm.bounds.max.y - workingIgm.bounds.min.y).toFixed(1)} mm
              </span>
            )}
          </div>

          {workspaceMode === 'cam' && preflight && (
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
          {workspaceMode === 'cad' || viewportMode === '2d' ? (
            <CadCanvas2D
              isActive={isActive}
              mode={workspaceMode}
              doc={workingIgm}
              activeLayerId={activeLayerId}
              selectedIds={selectedIds}
              operations={operations}
              highlightedIds={highlightedOpSegmentIds}
              generators={pluginGenerators}
              activeParametricTool={activeParametricTool}
              onSelectParametricTool={handleSelectParametricTool}
              ghostPreview={ghostPreview}
              onPickPlacementPoint={handlePickPlacementPoint}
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
              onSetBezierPoint={(id, handle, pt) =>
                commitDoc(setBezierPoint(workingIgm, id, handle, pt))
              }
              onSetSplineControlPoint={(id, idx, pt) =>
                commitDoc(setSplineControlPoint(workingIgm, id, idx, pt))
              }
              onFilletCorner={(segIdA, segIdB, radius) => {
                const res = filletCorner(workingIgm, segIdA, segIdB, radius);
                if (res.cornerSegmentId) {
                  commitDoc(res.doc);
                  setSelectedIds(new Set([res.cornerSegmentId]));
                } else {
                  flashNotice('Could not fit fillet between those two segments');
                }
              }}
              onChamferCorner={(segIdA, segIdB, size) => {
                const res = chamferCorner(workingIgm, segIdA, segIdB, size);
                if (res.cornerSegmentId) {
                  commitDoc(res.doc);
                  setSelectedIds(new Set([res.cornerSegmentId]));
                } else {
                  flashNotice('Could not chamfer those two segments (must be meeting lines)');
                }
              }}
              onTrimSegment={(segmentId, clickPt) => {
                const res = trimSegmentAtPoint(workingIgm, segmentId, clickPt);
                if (res.trimmed) {
                  commitDoc(res.doc);
                } else {
                  flashNotice('No intersecting segment found to trim against');
                }
              }}
              onExtendSegment={(segmentId, clickPt) => {
                const res = extendSegmentToBoundary(workingIgm, segmentId, clickPt);
                if (res.extended) {
                  commitDoc(res.doc);
                } else {
                  flashNotice('No boundary segment ahead to extend to');
                }
              }}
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

      {/* Spacious Import Modal (SVG, DXF, PDF/AI, G-Code, Heidenhain .h, .igm.json) */}
      {importModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 p-4 backdrop-blur-xs"
          onClick={() => setImportModalOpen(false)}
        >
          <div
            className="flex max-h-[85vh] w-full max-w-xl flex-col gap-4 overflow-y-auto rounded-xl border border-[var(--border-default)] bg-[var(--bg-elevated)] p-5 text-xs shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-3">
              <div className="flex items-center gap-2">
                <FileUp className="h-4 w-4 text-[var(--accent-primary)]" />
                <h2 className="text-sm font-bold text-[var(--text-primary)]">
                  Import CAD / CNC File
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setImportModalOpen(false)}
                className="btn-workshop !min-h-7 !px-2.5 !text-[11px]"
              >
                Done
              </button>
            </div>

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
                if (f) {
                  void loadFile(f);
                  const lower = f.name.toLowerCase();
                  if (!lower.endsWith('.dxf') && !lower.endsWith('.pdf') && !lower.endsWith('.ai')) {
                    setImportModalOpen(false);
                  }
                }
              }}
              className={`flex flex-col items-center justify-center gap-3 rounded-xl border-2 border-dashed p-8 text-center transition ${
                dragging
                  ? 'border-[var(--accent-primary)] bg-[var(--accent-primary)]/10'
                  : 'border-[var(--border-default)] bg-[var(--bg-panel)]'
              }`}
            >
              <FileUp className="h-8 w-8 text-[var(--accent-primary)]" />
              <div className="space-y-1">
                <div className="text-sm font-bold text-[var(--text-primary)]">
                  Drop a file here or click Browse
                </div>
                <div className="text-[11px] text-[var(--text-muted)]">
                  Supports SVG, DXF, PDF/AI, G-Code (.nc/.ngc), Heidenhain (.h), and .igm.json
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-3 pt-1 text-xs">
                <label className="flex cursor-pointer items-center gap-1.5 text-[var(--text-secondary)]">
                  <input
                    type="radio"
                    name="import-mode"
                    checked={importMode === 'replace'}
                    onChange={() => setImportMode('replace')}
                    className="accent-amber-500"
                  />
                  Replace current model
                </label>
                <label className="flex cursor-pointer items-center gap-1.5 text-[var(--text-secondary)]">
                  <input
                    type="radio"
                    name="import-mode"
                    checked={importMode === 'append'}
                    onChange={() => setImportMode('append')}
                    className="accent-amber-500"
                  />
                  Add as Layer
                </label>
                <label className="btn-workshop !min-h-8 !bg-[var(--accent-primary)] !px-4 !text-xs !font-bold !text-slate-950 !border-transparent cursor-pointer">
                  Browse File…
                  <input
                    type="file"
                    accept=".igm.json,.igm,.json,.svg,.dxf,.pdf,.ai,.h,.nc,.ngc,.gcode,.gco,.tap,.cnc,.txt"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) {
                        void loadFile(f);
                        const lower = f.name.toLowerCase();
                        if (
                          !lower.endsWith('.dxf') &&
                          !lower.endsWith('.pdf') &&
                          !lower.endsWith('.ai')
                        ) {
                          setImportModalOpen(false);
                        }
                      }
                      e.target.value = '';
                    }}
                  />
                </label>
              </div>
              {pdfLoading && (
                <div className="flex items-center gap-1.5 text-xs text-[var(--accent-cyan)]">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Parsing PDF/AI…
                </div>
              )}
            </div>

            {lastDxfRaw && (
              <section className="space-y-2.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-3.5 text-xs">
                <div className="flex items-center justify-between font-bold uppercase tracking-wider text-[var(--text-secondary)]">
                  <span className="flex items-center gap-1.5">
                    <FileType className="h-4 w-4 text-[var(--accent-primary)]" />
                    DXF Import Options ({lastDxfRaw.name})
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
                    className="w-full rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2.5 py-1.5 text-xs"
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
                    className="w-full rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2.5 py-1.5 text-xs"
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
                    setImportModalOpen(false);
                  }}
                  className="btn-workshop w-full !min-h-8 !text-xs"
                >
                  Apply DXF Options &amp; Close
                </button>
              </section>
            )}

            {lastPdfRaw && (
              <section className="space-y-2.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-3.5 text-xs">
                <div className="flex items-center gap-1.5 font-bold uppercase tracking-wider text-[var(--text-secondary)]">
                  <FileType className="h-4 w-4 text-[var(--accent-primary)]" />
                  PDF / AI Options ({lastPdfRaw.name})
                </div>
                <div className="grid grid-cols-2 gap-3">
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
                      className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2.5 py-1.5 font-mono-tabular"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-[11px] text-[var(--text-secondary)]">Rotation</span>
                    <select
                      value={pdfRotation}
                      onChange={(e) => setPdfRotation(Number(e.target.value) as 0 | 90 | 180 | 270)}
                      className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2.5 py-1.5 text-xs"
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
                    <label className="btn-workshop !min-h-7 !px-2.5 !text-[11px] cursor-pointer shrink-0">
                      Load .ttf/.otf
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
                  onClick={() => {
                    void runPdfImport(lastPdfRaw.bytes, lastPdfRaw.name, { mode: 'replace' });
                    setImportModalOpen(false);
                  }}
                  className="btn-workshop w-full !min-h-8 !text-xs"
                >
                  Apply PDF Options &amp; Close
                </button>
              </section>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export default ImportCamView;

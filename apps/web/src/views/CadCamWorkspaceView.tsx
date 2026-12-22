import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { loadCadCamUiPrefs, saveCadCamUiPrefs } from '../lib/ui-preferences';
import {
  Box,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Download,
  FilePlus2,
  FileUp,
  FolderOpen,
  PenTool,
  Save,
  Send,
  SlidersHorizontal,
} from 'lucide-react';
import { parseSvgToIgm } from '@kmxcnc/cad-importers';
import {
  applyPresetToCamOperation,
  buildCamTargetFromSelection,
  buildParametricPocketContour,
  createCamOperation,
  createPresetFromCamOperation,
  DEFAULT_MILL_PRESETS,
  defaultPostProcessorRegistry,
  duplicateCamOperation,
  estimateOperationTimes,
  evaluateCamGeometry,
  evaluateCamPreview,
  extractCamFromIgm,
  extractCamOrderOverlay,
  extractDocumentTools,
  formatParametricShapeLabel,
  generateCamCode,
  millCuttingPresetListSchema,
  moveCamOperation,
  resolveOperationSegments,
  updateCamOperationTarget,
  type CuttingPreset,
  type MillCuttingPreset,
  type PostParamField,
  type PostProcessorParams,
} from '@kmxcnc/cam-engine';
import { generatedOperationLookup, parseGcodeToIgm } from '@kmxcnc/dialect-rs274';
import {
  analyzePreflight,
  computeBounds,
  createEmptyDocument,
  createExtrudedFixture,
  createSegmentId,
  ensureSegmentIds,
  parseIgmProject,
  serializeIgmProject,
  type CamOperation,
  type CamOperationTarget,
  type CamWorkOriginPreset,
  type IgmDocument,
  type IgmParametricShape,
  type IgmProgram,
  type IgmProjectFile,
  type IgmSegment,
  type IgmStock,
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
  offsetSegments,
  moveSegments,
  moveSegmentsToLayer,
  pushHistory,
  redoHistory,
  renameLayer,
  renameShapeGroup,
  rotateSegments,
  scaleSelectionToSize,
  setArcCenter,
  setArcRadius,
  setArcSweepAngle,
  setBezierPoint,
  setLayerElevation,
  setLayerRole,
  setLineAngle,
  setLineEndpoints,
  setLineLength,
  setPointMetadata,
  setPointPosition,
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
import { CamOperationsPanel } from '../components/cam/CamOperationsPanel';
import { ProgramToolsCard } from '../components/cam/ProgramToolsCard';
import { isUndercut, syncHeadAssignments } from '../lib/undercut-tools';
import { ToolLibraryModal } from '../components/modals/ToolLibraryModal';
import {
  loadCuttingPresets,
  saveCuttingPresets,
} from '../lib/global-tool-library-storage';
import {
  CadCanvas2D,
  type GhostPreviewState,
  type ParametricToolSelection,
} from '../components/cad/CadCanvas2D';
import { CadInspectorPanel } from '../components/cad/CadInspectorPanel';
import { CadGeneratorsPanel } from '../components/cad/CadGeneratorsPanel';
import { CadGeometryTree } from '../components/cad/CadGeometryTree';
import { NumberInput } from '../components/ui/NumberInput';
import { CadImportModal } from '../components/cad/CadImportModal';
import { resolveCoordinateSystem } from '@kmxcnc/cnc-core';
import { Viewer3DPanel } from '../components/cnc/Viewer3DPanel';
import {
  buildStepDrillCamFeature,
  buildStepPlanarCamFeature,
  buildStepSurface3dCamFeature,
  type StepFaceCamRequest,
} from '@kmxcnc/cam-engine';
import type { Surface3dMeshInput } from '@kmxcnc/cam-engine';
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
  processType?: 'mill' | 'laser' | 'lathe' | 'plasma';
  supportsNativeMirroring?: boolean;
  fileExtension: string;
  paramsSchema?: readonly PostParamField[];
  /** True when backed by a lazy/external plugin that has not been fetched yet. */
  isLazy?: boolean;
  defaultTools?: readonly import('@kmxcnc/igm').IgmTool[];
  defaultPresets?: readonly CuttingPreset[];
  mountAssistant?: PluginPostProcessor['mountAssistant'];
  generate: (doc: IgmDocument, params?: Record<string, unknown>) => string;
}

const PostProcessorAssistantHost: React.FC<{
  postId: string;
  mountAssistant: NonNullable<PluginPostProcessor['mountAssistant']>;
  params: Record<string, number | string | boolean>;
  onPatchParams: (patch: Record<string, number | string | boolean>) => void;
  tools: readonly import('@kmxcnc/igm').IgmTool[];
}> = ({ postId, mountAssistant, params, onPatchParams, tools }) => {
  const hostRef = React.useRef<HTMLDivElement | null>(null);
  const paramsRef = React.useRef(params);
  paramsRef.current = params;
  const patchRef = React.useRef(onPatchParams);
  patchRef.current = onPatchParams;
  const toolsRef = React.useRef(tools);
  toolsRef.current = tools;
  const toolsKey = tools
    .map((t) => `${t.number}:${t.type}:${t.name ?? ''}:${t.laserPpi ?? ''}:${t.laserPowerPct ?? ''}:${t.diameter}`)
    .join('|');

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const cleanup = mountAssistant(el, {
      getParams: () => paramsRef.current,
      patchParams: (patch) => patchRef.current(patch),
      getTools: () => toolsRef.current,
    });
    return () => {
      if (typeof cleanup === 'function') cleanup();
    };
  }, [postId, mountAssistant, toolsKey]);

  return <div ref={hostRef} />;
};

function collectPostProcessors(pluginRegistry: PluginRegistry): AvailablePostProcessor[] {
  const byId = new Map<string, AvailablePostProcessor>();

  for (const pp of defaultPostProcessorRegistry.list()) {
    byId.set(pp.id, {
      id: pp.id,
      name: pp.name,
      description: pp.description,
      dialect: pp.dialect ?? 'rs274',
      processType: pp.processType,
      supportsNativeMirroring: pp.supportsNativeMirroring,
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
      processType: live.processType,
      supportsNativeMirroring: live.supportsNativeMirroring,
      fileExtension: live.fileExtension ?? '.ngc',
      paramsSchema: live.paramsSchema,
      ...(live.defaultTools ? { defaultTools: live.defaultTools } : {}),
      ...(live.defaultPresets ? { defaultPresets: live.defaultPresets } : {}),
      ...(live.mountAssistant ? { mountAssistant: live.mountAssistant } : {}),
      generate: run,
    });
  }

  for (const pp of pluginRegistry.getPostProcessorManifests()) {
    if (byId.has(pp.id)) continue;
    byId.set(pp.id, {
      id: pp.id,
      name: pp.name,
      description: pp.description,
      dialect: pp.dialect ?? 'rs274',
      processType: pp.processType,
      supportsNativeMirroring: pp.supportsNativeMirroring,
      fileExtension: pp.fileExtension ?? '.ngc',
      isLazy: true,
      generate: () => `; Loading external postprocessor "${pp.name}"...`,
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

export interface CadCamWorkspaceViewProps {
  /** Whether the CAD or CAM workspace is currently visible. */
  isActive?: boolean;
  /** Active top-level workspace: 'cad' (2D design & geometry) or 'cam' (operations, 3D sim & post). */
  workspaceMode?: 'cad' | 'cam';
  theme: 'dark' | 'light';
  machineBounds: MachineBounds;
  onSendGcodeToController: (filename: string, gcode: string) => void;
  canSendMdi?: boolean;
  onSendMdi?: (command: string) => void;
  onOpenExternalPlugins?: () => void;
}

const LEGACY_MILL_PRESETS_STORAGE_KEY = 'kmxcnc:mill-presets';

function loadLegacyLocalStoragePresets(): CuttingPreset[] {
  try {
    const raw = window.localStorage.getItem(LEGACY_MILL_PRESETS_STORAGE_KEY);
    if (!raw) return [...DEFAULT_MILL_PRESETS];
    const parsed = millCuttingPresetListSchema.safeParse(JSON.parse(raw));
    if (parsed.success && parsed.data.length > 0) return parsed.data;
  } catch {
    // Ignore corrupt storage and fall back to defaults
  }
  return [...DEFAULT_MILL_PRESETS];
}

const DEFAULT_JOB_DEFAULTS = {
  clearanceZ: 5,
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
    clearanceZ: typeof src.clearanceZ === 'number' ? src.clearanceZ : DEFAULT_JOB_DEFAULTS.clearanceZ,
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

export const CadCamWorkspaceView: React.FC<CadCamWorkspaceViewProps> = ({
  isActive = true,
  workspaceMode = 'cad',
  theme,
  machineBounds,
  onSendGcodeToController,
  canSendMdi = false,
  onSendMdi,
  onOpenExternalPlugins,
}) => {
  const { controller, pluginRegistry } = useCncRuntime();
  const rawCoordinateSystem = useCncStore((s) => s.machineConfig?.coordinateSystem);
  const displayUnit = useCncStore((s) => s.displayUnit);
  const machineToolTable = useCncStore((s) => s.toolTable);
  const coordinateSystem = useMemo(
    () => resolveCoordinateSystem(rawCoordinateSystem),
    [rawCoordinateSystem],
  );
  const [pluginRev, setPluginRev] = useState(0);
  useEffect(() => pluginRegistry.subscribe(() => setPluginRev((n) => n + 1)), [pluginRegistry]);
  const postProcessors = useMemo(
    () => collectPostProcessors(pluginRegistry),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pluginRegistry, pluginRev],
  );
  const pluginGenerators = useMemo(
    () => pluginRegistry.getGenerators(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pluginRegistry, pluginRev],
  );
  const pluginGeneratorManifests = useMemo(
    () => pluginRegistry.getGeneratorManifests(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pluginRegistry, pluginRev],
  );
  const cadExporters = useMemo(
    () => pluginRegistry.getExporterManifests(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pluginRegistry, pluginRev],
  );

  // --- Editable IGM Project State + Undo/Redo ---
  const [projectName, setProjectName] = useState('sample-bracket');
  const [history, setHistory] = useState<HistoryState<IgmDocument>>(() =>
    createHistory(ensureSegmentIds(parseSvgToIgm(SAMPLE_SVG))),
  );
  const workingIgm = history.present;
  const projectTools = useMemo(() => workingIgm.tools ?? [], [workingIgm.tools]);
  const toolTable = projectTools;
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [activeLayerId, setActiveLayerId] = useState<string>(
    () => workingIgm.layers[0]?.id ?? 'sketch',
  );
  const initialUiPrefs = useMemo(() => loadCadCamUiPrefs(), []);
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>(workspaceMode === 'cam' ? 'cam' : 'design');
  const [viewportMode, setViewportMode] = useState<ViewportMode>(
    initialUiPrefs.viewportMode ?? '3d',
  );
  const [showCodePreview, setShowCodePreview] = useState(initialUiPrefs.showCodePreview ?? false);
  const [previewLine, setPreviewLine] = useState<number>();
  const lineMarker = useRef<HTMLElement>(null);
  const [copiedCode, setCopiedCode] = useState(false);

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

  const handleExportCadFormat = async (exporterId: string) => {
    if (!exporterId) return;
    setParseError(null);
    try {
      const exporter = await pluginRegistry.loadExporter(exporterId);
      if (!exporter) return;
      const result = await exporter.export(workingIgm);
      const base = (projectName.trim() || 'drawing').replace(/\s+/g, '-');
      const ext = exporter.extension.startsWith('.') ? exporter.extension : `.${exporter.extension}`;
      const blob = new Blob(
        [result instanceof Uint8Array ? (result.buffer as ArrayBuffer) : result],
        { type: exporter.mimeType },
      );
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${base}${ext}`;
      a.click();
      URL.revokeObjectURL(url);
      flashNotice(`Exported ${base}${ext}`);
    } catch (err) {
      setParseError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSelectParametricTool = useCallback(
    (selection: ParametricToolSelection | null) => {
      setActiveParametricTool(selection);
      if (selection) {
        if (selection.kind === 'generator') {
          void pluginRegistry.loadGenerator(selection.generatorId);
        }
        setSidebarTab('design');
        setViewportMode('2d');
      } else {
        setGhostPreview(null);
      }
    },
    [pluginRegistry],
  );

  const handlePickPlacementPoint = useCallback((pt: { x: number; y: number }) => {
    setPickedPlacement((prev) => ({ x: pt.x, y: pt.y, seq: (prev?.seq ?? 0) + 1 }));
  }, []);

  const handleGeneratorPreviewChange = useCallback(
    (doc: IgmDocument | null, offset: { x: number; y: number }) => {
      setGhostPreview(doc ? { doc, offset, marker: offset } : null);
    },
    [],
  );
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [toolLibraryOpen, setToolLibraryOpen] = useState(false);
  const [parseError, setParseError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  // Cutting presets (IndexedDB-backed, multi-process: mill, laser, ...), CAM job defaults & operations
  const [millPresets, setMillPresets] = useState<CuttingPreset[]>(loadLegacyLocalStoragePresets);
  const [presetsLoadedFromIdb, setPresetsLoadedFromIdb] = useState(false);

  const updateCuttingPresets = useCallback((next: CuttingPreset[]) => {
    setMillPresets(next);
    void saveCuttingPresets(next);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void loadCuttingPresets().then((stored) => {
      if (cancelled) return;
      if (stored !== null) {
        setMillPresets(stored);
      } else {
        const seeded = loadLegacyLocalStoragePresets();
        setMillPresets(seeded);
        void saveCuttingPresets(seeded);
      }
      setPresetsLoadedFromIdb(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);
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
  const [camPickMode, setCamPickMode] = useState<'none' | 'start' | 'approach' | 'exit'>('none');
  const [cadInteractiveAction, setCadInteractiveAction] = useState<
    { kind: 'move-2pt' } | { kind: 'mirror-line'; keepOriginal: boolean } | null
  >(null);
  const [jobDefaults, setJobDefaults] = useState(DEFAULT_JOB_DEFAULTS);
  const [workOrigin, setWorkOrigin] = useState<CamWorkOriginPreset>('cad');
  const translateToOrigin = workOrigin !== 'cad';
  const setTranslateToOrigin = (enabled: boolean) =>
    setWorkOrigin(enabled ? 'bottom-left' : 'cad');
  const [joinAdjacent, setJoinAdjacent] = useState(true);
  const [shortestPath, setShortestPath] = useState(true);
  const [jobDefaultsOpen, setJobDefaultsOpen] = useState(false);
  const [postSettingsOpen, setPostSettingsOpen] = useState(false);
  const [camMirrorX, setCamMirrorX] = useState(false);
  const [camMirrorY, setCamMirrorY] = useState(false);
  const [selectedPostId, setSelectedPostId] = useState<string>(
    initialUiPrefs.selectedPostId ?? 'mill',
  );

  useEffect(() => {
    saveCadCamUiPrefs({ viewportMode, showCodePreview, selectedPostId });
  }, [viewportMode, showCodePreview, selectedPostId]);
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
            if (project.cam.optimize.workOrigin) {
              setWorkOrigin(project.cam.optimize.workOrigin);
            } else if (project.cam.optimize.translateToOrigin !== undefined) {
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

  const preserveImportedCoordinates = () => {
    setPreserveExecutableZ(true);
    setJoinAdjacent(false);
    setShortestPath(false);
    setWorkOrigin('cad');
    setCamMirrorX(false);
    setCamMirrorY(false);
  };

  const applyImportedDoc = (
    doc: IgmDocument,
    sourceFilename: string,
    mode: 'replace' | 'append' = 'replace',
    options?: { extractCam?: boolean; program?: IgmProgram },
  ) => {
    const base = sourceFilename.replace(/\.[^.]+$/, '');
    let pathNotice: string | undefined;
    if (mode === 'replace' && options?.extractCam && doc.executable) {
      const extracted = extractCamFromIgm(doc, {
        ...(options.program ? { program: options.program } : {}),
      });
      const candidate = extracted.helixCandidate;
      const useHelix = candidate && window.confirm(
        'Convert the imported helix to an editable CAM operation?\n\n' +
        'CAM will regenerate the approach and retract moves. The original path will be kept as reference geometry.\n\n' +
        'Choose Cancel to keep the original NC path unchanged.',
      );
      if (extracted.preservedPath && !useHelix) {
        pathNotice = extracted.warnings[0] ?? 'Kept the original NC path';
      } else if (useHelix || extracted.operations.length > 0) {
        const importedOps = useHelix && candidate ? [candidate] : extracted.operations;
        const importedDoc: IgmDocument = useHelix
          ? {
              ...doc,
              executable: false,
              layers: doc.layers.map((layer) => ({ ...layer, role: 'reference' as const })),
            }
          : extracted.document;
        const extractedTools = extractDocumentTools(doc, machineToolTable);
        commitDoc({
          ...importedDoc,
          ...(extractedTools.length > 0 ? { tools: extractedTools } : {}),
        });
        setProjectName(base);
        setSelectedIds(new Set());
        if (importedDoc.layers[0]) setActiveLayerId(importedDoc.layers[0].id);
        setOperations(importedOps);
        if (importedOps.some((op) => op.kind === 'helix')) {
          preserveImportedCoordinates();
        }
        setSelectedOpId(importedOps[0]?.id ?? null);
        setJobDefaults((prev) => ({
          ...prev,
          clearanceZ: extracted.jobDefaults.clearanceZ,
          cutZ: extracted.jobDefaults.cutZ,
          feedRate: extracted.jobDefaults.feedRate,
          plungeFeedRate: extracted.jobDefaults.plungeFeedRate,
        }));
        flashNotice(
          useHelix
            ? 'Created editable Helix. Original NC path retained as reference geometry.'
            : `Extracted ${importedDoc.layers.length} CAD layer(s) & ${importedOps.length} CAM operation(s) from ${sourceFilename}`,
        );
        return;
      }
    }
    const normalized = ensureSegmentIds(doc);
    const importedTools = extractDocumentTools(normalized, machineToolTable);
    const normalizedWithTools: IgmDocument =
      importedTools.length > 0 ? { ...normalized, tools: importedTools } : normalized;
    if (mode === 'append' && workingIgm.layers.some((l) => l.segments.length > 0)) {
      const { doc: merged, addedSegmentIds, addedLayerIds } = mergeDocumentInto(
        workingIgm,
        normalizedWithTools,
        { layerNamePrefix: base },
      );
      const mergedToolsMap = new Map<number, import('@kmxcnc/igm').IgmTool>();
      for (const t of workingIgm.tools ?? []) mergedToolsMap.set(t.number, t);
      for (const t of importedTools) {
        if (!mergedToolsMap.has(t.number)) mergedToolsMap.set(t.number, t);
      }
      const mergedTools = Array.from(mergedToolsMap.values()).sort((a, b) => a.number - b.number);
      commitDoc(mergedTools.length > 0 ? { ...merged, tools: mergedTools } : merged);
      setSelectedIds(new Set(addedSegmentIds));
      if (addedLayerIds[0]) setActiveLayerId(addedLayerIds[0]);
      flashNotice(`Appended ${addedSegmentIds.length} segments from ${sourceFilename}`);
    } else {
      commitDoc(normalizedWithTools);
      setProjectName(base);
      setSelectedIds(new Set());
      if (normalized.layers[0]) setActiveLayerId(normalized.layers[0].id);
      // Do not auto-create contour operations on raw 2D CAD import; let the user add CAM operations explicitly
      setOperations([]);
      setSelectedOpId(null);
      if (pathNotice) {
        preserveImportedCoordinates();
        flashNotice(pathNotice);
        return;
      }
      flashNotice(
        `Loaded ${sourceFilename} (${normalized.layers.length} layer${normalized.layers.length === 1 ? '' : 's'}) — add CAM operations or edit in CAD`,
      );
    }
  };

  const applyOpenedProject = (proj: IgmProjectFile) => {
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
        if (proj.cam.optimize.workOrigin) {
          setWorkOrigin(proj.cam.optimize.workOrigin);
        } else if (proj.cam.optimize.translateToOrigin !== undefined) {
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
    flashNotice(`Opened project ${proj.name}`);
  };

  const openIgmProjectFile = async (file: File) => {
    setParseError(null);
    try {
      const text = await file.text();
      const proj = parseIgmProject(text, file.name.replace(/(\.igm)?\.json$/i, ''));
      applyOpenedProject(proj);
    } catch (err) {
      setParseError(err instanceof Error ? err.message : String(err));
    }
  };

  const loadMachineFont = useCallback(async (): Promise<ArrayBuffer | null> => {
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
  }, [controller]);

  // --- Postprocessor & CAM pipeline ---
  const selectedPost = useMemo(
    () => postProcessors.find((p) => p.id === selectedPostId) ?? postProcessors[0],
    [postProcessors, selectedPostId],
  );
  useEffect(() => {
    if (!selectedPost?.isLazy) return;
    void pluginRegistry.loadPostProcessor(selectedPost.id).catch((err) => {
      console.warn(`[CadCamWorkspaceView] Failed to lazy-load postprocessor "${selectedPost.id}":`, err);
    });
  }, [selectedPost, pluginRegistry]);

  // Auto-seed a postprocessor's defaultPresets the first time its processType has zero presets
  useEffect(() => {
    if (!presetsLoadedFromIdb) return;
    const defaults = selectedPost?.defaultPresets;
    const procType = selectedPost?.processType;
    if (!defaults || defaults.length === 0 || !procType) return;
    setMillPresets((prev) => {
      if (prev.some((p) => p.processType === procType)) return prev;
      const merged = [...prev, ...defaults.map((p) => ({ ...p }))];
      void saveCuttingPresets(merged);
      return merged;
    });
  }, [presetsLoadedFromIdb, selectedPost]);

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
    if (!op || op.kind === 'move') return undefined;
    const segs = resolveOperationSegments(workingIgm, op.target);
    const ids = segs.map((s) => s.id!).filter(Boolean);
    return ids.length > 0 ? new Set(ids) : undefined;
  }, [workingIgm, operations, selectedOpId]);

  const defaultTool = toolTable.find((t) => !isUndercut(t.type));
  const defaultToolDia = defaultTool && defaultTool.diameter > 0 ? defaultTool.diameter : 6;

  const makeDefaultPocketConfig = () => ({
    toolDiameter: defaultToolDia,
    ...(defaultTool ? { toolNumber: defaultTool.number } : {}),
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

  const buildTargetFromSelectionOrLayer = (): { target: CamOperationTarget; label: string } =>
    buildCamTargetFromSelection(workingIgm, selectedIds, activeLayerId);

  const handleAddOperation = (kind: Parameters<typeof createCamOperation>[0]['kind']) => {
    const id = `op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const { target, label } =
      kind === 'move' || kind === 'helix'
        ? { target: { type: 'segments' as const, segmentIds: [] }, label: '' }
        : buildTargetFromSelectionOrLayer();
    const newOp = createCamOperation({
      id,
      kind,
      target,
      label,
      doc: workingIgm,
      jobDefaults,
      defaultPocketConfig: makeDefaultPocketConfig(),
    });
    setOperations((prev) => [...prev, newOp]);
    setSelectedOpId(id);
    if (kind === 'helix') {
      flashNotice('Added Helix operation in absolute CAM coordinates');
    } else if (kind === 'move') {
      const safeLiftZ = newOp.move?.waypoints[0]?.z ?? Math.max(jobDefaults.clearanceZ, 15);
      flashNotice(`Added Move / Safe Transfer operation (Z+${safeLiftZ})`);
    } else {
      const kindLabel =
        kind === 'pocket' ? 'Pocket' : kind === 'drill' ? 'Drill' : 'Contour';
      flashNotice(`Added ${kindLabel} operation for ${label}`);
    }
  };

  const [activeModelMesh, setActiveModelMesh] = useState<Surface3dMeshInput | null>(null);

  const handleSolidsChange = useCallback(
    (solids: NonNullable<IgmDocument['solids']>) => {
      commitDoc({
        ...workingIgm,
        ...(solids.length > 0 ? { solids } : { solids: undefined }),
      });
    },
    [workingIgm, commitDoc],
  );

  const handleActiveModelMeshChange = useCallback((mesh: Surface3dMeshInput | null) => {
    setActiveModelMesh(mesh);
  }, []);

  const handleUpdateOperation = (opId: string, updater: (op: CamOperation) => CamOperation) => {
    setOperations((prev) => prev.map((op) => (op.id === opId ? updater(op) : op)));
  };

  const handleMoveOperation = (opId: string, direction: 'up' | 'down') => {
    setOperations((prev) => moveCamOperation(prev, opId, direction));
  };

  const handleDuplicateOperation = (opId: string) => {
    const id = `op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    let created = false;
    setOperations((prev) => {
      const res = duplicateCamOperation(prev, opId, id);
      created = res.duplicated !== null;
      return res.operations;
    });
    if (created) setSelectedOpId(id);
  };

  const handleDeleteOperation = (opId: string) => {
    setOperations((prev) => prev.filter((o) => o.id !== opId));
    setSelectedOpId((cur) => (cur === opId ? null : cur));
  };

  const handleAssignSelectionAsTarget = (opId: string) => {
    if (selectedIds.size === 0) return;
    const { target, label } = buildTargetFromSelectionOrLayer();
    handleUpdateOperation(opId, (cur) => updateCamOperationTarget(cur, target));
    flashNotice(`Updated operation target to ${label}`);
  };

  const handleApplyPresetToOp = (opId: string, presetId: string) => {
    const preset = millPresets.find((m) => m.id === presetId);
    if (!preset) return;
    let resolvedToolNumber: number | undefined = preset.toolNumber;
    if (preset.processType === 'laser' && preset.laserPpi !== undefined) {
      const targetPpi = preset.laserPpi;
      const targetPower = preset.laserPowerPct ?? 100;
      const existing = projectTools.find(
        (t) =>
          t.type === 'laser' &&
          t.laserPpi === targetPpi &&
          (t.laserPowerPct ?? 100) === targetPower,
      );
      if (existing) {
        resolvedToolNumber = existing.number;
      } else {
        const used = new Set(projectTools.map((t) => t.number));
        let num = 10;
        while (used.has(num)) num++;
        const newLaserTool = {
          number: num,
          type: 'laser' as const,
          diameter: preset.toolDiameter || 0.15,
          length: 50,
          name: preset.name,
          laserPpi: targetPpi,
          laserPowerPct: targetPower,
        };
        commitDoc({
          ...workingIgm,
          tools: [...projectTools, newLaserTool].sort((a, b) => a.number - b.number),
        });
        resolvedToolNumber = num;
      }
    }
    handleUpdateOperation(opId, (current) =>
      applyPresetToCamOperation(current, preset, makeDefaultPocketConfig(), resolvedToolNumber),
    );
    if (preset.processType !== 'laser' && preset.spindleSpeed > 0) {
      setJobDefaults((prev) => ({ ...prev, spindleSpeed: preset.spindleSpeed }));
    }
    flashNotice(
      preset.processType === 'laser'
        ? `Applied "${preset.name}" (T${resolvedToolNumber ?? '?'} P${preset.laserPpi ?? 0} Q${preset.laserPowerPct ?? 100}% · F${preset.feedRate})`
        : `Applied "${preset.name}" (F${preset.feedRate}, S${preset.spindleSpeed})`,
    );
  };

  const handleSavePresetFromOp = (opId: string) => {
    const op = operations.find((o) => o.id === opId);
    if (!op) return;
    const procType = selectedPost?.processType ?? 'mill';
    const opToolNum =
      op.kind === 'pocket'
        ? op.pocket?.toolNumber
        : op.kind === 'drill'
          ? op.drill?.toolNumber
          : op.contour?.toolNumber;
    const activeOpTool =
      opToolNum !== undefined ? projectTools.find((t) => t.number === opToolNum) : undefined;
    const dia =
      activeOpTool?.diameter ??
      (op.kind === 'pocket'
        ? (op.pocket?.toolDiameter ?? defaultToolDia)
        : op.kind === 'drill'
          ? (op.drill?.toolDiameter ?? defaultToolDia)
          : (op.contour?.toolDiameter ?? defaultToolDia));
    const defaultLabel =
      procType === 'laser'
        ? `${op.name} P${activeOpTool?.laserPpi ?? 300} Q${activeOpTool?.laserPowerPct ?? 100}`
        : `${op.name} Ø${dia}mm`;
    const rawName = window.prompt('Save Cutting Preset as:', defaultLabel);
    const name = rawName?.trim();
    if (!name) return;
    const id = `custom-${procType}-${Date.now().toString(36)}`;
    const nextPreset = createPresetFromCamOperation(op, {
      id,
      name,
      processType: procType,
      tool: activeOpTool,
      defaultToolDiameter: defaultToolDia,
      jobDefaults,
    });
    updateCuttingPresets([...millPresets, nextPreset]);
    handleUpdateOperation(opId, (cur) => ({ ...cur, presetId: id }));
    flashNotice(`Saved cutting preset "${name}"`);
  };

  const handleDeleteMillPreset = (presetId: string) => {
    const updated = millPresets.filter((item) => item.id !== presetId);
    updateCuttingPresets(updated);
    setOperations((prev) =>
      prev.map((op) => (op.presetId === presetId ? { ...op, presetId: undefined } : op)),
    );
    flashNotice('Removed cutting preset');
  };

  const {
    optimizedIgm,
    positionedIgm,
    warningsByOpId,
    previewsByOpId,
    resolvedToolsByOpId,
    usedToolNumbers,
  } = useMemo(
    () =>
      evaluateCamGeometry({
        workingIgm,
        operations,
        jobDefaults,
        toolTable,
        optimize: {
          translateToOrigin,
          workOrigin,
          joinAdjacent,
          shortestPath,
          mirrorX: camMirrorX,
          mirrorY: camMirrorY,
        },
        postDialect: selectedPost?.dialect,
        supportsNativeMirroring: selectedPost?.supportsNativeMirroring,
        nativeMirroring: activePostParams.nativeMirroring !== false,
        surface3dMesh: activeModelMesh,
      }),
    [
      workingIgm,
      operations,
      jobDefaults,
      toolTable,
      translateToOrigin,
      workOrigin,
      joinAdjacent,
      shortestPath,
      camMirrorX,
      camMirrorY,
      selectedPost?.dialect,
      selectedPost?.supportsNativeMirroring,
      activePostParams.nativeMirroring,
      activeModelMesh,
    ],
  );

  const generatedCode = useMemo(() => {
    return generateCamCode({
      optimizedIgm,
      workingIgmExecutable: workingIgm.executable,
      hasLayerPocketOps,
      postProcessor: selectedPost,
      postParams: activePostParams,
      jobDefaults,
      preserveExecutableZ,
      mirrorX: camMirrorX,
      mirrorY: camMirrorY,
    });
  }, [
    optimizedIgm,
    selectedPost,
    activePostParams,
    jobDefaults,
    workingIgm.executable,
    hasLayerPocketOps,
    preserveExecutableZ,
    camMirrorX,
    camMirrorY,
  ]);

  useEffect(() => setPreviewLine(undefined), [generatedCode]);
  const operationAtLine = useMemo(() => {
    if (workingIgm.executable || selectedPost?.dialect !== 'rs274' || !generatedCode) return;
    return generatedOperationLookup(generatedCode, optimizedIgm.layers
      .filter(layer => layer.visible && layer.role !== 'reference' &&
        (layer.segments.length || ('semanticCycle' in layer && layer.semanticCycle)))
      .map(layer => layer.name || layer.id));
  }, [workingIgm.executable, selectedPost, generatedCode, optimizedIgm]);
  // Keep the large NC buffer as text, not a DOM node for every line.
  const markedCode = useMemo(() => {
    if (!previewLine || !showCodePreview || !generatedCode) return null;
    let start = 0;
    for (let i = 1; i < previewLine; i++) {
      start = generatedCode.indexOf('\n', start) + 1;
      if (!start) return null;
    }
    const newline = generatedCode.indexOf('\n', start);
    const end = newline < 0 ? generatedCode.length : newline;
    return <>{generatedCode.slice(0, start)}<mark ref={lineMarker}>
      {generatedCode.slice(start, end)}
    </mark>{generatedCode.slice(end)}</>;
  }, [generatedCode, previewLine, showCodePreview]);
  useEffect(() => {
    lineMarker.current?.scrollIntoView({ block: 'center', inline: 'nearest' });
  }, [markedCode]);

  const activeOutputDialect = useMemo(() => {
    const dialectId =
      selectedPost?.dialect && selectedPost.dialect !== 'rs274'
        ? selectedPost.dialect
        : 'gcode';
    return pluginRegistry.getDialect(dialectId) ?? null;
  }, [pluginRegistry, selectedPost?.dialect]);

  const activeArcFormatOptions = useMemo(() => {
    const field = selectedPost?.paramsSchema?.find((f) => f.name === 'arcFormat');
    if (!field?.options) return [];
    return field.options
      .filter((o) => String(o.value) !== 'auto')
      .map((o) => ({ value: String(o.value), label: o.label }));
  }, [selectedPost]);

  const handleApplyStockToModel = (
    stock: Extract<IgmStock, { type: 'box' | 'cylinder' }>,
  ) => {
    commitDoc({ ...workingIgm, stock });
    const stockLabel = activeOutputDialect?.stockSupport?.label;
    flashNotice(stockLabel ? `Updated model stock (${stockLabel})` : 'Updated model stock');
  };

  const handleClearStockFromModel = () => {
    const { stock: _removed, ...rest } = workingIgm;
    commitDoc(rest);
    flashNotice('Cleared model stock');
  };

  const handleCreateCamFromStepFace = (request: StepFaceCamRequest) => {
    const stockTopZ =
      workingIgm.stock?.type === 'box'
        ? Math.max(workingIgm.stock.min.z, workingIgm.stock.max.z)
        : 0;
    const stockBottomZ =
      workingIgm.stock?.type === 'box'
        ? Math.min(workingIgm.stock.min.z, workingIgm.stock.max.z)
        : undefined;
    const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
    const layerId = `step-${request.kind}-${stamp}`;
    const opId = `op-${stamp}`;
    const defaultPocket = makeDefaultPocketConfig();

    if (request.kind === 'surface-rough' || request.kind === 'surface-finish') {
      if (request.mesh) {
        setActiveModelMesh(request.mesh);
      }
      const { operation } = buildStepSurface3dCamFeature({
        mode: request.kind,
        opId,
        faceIds: request.faceIds,
        label: request.face
          ? `STEP Face #${request.face.faceId + 1}`
          : request.modelName?.replace(/\.[^.]+$/, ''),
        toolDiameter: defaultPocket.toolDiameter,
        toolNumber: defaultPocket.toolNumber,
        feedRate: jobDefaults.feedRate,
      });
      setOperations((prev) => [...prev, operation]);
      setSelectedOpId(opId);
      flashNotice(
        `Created ${request.kind === 'surface-rough' ? '3D Roughing' : '3D Finishing'} operation`,
      );
      return;
    }

    if (request.kind === 'drill') {
      const { layer, operation, holeCount } = buildStepDrillCamFeature({
        holeFaces: request.holeFaces ?? (request.face ? [request.face] : []),
        stockTopZ,
        layerId,
        opId,
        toolNumber: defaultPocket.toolNumber,
        plungeFeed: jobDefaults.plungeFeedRate,
      });
      if (holeCount === 0) return;
      const nextLayers = [...workingIgm.layers, layer];
      commitDoc({ ...workingIgm, layers: nextLayers, bounds: computeBounds(nextLayers) });
      setOperations((prev) => [...prev, operation]);
      setSelectedOpId(opId);
      flashNotice(`Created Drill operation for ${holeCount} STEP hole(s)`);
      return;
    }

    if (!request.face || !request.segments || request.segments.length === 0) return;
    const { layer, operation } = buildStepPlanarCamFeature({
      face: request.face,
      segments: request.segments,
      kind: request.kind,
      stockTopZ,
      stockBottomZ,
      layerId,
      opId,
      toolDiameter: defaultPocket.toolDiameter,
      toolNumber: defaultPocket.toolNumber,
      feedRate: jobDefaults.feedRate,
      plungeFeed: jobDefaults.plungeFeedRate,
    });
    const nextLayers = [...workingIgm.layers, layer];
    commitDoc({ ...workingIgm, layers: nextLayers, bounds: computeBounds(nextLayers) });
    setOperations((prev) => [...prev, operation]);
    setSelectedOpId(opId);
    flashNotice(
      `Created ${request.kind === 'pocket' ? 'Pocket' : 'Contour'} from STEP Face #${request.face.faceId + 1}`,
    );
  };

  const {
    previewIgm,
    previewRawIgm,
    previewActiveTool,
    previewHasRadiusComp,
    previewCompWarnings,
  } = useMemo(
    () => {
      const dialectId =
        selectedPost?.dialect && selectedPost.dialect !== 'rs274'
          ? selectedPost.dialect
          : 'gcode';
      const outputDialect = pluginRegistry.getDialect(dialectId);
      return evaluateCamPreview({
        generatedCode,
        optimizedIgm,
        positionedIgm,
        operations,
        cutZ: jobDefaults.cutZ,
        toolTable,
        parseOutputToIgm: (code) =>
          selectedPost?.dialect && selectedPost.dialect !== 'rs274' && outputDialect
            ? outputDialect.parseToIgm(code).document
            : parseGcodeToIgm(code),
        radiusCompStrategy: outputDialect?.radiusCompStrategy,
      });
    },
    [
      generatedCode,
      optimizedIgm,
      positionedIgm,
      operations,
      jobDefaults.cutZ,
      toolTable,
      selectedPost?.dialect,
      pluginRegistry,
    ],
  );

  const opTimeEstimate = useMemo(
    () => estimateOperationTimes(optimizedIgm, jobDefaults.feedRate),
    [optimizedIgm, jobDefaults.feedRate],
  );

  const camOrderOverlay = useMemo(
    () => (operations.length > 0 ? extractCamOrderOverlay(optimizedIgm) : undefined),
    [optimizedIgm, operations.length],
  );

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
              title="Import CAD or NC file"
              className="btn-workshop !min-h-7 !px-2 !text-[11px] !border-amber-500/40 !text-amber-300"
            >
              <FileUp className="h-3.5 w-3.5" />
              <span className="hidden xl:inline">Import</span>
            </button>
            {cadExporters.length > 0 && (
              <select
                aria-label="Export CAD format"
                value=""
                onChange={(e) => {
                  const id = e.target.value;
                  if (id) void handleExportCadFormat(id);
                }}
                title="Export 2D CAD drawing (SVG, DXF, or installed exporter plugins)"
                className="btn-workshop !min-h-7 !px-1.5 !text-[11px] !border-emerald-500/40 !text-emerald-300 bg-[var(--bg-surface)]"
              >
                <option value="" disabled>
                  Export…
                </option>
                {cadExporters.map((exp) => (
                  <option key={exp.id} value={exp.id}>
                    {exp.name}
                  </option>
                ))}
              </select>
            )}
            <input
              ref={projectOpenInputRef}
              type="file"
              accept=".igm.json,.igm,.json"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void openIgmProjectFile(f);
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
            {/* Contextual Tool Panel for Plugin Generator selected in 2D Toolbar */}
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

            {/* GEOMETRY TREE (Layers -> Shapes & Groups -> Segments) */}
            <CadGeometryTree
              document={workingIgm}
              activeLayerId={activeLayerId}
              selectedIds={selectedIds}
              onSelectLayer={setActiveLayerId}
              onSelectIds={setSelectedIds}
              onAddLayer={handleAddLayer}
              onToggleLayerVisibility={(layerId) =>
                commitDoc(toggleLayerVisibility(workingIgm, layerId))
              }
              onRenameLayer={(layerId, name) =>
                commitDoc(renameLayer(workingIgm, layerId, name))
              }
              onSetLayerElevation={(layerId, z) =>
                commitDoc(setLayerElevation(workingIgm, layerId, z))
              }
              onToggleLayerRole={(layerId) => {
                const cur = workingIgm.layers.find((l) => l.id === layerId);
                if (!cur) return;
                commitDoc(
                  setLayerRole(
                    workingIgm,
                    layerId,
                    cur.role === 'reference' ? 'geometry' : 'reference',
                  ),
                );
              }}
              onSetLayerExtrudedFixture={(layerId, heightMm) => {
                const curLayer = workingIgm.layers.find((l) => l.id === layerId);
                if (!curLayer) return;
                const prevFixtures = workingIgm.fixtures ?? [];
                const withoutLayer = prevFixtures.filter(
                  (f) => !(f.kind === 'extrude' && f.layerId === layerId),
                );
                if (heightMm === null) {
                  commitDoc({ ...workingIgm, fixtures: withoutLayer });
                  return;
                }
                // Auto-mark extruded fixture layers as Reference so CAM never machines clamps
                const baseDoc =
                  curLayer.role === 'reference'
                    ? workingIgm
                    : setLayerRole(workingIgm, layerId, 'reference');
                const nextFx = createExtrudedFixture(layerId, curLayer.name, { heightMm });
                commitDoc({
                  ...baseDoc,
                  fixtures: [...withoutLayer, nextFx],
                });
              }}
              onDeleteLayer={(layerId) => commitDoc(deleteLayer(workingIgm, layerId))}
              onRenameGroup={(layerId, oldShapeId, newShapeId) =>
                commitDoc(renameShapeGroup(workingIgm, layerId, oldShapeId, newShapeId))
              }
              onDeleteShapeObject={(shapeId) => {
                commitDoc(deleteShapeObject(workingIgm, shapeId));
                setSelectedIds(new Set());
              }}
              onDeleteSegments={(ids) => {
                commitDoc(deleteSegments(workingIgm, ids));
                setSelectedIds((prev) => {
                  const next = new Set(prev);
                  for (const id of ids) next.delete(id);
                  return next;
                });
              }}
            />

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
                onSetArcSweepAngle={(id, deg) => commitDoc(setArcSweepAngle(workingIgm, id, deg))}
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
                onStartMove2Pt={() => {
                  setViewportMode('2d');
                  setCadInteractiveAction({ kind: 'move-2pt' });
                }}
                onRotateSelection={(deg, pivot) =>
                  commitDoc(rotateSegments(workingIgm, selectedIds, deg, pivot))
                }
                onMirrorSelection={(axis, keepOriginal, pivot) => {
                  const res = mirrorSegments(workingIgm, selectedIds, {
                    axis,
                    keepOriginal,
                    ...(pivot ? { pivot } : {}),
                  });
                  commitDoc(res.doc);
                  if (res.mirroredIds.length > 0) {
                    setSelectedIds(new Set(res.mirroredIds));
                  }
                }}
                onStartMirrorLine={(keepOriginal) => {
                  setViewportMode('2d');
                  setCadInteractiveAction({ kind: 'mirror-line', keepOriginal });
                }}
                onOffsetSelection={(distanceMm, keepOriginal) => {
                  const res = offsetSegments(workingIgm, selectedIds, {
                    distanceMm,
                    keepOriginal,
                  });
                  if (res.error) {
                    flashNotice(res.error);
                    return;
                  }
                  commitDoc(res.doc);
                  if (res.createdIds.length > 0) {
                    setSelectedIds(new Set(res.createdIds));
                    flashNotice(
                      `Offset ${distanceMm > 0 ? '+' : ''}${distanceMm} mm (${res.createdIds.length} segs)`,
                    );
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
                onSetPointPosition={(id, x, y, z) =>
                  commitDoc(setPointPosition(workingIgm, id, x, y, z))
                }
                onSetPointMetadata={(id, patch) =>
                  commitDoc(setPointMetadata(workingIgm, id, patch))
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

          </>
        )}

        {/* WORKSPACE 2: CAM (Ordered CAM Operations -> Tools -> Collapsible Job Defaults & Postprocessor) */}
        {workspaceMode === 'cam' && (
          <>
            {/* Ordered CAM Operations (Primary workspace panel — always at top) */}
            <CamOperationsPanel
                doc={workingIgm}
                operations={operations}
                selectedOpId={selectedOpId}
                selectedSegmentIds={selectedIds}
                warningsByOpId={warningsByOpId}
                resolvedToolsByOpId={resolvedToolsByOpId}
                opTimesSec={opTimeEstimate.byOpId}
                totalTimeSec={opTimeEstimate.totalSec}
                toolTable={toolTable}
                onSaveProjectTool={(tool) => {
                  const next = [...projectTools.filter((t) => t.number !== tool.number), tool].sort(
                    (a, b) => a.number - b.number,
                  );
                  commitDoc({ ...workingIgm, tools: next });
                }}
                millPresets={millPresets}
                postProcessType={selectedPost?.processType}
                jobDefaults={jobDefaults}
                onSelectOp={(id) => {
                  setSelectedOpId(id);
                  setCamPickMode('none');
                }}
                onAddOperation={handleAddOperation}
                onUpdateOperation={handleUpdateOperation}
                onMoveOperation={handleMoveOperation}
                onDuplicateOperation={handleDuplicateOperation}
                onDeleteOperation={handleDeleteOperation}
                onApplyPresetToOp={handleApplyPresetToOp}
                onSavePresetFromOp={handleSavePresetFromOp}
                onDeletePreset={handleDeleteMillPreset}
                onAssignSelectionAsTarget={handleAssignSelectionAsTarget}
                camPickMode={camPickMode}
                arcFormatOptions={activeArcFormatOptions}
                onStartCamPick={(mode) => {
                  if (camPickMode === mode) {
                    setCamPickMode('none');
                    return;
                  }
                  setViewportMode('2d');
                  setCamPickMode(mode);
                  flashNotice(
                    mode === 'start'
                      ? 'Click on the contour in 2D Target Picker to set Start Point'
                      : mode === 'exit' ? 'Click in 2D Target Picker to set Exit Point at cutting depth'
                      : 'Click in 2D Target Picker to set Approach Point (P_pre)',
                  );
                }}
              />

            {/* Live Program & Project Tools (collapsible, defaults to Used tools with inline Type editing) */}
            <ProgramToolsCard
              projectTools={projectTools}
              programTools={optimizedIgm.tools ?? []}
              usedToolNumbers={usedToolNumbers}
              onOpenLibrary={() => setToolLibraryOpen(true)}
              onUpsertProjectTool={(tool) => {
                const next = [...projectTools.filter((t) => t.number !== tool.number), tool].sort(
                  (a, b) => a.number - b.number,
                );
                setOperations(prev => syncHeadAssignments(prev, next, resolvedToolsByOpId, tool.number));
                commitDoc({ ...workingIgm, tools: next });
              }}
            />

            {/* Collapsible CAM Job Defaults (collapsed by default to keep Operations in focus) */}
            <section className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] px-2.5 py-2 text-xs">
              <button
                type="button"
                onClick={() => setJobDefaultsOpen((v) => !v)}
                className="flex w-full items-center justify-between gap-2 text-left"
              >
                <span className="flex items-center gap-1.5 font-bold uppercase tracking-wider text-[var(--text-secondary)]">
                  {jobDefaultsOpen ? (
                    <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                  )}
                  <span>Job Defaults</span>
                </span>
                <span className="truncate font-mono-tabular text-[10px] text-[var(--text-muted)]">
                  Z{jobDefaults.clearanceZ >= 0 ? '+' : ''}
                  {jobDefaults.clearanceZ}/{jobDefaults.cutZ} · F{jobDefaults.feedRate}
                </span>
              </button>
              {jobDefaultsOpen && (
                <div className="mt-2 space-y-2">
                  <div className="grid grid-cols-3 gap-1.5 text-[10px]">
                    <label className="flex flex-col gap-0.5">
                      <span className="text-[var(--text-muted)]">Clearance Z</span>
                      <NumberInput
                        step="any"
                        value={jobDefaults.clearanceZ}
                        onChange={(v) => setJobDefaults((prev) => ({ ...prev, clearanceZ: v }))}
                        className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                      />
                    </label>
                    <label className="flex flex-col gap-0.5">
                      <span className="text-[var(--text-muted)]">Cut Z</span>
                      <NumberInput
                        step="any"
                        value={jobDefaults.cutZ}
                        onChange={(v) => setJobDefaults((prev) => ({ ...prev, cutZ: v }))}
                        className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                      />
                    </label>
                    <label className="flex flex-col gap-0.5">
                      <span className="text-[var(--text-muted)]">Passes</span>
                      <NumberInput
                        min={1}
                        integer
                        value={jobDefaults.passCount}
                        onChange={(v) => setJobDefaults((prev) => ({ ...prev, passCount: v }))}
                        className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                      />
                    </label>
                    <label className="flex flex-col gap-0.5">
                      <span className="text-[var(--text-muted)]">Feed</span>
                      <NumberInput
                        min={1}
                        step={50}
                        value={jobDefaults.feedRate}
                        onChange={(v) => setJobDefaults((prev) => ({ ...prev, feedRate: v }))}
                        className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                      />
                    </label>
                    <label className="flex flex-col gap-0.5">
                      <span className="text-[var(--text-muted)]">Plunge</span>
                      <NumberInput
                        min={1}
                        step={25}
                        value={jobDefaults.plungeFeedRate}
                        onChange={(v) => setJobDefaults((prev) => ({ ...prev, plungeFeedRate: v }))}
                        className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                      />
                    </label>
                    <label className="flex flex-col gap-0.5">
                      <span className="text-[var(--text-muted)]">Spindle</span>
                      <NumberInput
                        min={0}
                        step={500}
                        integer
                        placeholder="Off"
                        value={jobDefaults.spindleSpeed}
                        onChange={(v) => setJobDefaults((prev) => ({ ...prev, spindleSpeed: v }))}
                        className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                      />
                    </label>
                  </div>
                  <div className="flex flex-wrap items-center gap-2.5 pt-0.5 text-[11px]">
                    <label className="flex items-center gap-1">
                      <span className="text-[10px] text-[var(--text-muted)]">Origin</span>
                      <select
                        value={workOrigin}
                        onChange={(e) => setWorkOrigin(e.target.value as CamWorkOriginPreset)}
                        title="Work Coordinate System (WCS X0 Y0) anchor relative to part bounding box"
                        className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1 py-0.5 text-[10px]"
                      >
                        <option value="cad">CAD Origin (keep)</option>
                        <option value="bottom-left">Bottom-Left (0,0)</option>
                        <option value="bottom-center">Bottom-Center</option>
                        <option value="bottom-right">Bottom-Right</option>
                        <option value="middle-left">Middle-Left</option>
                        <option value="center">Center</option>
                        <option value="middle-right">Middle-Right</option>
                        <option value="top-left">Top-Left</option>
                        <option value="top-center">Top-Center</option>
                        <option value="top-right">Top-Right</option>
                      </select>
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
                </div>
              )}
            </section>

            {/* Collapsible Postprocessor & Export (Export / Send always 1 click away) */}
            <section className="space-y-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] px-2.5 py-2 text-xs">
            <button
              type="button"
              onClick={() => setPostSettingsOpen((v) => !v)}
              className="flex w-full items-center justify-between gap-2 text-left"
            >
              <span className="flex items-center gap-1.5 font-bold uppercase tracking-wider text-[var(--text-secondary)]">
                {postSettingsOpen ? (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                )}
                <SlidersHorizontal className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                <span>Post &amp; Export</span>
              </span>
              {selectedPost && (
                <span className="truncate rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono-tabular text-[10px] text-[var(--accent-cyan)]">
                  {selectedPost.name} ({selectedPost.fileExtension})
                </span>
              )}
            </button>

            {postSettingsOpen && (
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

              {visiblePostFields.map((field) => {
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
                })}
            </div>
            )}

            {selectedPost?.mountAssistant && (
              <PostProcessorAssistantHost
                postId={selectedPost.id}
                mountAssistant={selectedPost.mountAssistant}
                params={activePostParams}
                onPatchParams={updatePostParamsBatch}
                tools={toolTable}
              />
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
              <>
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
              <button
                type="button"
                onClick={() => setShowCodePreview((v) => !v)}
                className={`flex items-center gap-1 rounded-md border px-2.5 py-1 text-[11px] font-bold transition ${
                  showCodePreview
                    ? 'border-cyan-500/60 bg-cyan-500/20 text-cyan-200'
                    : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
                title="Toggle live postprocessor code preview alongside the viewport"
              >
                <Code2 className="h-3.5 w-3.5" />
                Code Preview
              </button>
              </>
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

        <div className="flex min-h-0 flex-1 gap-2 overflow-hidden">
          <div className="relative min-h-0 min-w-0 flex-1 overflow-hidden rounded-lg border border-[var(--border-default)]">
          {workspaceMode === 'cad' || viewportMode === '2d' ? (
            <CadCanvas2D
              isActive={isActive}
              mode={workspaceMode}
              doc={workspaceMode === 'cam' ? positionedIgm : workingIgm}
              activeLayerId={activeLayerId}
              selectedIds={selectedIds}
              operations={operations}
              highlightedIds={highlightedOpSegmentIds}
              camLeadPreviews={
                workspaceMode === 'cam' && selectedOpId ? previewsByOpId[selectedOpId] : undefined
              }
              camOrderOverlay={workspaceMode === 'cam' ? camOrderOverlay : undefined}
              camPickMode={workspaceMode === 'cam' ? camPickMode : 'none'}
              onCamPickPoint={(mode, pt) => {
                if (!selectedOpId) return;
                const rounded = {
                  x: Math.round(pt.x * 100) / 100,
                  y: Math.round(pt.y * 100) / 100,
                };
                handleUpdateOperation(selectedOpId, (cur) => ({
                  ...cur,
                  contour: {
                    ...cur.contour,
                    ...(mode === 'start' ? { startHint: rounded } : mode === 'exit'
                      ? { exitPoint: rounded, leadOut: { ...cur.contour?.leadOut, mode: 'manual-exit' as const } }
                      : { approachPoint: rounded }),
                  },
                }));
                setCamPickMode('none');
                flashNotice(
                  `${mode === 'start' ? 'Start' : mode === 'exit' ? 'Exit' : 'Approach'} point set to (${rounded.x}, ${rounded.y})`,
                );
              }}
              onCancelCamPick={() => setCamPickMode('none')}
              interactiveAction={workspaceMode === 'cad' ? cadInteractiveAction : null}
              onCancelInteractiveAction={() => setCadInteractiveAction(null)}
              onMirrorAcrossLine={(a, b, keepOriginal) => {
                const res = mirrorSegments(workingIgm, selectedIds, {
                  axis: { p1: a, p2: b },
                  keepOriginal,
                });
                commitDoc(res.doc);
                if (res.mirroredIds.length > 0) {
                  setSelectedIds(new Set(res.mirroredIds));
                }
                setCadInteractiveAction(null);
                flashNotice(keepOriginal ? 'Mirrored copy across line' : 'Mirrored across line');
              }}
              generators={pluginGeneratorManifests}
              activeParametricTool={activeParametricTool}
              onSelectParametricTool={handleSelectParametricTool}
              onOpenExternalPlugins={onOpenExternalPlugins}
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
              onAddParametricShape={(shape) => {
                const id = createSegmentId(shape.kind);
                const name = formatParametricShapeLabel(shape);
                const segs = buildParametricPocketContour(shape, activeLayerId);
                const { doc: nextDoc, segmentIds } = addShapeToLayer(
                  workingIgm,
                  activeLayerId,
                  { id, name, shape },
                  segs,
                );
                commitDoc(nextDoc);
                setSelectedIds(new Set(segmentIds));
              }}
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
              operationAtLine={operationAtLine}
              rawIgm={previewRawIgm}
              hasRadiusComp={previewHasRadiusComp}
              compWarnings={previewCompWarnings}
              activeTool={previewActiveTool}
              machineBounds={machineBounds}
              coordinateSystem={coordinateSystem}
              toolPosition={{ x: 0, y: 0, z: 0 }}
              highlight={null}
              onSelectSource={source => {
                setPreviewLine(source?.line);
                if (source?.line) setShowCodePreview(true);
              }}
              theme={theme}
              rotary4thAxis={false}
              stockSupport={activeOutputDialect?.stockSupport}
              displayUnit={displayUnit}
              onApplyStockToProgram={handleApplyStockToModel}
              onClearStockFromProgram={handleClearStockFromModel}
              onCreateCamFromStepFace={handleCreateCamFromStepFace}
              persistedSolids={workingIgm.solids}
              onSolidsChange={handleSolidsChange}
              onActiveModelMeshChange={handleActiveModelMeshChange}
              docFixtures={workingIgm.fixtures}
              cadLayers={workingIgm.layers}
            />
          )}
          </div>

          {workspaceMode === 'cam' && showCodePreview && (
            <div className="flex w-[340px] shrink-0 flex-col overflow-hidden rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] xl:w-[420px]">
              <div className="flex items-center justify-between border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1.5 text-[11px]">
                <div className="flex items-center gap-1.5 font-bold text-[var(--text-primary)]">
                  <Code2 className="h-3.5 w-3.5 text-[var(--accent-cyan)]" />
                  <span>{selectedPost?.name ?? 'Output'}</span>
                  <span className="font-mono-tabular font-normal text-[var(--text-muted)]">
                    ({outputExtension} · {generatedCode ? generatedCode.split('\n').length : 0} lines)
                  </span>
                </div>
                <button
                  type="button"
                  disabled={!generatedCode}
                  onClick={() => {
                    if (!generatedCode) return;
                    void navigator.clipboard?.writeText(generatedCode);
                    setCopiedCode(true);
                    window.setTimeout(() => setCopiedCode(false), 1500);
                  }}
                  className="flex items-center gap-1 rounded border border-[var(--border-default)] px-2 py-0.5 text-[10px] font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-40"
                >
                  {copiedCode ? (
                    <>
                      <Check className="h-3 w-3 text-emerald-400" />
                      Copied
                    </>
                  ) : (
                    <>
                      <Copy className="h-3 w-3" />
                      Copy
                    </>
                  )}
                </button>
              </div>
              <pre className="min-h-0 flex-1 overflow-auto bg-[var(--bg-input)] p-2.5 font-mono text-[11px] leading-relaxed text-[var(--text-primary)] select-text">
                {markedCode ?? (generatedCode || '; No code generated yet')}
              </pre>
            </div>
          )}
        </div>
      </div>

      <CadImportModal
        open={importModalOpen}
        onClose={() => setImportModalOpen(false)}
        currentInsUnits={
          typeof workingIgm.metadata?.insUnits === 'number'
            ? workingIgm.metadata.insUnits
            : undefined
        }
        pluginRegistry={pluginRegistry}
        loadMachineFont={loadMachineFont}
        onImportDocument={applyImportedDoc}
        onOpenProject={applyOpenedProject}
        onError={setParseError}
      />

      <ToolLibraryModal
        open={toolLibraryOpen}
        onClose={() => setToolLibraryOpen(false)}
        theme={theme}
        storage={controller.getStorage()}
        projectTools={projectTools}
        machineTools={machineToolTable}
        postName={selectedPost?.name}
        postProcessType={selectedPost?.processType}
        postDefaultTools={selectedPost?.defaultTools}
        onChangeProjectTools={(nextTools) => {
          setOperations(prev => syncHeadAssignments(prev, nextTools, resolvedToolsByOpId));
          commitDoc({ ...workingIgm, tools: nextTools });
        }}
        cuttingPresets={millPresets}
        postDefaultPresets={selectedPost?.defaultPresets}
        onChangeCuttingPresets={updateCuttingPresets}
      />
    </div>
  );
};

export default CadCamWorkspaceView;

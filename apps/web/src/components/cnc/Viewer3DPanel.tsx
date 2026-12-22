import React, { useEffect, useMemo, useRef, useState } from 'react';
import { collisionReview } from '../../lib/collision-review';
import { cadEdgeLines } from '../../lib/cad-edge-lines';
import { useMeshLines } from '../../hooks/useMeshLines';
import { cutProgress, cylindricalPose, evaluateMotion, prepareMotion, preparePreviewArc } from '@kmxcnc/machining-geometry/motion';
import { centerPlungeWarning, simulationTools, usesUndercut } from '@kmxcnc/machining-geometry/tools';
import { KinematicsDialog } from '../kinematics/KinematicsDialog';
import { resolveCamModel } from '../kinematics/cam-model';
import { useKinematicsModels } from '../kinematics/useKinematicsModels';
import { useKinematicsModel } from '../kinematics/useKinematicsModel';
import {
  AlertTriangle,
  Axis3d,
  Box,
  ChevronDown,
  Compass,
  Cuboid,
  Download,
  Layers,
  Loader2,
  Maximize2,
  Rotate3d,
  Upload,
  X,
} from 'lucide-react';
import {
  formatSourceRefLabel,
  type IgmDocument,
  type IgmFixture,
  type IgmLayer,
  type IgmSolidRef,
  type IgmStock,
  type IgmTool,
  type SourceRef,
} from '@kmxcnc/igm';
import type { PluginDialectStockSupport } from '@kmxcnc/plugin-sdk';
import {
  PROGRAMMED_CONTOUR_LAYER_ID,
  type BRepExportFidelity,
  type StepFaceCamRequest,
} from '@kmxcnc/cam-engine';
import { inchesToMm, mmToInches } from '@kmxcnc/cnc-core';
import { useCncRuntime } from '../../context/CncContext';
import { formatBRepFaceSummary, use3dModelLoader } from '../../hooks/use3dModelLoader';
import { useStockSimulation, type SimQuality } from '../../hooks/useStockSimulation';
import { useToolProfiles } from '../../hooks/useToolProfiles';
import { useViewerFixture } from '../../hooks/useViewerFixture';
import { NumberInput } from '../ui/NumberInput';
import { ModelSetupControls } from './ModelSetupControls';
import { ViseFixtureControls } from './ViseFixtureControls';
import {
  loadViewer3dPrefs,
  saveViewer3dCamera,
  saveViewer3dPrefs,
  subscribeViewer3dPrefs,
  type Viewer3dViewId,
  type CadDisplayMode,
  type CadDisplayQuality,
} from '../../lib/ui-preferences';
import { ViewerScreenLabelsOverlay } from './ViewerScreenLabelsOverlay';
import {
  VIEWER_THEME_PALETTES,
  VIEWER_TOOL_SLOT_HEX,
  createStockSimWorkerClient,
  createToolpathRenderer,
  getToolpathRendererProvider,
  isWebGpuSupported,
  listStockSimEngines,
  registerToolpathRenderer,
  resolveAutoStockSimEngineId,
  rotaryCutAxes,
  rotaryModelError,
  sourceRefEquals,
  tessellateIgm,
  type CameraPreset,
  type CameraViewState,
  type MachineBounds,
  type MeshGeometryData,
  type RendererBackendId,
  type StockSimCapability,
  type StockSimEngineId,
  type StockSimQualityPresets,
  type StockSimWorkerClient,
  type ToolpathRenderer,
  type ToolpathRendererProvider,
  type Vec3,
  type ViewerClipPlane,
  type ViewerCoordinateSystem,
  type ViewerDatumInfo,
} from '@kmxcnc/viewer-3d';

interface AvailableStockSimEngine {
  id: Exclude<StockSimEngineId, 'auto'>;
  label: string;
  shortLabel: string;
  description: string;
  capabilities: readonly StockSimCapability[];
  qualityResolutions: StockSimQualityPresets;
  entryUrl?: string;
  pluginId?: string;
}
type CompViewMode = 'both' | 'compensated' | 'original';

export interface Viewer3DPanelProps {
  /** 'run' shows a streamlined operator toolbar for CNC Control; 'cam' shows full Stock, Cut Sim & 3D Model tools. */
  mode?: 'run' | 'cam';
  igm: IgmDocument | null;
  operationAtLine?: (line: number) => string | undefined;
  rawIgm?: IgmDocument | null;
  hasRadiusComp?: boolean;
  compWarnings?: string[];
  machineBounds: MachineBounds;
  coordinateSystem?: ViewerCoordinateSystem;
  datumInfo?: ViewerDatumInfo;
  toolPosition: Vec3;
  toolAxis?: Vec3 | null;
  kinematicsLinks?: Array<[Vec3, Vec3]> | null;
  kinematicsLabel?: string | null;
  rendererBackend?: RendererBackendId;
  highlight: SourceRef | null;
  theme: 'dark' | 'light';
  rotary4thAxis: boolean;
  rotaryRadiusMm?: number;
  activeTool?: IgmTool | null;
  activeToolMesh?: MeshGeometryData | null;
  isRunning?: boolean;
  activeExecSource?: SourceRef | null;
  stockSupport?: PluginDialectStockSupport;
  displayUnit?: 'mm' | 'in';
  onApplyStockToProgram?: (stock: Extract<IgmStock, { type: 'box' | 'cylinder' }>) => void;
  onClearStockFromProgram?: () => void;
  onCreateCamFromStepFace?: (request: StepFaceCamRequest) => void;
  persistedSolids?: readonly IgmSolidRef[];
  onSolidsChange?: (solids: IgmSolidRef[]) => void;
  onActiveModelMeshChange?: (mesh: MeshGeometryData | null) => void;
  docFixtures?: readonly IgmFixture[];
  cadLayers?: readonly IgmLayer[];
  onToggleRotary?: () => void;
  onSelectSource?: (source: SourceRef | null) => void;
  onHoverSource?: (source: SourceRef | null) => void;
}

function detectMeshFormat(filename: string): 'stl' | '3mf' | 'vrml' | 'obj' {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.3mf')) return '3mf';
  if (lower.endsWith('.wrl') || lower.endsWith('.vrml')) return 'vrml';
  if (lower.endsWith('.obj')) return 'obj';
  return 'stl';
}

function sourceRefMatches(a: SourceRef | undefined, b: SourceRef): boolean {
  return sourceRefEquals(a, b);
}

export const Viewer3DPanel: React.FC<Viewer3DPanelProps> = ({
  mode = 'cam',
  igm,
  operationAtLine,
  rawIgm = null,
  hasRadiusComp = false,
  compWarnings = [],
  machineBounds,
  coordinateSystem,
  datumInfo,
  toolPosition,
  toolAxis = null,
  kinematicsLinks = null,
  kinematicsLabel = null,
  rendererBackend = isWebGpuSupported() ? 'native-webgpu' : 'three-webgl',
  highlight,
  theme,
  rotary4thAxis,
  rotaryRadiusMm = 25,
  activeTool = null,
  activeToolMesh = null,
  isRunning = false,
  activeExecSource = null,
  stockSupport,
  displayUnit = 'mm',
  onApplyStockToProgram,
  onClearStockFromProgram,
  onCreateCamFromStepFace,
  persistedSolids,
  onSolidsChange,
  onActiveModelMeshChange,
  docFixtures,
  cadLayers,
  onToggleRotary,
  onSelectSource,
  onHoverSource,
}) => {
  const viewId: Viewer3dViewId = mode === 'run' ? 'cnc' : 'cadcam';
  const initialPrefs = useMemo(() => loadViewer3dPrefs(), []);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const rendererRef = useRef<ToolpathRenderer | null>(null);
  const savedCameraRef = useRef<CameraViewState | null>(initialPrefs.cameras?.[viewId] ?? null);
  const simClientRef = useRef<StockSimWorkerClient | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [hoveredRef, setHoveredRef] = useState<SourceRef | null>(null);
  const [segmentCount, setSegmentCount] = useState(0);
  const [webglError, setWebglError] = useState<string | null>(null);
  const [selectedRendererId, setSelectedRendererId] = useState<RendererBackendId>(
    initialPrefs.rendererId ?? rendererBackend,
  );
  const [rendererNotice, setRendererNotice] = useState<string | null>(null);
  const [rendererEpoch, setRendererEpoch] = useState(0);

  // Stock cut simulation & reference 3D model state (hydrated from localStorage)
  const [showAxes, setShowAxes] = useState(initialPrefs.showAxes ?? true);
  const [cadMode, setCadMode] = useState<CadDisplayMode>(initialPrefs.cadMode ?? 'edges');
  const [cadQuality, setCadQuality] = useState<CadDisplayQuality>(initialPrefs.cadQuality ?? 'medium');
  const [compViewMode, setCompViewMode] = useState<CompViewMode>(
    initialPrefs.compViewMode ?? 'both',
  );
  const [cutSimEnabled, setCutSimEnabled] = useState(initialPrefs.cutSimEnabled ?? false);
  const [camModel, setCamModel] = useState(initialPrefs.camModel);
  const [stockOpacity, setStockOpacity] = useState<number>(initialPrefs.stockOpacity ?? 1);
  const [simEngineId, setSimEngineId] = useState<StockSimEngineId>(
    initialPrefs.simEngineId ?? 'auto',
  );
  const [simQuality, setSimQuality] = useState<SimQuality>(initialPrefs.simQuality ?? 'high');
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [simProgress, setSimProgress] = useState(1);
  const [review, setReview] = useState<{
    entries: ReturnType<typeof collisionReview>; index: number;
  } | null>(null);
  const [clipAxis, setClipAxis] = useState<'off' | 'X' | 'Y' | 'Z'>(initialPrefs.clipAxis ?? 'off');
  const [clipFraction, setClipFraction] = useState(initialPrefs.clipFraction ?? 0.5);
  const [clipFlip, setClipFlip] = useState(initialPrefs.clipFlip ?? false);
  const [stockColorByTool, setStockColorByTool] = useState(initialPrefs.stockColorByTool ?? false);

  useEffect(() => {
    return subscribeViewer3dPrefs((prefs) => {
      if (prefs.rendererId) {
        setSelectedRendererId((prev) => (prev === prefs.rendererId ? prev : prefs.rendererId!));
      }
    });
  }, []);

  useEffect(() => {
    saveViewer3dPrefs({
      rendererId: selectedRendererId,
      cutSimEnabled,
      simEngineId,
      simQuality,
      stockOpacity,
      stockColorByTool,
      clipAxis,
      clipFraction,
      clipFlip,
      showAxes,
      cadMode, cadQuality,
      compViewMode,
    });
  }, [
    selectedRendererId,
    cutSimEnabled,
    simEngineId,
    simQuality,
    stockOpacity,
    stockColorByTool,
    clipAxis,
    clipFraction,
    clipFlip,
    showAxes,
    cadMode, cadQuality,
    compViewMode,
  ]);
  const [compWarningsDismissed, setCompWarningsDismissed] = useState(false);

  const compWarningsKey = compWarnings.join('\n');
  useEffect(() => {
    setCompWarningsDismissed(false);
  }, [compWarningsKey]);

  // Stock definition popover state
  const [stockPopoverOpen, setStockPopoverOpen] = useState(false);
  const [stockDraftDirty, setStockDraftDirty] = useState(false);
  const [stockOverride, setStockOverride] = useState<Extract<
    IgmStock,
    { type: 'box' | 'cylinder' }
  > | null>(null);
  const [stockKind, setStockKind] = useState<'box' | 'cylinder'>('box');
  // Box fields in canonical mm: width/depth/height + min corner in workpiece coordinates
  const [boxW, setBoxW] = useState(100);
  const [boxD, setBoxD] = useState(100);
  const [boxH, setBoxH] = useState(20);
  const [boxMinX, setBoxMinX] = useState(0);
  const [boxMinY, setBoxMinY] = useState(0);
  const [boxMinZ, setBoxMinZ] = useState(-20);
  // Cylinder fields in canonical mm
  const [cylDia, setCylDia] = useState(80);
  const [cylH, setCylH] = useState(25);
  const [cylCx, setCylCx] = useState(0);
  const [cylCy, setCylCy] = useState(0);
  const [cylZTop, setCylZTop] = useState(0);
  const [cylAxis, setCylAxis] = useState<'X' | 'Y' | 'Z'>('Z');

  const effectiveStock: IgmStock | null = stockOverride ?? igm?.stock ?? null;

  const toUiLen = (mm: number): number =>
    Number((displayUnit === 'in' ? mmToInches(mm) : mm).toFixed(displayUnit === 'in' ? 4 : 3));
  const fromUiLen = (val: number): number => {
    if (!Number.isFinite(val)) return 0;
    return displayUnit === 'in' ? inchesToMm(val) : val;
  };

  const syncFormFromStock = (st: IgmStock | null) => {
    if (!st || st.type === 'mesh') return;
    if (st.type === 'box') {
      setStockKind('box');
      setBoxW(Math.max(0.1, st.max.x - st.min.x));
      setBoxD(Math.max(0.1, st.max.y - st.min.y));
      setBoxH(Math.max(0.1, st.max.z - st.min.z));
      setBoxMinX(st.min.x);
      setBoxMinY(st.min.y);
      setBoxMinZ(st.min.z);
    } else if (st.type === 'cylinder') {
      setStockKind('cylinder');
      setCylDia(Math.max(0.1, st.radius * 2));
      setCylH(Math.max(0.1, st.height));
      setCylCx(st.center.x);
      setCylCy(st.center.y);
      setCylZTop(st.center.z + (st.axis === 'Z' ? st.height / 2 : 0));
      setCylAxis(st.axis);
    }
  };

  const buildDraftStock = (): Extract<IgmStock, { type: 'box' | 'cylinder' }> => {
    if (stockKind === 'cylinder') {
      const h = Math.max(0.1, cylH);
      return {
        type: 'cylinder',
        center: { x: cylCx, y: cylCy, z: cylZTop - (cylAxis === 'Z' ? h / 2 : 0) },
        radius: Math.max(0.1, cylDia / 2),
        height: h,
        axis: cylAxis,
      };
    }
    const w = Math.max(0.1, boxW);
    const d = Math.max(0.1, boxD);
    const h = Math.max(0.1, boxH);
    return {
      type: 'box',
      min: { x: boxMinX, y: boxMinY, z: boxMinZ },
      max: { x: boxMinX + w, y: boxMinY + d, z: boxMinZ + h },
    };
  };

  const handleAutoFitStock = () => {
    if (!igm || igm.bounds.empty) return;
    const marginXY = 5;
    const minX = igm.bounds.min.x - marginXY;
    const maxX = igm.bounds.max.x + marginXY;
    const minY = igm.bounds.min.y - marginXY;
    const maxY = igm.bounds.max.y + marginXY;
    const topZ = igm.bounds.min.z < 0 ? 0 : Math.max(igm.bounds.max.z, 10);
    const botZ = Math.min(igm.bounds.min.z - 2, topZ - 10);

    if (stockKind === 'cylinder') {
      const cx = (minX + maxX) / 2;
      const cy = (minY + maxY) / 2;
      const dia = Math.max(10, Math.hypot(maxX - minX, maxY - minY));
      const h = Math.max(5, topZ - botZ);
      setCylDia(Number(dia.toFixed(2)));
      setCylH(Number(h.toFixed(2)));
      setCylCx(Number(cx.toFixed(2)));
      setCylCy(Number(cy.toFixed(2)));
      setCylZTop(Number(topZ.toFixed(2)));
      setCylAxis('Z');
    } else {
      setBoxW(Number(Math.max(10, maxX - minX).toFixed(2)));
      setBoxD(Number(Math.max(10, maxY - minY).toFixed(2)));
      setBoxH(Number(Math.max(5, topZ - botZ).toFixed(2)));
      setBoxMinX(Number(minX.toFixed(2)));
      setBoxMinY(Number(minY.toFixed(2)));
      setBoxMinZ(Number(botZ.toFixed(2)));
    }
    setStockDraftDirty(true);
  };

  const cancelStockPopover = () => {
    setStockOverride(null);
    setStockDraftDirty(false);
    setStockPopoverOpen(false);
  };

  // Live-preview stock edits automatically while the Stock popover is open
  useEffect(() => {
    if (!stockPopoverOpen || !stockDraftDirty) return;
    const timer = window.setTimeout(() => {
      setStockOverride(buildDraftStock());
    }, 150);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    stockPopoverOpen,
    stockDraftDirty,
    stockKind,
    boxW,
    boxD,
    boxH,
    boxMinX,
    boxMinY,
    boxMinZ,
    cylDia,
    cylH,
    cylCx,
    cylCy,
    cylZTop,
    cylAxis,
  ]);

  const onSelectRef = useRef(onSelectSource);
  const onHoverRef = useRef(onHoverSource);
  onSelectRef.current = onSelectSource;
  onHoverRef.current = onHoverSource;

  const hasCutSegments = useMemo(() => {
    if (!igm) return false;
    for (const layer of igm.layers) {
      if (!layer.visible) continue;
      for (const seg of layer.segments) {
        if (seg.kind === 'cut') return true;
      }
    }
    return false;
  }, [igm]);

  // Compute live execution progress from activeExecSource when running
  const liveProgressInfo = useMemo(() => {
    if (!igm || !isRunning || !activeExecSource) return null;
    let total = 0;
    let lastMatched = -1;
    for (const layer of igm.layers) {
      if (!layer.visible) continue;
      for (const seg of layer.segments) {
        if (seg.kind === 'cut' || seg.kind === 'rapid') {
          if (sourceRefMatches(seg.sourceRef, activeExecSource)) {
            lastMatched = total;
          }
          total++;
        }
      }
    }
    if (total === 0 || lastMatched < 0) return null;
    const completed = lastMatched + 1;
    return {
      completed,
      fraction: Math.min(1, Math.max(0, completed / total)),
    };
  }, [igm, isRunning, activeExecSource]);

  const reviewing = !isRunning && cutSimEnabled ? review : null;
  const selectedHit = reviewing?.entries[reviewing.index];
  const effectiveProgress =
    isRunning && liveProgressInfo ? liveProgressInfo.fraction : selectedHit?.progress ?? simProgress;

  const { controller, pluginRegistry } = useCncRuntime();
  const models = useKinematicsModels(pluginRegistry);
  const rotary = useMemo(() => igm && cutSimEnabled ? rotaryCutAxes(igm) : [], [igm, cutSimEnabled]);
  const { selection, cartesian } = useMemo(() => mode === 'cam' && cutSimEnabled
    ? resolveCamModel(models, camModel, rotary, rotary4thAxis)
    : { selection: undefined, cartesian: false },
    [mode, cutSimEnabled, models, camModel, rotary, rotary4thAxis]);
  const preview = useKinematicsModel(pluginRegistry, cutSimEnabled ? selection : undefined);
  const [pluginRev, setPluginRev] = useState(0);
  useEffect(() => pluginRegistry.subscribe(() => setPluginRev((n) => n + 1)), [pluginRegistry]);

  const simEngines = useMemo<AvailableStockSimEngine[]>(() => {
    const byId = new Map<string, AvailableStockSimEngine>();
    for (const eng of listStockSimEngines()) {
      byId.set(eng.id, {
        id: eng.id,
        label: eng.label,
        shortLabel: eng.shortLabel,
        description: eng.description,
        capabilities: eng.capabilities,
        qualityResolutions: eng.qualityResolutions,
      });
    }
    for (const manifest of pluginRegistry.getStockSimManifests()) {
      if (byId.has(manifest.id)) continue;
      byId.set(manifest.id, {
        id: manifest.id,
        label: manifest.label,
        shortLabel: manifest.shortLabel,
        description: manifest.description,
        capabilities: manifest.capabilities,
        qualityResolutions: manifest.qualityResolutions,
        pluginId: manifest.pluginId,
        ...(manifest.entryUrl ? { entryUrl: manifest.entryUrl } : {}),
      });
    }
    return Array.from(byId.values());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pluginRegistry, pluginRev]);
  const [rendererRegistryRev, setRendererRegistryRev] = useState(0);

  // Lazy-load external renderer plugin when selected by the user
  useEffect(() => {
    if (getToolpathRendererProvider(selectedRendererId)) return;
    const manifest = pluginRegistry.getRendererManifests().find((r) => r.id === selectedRendererId);
    if (!manifest) return;
    let cancelled = false;
    setRendererNotice(`Loading ${manifest.shortLabel} renderer plugin…`);
    void pluginRegistry
      .loadRenderer(selectedRendererId)
      .then((loaded) => {
        if (cancelled) return;
        if (loaded) {
          registerToolpathRenderer(loaded as unknown as ToolpathRendererProvider);
          setRendererRegistryRev((n) => n + 1);
        } else {
          setRendererNotice(`Renderer plugin "${manifest.shortLabel}" failed to load; using WebGL.`);
          setSelectedRendererId('three-webgl');
        }
      })
      .catch((err) => {
        if (cancelled) return;
        const msg = err instanceof Error ? err.message : String(err);
        setRendererNotice(`${manifest.shortLabel} failed to load (${msg}); using WebGL.`);
        setSelectedRendererId('three-webgl');
      });
    return () => {
      cancelled = true;
    };
  }, [selectedRendererId, pluginRegistry, pluginRev]);

  const wrappingEngineId = useMemo(() => rotary4thAxis && igm
    ? resolveAutoStockSimEngineId(igm, {
        rotaryAxisA: { enabled: true, radiusMm: Math.max(1, rotaryRadiusMm) },
      }) : undefined, [igm, rotary4thAxis, rotaryRadiusMm]);
  const undercuts = useMemo(() => !!igm && usesUndercut(igm, undefined, activeTool), [igm, activeTool]);
  const resolvedSimEngine = useMemo(() => {
    const rendererSupportsGpuVolume =
      typeof rendererRef.current?.getGpuDevice === 'function' &&
      typeof rendererRef.current?.setSdfVolume === 'function';

    if (simEngineId === 'auto') {
      if (undercuts && !rotary4thAxis) {
        const volume = simEngines.filter(e => e.capabilities.includes('undercuts') &&
          (!selection || e.capabilities.includes('tool-pose')));
        const engine = (rendererSupportsGpuVolume && volume.find(e => e.capabilities.includes('gpu-volume'))) ||
          volume.find(e => !e.capabilities.includes('gpu-volume'));
        if (engine) return engine;
      }
      if (selection && !cartesian) {
        const compatible = simEngines.find(e => e.capabilities.includes('tool-pose') &&
          !e.capabilities.includes('gpu-volume'));
        if (compatible) return compatible;
      }
      const resolvedId = wrappingEngineId ?? 'heightmap-25d';

      // Prefer a capability-advertised direct GPU volume engine (e.g. WebGPU Raymarching)
      // whenever the active renderer supports zero-readback GPU volumes, except for
      // specialized 4th-axis cylindrical rotary A projection.
      if (!rotary4thAxis && rendererSupportsGpuVolume) {
        const gpuVolumeEngine = simEngines.find((e) => e.capabilities.includes('gpu-volume') &&
          (!selection || e.capabilities.includes('tool-pose')));
        if (gpuVolumeEngine) return gpuVolumeEngine;
      }

      return simEngines.find((e) => e.id === resolvedId) ?? simEngines[0]!;
    }
    const chosen = simEngines.find((e) => e.id === simEngineId) ?? simEngines[0]!;
    if (selection && !cartesian) return chosen;
    // If a GPU-volume-only engine is selected on a non-WebGPU renderer (e.g. Three.js WebGL),
    // cleanly delegate to a registered 3D CPU engine supporting undercuts (e.g. voxel-sdf-3d)
    // instead of coupling external plugins to each other.
    if (chosen.capabilities.includes('gpu-volume') && !rendererSupportsGpuVolume) {
      const cpu3dFallback =
        simEngines.find(
          (e) => !e.capabilities.includes('gpu-volume') && e.capabilities.includes('undercuts'),
        ) ?? simEngines.find((e) => !e.capabilities.includes('gpu-volume'));
      if (cpu3dFallback) return cpu3dFallback;
    }
    return chosen;
  }, [selection, cartesian, simEngineId, wrappingEngineId, rotary4thAxis, simEngines, rendererEpoch, undercuts]);
  // The built-in heightmap implements fixed XYZ directly, without a pose evaluator.
  const fixedXYZ = cartesian && resolvedSimEngine.id === 'heightmap-25d';
  const entryUrl = models.find(m => m.pluginId === selection?.pluginId && m.id === selection.id)?.entryUrl;
  const poseModel = useMemo(() => !fixedXYZ && selection && entryUrl ? { ...selection, entryUrl } : undefined,
    [fixedXYZ, selection, entryUrl]);
  const evaluatePose = useMemo(() => {
    const { model, params } = preview;
    if (fixedXYZ || !model?.capabilities.toolPose || model.capabilities.input !== 'workpiece-tip') return;
    return (position: Parameters<typeof model.getToolPose>[0]) => model.getToolPose({ ...position }, params);
  }, [fixedXYZ, preview.model, preview.params]);
  const axisError = rotaryModelError(rotary, selection ? preview.model?.capabilities.axes
    : rotary4thAxis ? [{ name: 'a', kind: 'rotary' }] : []);
  const blocked = undercuts && rotary4thAxis ? 'Undercuts cannot use cylindrical wrapping. Select a rotary model.'
    : undercuts && !resolvedSimEngine.capabilities.includes('undercuts')
      ? 'T-slot and dovetail tools require a volume engine. Choose Auto or enable a 3D simulator.'
    : mode !== 'cam' ? axisError
    : rotary4thAxis ? axisError ?? (resolvedSimEngine.id === wrappingEngineId ? undefined
      : simEngineId === 'auto' ? 'Cylindrical A engine unavailable.' : 'Choose Auto for cylindrical A wrapping.')
    : !selection ? axisError ?? 'Cartesian XYZ model unavailable. Select a simulation model.'
    : fixedXYZ ? undefined
    : !poseModel || preview.status !== 'ready' ? `Simulation model: ${poseModel ? preview.status : 'unavailable'}`
    : axisError ? axisError
    : resolvedSimEngine.capabilities.includes('gpu-volume') &&
      (!rendererRef.current?.getGpuDevice || !rendererRef.current?.setSdfVolume)
      ? 'Select a WebGPU renderer or choose Auto for this model.'
    : (!cartesian && simEngineId !== 'auto' && simEngineId !== resolvedSimEngine.id) ||
      !resolvedSimEngine.capabilities.includes('tool-pose') || !evaluatePose
      ? 'Choose Auto for this model or enable cylindrical A wrapping.' : undefined;

  // Mount pluggable ToolpathRenderer (built-in WebGPU default / lazy external WebGL fallback)
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;

    // If the selected external renderer (e.g. lazy Three.js WebGL fallback) is still loading, wait cleanly
    if (
      !getToolpathRendererProvider(selectedRendererId) &&
      (!isWebGpuSupported() || selectedRendererId === 'three-webgl')
    ) {
      setWebglError(null);
      setRendererNotice(`Loading ${selectedRendererId === 'three-webgl' ? 'WebGL' : selectedRendererId} renderer…`);
      return;
    }

    let renderer: ToolpathRenderer | null = null;
    try {
      const created = createToolpathRenderer(selectedRendererId, {
        theme,
        antialias: true,
        onBackendError: (err) => {
          setRendererNotice(`${selectedRendererId} init failed (${err.message}); falling back to WebGL.`);
          if (selectedRendererId !== 'three-webgl') {
            setSelectedRendererId('three-webgl');
          }
        },
      });
      renderer = created.renderer;
      renderer.mount(el);
      if (savedCameraRef.current) {
        renderer.setCameraState?.(savedCameraRef.current);
      }
      rendererRef.current = renderer;
      setWebglError(null);
      setRendererNotice(created.fallbackReason ?? null);
      setRendererEpoch((n) => n + 1);
    } catch (err) {
      setWebglError(err instanceof Error ? err.message : '3D renderer initialization failed');
      return;
    }

    simClientRef.current = createStockSimWorkerClient();

    const unsubSelect = renderer.onSelect((src) => {
      onSelectRef.current?.(src);
    });
    const unsubHover = renderer.onHover((src) => {
      setHoveredRef(src);
      onHoverRef.current?.(src);
    });

    let cameraSaveTimer: number | null = null;
    const unsubCamera = renderer.onCameraChange?.(() => {
      if (cameraSaveTimer !== null) window.clearTimeout(cameraSaveTimer);
      cameraSaveTimer = window.setTimeout(() => {
        cameraSaveTimer = null;
        const snap = renderer?.getCameraState?.();
        if (snap) {
          savedCameraRef.current = snap;
          saveViewer3dCamera(viewId, snap);
        }
      }, 250);
    });

    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect && rect.width > 0 && rect.height > 0) {
        renderer?.resize(rect.width, rect.height);
      }
    });
    ro.observe(el);

    return () => {
      if (cameraSaveTimer !== null) window.clearTimeout(cameraSaveTimer);
      ro.disconnect();
      unsubSelect();
      unsubHover();
      unsubCamera?.();
      simClientRef.current?.dispose();
      simClientRef.current = null;
      const snap = renderer?.getCameraState?.();
      if (snap) {
        savedCameraRef.current = snap;
        saveViewer3dCamera(viewId, snap);
      }
      renderer?.unmount();
      rendererRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedRendererId, rendererRegistryRev]);

  // Theme sync
  useEffect(() => {
    rendererRef.current?.setTheme?.(theme, VIEWER_THEME_PALETTES[theme]);
  }, [theme, rendererEpoch]);

  // Machine bounds sync
  useEffect(() => {
    rendererRef.current?.setMachineBounds(machineBounds);
  }, [machineBounds, rendererEpoch]);

  // Coordinate system orientation sync
  useEffect(() => {
    if (!coordinateSystem) return;
    rendererRef.current?.setCoordinateSystem?.(coordinateSystem);
  }, [
    coordinateSystem?.xDir,
    coordinateSystem?.yDir,
    coordinateSystem?.zDir,
    coordinateSystem?.primaryPlane,
    rendererEpoch,
  ]);

  // Axes & datum visibility toggle
  useEffect(() => {
    rendererRef.current?.setAxesVisible?.(showAxes);
  }, [showAxes, rendererEpoch]);

  // Datum markers (G53 Machine Zero + active Work Coordinate System Zero)
  useEffect(() => {
    if (!datumInfo) return;
    rendererRef.current?.setDatumInfo?.(datumInfo);
  }, [
    datumInfo?.workLabel,
    datumInfo?.machineZeroInWork.x,
    datumInfo?.machineZeroInWork.y,
    datumInfo?.machineZeroInWork.z,
    datumInfo?.visible,
    rendererEpoch,
  ]);

  // Select which IGM document to render in 3D based on radius compensation view mode
  const displayIgm = useMemo<IgmDocument | null>(() => {
    if (!igm) return null;
    if (!hasRadiusComp) return igm;
    if (compViewMode === 'original') {
      const hasProgrammedLayer = igm.layers.some(
        (layer) => layer.id === PROGRAMMED_CONTOUR_LAYER_ID && layer.segments.length > 0,
      );
      if (hasProgrammedLayer) {
        return {
          ...igm,
          layers: igm.layers.map((layer) =>
            layer.id === PROGRAMMED_CONTOUR_LAYER_ID || layer.role === 'reference'
              ? { ...layer, visible: true }
              : { ...layer, visible: false },
          ),
        };
      }
      if (rawIgm) {
        return {
          ...rawIgm,
          layers: rawIgm.layers.map((layer) => ({
            ...layer,
            segments: layer.segments.map((seg) =>
              seg.kind === 'cut' ? { ...seg, kind: 'geometry' as const } : seg,
            ),
          })),
        };
      }
    }
    if (compViewMode === 'compensated') {
      return {
        ...igm,
        layers: igm.layers.map((layer) =>
          layer.id === PROGRAMMED_CONTOUR_LAYER_ID ? { ...layer, visible: false } : layer,
        ),
      };
    }
    return igm; // 'both': compensated toolpath (cyan cut) + programmed-contour overlay (violet geometry)
  }, [igm, rawIgm, hasRadiusComp, compViewMode]);

  // Tessellate IGM -> RenderSceneData
  useEffect(() => {
    const renderer = rendererRef.current;
    if (!renderer || !displayIgm) return;
    const sceneData = tessellateIgm(displayIgm, {
      arcToleranceMm: 0.015,
      rotaryAxisA: rotary4thAxis
        ? { enabled: true, radiusMm: Math.max(1, rotaryRadiusMm) }
        : { enabled: false, radiusMm: rotaryRadiusMm },
    });
    renderer.setScene(sceneData);
    setSegmentCount(sceneData.totalSegments);
  }, [displayIgm, rotary4thAxis, rotaryRadiusMm, rendererEpoch]);

  // Resolve active tool & interpolated 3D position while scrubbing cut simulation,
  // and fall back to the first visible cut tool when activeTool is null (e.g. op 1 disabled)
  const visibleCutSegments = useMemo(() => {
    if (!igm) return [];
    const out: IgmDocument['layers'][number]['segments'] = [];
    for (const layer of igm.layers) {
      if (!layer.visible) continue;
      for (const seg of layer.segments) {
        if (seg.kind === 'cut') out.push(seg);
      }
    }
    return out;
  }, [igm]);

  const scrubToolState = useMemo(() => {
    const { toolMap, fallbackTool } = simulationTools(igm?.tools, undefined, activeTool ?? undefined);

    if (!cutSimEnabled || isRunning || visibleCutSegments.length === 0) {
      return {
        tool: activeTool ?? igm?.tools?.[0] ?? null,
        position: null as Vec3 | null,
      };
    }

    const { index: segIdx, fraction: frac } = cutProgress(visibleCutSegments.length, effectiveProgress);

    const seg = visibleCutSegments[segIdx]!;
    const segTool =
      (seg.toolNumber !== undefined ? toolMap.get(seg.toolNumber) : undefined) ??
      fallbackTool;

    if (seg.type === 'point') return { tool: segTool, position: seg.start };
    const motion = seg.type === 'arc' ? preparePreviewArc(seg) : prepareMotion(seg);
    const position = evaluateMotion(motion, frac);
    const plungeWarning = cartesian && !rotary4thAxis && frac > 0
      ? centerPlungeWarning(segTool, seg, effectiveStock) : undefined;
    return { tool: segTool, position, plungeWarning };
  }, [igm, visibleCutSegments, cutSimEnabled, isRunning, effectiveProgress, activeTool, cartesian, rotary4thAxis, effectiveStock]);

  const displayedTool = scrubToolState.tool;
  const scrubPose = useMemo(() => {
    const position = scrubToolState.position;
    if (!position || blocked) return;
    if (rotary4thAxis) return cylindricalPose(position, Math.max(1, rotaryRadiusMm));
    try { return evaluatePose?.(position); } catch { return; }
  }, [scrubToolState.position, blocked, rotary4thAxis, rotaryRadiusMm, evaluatePose]);
  const displayedToolPosition = scrubPose?.tip ?? scrubToolState.position ?? toolPosition;

  const { activeToolProfile, displayedToolMesh, allToolProfiles } = useToolProfiles({
    storage: controller.getStorage(),
    igm,
    activeTool,
    activeToolMesh,
    displayedTool,
    cutSimEnabled,
  });

  const {
    loadedModel,
    display, displayStatus,
    exportOriginalStep,
    selectedFaceId,
    setSelectedFaceId,
    selectedFaceInfo,
    matchingHoleGroup,
    extractSelectedFaceContours,
    modelError,
    isDragOverModel,
    handleFileInputChange: handleLoad3dFile,
    handleDragOver: handleViewportDragOver,
    handleDragLeave: handleViewportDragLeave,
    handleDrop: handleViewportDrop,
    clearLoadedModel,
    clearModelError,
    buildAutoStockFromModel,
    hasSetupTransform,
    alignSelectedFaceAsTop,
    rotateModelAxis,
    applyModelDatum,
    resetModelSetup,
  } = use3dModelLoader({
    cadQuality,
    enabled: mode === 'cam',
    pluginRegistry,
    persistedSolids: persistedSolids ?? igm?.solids,
    onSolidsChange,
  });

  useEffect(() => {
    onActiveModelMeshChange?.(loadedModel?.geometry ?? null);
  }, [loadedModel?.geometry, onActiveModelMeshChange]);

  useEffect(() => {
    rendererRef.current?.setTool?.(displayedTool, displayedToolMesh);
  }, [displayedTool, displayedToolMesh, rendererEpoch]);

  useEffect(() => {
    rendererRef.current?.setStockOpacity?.(cutSimEnabled ? stockOpacity : 0.18);
  }, [stockOpacity, cutSimEnabled, rendererEpoch]);

  // Compute stock axis range & sync optional live cross-section clip plane to active renderer
  const clipRange = useMemo((): [number, number] => {
    const s = effectiveStock;
    if (s?.type === 'box') {
      if (clipAxis === 'X') return [Math.min(s.min.x, s.max.x), Math.max(s.min.x, s.max.x)];
      if (clipAxis === 'Y') return [Math.min(s.min.y, s.max.y), Math.max(s.min.y, s.max.y)];
      return [Math.min(s.min.z, s.max.z), Math.max(s.min.z, s.max.z)];
    }
    if (s?.type === 'cylinder') {
      const halfH = s.height * 0.5;
      const r = s.radius;
      if (clipAxis === 'X') return s.axis === 'X' ? [s.center.x - halfH, s.center.x + halfH] : [s.center.x - r, s.center.x + r];
      if (clipAxis === 'Y') return s.axis === 'Y' ? [s.center.y - halfH, s.center.y + halfH] : [s.center.y - r, s.center.y + r];
      return s.axis === 'Z' ? [s.center.z - halfH, s.center.z + halfH] : [s.center.z - r, s.center.z + r];
    }
    const b = igm?.bounds;
    if (b && !b.empty) {
      if (clipAxis === 'X') return [b.min.x - 5, b.max.x + 5];
      if (clipAxis === 'Y') return [b.min.y - 5, b.max.y + 5];
      return [Math.min(b.min.z - 2, -10), Math.max(b.max.z, 0)];
    }
    return [-50, 50];
  }, [effectiveStock, igm?.bounds, clipAxis]);

  const activeClipPlane = useMemo<ViewerClipPlane | null>(() => {
    if (!cutSimEnabled || clipAxis === 'off') return null;
    const [lo, hi] = clipRange;
    return {
      axis: clipAxis,
      positionMm: lo + (hi - lo) * clipFraction,
      flip: clipFlip,
    };
  }, [cutSimEnabled, clipAxis, clipRange, clipFraction, clipFlip]);

  useEffect(() => {
    rendererRef.current?.setClipPlane?.(activeClipPlane);
  }, [activeClipPlane, rendererEpoch]);

  useEffect(() => {
    rendererRef.current?.setStockColorByTool?.(stockColorByTool);
  }, [stockColorByTool, rendererEpoch]);

  useEffect(() => {
    rendererRef.current?.setToolPosition(displayedToolPosition);
  }, [displayedToolPosition, rendererEpoch]);

  // Live telemetry belongs to the live marker only, never to a scrubbed NC position.
  const showingLiveMarker = scrubToolState.position === null;
  useEffect(() => {
    rendererRef.current?.setToolAxis?.(showingLiveMarker ? toolAxis : scrubPose?.axis ?? null);
  }, [showingLiveMarker, scrubPose, toolAxis, rendererEpoch]);

  useEffect(() => {
    rendererRef.current?.setKinematicsLinks?.(showingLiveMarker ? kinematicsLinks : null);
  }, [showingLiveMarker, kinematicsLinks, rendererEpoch]);

  // Highlighted sourceRef (active execution line or selected line)
  useEffect(() => {
    rendererRef.current?.setHighlight(selectedHit?.hit.source ?? highlight);
  }, [highlight, selectedHit, rendererEpoch]);

  const [stepMenuOpen, setStepMenuOpen] = useState(false);

  // Stock material-removal simulation (direct WebGPU raymarching or Web Worker mesh sim) + STL export
  const {
    simulating,
    simError,
    simProgressPct,
    simMesh,
    simCollisions,
    simToolLegend,
    exportingStl,
    handleExportCutSimStl,
    exportingStep,
    exportStepPct,
    exportStepStatus,
    stepFidelity,
    setStepFidelity,
    cancelExportCutSimStep,
    handleExportCutSimStep,
  } = useStockSimulation({
    cutSimEnabled: cutSimEnabled && !blocked,
    poseModel,
    evaluatePose,
    igm,
    hasCutSegments,
    rendererRef,
    simClientRef,
    pluginRegistry,
    resolvedSimEngine,
    simEngineId,
    simQuality,
    isScrubbing,
    effectiveProgress,
    effectiveStock,
    activeTool,
    activeToolProfile,
    allToolProfiles,
    rotary4thAxis,
    rotaryRadiusMm,
    rendererEpoch,
  });

  // Parametric machine vise fixture (auto-clamps to active stock) + analytical tool/holder crash checks
  const {
    viseEnabled,
    setViseEnabled,
    viseConfig,
    updateViseConfig,
    fixtureCollisions,
    fixtureChecksUnavailable,
    fixtureError,
  } = useViewerFixture({
    rendererRef,
    rendererReady: rendererEpoch > 0,
    doc: igm,
    docFixtures,
    cadLayers,
    stock: effectiveStock,
    tools: igm?.tools,
    defaultTool: activeTool ?? undefined,
    progress: effectiveProgress,
    unsupportedFrame: rotary4thAxis || rotary.length > 0,
  });

  // Keep the checked list while a shorter prefix is being recomputed.
  // Live execution always owns the highlight and position.
  useEffect(() => setReview(null), [igm, effectiveStock, activeTool, resolvedSimEngine.id,
    simQuality, isRunning, cutSimEnabled, viseConfig, viseEnabled, camModel, rotary4thAxis, rotaryRadiusMm]);
  const entries = useMemo(() => reviewing?.entries ??
    collisionReview(igm, [...simCollisions, ...fixtureCollisions], simProgress, operationAtLine),
    [reviewing, igm, simCollisions, fixtureCollisions, simProgress, operationAtLine]);
  const selectHit = (index: number) => {
    if (isRunning || !entries.length) return;
    const next = (index + entries.length) % entries.length;
    setReview({ entries, index: next });
    const source = entries[next]?.hit.source;
    onSelectSource?.(source ?? null);
  };

  // Sync stock / carved billet to ToolpathRenderer (reference model uses dedicated channel when supported)
  useEffect(() => {
    const renderer = rendererRef.current;
    if (!renderer?.setStock) return;
    const hasDedicatedRefChannel = typeof renderer.setReferenceModel === 'function';

    if (cutSimEnabled && simMesh) {
      renderer.setStock(
        effectiveStock ?? { type: 'mesh', sourceFile: 'cut-sim', format: 'stl' },
        simMesh,
      );
    } else if (!hasDedicatedRefChannel && loadedModel) {
      renderer.setStock(
        {
          type: 'mesh',
          sourceFile: loadedModel.filename,
          format: detectMeshFormat(loadedModel.filename),
        },
        loadedModel.geometry,
      );
    } else if (effectiveStock) {
      renderer.setStock(effectiveStock, null);
    } else {
      renderer.setStock(null, null);
    }
  }, [cutSimEnabled, simMesh, loadedModel, effectiveStock, rendererEpoch]);

  // Subscribe to B-Rep face clicks on the active renderer
  useEffect(() => {
    const renderer = rendererRef.current;
    if (!renderer?.onSelectFace) return;
    return renderer.onSelectFace((faceId) => {
      setSelectedFaceId(faceId);
    });
  }, [rendererEpoch, setSelectedFaceId]);

  const supportsCadEdges = rendererRef.current?.supportsCadEdges === true;
  const wireCapable = supportsCadEdges && rendererRef.current?.supportsCadWireframe === true;
  const hasEdges = supportsCadEdges && !!display?.edges?.kinds.length;
  const mode3d = cadMode === 'mesh' && wireCapable && loadedModel?.solidId ? 'mesh'
    : cadMode === 'wireframe' && wireCapable && hasEdges ? 'wireframe'
    : cadMode === 'edges' && hasEdges ? 'edges' : 'shaded';
  const diagnostic = useMeshLines(mode3d === 'mesh' ? display?.geometry : undefined);
  const edgeLines = useMemo(() => {
    const contours = supportsCadEdges && display?.edges
      ? cadEdgeLines(display.edges, selectedFaceId, mode3d === 'edges' || mode3d === 'wireframe', mode3d === 'wireframe')
      : undefined;
    return diagnostic?.lines
      ? { normal: diagnostic.lines, selected: contours?.selected ?? new Float32Array() }
      : contours;
  }, [supportsCadEdges, display?.edges, selectedFaceId, mode3d, diagnostic]);
  // Keep the Cut Sim overlay translucent, but occlude rear edges in the CAD view.
  useEffect(() => {
    rendererRef.current?.setReferenceModel?.(display?.geometry ?? null, {
      linesOnly: mode3d === 'wireframe' || !!diagnostic?.lines,
      opacity: loadedModel?.solidId && !cutSimEnabled ? 1 : 0.45,
      selectedFaceId,
      edgeLines,
    });
  }, [loadedModel, display, mode3d, diagnostic, selectedFaceId, edgeLines, cutSimEnabled, rendererEpoch]);

  // Sync executed toolpath progress overlay
  useEffect(() => {
    const renderer = rendererRef.current;
    if (!renderer?.setExecutedProgress) return;

    if (isRunning && liveProgressInfo) {
      renderer.setExecutedProgress(liveProgressInfo.completed);
    } else if (cutSimEnabled && segmentCount > 0) {
      renderer.setExecutedProgress(Math.round(effectiveProgress * segmentCount));
    } else {
      renderer.setExecutedProgress(null);
    }
  }, [isRunning, liveProgressInfo, cutSimEnabled, effectiveProgress, segmentCount, rendererEpoch]);

  const applyPreset = (preset: CameraPreset) => {
    rendererRef.current?.setCameraPreset(preset);
  };

  return (
    <div
      onDragOver={handleViewportDragOver}
      onDragLeave={handleViewportDragLeave}
      onDrop={handleViewportDrop}
      className={`relative flex h-full w-full flex-col overflow-hidden bg-[var(--bg-app)] ${
        isDragOverModel ? 'ring-2 ring-inset ring-emerald-400/80' : ''
      }`}
    >
      {isDragOverModel && (
        <div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center bg-emerald-500/10 backdrop-blur-[1px]">
          <div className="rounded-lg border border-dashed border-emerald-400 bg-[var(--bg-panel)]/95 px-4 py-2.5 text-xs font-semibold text-emerald-300 shadow-lg">
            Drop 3D reference model (.step, .stp, .stl, .3mf, .wrl, .obj)
          </div>
        </div>
      )}
      {/* Hidden 3D model file input */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".step,.stp,.stl,.3mf,.wrl,.vrml,.obj"
        className="hidden"
        onChange={handleLoad3dFile}
      />

      {/* Floating Toolbar & Non-Overlapping Notice Stack */}
      <div className="pointer-events-none absolute left-2 right-2 top-2 z-10 flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="pointer-events-auto flex items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-panel)]/90 p-1 shadow backdrop-blur-sm">
          {(['top', 'front', 'iso', 'fit'] as const).map((preset) => (
            <button
              key={preset}
              type="button"
              onClick={() => applyPreset(preset)}
              className="rounded px-2 py-1 text-[11px] font-bold uppercase tracking-wider text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              {preset === 'fit' ? (
                <span className="inline-flex items-center gap-1">
                  <Maximize2 className="h-3 w-3" /> Fit
                </span>
              ) : (
                preset
              )}
            </button>
          ))}
        </div>

        <div className="pointer-events-auto flex flex-wrap items-center gap-1.5">
          {/* Axes & Datum Overlay Toggle */}
          <button
            type="button"
            onClick={() => setShowAxes((v) => !v)}
            title="Toggle coordinate axes (+X/+Y/+Z) and datum markers (G53 / G54)"
            className={`flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-semibold backdrop-blur-sm transition ${
              showAxes
                ? 'border-sky-400/60 bg-sky-500/20 text-sky-300'
                : 'border-[var(--border-default)] bg-[var(--bg-panel)]/90 text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Axis3d className="h-3.5 w-3.5" />
            Axes
          </button>

          {/* Cutter Radius Comp View Toggle (Both / Comp / Original) */}
          {hasRadiusComp && (
            <div
              className="flex items-center overflow-hidden rounded-md border border-emerald-400/50 bg-[var(--bg-panel)]/90 text-[11px] font-semibold backdrop-blur-sm"
              title="Toggle programmed contour vs cutter radius compensated path (G41/G42 / RL/RR)"
            >
              {(
                [
                  { id: 'both', label: 'Comp+Orig' },
                  { id: 'compensated', label: 'Comp' },
                  { id: 'original', label: 'Orig' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setCompViewMode(opt.id)}
                  className={`px-2 py-1 transition ${
                    compViewMode === opt.id
                      ? 'bg-emerald-500/25 text-emerald-300'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          )}

          {/* Stock, Cut Sim, Renderer & 3D Reference Model tools (CAM verification mode only) */}
          {mode === 'cam' && (
            <>
              {/* Stock Popover Trigger */}
              <button
                type="button"
                onClick={() => {
                  if (stockPopoverOpen) {
                    cancelStockPopover();
                  } else {
                    syncFormFromStock(effectiveStock);
                    setStockDraftDirty(false);
                    setStockPopoverOpen(true);
                  }
                }}
                title="Define Stock / Blank (for Cut Sim & NC output)"
                className={`flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-semibold backdrop-blur-sm transition ${
                  stockPopoverOpen || effectiveStock
                    ? 'border-amber-400/60 bg-amber-500/20 text-amber-300'
                    : 'border-[var(--border-default)] bg-[var(--bg-panel)]/90 text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Box className="h-3.5 w-3.5" />
                Stock
              </button>

              {/* Stock / Cut Sim Toggle */}
              <button
                type="button"
                disabled={!hasCutSegments}
                onClick={() => setCutSimEnabled((v) => !v)}
                title={
                  hasCutSegments
                    ? 'Toggle 3D Stock & Cut Removal Simulation'
                    : 'Load a program with cut moves to simulate material removal'
                }
                className={`flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-semibold backdrop-blur-sm transition disabled:cursor-not-allowed disabled:opacity-45 ${
                  cutSimEnabled
                    ? 'border-emerald-400/60 bg-emerald-500/20 text-emerald-300'
                    : 'border-[var(--border-default)] bg-[var(--bg-panel)]/90 text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                {simulating ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Cuboid className="h-3.5 w-3.5" />
                )}
                Cut Sim
                {simulating && simProgressPct !== null && simProgressPct < 100 && (
                  <span className="font-mono-tabular text-[10px] opacity-85">{simProgressPct}%</span>
                )}
              </button>

              {/* Cut Sim Engine & Quality Selectors */}
              {cutSimEnabled && (
                <>
                  {rotary4thAxis ? <span className="text-xs">Cylindrical A wrapping</span> :
                    <KinematicsDialog label="Simulation model" models={models} value={selection}
                      emptyLabel={rotary.length ? 'Select rotary model' : 'Default (Cartesian XYZ)'}
                      onChange={camModel => { setCamModel(camModel); saveViewer3dPrefs({ camModel }); }} />}
                  <select
                    aria-label="Cut simulation engine"
                    value={simEngineId}
                    onChange={(e) => setSimEngineId(e.target.value as StockSimEngineId)}
                    title={resolvedSimEngine.description}
                    className="rounded-md border border-emerald-400/50 bg-[var(--bg-panel)]/90 px-1.5 py-1 text-[11px] font-semibold text-emerald-300 backdrop-blur-sm"
                  >
                    <option value="auto">Auto ({resolvedSimEngine.shortLabel})</option>
                    {simEngines.map((eng) => (
                      <option key={eng.id} value={eng.id}>
                        {eng.label}
                      </option>
                    ))}
                  </select>

                  <select
                    aria-label="Cut simulation quality"
                    value={simQuality}
                    onChange={(e) => setSimQuality(e.target.value as SimQuality)}
                    title="Cut simulation grid resolution (auto-uses fast preview while scrubbing)"
                    className="rounded-md border border-emerald-400/50 bg-[var(--bg-panel)]/90 px-1.5 py-1 text-[11px] font-semibold text-emerald-300 backdrop-blur-sm"
                  >
                    <option value="fast">Fast ({resolvedSimEngine.qualityResolutions.fast})</option>
                    <option value="high">High ({resolvedSimEngine.qualityResolutions.high})</option>
                    <option value="ultra">Ultra ({resolvedSimEngine.qualityResolutions.ultra})</option>
                  </select>

                  <label
                    title="Stock opacity (applies to both WebGL and WebGPU renderers)"
                    className="flex items-center gap-1.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-panel)]/90 px-2 py-1 text-[10px] font-semibold text-[var(--text-secondary)] backdrop-blur-sm"
                  >
                    <span>Stock</span>
                    <input
                      type="range"
                      aria-label="Stock opacity"
                      min={20}
                      max={100}
                      step={5}
                      value={Math.round(stockOpacity * 100)}
                      onChange={(e) => setStockOpacity(Number(e.target.value) / 100)}
                      className="h-1 w-14 cursor-pointer accent-emerald-400"
                    />
                    <span className="w-7 text-right font-mono-tabular">
                      {Math.round(stockOpacity * 100)}%
                    </span>
                  </label>
                </>
              )}

              {/* Load 3D Reference Model (.step / .stl / .3mf / .wrl / .obj) */}
              {loadedModel ? (
                <div className="flex items-center gap-1 rounded-md border border-cyan-400/50 bg-cyan-500/15 px-2 py-1 text-[11px] font-semibold text-cyan-300 backdrop-blur-sm">
                  <span className="max-w-[110px] truncate" title={loadedModel.filename}>
                    {loadedModel.filename}
                  </span>
                  {loadedModel.solidId && loadedModel.blobId && (
                    <button
                      type="button"
                      onClick={() => void exportOriginalStep()}
                      title="Export original CAD model in file coordinates, without setup transforms or cuts"
                      className="inline-flex items-center gap-1 rounded border border-cyan-400/40 px-1.5 py-0.5 text-[10px] hover:bg-cyan-500/35"
                    >
                      <Download className="h-3 w-3" /> Original STEP
                    </button>
                  )}
                  {loadedModel.solidId && (hasEdges || wireCapable) && (
                    <select aria-label="STEP display mode" value={mode3d}
                      className="rounded border border-cyan-400/40 bg-inherit text-[10px]"
                      onChange={e => setCadMode(e.target.value as CadDisplayMode)}>
                      <option value="shaded">Shaded</option>
                      {hasEdges && <option value="edges">Shaded with Edges</option>}
                      {hasEdges && wireCapable && <option value="wireframe">Wireframe</option>}
                      {wireCapable && <option value="mesh">Mesh</option>}
                    </select>
                  )}
                  {loadedModel.displayKernel?.tessellateDisplay && rendererRef.current?.setReferenceModel && (
                    <select aria-label="STEP display quality" title="Display only — does not affect CAM or export"
                      className="rounded border border-cyan-400/40 bg-inherit text-[10px]" value={cadQuality}
                      onChange={e => setCadQuality(e.target.value as CadDisplayQuality)}>
                      <option value="low">Low</option>
                      <option value="medium">Medium</option>
                      <option value="high">High</option>
                    </select>
                  )}
                  {displayStatus || (diagnostic && !diagnostic.lines && 'Mesh unavailable — showing Shaded')}
                  <ModelSetupControls
                    hasTransform={hasSetupTransform}
                    onRotateAxis={rotateModelAxis}
                    onApplyDatum={applyModelDatum}
                    onReset={resetModelSetup}
                  />
                  {loadedModel.bounds && (
                    <button
                      type="button"
                      onClick={() => {
                        const autoBox = buildAutoStockFromModel(2, 0, 1);
                        if (autoBox) {
                          setStockOverride(autoBox);
                          if (onApplyStockToProgram) {
                            onApplyStockToProgram(autoBox);
                          }
                        }
                      }}
                      title="Set stock box around 3D model bounds (+2 mm XY, +1 mm bottom)"
                      className="rounded border border-cyan-400/40 bg-cyan-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-cyan-200 transition hover:bg-cyan-500/35"
                    >
                      Auto-Stock
                    </button>
                  )}
                  {onCreateCamFromStepFace && (
                    <>
                      <button
                        type="button"
                        onClick={() =>
                          onCreateCamFromStepFace({
                            kind: 'surface-rough',
                            mesh: loadedModel.geometry,
                            modelName: loadedModel.filename,
                          })
                        }
                        title="Generate Z-Level Waterline 3D Roughing (+0.3 mm allowance) over the entire 3D model"
                        className="rounded border border-orange-400/45 bg-orange-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-orange-200 transition hover:bg-orange-500/35"
                      >
                        3D Rough
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          onCreateCamFromStepFace({
                            kind: 'surface-finish',
                            mesh: loadedModel.geometry,
                            modelName: loadedModel.filename,
                          })
                        }
                        title="Generate Parallel Ball-Endmill 3D Drop-Cutter Finishing over the entire 3D model"
                        className="rounded border border-emerald-400/45 bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-200 transition hover:bg-emerald-500/35"
                      >
                        3D Finish
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    onClick={clearLoadedModel}
                    title="Remove 3D model"
                    className="rounded p-0.5 hover:bg-cyan-500/25"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  title="Overlay a 3D reference part/stock (.step, .stp, .stl, .3mf, .wrl, .obj)"
                  className="flex items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-panel)]/90 px-2 py-1 text-[11px] font-semibold text-[var(--text-secondary)] backdrop-blur-sm transition hover:text-[var(--text-primary)]"
                >
                  <Upload className="h-3.5 w-3.5" />
                  3D Model
                </button>
              )}
            </>
          )}

          {onToggleRotary && (
            <button
              type="button"
              onClick={onToggleRotary}
              title="Toggle 4th-axis cylindrical rotary A projection"
              className={`flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-semibold backdrop-blur-sm transition ${
                rotary4thAxis
                  ? 'border-purple-400/60 bg-purple-500/20 text-purple-300'
                  : 'border-[var(--border-default)] bg-[var(--bg-panel)]/90 text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              <Rotate3d className="h-3.5 w-3.5" />
              4th Axis
            </button>
          )}
        </div>
        </div>

        {/* Model load error or dismissible radius-comp warning toast (always below toolbar, never covers buttons) */}
        {modelError && (
          <div className="pointer-events-auto self-start flex items-center gap-2 rounded border border-red-500/40 bg-red-950/90 px-2.5 py-1 text-[11px] text-red-200 shadow">
            <span>{modelError}</span>
            <button
              type="button"
              onClick={clearModelError}
              title="Dismiss error"
              className="shrink-0 rounded p-0.5 hover:bg-red-500/20 hover:text-white"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        )}
        {selectedFaceInfo && (
          <div className="pointer-events-auto self-start flex flex-wrap items-center gap-2 rounded border border-rose-400/50 bg-[var(--bg-panel)]/95 px-2.5 py-1 text-[11px] font-semibold text-rose-300 shadow backdrop-blur-sm">
            <span className="font-mono-tabular text-[10px] text-rose-400/90">
              Face #{selectedFaceInfo.faceId + 1}
            </span>
            <span className="text-[var(--text-primary)]">
              {formatBRepFaceSummary(selectedFaceInfo)}
            </span>
            {selectedFaceInfo.surfaceType === 'plane' && selectedFaceInfo.normal && (
              <button
                type="button"
                onClick={alignSelectedFaceAsTop}
                title="Rotate 3D model so this planar face becomes Top (Z = 0)"
                className="rounded border border-amber-400/50 bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-amber-200 transition hover:bg-amber-500/35"
              >
                Topp (Z=0)
              </button>
            )}
            {onCreateCamFromStepFace &&
              selectedFaceInfo.surfaceType === 'plane' &&
              Math.abs(selectedFaceInfo.normal?.z ?? 0) > 0.95 && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      void extractSelectedFaceContours().then((segments) => {
                        if (segments.length > 0) {
                          onCreateCamFromStepFace({
                            kind: 'pocket',
                            face: selectedFaceInfo,
                            segments,
                          });
                        }
                      });
                    }}
                    title="Extract exact face contours and create a 2.5D Pocket operation"
                    className="rounded border border-sky-400/50 bg-sky-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-sky-200 transition hover:bg-sky-500/35"
                  >
                    + Pocket
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      void extractSelectedFaceContours().then((segments) => {
                        if (segments.length > 0) {
                          onCreateCamFromStepFace({
                            kind: 'contour',
                            face: selectedFaceInfo,
                            segments,
                          });
                        }
                      });
                    }}
                    title="Extract exact face contours and create a 2.5D Contour operation"
                    className="rounded border border-violet-400/50 bg-violet-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-violet-200 transition hover:bg-violet-500/35"
                  >
                    + Contour
                  </button>
                </>
              )}
            {onCreateCamFromStepFace &&
              selectedFaceInfo.surfaceType === 'cylinder' &&
              Math.abs(selectedFaceInfo.axis?.z ?? 0) > 0.95 && (
                <>
                  <button
                    type="button"
                    onClick={() =>
                      onCreateCamFromStepFace({
                        kind: 'drill',
                        face: selectedFaceInfo,
                        holeFaces: [selectedFaceInfo],
                      })
                    }
                    title="Create a Drill operation for this cylindrical hole"
                    className="rounded border border-amber-400/50 bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-amber-200 transition hover:bg-amber-500/35"
                  >
                    + Drill
                  </button>
                  {matchingHoleGroup.count > 1 && (
                    <button
                      type="button"
                      onClick={() =>
                        onCreateCamFromStepFace({
                          kind: 'drill',
                          face: selectedFaceInfo,
                          holeFaces: matchingHoleGroup.faces,
                        })
                      }
                      title={`Create one Drill operation for all ${matchingHoleGroup.count} matching holes`}
                      className="rounded border border-amber-400/50 bg-amber-500/25 px-1.5 py-0.5 text-[10px] font-semibold text-amber-100 transition hover:bg-amber-500/40"
                    >
                      + Drill alla {matchingHoleGroup.count}
                    </button>
                  )}
                </>
              )}
            {onCreateCamFromStepFace &&
              loadedModel &&
              selectedFaceInfo.surfaceType !== 'plane' &&
              !(selectedFaceInfo.surfaceType === 'cylinder' && Math.abs(selectedFaceInfo.axis?.z ?? 0) > 0.95) && (
                <button
                  type="button"
                  onClick={() =>
                    onCreateCamFromStepFace({
                      kind: 'surface-finish',
                      face: selectedFaceInfo,
                      mesh: loadedModel.geometry,
                      faceIds: [selectedFaceInfo.faceId],
                    })
                  }
                  title="Generate 3D Ball-Endmill Drop-Cutter Finishing on this 3D surface"
                  className="rounded border border-emerald-400/50 bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-200 transition hover:bg-emerald-500/35"
                >
                  + 3D Finish
                </button>
              )}
            <button
              type="button"
              onClick={() => setSelectedFaceId(null)}
              title="Clear face selection"
              className="shrink-0 rounded p-0.5 hover:bg-rose-500/20 hover:text-white"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        )}
        {!modelError && !compWarningsDismissed && compWarnings.length > 0 && (
          <div className="pointer-events-auto self-start flex items-start gap-2 max-w-md rounded border border-amber-500/40 bg-amber-950/90 px-2.5 py-1 text-[11px] text-amber-200 shadow">
            <span>
              {compWarnings[0]}
              {compWarnings.length > 1 ? ` (+${compWarnings.length - 1} more — see Logs)` : ''}
            </span>
            <button
              type="button"
              onClick={() => setCompWarningsDismissed(true)}
              title="Dismiss warning (details remain in Logs)"
              className="mt-0.5 shrink-0 rounded p-0.5 hover:bg-amber-500/20 hover:text-white"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        )}
      </div>

      {/* Stock Popover */}
      {stockPopoverOpen && (
        <div className="pointer-events-auto absolute right-2 top-12 z-20 w-72 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)]/95 p-3 text-xs shadow-xl backdrop-blur-md">
          <div className="mb-2 flex items-center justify-between">
            <span className="font-bold text-[var(--text-primary)]">
              Stock / Blank ({displayUnit})
            </span>
            <button
              type="button"
              onClick={cancelStockPopover}
              className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
              title="Cancel stock changes"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          {/* Shape selector */}
          <div className="mb-2.5 grid grid-cols-2 gap-1 rounded bg-[var(--bg-surface)] p-0.5 text-[11px] font-semibold">
            <button
              type="button"
              onClick={() => {
                setStockKind('box');
                setStockDraftDirty(true);
              }}
              className={`rounded py-1 transition ${
                stockKind === 'box'
                  ? 'bg-[var(--accent-primary)] text-slate-950'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              Box
            </button>
            <button
              type="button"
              onClick={() => {
                setStockKind('cylinder');
                setStockDraftDirty(true);
              }}
              className={`rounded py-1 transition ${
                stockKind === 'cylinder'
                  ? 'bg-[var(--accent-primary)] text-slate-950'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              Cylinder
            </button>
          </div>

          {stockKind === 'box' ? (
            <div className="space-y-2">
              <div className="grid grid-cols-3 gap-1.5">
                <label className="flex flex-col gap-0.5">
                  <span className="text-[10px] text-[var(--text-muted)]">Width X</span>
                  <NumberInput
                    step="any"
                    min={0.1}
                    value={toUiLen(boxW)}
                    onChange={(v) => {
                      setBoxW(Math.max(0.1, fromUiLen(v)));
                      setStockDraftDirty(true);
                    }}
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
                  />
                </label>
                <label className="flex flex-col gap-0.5">
                  <span className="text-[10px] text-[var(--text-muted)]">Depth Y</span>
                  <NumberInput
                    step="any"
                    min={0.1}
                    value={toUiLen(boxD)}
                    onChange={(v) => {
                      setBoxD(Math.max(0.1, fromUiLen(v)));
                      setStockDraftDirty(true);
                    }}
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
                  />
                </label>
                <label className="flex flex-col gap-0.5">
                  <span className="text-[10px] text-[var(--text-muted)]">Height Z</span>
                  <NumberInput
                    step="any"
                    min={0.1}
                    value={toUiLen(boxH)}
                    onChange={(v) => {
                      setBoxH(Math.max(0.1, fromUiLen(v)));
                      setStockDraftDirty(true);
                    }}
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
                  />
                </label>
              </div>
              <div className="grid grid-cols-3 gap-1.5">
                <label className="flex flex-col gap-0.5">
                  <span className="text-[10px] text-[var(--text-muted)]">Min X</span>
                  <NumberInput
                    step="any"
                    value={toUiLen(boxMinX)}
                    onChange={(v) => {
                      setBoxMinX(fromUiLen(v));
                      setStockDraftDirty(true);
                    }}
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
                  />
                </label>
                <label className="flex flex-col gap-0.5">
                  <span className="text-[10px] text-[var(--text-muted)]">Min Y</span>
                  <NumberInput
                    step="any"
                    value={toUiLen(boxMinY)}
                    onChange={(v) => {
                      setBoxMinY(fromUiLen(v));
                      setStockDraftDirty(true);
                    }}
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
                  />
                </label>
                <label className="flex flex-col gap-0.5">
                  <span className="text-[10px] text-[var(--text-muted)]">Min Z</span>
                  <NumberInput
                    step="any"
                    value={toUiLen(boxMinZ)}
                    onChange={(v) => {
                      setBoxMinZ(fromUiLen(v));
                      setStockDraftDirty(true);
                    }}
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
                  />
                </label>
              </div>
              {/* Quick placement presets */}
              <div className="flex flex-wrap gap-1 text-[10px]">
                <button
                  type="button"
                  onClick={() => {
                    setBoxMinZ(-boxH);
                    setStockDraftDirty(true);
                  }}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  Z=0 Top
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setBoxMinZ(0);
                    setStockDraftDirty(true);
                  }}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  Z=0 Bottom
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setBoxMinX(-boxW / 2);
                    setBoxMinY(-boxD / 2);
                    setStockDraftDirty(true);
                  }}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  Center XY
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setBoxMinX(0);
                    setBoxMinY(0);
                    setStockDraftDirty(true);
                  }}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  Corner XY
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              <div className="grid grid-cols-3 gap-1.5">
                <label className="flex flex-col gap-0.5">
                  <span className="text-[10px] text-[var(--text-muted)]">Diameter</span>
                  <NumberInput
                    step="any"
                    min={0.1}
                    value={toUiLen(cylDia)}
                    onChange={(v) => {
                      setCylDia(Math.max(0.1, fromUiLen(v)));
                      setStockDraftDirty(true);
                    }}
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
                  />
                </label>
                <label className="flex flex-col gap-0.5">
                  <span className="text-[10px] text-[var(--text-muted)]">Height</span>
                  <NumberInput
                    step="any"
                    min={0.1}
                    value={toUiLen(cylH)}
                    onChange={(v) => {
                      setCylH(Math.max(0.1, fromUiLen(v)));
                      setStockDraftDirty(true);
                    }}
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
                  />
                </label>
                <label className="flex flex-col gap-0.5">
                  <span className="text-[10px] text-[var(--text-muted)]">Axis</span>
                  <select
                    value={cylAxis}
                    onChange={(e) => {
                      setCylAxis(e.target.value as 'X' | 'Y' | 'Z');
                      setStockDraftDirty(true);
                    }}
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 text-[11px]"
                  >
                    <option value="Z">Z</option>
                    <option value="X">X</option>
                    <option value="Y">Y</option>
                  </select>
                </label>
              </div>
              <div className="grid grid-cols-3 gap-1.5">
                <label className="flex flex-col gap-0.5">
                  <span className="text-[10px] text-[var(--text-muted)]">Center X</span>
                  <NumberInput
                    step="any"
                    value={toUiLen(cylCx)}
                    onChange={(v) => {
                      setCylCx(fromUiLen(v));
                      setStockDraftDirty(true);
                    }}
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
                  />
                </label>
                <label className="flex flex-col gap-0.5">
                  <span className="text-[10px] text-[var(--text-muted)]">Center Y</span>
                  <NumberInput
                    step="any"
                    value={toUiLen(cylCy)}
                    onChange={(v) => {
                      setCylCy(fromUiLen(v));
                      setStockDraftDirty(true);
                    }}
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
                  />
                </label>
                <label className="flex flex-col gap-0.5">
                  <span className="text-[10px] text-[var(--text-muted)]">Z Top</span>
                  <NumberInput
                    step="any"
                    value={toUiLen(cylZTop)}
                    onChange={(v) => {
                      setCylZTop(fromUiLen(v));
                      setStockDraftDirty(true);
                    }}
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
                  />
                </label>
              </div>
            </div>
          )}

          {/* Action buttons */}
          <div className="mt-3 flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={!igm || igm.bounds.empty}
              onClick={handleAutoFitStock}
              className="btn-workshop !min-h-7 !px-2 !text-[11px] disabled:opacity-45"
              title="Compute stock dimensions from current toolpath bounds"
            >
              Auto-Fit
            </button>
            {onApplyStockToProgram && (() => {
              const supportedShapes = stockSupport?.shapes ?? [];
              const targetLabel = stockSupport?.label;
              const hasNativeHeader = Boolean(targetLabel && supportedShapes.includes(stockKind));
              return (
                <button
                  type="button"
                  onClick={() => {
                    const st = buildDraftStock();
                    onApplyStockToProgram(st);
                    setStockOverride(null);
                    setStockDraftDirty(false);
                    setStockPopoverOpen(false);
                  }}
                  className="btn-workshop !min-h-7 !px-2 !text-[11px] !bg-emerald-600 !text-white !border-transparent"
                  title={
                    hasNativeHeader
                      ? (stockSupport?.description ?? `Insert/update stock in ${targetLabel}`)
                      : 'Save stock definition to model (used by Cut Sim & .igm.json)'
                  }
                >
                  {hasNativeHeader ? `Insert in ${targetLabel}` : 'Save to Model'}
                </button>
              );
            })()}
            <button
              type="button"
              onClick={cancelStockPopover}
              title="Discard unsaved stock changes"
              className="btn-workshop !min-h-7 !px-2 !text-[11px]"
            >
              Cancel
            </button>
            {igm?.stock && onClearStockFromProgram && (
              <button
                type="button"
                onClick={() => {
                  onClearStockFromProgram();
                  setStockOverride(null);
                  setStockDraftDirty(false);
                  setStockPopoverOpen(false);
                }}
                title="Remove stock from model and program"
                className="btn-workshop !min-h-7 !px-2 !text-[11px] text-red-300"
              >
                Clear
              </button>
            )}
          </div>
        </div>
      )}

      {/* Canvas Container + Shared Host Screen-Label Overlay */}
      <div className="relative h-full w-full flex-1">
        <div ref={hostRef} className="h-full w-full">
          {webglError && (
            <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-xs text-[var(--text-secondary)]">
              <Box className="h-8 w-8 text-[var(--accent-amber)]" />
              <div className="font-semibold text-[var(--text-primary)]">3D Viewer unavailable</div>
              <div className="max-w-xs text-[var(--text-muted)]">{webglError}</div>
            </div>
          )}
        </div>
        <ViewerScreenLabelsOverlay
          renderer={rendererRef.current}
          rendererEpoch={rendererEpoch}
          visible={showAxes && !webglError}
          theme={theme}
          datumInfo={datumInfo}
        />
      </div>

      {/* Cut Progress Scrubber (shown when Cut Sim is active or running) */}
      {(cutSimEnabled || isRunning) && segmentCount > 0 && (
        <div className="pointer-events-auto absolute bottom-10 left-2 right-2 z-10 flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-panel)]/90 px-3 py-1.5 text-[11px] shadow backdrop-blur-sm">
          {/* Anchor the slider to the bottom, independent of wrapping controls and warnings. */}
          <div className="order-last flex min-w-0 basis-full items-center gap-2">
            <span className="shrink-0 font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
              {isRunning ? 'Live Cut' : 'Cut Progress'}
            </span>
            <input
              type="range"
              aria-label="Cut progress"
              min={0}
              max={100}
              step={1}
              value={Math.round(effectiveProgress * 100)}
              disabled={isRunning}
              onPointerDown={() => {
                if (reviewing) {
                  setSimProgress(effectiveProgress);
                  setReview(null);
                }
                setIsScrubbing(true);
              }}
              onPointerUp={() => setIsScrubbing(false)}
              onPointerCancel={() => setIsScrubbing(false)}
              onBlur={() => setIsScrubbing(false)}
              onChange={(e) => { setReview(null); setSimProgress(Number(e.target.value) / 100); }}
              className="h-1.5 min-w-0 flex-1 cursor-pointer accent-emerald-400 disabled:cursor-default"
            />
            <span className="w-9 shrink-0 text-right font-mono-tabular font-bold text-emerald-400">
              {Math.round(effectiveProgress * 100)}%
            </span>
          </div>

          {typeof rendererRef.current?.setStockColorByTool === 'function' &&
            resolvedSimEngine.capabilities.includes('gpu-volume') && (
              <div className="flex items-center gap-1.5 border-l border-[var(--border-subtle)] pl-2.5">
                <button
                  type="button"
                  onClick={() => setStockColorByTool((v) => !v)}
                  title="Color machined stock surfaces by cutting tool (T1, T2, …)"
                  className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold uppercase transition ${
                    stockColorByTool
                      ? 'border-[var(--accent-primary)] bg-[var(--accent-primary)]/20 text-[var(--accent-primary)]'
                      : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  Tool Colors
                </button>
                {stockColorByTool && simToolLegend.length > 0 && (
                  <div className="hidden items-center gap-1 sm:flex">
                    {simToolLegend.slice(0, 6).map((t) => (
                      <span
                        key={t.slot}
                        className="inline-flex items-center gap-1 rounded bg-[var(--bg-surface)] px-1 py-0.5 font-mono-tabular text-[10px] text-[var(--text-secondary)]"
                      >
                        <span
                          className="h-2 w-2 rounded-full"
                          style={{
                            backgroundColor:
                              VIEWER_TOOL_SLOT_HEX[(t.slot - 1) % VIEWER_TOOL_SLOT_HEX.length],
                          }}
                        />
                        T{t.toolNumber}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}

          {entries.length === 0 && cutSimEnabled && !isRunning && !blocked && !simError &&
            (isScrubbing || simulating) && (
              <div role="status" className="pointer-events-none absolute bottom-full left-0 mb-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2 py-1 text-[10px] text-[var(--text-secondary)]">
                {isScrubbing ? 'Preview · Release to update simulation' : 'Updating simulation…'}
              </div>
            )}
          {entries.length > 0 && (
            <div className="absolute bottom-full left-0 mb-1 flex max-w-full flex-wrap items-center gap-2 rounded border border-red-500/70 bg-[var(--bg-panel)] px-2 py-1 text-[10px] font-bold text-red-300">
              <AlertTriangle className="h-3 w-3 shrink-0" />
              <span role="status" title="Move number and cut progress, not elapsed time or exact contact point">
                {reviewing && `${reviewing.index + 1}/`}{entries.length} {entries.length === 1 ? 'collision' : 'collisions'}
                {' · '}{(selectedHit ?? entries[0])?.label}
              </span>
              {!isRunning && (reviewing ? <>
                {entries.length > 1 && <>
                  <button type="button" onClick={() => selectHit(reviewing.index - 1)}>Previous</button>
                  <button type="button" onClick={() => selectHit(reviewing.index + 1)}>Next</button>
                </>}
                <button type="button" onClick={() => setReview(null)}>Return to {Math.round(simProgress * 100)}%</button>
              </> : <button type="button" disabled={simulating || isScrubbing} onClick={() => selectHit(0)}>
                Review collisions
              </button>)}
            </div>
          )}

          {typeof rendererRef.current?.setClipPlane === 'function' && (
            <div className="flex items-center gap-1.5 border-l border-[var(--border-subtle)] pl-2.5">
              <span className="shrink-0 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                Section
              </span>
              {(['off', 'X', 'Y', 'Z'] as const).map((ax) => (
                <button
                  key={ax}
                  type="button"
                  onClick={() => setClipAxis(ax)}
                  className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold uppercase transition ${
                    clipAxis === ax
                      ? 'border-[var(--accent-primary)] bg-[var(--accent-primary)]/20 text-[var(--accent-primary)]'
                      : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {ax === 'off' ? 'Off' : ax}
                </button>
              ))}
              {clipAxis !== 'off' && (
                <>
                  <button
                    type="button"
                    onClick={() => setClipFlip((f) => !f)}
                    title="Flip which half of the stock is clipped away"
                    className={`rounded border px-1.5 py-0.5 text-[10px] font-medium transition ${
                      clipFlip
                        ? 'border-amber-400/70 bg-amber-400/15 text-amber-300'
                        : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    Flip
                  </button>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    step={0.5}
                    value={clipFraction * 100}
                    onChange={(e) => setClipFraction(Number(e.target.value) / 100)}
                    className="h-1.5 w-24 cursor-pointer accent-sky-400"
                    title="Cross-section plane position"
                  />
                  <span className="w-16 shrink-0 text-right font-mono-tabular text-[10px] text-sky-300">
                    {activeClipPlane
                      ? `${toUiLen(activeClipPlane.positionMm).toFixed(1)}${displayUnit}`
                      : ''}
                  </span>
                </>
              )}
            </div>
          )}

          {typeof rendererRef.current?.setFixtureMesh === 'function' && (
            <ViseFixtureControls
              enabled={viseEnabled}
              onToggle={setViseEnabled}
              config={viseConfig}
              onUpdate={updateViseConfig}
              collisionCount={fixtureCollisions.length}
            />
          )}

          {cutSimEnabled && (blocked || simError) && <span role="alert" className="text-xs text-amber-400">{blocked || simError}</span>}
          {scrubToolState.plungeWarning && <span role="status" className="text-xs text-amber-400">
            {scrubToolState.plungeWarning}
          </span>}
          {cutSimEnabled && !blocked && undercuts && !resolvedSimEngine.capabilities.includes('neck-collisions') &&
            <span role="status" className="text-xs text-amber-400">
              {resolvedSimEngine.shortLabel}: material removal only. Neck collisions with stock are not checked.
            </span>}
          {fixtureError && <span role="alert" className="text-xs text-amber-400">Fixture checks unavailable: {fixtureError}</span>}
          {cutSimEnabled && fixtureChecksUnavailable && <span role="status" className="text-xs text-amber-400">
            Fixture checks require fixed XYZ. Rotary fixture collisions are not checked.
          </span>}
          {cutSimEnabled && hasCutSegments && !blocked && !simError && (
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={exportingStl || simulating}
                onClick={() => void handleExportCutSimStl()}
                title="Export current simulated machined stock as binary STL (works with all simulators)"
                className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10px] font-semibold uppercase text-[var(--text-secondary)] transition hover:border-[var(--accent-primary)] hover:text-[var(--text-primary)] disabled:opacity-50"
              >
                {exportingStl ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Download className="h-3 w-3" />
                )}
                <span>STL</span>
              </button>
              {pluginRegistry.hasService('cad-kernel') && (
                <div
                  className="relative inline-flex items-stretch"
                  onBlur={(event) => {
                    if (!event.currentTarget.contains(event.relatedTarget)) setStepMenuOpen(false);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') setStepMenuOpen(false);
                  }}
                >
                  <button
                    type="button"
                    disabled={simulating && !exportingStep}
                    onClick={() => {
                      setStepMenuOpen(false);
                      if (exportingStep) cancelExportCutSimStep();
                      else void handleExportCutSimStep('final');
                    }}
                    title={
                      exportingStep
                        ? 'Cancel STEP export'
                        : `Export Final Stock · all cuts, regardless of slider position (${stepFidelity})`
                    }
                    className={`inline-flex items-center gap-1 rounded-l border px-2 py-0.5 text-[10px] font-semibold uppercase transition disabled:opacity-50 ${
                      exportingStep
                        ? 'border-amber-400/70 bg-amber-500/20 text-amber-300 hover:bg-amber-500/30'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-cyan-400 hover:text-cyan-300'
                    }`}
                  >
                    {exportingStep ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Download className="h-3 w-3" />
                    )}
                    <span>
                      {exportingStep
                        ? `Cancel STEP${exportStepPct === null ? '' : ` · ${exportStepPct}%`}`
                        : `Final STEP · ${stepFidelity === 'exact' ? 'Exact 3D' : stepFidelity}`}
                    </span>
                  </button>
                  <button
                    type="button"
                    disabled={simulating || exportingStep}
                    onClick={() => setStepMenuOpen((v) => !v)}
                    aria-expanded={stepMenuOpen}
                    title="Export current stock or change STEP quality"
                    aria-label="Stock STEP export options"
                    className="inline-flex items-center rounded-r border border-l-0 border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1 py-0.5 text-[var(--text-secondary)] transition hover:border-cyan-400 hover:text-cyan-300 disabled:opacity-50"
                  >
                    <ChevronDown className="h-3 w-3" />
                  </button>
                  {stepMenuOpen && !simulating && !exportingStep && (
                    <div
                      className="absolute bottom-full right-0 z-30 mb-1.5 max-h-[70vh] w-60 overflow-y-auto rounded border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-1 shadow-xl backdrop-blur-md"
                    >
                      {(['final', 'current'] as const).map(target => (
                        <button
                          key={target}
                          type="button"
                          className="flex w-full items-center justify-between rounded px-2 py-2 text-[11px] font-semibold text-[var(--text-primary)] hover:bg-[var(--bg-surface)]"
                          onClick={() => {
                            setStepMenuOpen(false);
                            void handleExportCutSimStep(target);
                          }}
                        >
                          {target === 'final' ? 'Export Final Stock' : 'Export Current Stock'}
                          <span>{target === 'final' ? '100%' : `${Math.round(effectiveProgress * 100)}%`}</span>
                        </button>
                      ))}
                      <div className="border-t border-[var(--border-subtle)] px-2 pt-2 text-[10px] uppercase text-[var(--text-secondary)]">
                        STEP quality
                      </div>
                      {(
                        [
                          {
                            id: 'fast' as BRepExportFidelity,
                            label: 'Fast (2.5D)',
                            desc: 'Merges planar cuts. Complex pockets may lose bottom radii.',
                          },
                          {
                            id: 'standard' as BRepExportFidelity,
                            label: 'Standard',
                            desc: 'Tries to preserve bottom radii. Some moves may be approximated. Check export warnings.',
                          },
                          {
                            id: 'exact' as BRepExportFidelity,
                            label: 'Exact 3D',
                            desc: 'Rejects moves that cannot be represented exactly. May take longer.',
                          },
                        ] as const
                      ).map((opt) => {
                        const active = stepFidelity === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            aria-pressed={active}
                            onClick={() => setStepFidelity(opt.id)}
                            className={`flex w-full flex-col rounded px-2 py-1.5 text-left transition ${
                              active
                                ? 'bg-cyan-500/20 text-cyan-200'
                                : 'text-[var(--text-primary)] hover:bg-[var(--bg-surface)]'
                            }`}
                          >
                            <span className="flex items-center justify-between text-[11px] font-semibold">
                              <span>{opt.label}</span>
                              {active && <span className="text-[9px] uppercase text-cyan-300">Selected</span>}
                            </span>
                            <span className="text-[10px] leading-tight text-[var(--text-secondary)]">
                              {opt.desc}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
              {exportStepStatus && (
                <span
                  role="status"
                  className={`max-h-24 max-w-sm overflow-y-auto whitespace-normal break-words rounded border px-2 py-0.5 text-[10px] font-medium ${
                    exportStepStatus.tone === 'success'
                      ? 'border-emerald-400/50 bg-emerald-500/15 text-emerald-300'
                      : exportStepStatus.tone === 'warn'
                        ? 'border-amber-400/50 bg-amber-500/15 text-amber-300'
                        : exportStepStatus.tone === 'error'
                          ? 'border-red-400/60 bg-red-500/20 text-red-300'
                          : 'border-cyan-400/40 bg-cyan-500/15 text-cyan-200'
                  }`}
                >
                  {exportStepStatus.text}
                </span>
              )}
            </div>
          )}
        </div>
      )}

      {/* Bottom HUD Legend & Hover SourceRef */}
      <div className="pointer-events-none absolute bottom-2 left-2 right-2 z-10 flex items-center justify-between gap-2 text-[11px]">
        <div className="flex items-center gap-3 rounded border border-[var(--border-subtle)] bg-[var(--bg-panel)]/85 px-2.5 py-1 text-[var(--text-secondary)] backdrop-blur-sm">
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded-full bg-amber-400" /> Rapid
          </span>
          {!(hasRadiusComp && compViewMode === 'original') && (
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-full bg-cyan-400" /> Cut
            </span>
          )}
          {hasRadiusComp && compViewMode !== 'compensated' && (
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-full bg-violet-400" /> Contour
            </span>
          )}
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded-full bg-emerald-400" /> Tool
            {displayedTool ? ` T${displayedTool.number} Ø${displayedTool.diameter.toFixed(1)}` : ''}
          </span>
          {datumInfo && datumInfo.visible !== false && (
            <span
              className="hidden items-center gap-1.5 border-l border-[var(--border-subtle)] pl-2.5 font-mono-tabular text-[10px] md:inline-flex"
              title="Datum origins: Machine Zero (G53) and Active Work Coordinate System Zero"
            >
              <span className="inline-flex items-center gap-1 text-amber-400">
                <span className="h-2 w-2 rounded-full border border-amber-400 bg-amber-400/50" />
                G53
              </span>
              <span className="inline-flex items-center gap-1 text-emerald-400">
                <span className="h-2 w-2 rounded-full border border-emerald-400 bg-emerald-400/50" />
                {datumInfo.workLabel}
              </span>
            </span>
          )}
          <span className="hidden items-center gap-1 text-[var(--text-muted)] sm:inline-flex">
            <Layers className="h-3 w-3" /> {segmentCount.toLocaleString()} segs
          </span>
          {showingLiveMarker && kinematicsLabel && (
            <span
              className="inline-flex items-center gap-1 rounded bg-sky-500/20 px-1.5 py-0.5 text-[10px] font-bold text-sky-300"
              title="Local live tool orientation only. Not a verified machine configuration or Cut Sim model."
            >
              <Compass className="h-3 w-3" /> {kinematicsLabel}
            </span>
          )}
        </div>

        {hoveredRef && (
          <div className="flex items-center gap-1.5 rounded border border-[var(--accent-primary)]/50 bg-[var(--bg-panel)]/90 px-2.5 py-1 font-mono-tabular text-[var(--accent-primary)] backdrop-blur-sm">
            <Compass className="h-3 w-3" />
            {formatSourceRefLabel(hoveredRef)}
          </div>
        )}
      </div>
    </div>
  );
};

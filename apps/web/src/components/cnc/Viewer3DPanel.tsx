import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Axis3d,
  Box,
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
import { formatSourceRefLabel, type IgmDocument, type IgmStock, type IgmTool, type SourceRef } from '@kmxcnc/igm';
import type { CadKernelService, PluginDialectStockSupport } from '@kmxcnc/plugin-sdk';
import { PROGRAMMED_CONTOUR_LAYER_ID } from '@kmxcnc/cam-engine';
import { inchesToMm, mmToInches } from '@kmxcnc/cnc-core';
import { useCncRuntime } from '../../context/CncContext';
import { loadToolShapeFromStorage } from '../../lib/tool-mesh-loader';
import {
  loadViewer3dPrefs,
  saveViewer3dCamera,
  saveViewer3dPrefs,
  subscribeViewer3dPrefs,
  type Viewer3dViewId,
} from '../../lib/ui-preferences';
import { ViewerScreenLabelsOverlay } from './ViewerScreenLabelsOverlay';
import {
  VIEWER_THEME_PALETTES,
  VIEWER_TOOL_SLOT_HEX,
  buildRevolvedProfileMesh,
  createStockSimWorkerClient,
  createToolpathRenderer,
  extractRadialToolProfile,
  getToolpathRendererProvider,
  isWebGpuSupported,
  listStockSimEngines,
  load3dMeshFile,
  meshToBinaryStl,
  normalizeToolMesh,
  registerToolpathRenderer,
  resolveAutoStockSimEngineId,
  sourceRefEquals,
  tessellateIgm,
  type CameraPreset,
  type CameraViewState,
  type MachineBounds,
  type MeshGeometryData,
  type RadialToolProfile,
  type RendererBackendId,
  type SdfVolumeDescriptor,
  type StockSimCapability,
  type StockSimCollision,
  type StockSimEngineId,
  type StockSimKinematicsOptions,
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

type SimQuality = 'fast' | 'high' | 'ultra';
type CompViewMode = 'both' | 'compensated' | 'original';

export interface Viewer3DPanelProps {
  /** 'run' shows a streamlined operator toolbar for CNC Control; 'cam' shows full Stock, Cut Sim & 3D Model tools. */
  mode?: 'run' | 'cam';
  igm: IgmDocument | null;
  rawIgm?: IgmDocument | null;
  hasRadiusComp?: boolean;
  compWarnings?: string[];
  machineBounds: MachineBounds;
  coordinateSystem?: ViewerCoordinateSystem;
  datumInfo?: ViewerDatumInfo;
  toolPosition: Vec3;
  toolAxis?: Vec3 | null;
  kinematics?: StockSimKinematicsOptions | null;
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
  rawIgm = null,
  hasRadiusComp = false,
  compWarnings = [],
  machineBounds,
  coordinateSystem,
  datumInfo,
  toolPosition,
  toolAxis = null,
  kinematics = null,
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
  const simSeqRef = useRef(0);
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
  const [compViewMode, setCompViewMode] = useState<CompViewMode>(
    initialPrefs.compViewMode ?? 'both',
  );
  const [cutSimEnabled, setCutSimEnabled] = useState(initialPrefs.cutSimEnabled ?? false);
  const [stockOpacity, setStockOpacity] = useState<number>(initialPrefs.stockOpacity ?? 1);
  const [simEngineId, setSimEngineId] = useState<StockSimEngineId>(
    initialPrefs.simEngineId ?? 'auto',
  );
  const [simQuality, setSimQuality] = useState<SimQuality>(initialPrefs.simQuality ?? 'high');
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [simProgress, setSimProgress] = useState(1);
  const [clipAxis, setClipAxis] = useState<'off' | 'X' | 'Y' | 'Z'>(initialPrefs.clipAxis ?? 'off');
  const [clipFraction, setClipFraction] = useState(initialPrefs.clipFraction ?? 0.5);
  const [clipFlip, setClipFlip] = useState(initialPrefs.clipFlip ?? false);
  const [simulating, setSimulating] = useState(false);
  const [simProgressPct, setSimProgressPct] = useState<number | null>(null);
  const [simMesh, setSimMesh] = useState<MeshGeometryData | null>(null);
  const [exportingStl, setExportingStl] = useState(false);
  const [isDragOverModel, setIsDragOverModel] = useState(false);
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
    compViewMode,
  ]);
  const [simCollisions, setSimCollisions] = useState<StockSimCollision[]>([]);
  const [simCollisionIdx, setSimCollisionIdx] = useState(0);
  const [simToolLegend, setSimToolLegend] = useState<Array<{ slot: number; toolNumber: number }>>([]);
  const [loadedModel, setLoadedModel] = useState<{
    filename: string;
    geometry: MeshGeometryData;
  } | null>(null);
  const [modelError, setModelError] = useState<string | null>(null);
  const [compWarningsDismissed, setCompWarningsDismissed] = useState(false);

  const compWarningsKey = compWarnings.join('\n');
  useEffect(() => {
    setCompWarningsDismissed(false);
  }, [compWarningsKey]);

  // Stock definition popover state
  const [stockPopoverOpen, setStockPopoverOpen] = useState(false);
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
  };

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

  const effectiveProgress =
    isRunning && liveProgressInfo ? liveProgressInfo.fraction : simProgress;

  const { controller, pluginRegistry } = useCncRuntime();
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

  const resolvedSimEngine = useMemo(() => {
    const rendererSupportsGpuVolume =
      typeof rendererRef.current?.getGpuDevice === 'function' &&
      typeof rendererRef.current?.setSdfVolume === 'function';

    if (simEngineId === 'auto') {
      const resolvedId = igm
        ? resolveAutoStockSimEngineId(igm, {
            rotaryAxisA: rotary4thAxis
              ? { enabled: true, radiusMm: Math.max(1, rotaryRadiusMm) }
              : { enabled: false, radiusMm: rotaryRadiusMm },
            kinematics: kinematics ?? undefined,
          })
        : 'heightmap-25d';

      // Prefer a capability-advertised direct GPU volume engine (e.g. WebGPU Raymarching)
      // whenever the active renderer supports zero-readback GPU volumes, except for
      // specialized 4th-axis cylindrical rotary A projection.
      if (resolvedId !== 'cylindrical-4axis' && rendererSupportsGpuVolume) {
        const gpuVolumeEngine = simEngines.find((e) => e.capabilities.includes('gpu-volume'));
        if (gpuVolumeEngine) return gpuVolumeEngine;
      }

      return simEngines.find((e) => e.id === resolvedId) ?? simEngines[0]!;
    }
    const chosen = simEngines.find((e) => e.id === simEngineId) ?? simEngines[0]!;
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
  }, [simEngineId, igm, rotary4thAxis, rotaryRadiusMm, kinematics, simEngines, rendererEpoch]);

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

  // Live tool geometry & position from DRO
  // Auto-load & cache raw 3D meshes by shapeFile, then normalize per tool's diameter/shapeTransform
  const rawToolMeshCacheRef = useRef<Map<string, MeshGeometryData | null>>(new Map());
  const [rawToolMeshesByFile, setRawToolMeshesByFile] = useState<Record<string, MeshGeometryData>>({});

  const toolShapeFilesKey = useMemo(() => {
    const files = new Set<string>();
    for (const t of igm?.tools ?? []) {
      if (t.type !== 'custom') continue;
      const sf = t.shapeFile?.trim();
      if (sf) files.add(sf);
    }
    if (activeTool?.type === 'custom' && activeTool.shapeFile?.trim()) {
      files.add(activeTool.shapeFile.trim());
    }
    return Array.from(files).sort().join('|');
  }, [igm?.tools, activeTool?.type, activeTool?.shapeFile]);

  useEffect(() => {
    if (!toolShapeFilesKey) {
      setRawToolMeshesByFile({});
      return;
    }
    let cancelled = false;
    const files = toolShapeFilesKey.split('|');
    const storage = controller.getStorage();
    void Promise.all(
      files.map(async (shapeFile) => {
        const cache = rawToolMeshCacheRef.current;
        if (!cache.has(shapeFile)) {
          try {
            const mesh = await loadToolShapeFromStorage(storage, shapeFile);
            cache.set(shapeFile, mesh);
          } catch {
            cache.set(shapeFile, null);
          }
        }
        return { shapeFile, mesh: cache.get(shapeFile) ?? null };
      }),
    ).then((results) => {
      if (cancelled) return;
      const next: Record<string, MeshGeometryData> = {};
      for (const { shapeFile, mesh } of results) {
        if (mesh) next[shapeFile] = mesh;
      }
      setRawToolMeshesByFile(next);
    });
    return () => {
      cancelled = true;
    };
  }, [controller, toolShapeFilesKey]);

  const loadedToolShapes = useMemo(() => {
    const next: Record<
      number,
      { mesh: MeshGeometryData; profile: RadialToolProfile; revolved: MeshGeometryData }
    > = {};
    const allTools: IgmTool[] = [...(igm?.tools ?? [])];
    if (activeTool && !allTools.some((t) => t.number === activeTool.number)) {
      allTools.push(activeTool);
    }
    for (const tool of allTools) {
      if (tool.type !== 'custom') continue;
      const sf = tool.shapeFile?.trim();
      const raw = sf ? rawToolMeshesByFile[sf] : undefined;
      if (!raw) continue;
      const norm = normalizeToolMesh(raw, tool);
      const profile = extractRadialToolProfile(norm.mesh, 96, {
        assumeCentered: true,
        maxHeightMm: tool.shapeTransform?.fluteLengthMm,
      });
      if (!profile) continue;
      const revolved = buildRevolvedProfileMesh(profile) ?? norm.mesh;
      next[tool.number] = { mesh: norm.mesh, profile, revolved };
    }
    return next;
  }, [igm?.tools, activeTool, rawToolMeshesByFile]);

  const normalizedPassedActiveMesh = useMemo(
    () =>
      activeTool?.type === 'custom' && activeToolMesh
        ? normalizeToolMesh(activeToolMesh, activeTool).mesh
        : null,
    [activeToolMesh, activeTool],
  );

  // Extract rotationally symmetric cutting profile from loaded 3D tool mesh (if any)
  const activeToolProfile = useMemo(() => {
    if (activeTool && loadedToolShapes[activeTool.number]) {
      return loadedToolShapes[activeTool.number]!.profile;
    }
    return normalizedPassedActiveMesh
      ? extractRadialToolProfile(normalizedPassedActiveMesh, 96, {
          assumeCentered: true,
          maxHeightMm: activeTool?.shapeTransform?.fluteLengthMm,
        })
      : null;
  }, [activeTool, normalizedPassedActiveMesh, loadedToolShapes]);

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
    const toolMap = new Map<number, IgmTool>();
    for (const t of igm?.tools ?? []) toolMap.set(t.number, t);

    let firstVisibleTool: IgmTool | null = null;
    for (const seg of visibleCutSegments) {
      if (seg.toolNumber !== undefined) {
        const found = toolMap.get(seg.toolNumber);
        if (found) {
          firstVisibleTool = found;
          break;
        }
      }
    }

    if (!cutSimEnabled || isRunning || visibleCutSegments.length === 0) {
      return {
        tool: activeTool ?? firstVisibleTool ?? igm?.tools?.[0] ?? null,
        position: null as Vec3 | null,
      };
    }

    const p = Math.max(0, Math.min(1, effectiveProgress));
    let segIdx = 0;
    let frac = 0;
    if (p > 0) {
      const exact = visibleCutSegments.length * p;
      const full = Math.floor(exact);
      const partial = exact - full;
      if (partial > 1e-6 && full < visibleCutSegments.length) {
        segIdx = full;
        frac = partial;
      } else {
        segIdx = Math.max(0, Math.min(visibleCutSegments.length - 1, full - 1));
        frac = 1;
      }
    }

    const seg = visibleCutSegments[segIdx]!;
    const segTool =
      (seg.toolNumber !== undefined ? toolMap.get(seg.toolNumber) : undefined) ??
      activeTool ??
      firstVisibleTool ??
      igm?.tools?.[0] ??
      null;

    let position: Vec3;
    if (seg.type === 'arc') {
      const { start, end, center, clockwise, plane } = seg;
      const get2 = (pt: Vec3): [number, number] =>
        plane === 'ZX' ? [pt.x, pt.z] : plane === 'YZ' ? [pt.y, pt.z] : [pt.x, pt.y];
      const [sx, sy] = get2(start);
      const [ex, ey] = get2(end);
      const [cx, cy] =
        plane === 'ZX'
          ? [center.x, center.z ?? start.z]
          : plane === 'YZ'
            ? [center.y, center.z ?? start.z]
            : [center.x, center.y];
      const r = Math.hypot(sx - cx, sy - cy);
      if (r > 1e-5) {
        const a0 = Math.atan2(sy - cy, sx - cx);
        const a1 = Math.atan2(ey - cy, ex - cx);
        let sweep = a1 - a0;
        const fullCircle = Math.hypot(sx - ex, sy - ey) < 1e-4;
        if (fullCircle) sweep = clockwise ? -Math.PI * 2 : Math.PI * 2;
        else if (clockwise && sweep >= 0) sweep -= Math.PI * 2;
        else if (!clockwise && sweep <= 0) sweep += Math.PI * 2;
        const a = a0 + sweep * frac;
        const u = cx + Math.cos(a) * r;
        const v = cy + Math.sin(a) * r;
        position =
          plane === 'ZX'
            ? { x: u, y: start.y + (end.y - start.y) * frac, z: v }
            : plane === 'YZ'
              ? { x: start.x + (end.x - start.x) * frac, y: u, z: v }
              : { x: u, y: v, z: start.z + (end.z - start.z) * frac };
      } else {
        position = {
          x: start.x + (end.x - start.x) * frac,
          y: start.y + (end.y - start.y) * frac,
          z: start.z + (end.z - start.z) * frac,
        };
      }
    } else if (seg.type === 'point') {
      position = { x: seg.start.x, y: seg.start.y, z: seg.start.z };
    } else {
      position = {
        x: seg.start.x + (seg.end.x - seg.start.x) * frac,
        y: seg.start.y + (seg.end.y - seg.start.y) * frac,
        z: seg.start.z + (seg.end.z - seg.start.z) * frac,
      };
    }

    return { tool: segTool, position };
  }, [igm, visibleCutSegments, cutSimEnabled, isRunning, effectiveProgress, activeTool]);

  const displayedTool = scrubToolState.tool;
  const displayedToolPosition = scrubToolState.position ?? toolPosition;

  const displayedToolMesh = useMemo(() => {
    const loaded = displayedTool ? loadedToolShapes[displayedTool.number] : undefined;
    const isSameAsActiveProp =
      displayedTool !== null && activeTool !== null && displayedTool.number === activeTool.number;
    if (cutSimEnabled) {
      if (loaded) return loaded.revolved;
      if (isSameAsActiveProp && activeToolProfile) {
        return buildRevolvedProfileMesh(activeToolProfile) ?? normalizedPassedActiveMesh;
      }
      return null;
    }
    return loaded?.mesh ?? (isSameAsActiveProp ? normalizedPassedActiveMesh : null);
  }, [
    displayedTool,
    activeTool,
    normalizedPassedActiveMesh,
    activeToolProfile,
    cutSimEnabled,
    loadedToolShapes,
  ]);

  const allToolProfiles = useMemo(() => {
    const map: Record<number, RadialToolProfile> = {};
    for (const [k, v] of Object.entries(loadedToolShapes)) {
      map[Number(k)] = v.profile;
    }
    if (activeTool && activeToolProfile && !map[activeTool.number]) {
      map[activeTool.number] = activeToolProfile;
    }
    return Object.keys(map).length > 0 ? map : undefined;
  }, [loadedToolShapes, activeTool, activeToolProfile]);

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

  useEffect(() => {
    rendererRef.current?.setToolAxis?.(toolAxis);
  }, [toolAxis, rendererEpoch]);

  useEffect(() => {
    rendererRef.current?.setKinematicsLinks?.(kinematicsLinks);
  }, [kinematicsLinks, rendererEpoch]);

  // Highlighted sourceRef (active execution line or selected line)
  useEffect(() => {
    rendererRef.current?.setHighlight(highlight);
  }, [highlight, rendererEpoch]);

  // Run stock cut simulation: zero-readback GPU-direct raymarching when supported by both
  // the selected engine and active renderer, otherwise Web Worker mesh simulation.
  useEffect(() => {
    if (!cutSimEnabled || !igm || !hasCutSegments) {
      setSimMesh(null);
      setSimCollisions([]);
      setSimToolLegend([]);
      rendererRef.current?.setSdfVolume?.(null);
      setSimulating(false);
      return;
    }

    const client = simClientRef.current;
    if (!client) return;

    const seq = ++simSeqRef.current;
    const targetEngineId = resolvedSimEngine.id;
    const targetEntryUrl = resolvedSimEngine.entryUrl;
    const targetPluginId = resolvedSimEngine.pluginId;
    const hasGpuDirectRenderer =
      resolvedSimEngine.capabilities.includes('gpu-volume') &&
      typeof rendererRef.current?.getGpuDevice === 'function' &&
      typeof rendererRef.current?.setSdfVolume === 'function';

    setSimulating(true);

    const presets = resolvedSimEngine.qualityResolutions;
    const targetResolution = isScrubbing ? presets.scrub : presets[simQuality];
    const debounceMs = hasGpuDirectRenderer ? (isScrubbing ? 0 : 16) : isScrubbing ? 25 : 60;

    const baseOpts = {
      stock: effectiveStock ?? undefined,
      tools: igm.tools,
      defaultTool: activeTool ?? undefined,
      defaultToolProfile: activeToolProfile ?? undefined,
      toolProfiles: allToolProfiles,
      progress: effectiveProgress,
      rotaryAxisA: rotary4thAxis
        ? { enabled: true, radiusMm: Math.max(1, rotaryRadiusMm) }
        : { enabled: false, radiusMm: rotaryRadiusMm },
      kinematics: kinematics ?? undefined,
    };

    // For high-res 3D voxel passes, render an instant preview first, then refine in background
    const useProgressiveRefine =
      !hasGpuDirectRenderer &&
      !isScrubbing &&
      resolvedSimEngine.id === 'voxel-sdf-3d' &&
      targetResolution > 112;

    const abortController = new AbortController();
    const onProgress = (fraction: number) => {
      if (simSeqRef.current === seq) {
        setSimProgressPct(Math.round(fraction * 100));
      }
    };
    const runOpts = { ...baseOpts, signal: abortController.signal, onProgress };

    const timer = window.setTimeout(() => {
      setSimProgressPct(null);
      if (hasGpuDirectRenderer) {
        const useGpuProgressive = !isScrubbing && targetResolution >= 300;
        void Promise.all([
          Promise.resolve(rendererRef.current?.getGpuDevice?.() ?? null),
          pluginRegistry.loadStockSimEngine(targetEngineId),
        ])
          .then(async ([gpuDevice, loaded]): Promise<SdfVolumeDescriptor | null> => {
            if (!gpuDevice || !loaded?.simulateGpuVolume) return null;
            if (targetPluginId) pluginRegistry.markPluginLoaded(targetPluginId);

            // Instant low-res preview (~5 ms) before refining to 384³ / 512³ so UI feels zero-latency
            if (useGpuProgressive) {
              const previewVol = (await loaded.simulateGpuVolume(gpuDevice, igm, {
                ...runOpts,
                resolution: presets.scrub,
                detectCollisions: false,
              })) as SdfVolumeDescriptor | null;
              if (simSeqRef.current !== seq || abortController.signal.aborted) return null;
              if (previewVol) {
                setSimMesh(null);
                rendererRef.current?.setSdfVolume?.(previewVol);
                setSimToolLegend(previewVol.toolLegend ?? []);
              }
            }

            const result = await loaded.simulateGpuVolume(gpuDevice, igm, {
              ...runOpts,
              resolution: targetResolution,
              detectCollisions: !isScrubbing,
            });
            return (result as SdfVolumeDescriptor | null) ?? null;
          })
          .then((vol) => {
            if (simSeqRef.current !== seq) return;
            setSimMesh(null);
            rendererRef.current?.setSdfVolume?.(vol);
            setSimToolLegend(vol?.toolLegend ?? []);
            if (!isScrubbing) {
              setSimCollisions(vol?.collisions ?? []);
              setSimCollisionIdx(0);
            }
            setSimulating(false);
            setSimProgressPct(null);
          })
          .catch((err) => {
            if (!abortController.signal.aborted) {
              console.error('[webgpu-raymarch] Direct GPU volume simulation failed:', err);
            }
            if (simSeqRef.current === seq) {
              setSimulating(false);
              setSimProgressPct(null);
            }
          });
        return;
      }

      rendererRef.current?.setSdfVolume?.(null);
      setSimCollisions([]);
      setSimToolLegend([]);
      if (useProgressiveRefine) {
        const previewRes = Math.min(80, presets.scrub + 16);
        void client
          .simulate(igm, { ...runOpts, resolution: previewRes }, targetEngineId, targetEntryUrl)
          .then((previewMesh) => {
            if (targetPluginId) pluginRegistry.markPluginLoaded(targetPluginId);
            if (simSeqRef.current !== seq) return;
            setSimMesh(previewMesh);
            return client.simulate(
              igm,
              { ...runOpts, resolution: targetResolution },
              targetEngineId,
              targetEntryUrl,
            );
          })
          .then((fullMesh) => {
            if (fullMesh && simSeqRef.current === seq) {
              setSimMesh(fullMesh);
              setSimulating(false);
              setSimProgressPct(null);
            }
          })
          .catch((err) => {
            if (!abortController.signal.aborted) {
              console.error('[stock-sim] Progressive stock simulation failed:', err);
            }
            if (simSeqRef.current === seq) {
              setSimulating(false);
              setSimProgressPct(null);
            }
          });
      } else {
        void client
          .simulate(igm, { ...runOpts, resolution: targetResolution }, targetEngineId, targetEntryUrl)
          .then((mesh) => {
            if (targetPluginId) pluginRegistry.markPluginLoaded(targetPluginId);
            if (simSeqRef.current === seq) {
              setSimMesh(mesh);
              setSimulating(false);
              setSimProgressPct(null);
            }
          })
          .catch((err) => {
            if (!abortController.signal.aborted) {
              console.error('[stock-sim] Stock simulation failed:', err);
            }
            if (simSeqRef.current === seq) {
              setSimulating(false);
              setSimProgressPct(null);
            }
          });
      }
    }, debounceMs);

    return () => {
      window.clearTimeout(timer);
      abortController.abort();
    };
  }, [
    cutSimEnabled,
    igm,
    hasCutSegments,
    activeTool,
    activeToolProfile,
    allToolProfiles,
    effectiveProgress,
    effectiveStock,
    simEngineId,
    resolvedSimEngine.id,
    resolvedSimEngine.entryUrl,
    simQuality,
    isScrubbing,
    rotary4thAxis,
    rotaryRadiusMm,
    kinematics,
    rendererEpoch,
  ]);

  const handleExportCutSimStl = async () => {
    if (!igm || exportingStl) return;
    setExportingStl(true);
    try {
      let mesh: MeshGeometryData | null = simMesh;
      if (!mesh && resolvedSimEngine.capabilities.includes('gpu-volume')) {
        const [gpuDevice, loaded] = await Promise.all([
          Promise.resolve(rendererRef.current?.getGpuDevice?.() ?? null),
          pluginRegistry.loadStockSimEngine(resolvedSimEngine.id),
        ]);
        if (gpuDevice && loaded?.extractMesh) {
          const extracted = await loaded.extractMesh(gpuDevice, igm, {
            stock: effectiveStock ?? undefined,
            tools: igm.tools,
            defaultTool: activeTool ?? undefined,
            defaultToolProfile: activeToolProfile ?? undefined,
            toolProfiles: allToolProfiles,
            progress: effectiveProgress,
            resolution: Math.min(resolvedSimEngine.qualityResolutions[simQuality], 256),
            rotaryAxisA: rotary4thAxis
              ? { enabled: true, radiusMm: Math.max(1, rotaryRadiusMm) }
              : { enabled: false, radiusMm: rotaryRadiusMm },
            kinematics: kinematics ?? undefined,
          });
          mesh = extracted;
        }
      }
      if (!mesh || mesh.positions.length === 0) return;

      const stlBytes = meshToBinaryStl(mesh, 'KMotionXCNC Cut Sim Stock');
      const copy = new Uint8Array(stlBytes.byteLength);
      copy.set(stlBytes);
      const blob = new Blob([copy.buffer], { type: 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'cut-sim-stock.stl';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch (err) {
      console.error('[stock-sim] STL export failed:', err);
    } finally {
      setExportingStl(false);
    }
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

  // Sync loaded 3D reference part model (.stl / .3mf / .wrl / .obj) alongside Cut Sim stock
  useEffect(() => {
    rendererRef.current?.setReferenceModel?.(loadedModel?.geometry ?? null, { opacity: 0.45 });
  }, [loadedModel, rendererEpoch]);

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

  const load3dModelFromFile = async (file: File) => {
    try {
      setModelError(null);
      const buffer = await file.arrayBuffer();
      if (/\.(step|stp)$/i.test(file.name)) {
        const kernel = await pluginRegistry.loadService<CadKernelService>('cad-kernel');
        if (!kernel) {
          throw new Error(
            'STEP support requires the OpenCASCADE B-Rep Kernel plugin ("cad-kernel" service).',
          );
        }
        const imported = await kernel.importStep(buffer, {
          linearDeflectionMm: 0.1,
        });
        kernel.disposeSolid(imported.solidId);
        setLoadedModel({ filename: file.name, geometry: imported.mesh });
      } else {
        const geometry = await load3dMeshFile(buffer, file.name);
        setLoadedModel({ filename: file.name, geometry });
      }
    } catch (err) {
      setModelError(err instanceof Error ? err.message : 'Failed to load 3D model');
    }
  };

  const handleLoad3dFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    await load3dModelFromFile(file);
  };

  const isSupported3dDropFile = (name: string): boolean =>
    /\.(step|stp|stl|3mf|wrl|vrml|obj)$/i.test(name);

  const handleViewportDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (mode !== 'cam') return;
    if (e.dataTransfer.types.includes('Files')) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      if (!isDragOverModel) setIsDragOverModel(true);
    }
  };

  const handleViewportDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setIsDragOverModel(false);
    }
  };

  const handleViewportDrop = (e: React.DragEvent<HTMLDivElement>) => {
    setIsDragOverModel(false);
    if (mode !== 'cam') return;
    const files = Array.from(e.dataTransfer.files ?? []);
    const meshFile = files.find((f) => isSupported3dDropFile(f.name));
    if (!meshFile) return;
    e.preventDefault();
    void load3dModelFromFile(meshFile);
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
                  if (!stockPopoverOpen) {
                    syncFormFromStock(effectiveStock);
                  }
                  setStockPopoverOpen((v) => !v);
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

              {/* Load 3D Reference Model (.stl / .3mf / .wrl / .obj) */}
              {loadedModel ? (
                <div className="flex items-center gap-1 rounded-md border border-cyan-400/50 bg-cyan-500/15 px-2 py-1 text-[11px] font-semibold text-cyan-300 backdrop-blur-sm">
                  <span className="max-w-[110px] truncate" title={loadedModel.filename}>
                    {loadedModel.filename}
                  </span>
                  <button
                    type="button"
                    onClick={() => setLoadedModel(null)}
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
                  title="Overlay a 3D reference part/stock (.stl, .3mf, .wrl, .obj)"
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
              onClick={() => setModelError(null)}
              title="Dismiss error"
              className="shrink-0 rounded p-0.5 hover:bg-red-500/20 hover:text-white"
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
              onClick={() => setStockPopoverOpen(false)}
              className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          {/* Shape selector */}
          <div className="mb-2.5 grid grid-cols-2 gap-1 rounded bg-[var(--bg-surface)] p-0.5 text-[11px] font-semibold">
            <button
              type="button"
              onClick={() => setStockKind('box')}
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
              onClick={() => setStockKind('cylinder')}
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
                  <input
                    type="number"
                    step="any"
                    min={0.1}
                    value={toUiLen(boxW)}
                    onChange={(e) => setBoxW(Math.max(0.1, fromUiLen(Number(e.target.value))))}
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
                  />
                </label>
                <label className="flex flex-col gap-0.5">
                  <span className="text-[10px] text-[var(--text-muted)]">Depth Y</span>
                  <input
                    type="number"
                    step="any"
                    min={0.1}
                    value={toUiLen(boxD)}
                    onChange={(e) => setBoxD(Math.max(0.1, fromUiLen(Number(e.target.value))))}
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
                  />
                </label>
                <label className="flex flex-col gap-0.5">
                  <span className="text-[10px] text-[var(--text-muted)]">Height Z</span>
                  <input
                    type="number"
                    step="any"
                    min={0.1}
                    value={toUiLen(boxH)}
                    onChange={(e) => setBoxH(Math.max(0.1, fromUiLen(Number(e.target.value))))}
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
                  />
                </label>
              </div>
              <div className="grid grid-cols-3 gap-1.5">
                <label className="flex flex-col gap-0.5">
                  <span className="text-[10px] text-[var(--text-muted)]">Min X</span>
                  <input
                    type="number"
                    step="any"
                    value={toUiLen(boxMinX)}
                    onChange={(e) => setBoxMinX(fromUiLen(Number(e.target.value)))}
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
                  />
                </label>
                <label className="flex flex-col gap-0.5">
                  <span className="text-[10px] text-[var(--text-muted)]">Min Y</span>
                  <input
                    type="number"
                    step="any"
                    value={toUiLen(boxMinY)}
                    onChange={(e) => setBoxMinY(fromUiLen(Number(e.target.value)))}
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
                  />
                </label>
                <label className="flex flex-col gap-0.5">
                  <span className="text-[10px] text-[var(--text-muted)]">Min Z</span>
                  <input
                    type="number"
                    step="any"
                    value={toUiLen(boxMinZ)}
                    onChange={(e) => setBoxMinZ(fromUiLen(Number(e.target.value)))}
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
                  />
                </label>
              </div>
              {/* Quick placement presets */}
              <div className="flex flex-wrap gap-1 text-[10px]">
                <button
                  type="button"
                  onClick={() => setBoxMinZ(-boxH)}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  Z=0 Top
                </button>
                <button
                  type="button"
                  onClick={() => setBoxMinZ(0)}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  Z=0 Bottom
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setBoxMinX(-boxW / 2);
                    setBoxMinY(-boxD / 2);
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
                  <input
                    type="number"
                    step="any"
                    min={0.1}
                    value={toUiLen(cylDia)}
                    onChange={(e) => setCylDia(Math.max(0.1, fromUiLen(Number(e.target.value))))}
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
                  />
                </label>
                <label className="flex flex-col gap-0.5">
                  <span className="text-[10px] text-[var(--text-muted)]">Height</span>
                  <input
                    type="number"
                    step="any"
                    min={0.1}
                    value={toUiLen(cylH)}
                    onChange={(e) => setCylH(Math.max(0.1, fromUiLen(Number(e.target.value))))}
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
                  />
                </label>
                <label className="flex flex-col gap-0.5">
                  <span className="text-[10px] text-[var(--text-muted)]">Axis</span>
                  <select
                    value={cylAxis}
                    onChange={(e) => setCylAxis(e.target.value as 'X' | 'Y' | 'Z')}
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
                  <input
                    type="number"
                    step="any"
                    value={toUiLen(cylCx)}
                    onChange={(e) => setCylCx(fromUiLen(Number(e.target.value)))}
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
                  />
                </label>
                <label className="flex flex-col gap-0.5">
                  <span className="text-[10px] text-[var(--text-muted)]">Center Y</span>
                  <input
                    type="number"
                    step="any"
                    value={toUiLen(cylCy)}
                    onChange={(e) => setCylCy(fromUiLen(Number(e.target.value)))}
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
                  />
                </label>
                <label className="flex flex-col gap-0.5">
                  <span className="text-[10px] text-[var(--text-muted)]">Z Top</span>
                  <input
                    type="number"
                    step="any"
                    value={toUiLen(cylZTop)}
                    onChange={(e) => setCylZTop(fromUiLen(Number(e.target.value)))}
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
            <button
              type="button"
              onClick={() => {
                setStockOverride(buildDraftStock());
                setLoadedModel(null);
              }}
              className="btn-workshop !min-h-7 !px-2 !text-[11px] !bg-[var(--accent-primary)] !text-slate-950 !border-transparent"
            >
              Apply Live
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
                    setLoadedModel(null);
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
            {(stockOverride || (igm?.stock && onClearStockFromProgram)) && (
              <button
                type="button"
                onClick={() => {
                  if (stockOverride) {
                    setStockOverride(null);
                  } else if (onClearStockFromProgram) {
                    onClearStockFromProgram();
                  }
                }}
                title={
                  stockOverride
                    ? 'Revert live preview stock override'
                    : 'Remove stock from model and program'
                }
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
          <div className="flex min-w-[200px] flex-1 items-center gap-2">
            <span className="shrink-0 font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
              {isRunning ? 'Live Cut' : 'Cut Progress'}
            </span>
            <input
              type="range"
              min={0}
              max={100}
              step={1}
              value={Math.round(effectiveProgress * 100)}
              disabled={isRunning}
              onPointerDown={() => setIsScrubbing(true)}
              onPointerUp={() => setIsScrubbing(false)}
              onPointerCancel={() => setIsScrubbing(false)}
              onBlur={() => setIsScrubbing(false)}
              onChange={(e) => setSimProgress(Number(e.target.value) / 100)}
              className="h-1.5 flex-1 cursor-pointer accent-emerald-400 disabled:cursor-default"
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

          {simCollisions.length > 0 && (
            <button
              type="button"
              onClick={() => {
                const col = simCollisions[simCollisionIdx % simCollisions.length];
                setSimCollisionIdx((i) => (i + 1) % simCollisions.length);
                if (col?.source) {
                  onSelectSource?.(col.source);
                }
              }}
              title="Click to jump to colliding G-code line (red highlight on stock)"
              className="inline-flex items-center gap-1 rounded border border-red-500/70 bg-red-500/20 px-2 py-0.5 text-[10px] font-bold text-red-300 transition hover:bg-red-500/30"
            >
              <AlertTriangle className="h-3 w-3 shrink-0" />
              <span>
                {simCollisions.length} {simCollisions.length === 1 ? 'Collision' : 'Collisions'}
                {(() => {
                  const cur = simCollisions[simCollisionIdx % simCollisions.length];
                  if (!cur) return '';
                  const tag = cur.kind === 'rapid-crash' ? 'G0' : 'Shank';
                  const line = cur.source?.line ? ` L${cur.source.line}` : '';
                  return ` (${tag}${line})`;
                })()}
              </span>
            </button>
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

          {cutSimEnabled && hasCutSegments && (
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
          {kinematicsLabel && (
            <span
              className="inline-flex items-center gap-1 rounded bg-sky-500/20 px-1.5 py-0.5 text-[10px] font-bold text-sky-300"
              title="Active KMotionX kinematics model (data/Kinematics.txt)"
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

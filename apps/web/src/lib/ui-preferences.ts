import type { BRepExportFidelity } from '@kmxcnc/cam-engine';
import type { KinematicsModelRef } from '@kmxcnc/plugin-sdk';
import type { CameraViewState, RendererBackendId, StockSimEngineId } from '@kmxcnc/viewer-3d';

export const VIEWER3D_PREFS_STORAGE_KEY = 'kmxcnc:viewer3d-prefs';
export const CADCAM_UI_PREFS_STORAGE_KEY = 'kmxcnc:cadcam-ui-prefs';

export type Viewer3dViewId = 'cnc' | 'cadcam' | 'default';
export type Viewer3dSimQuality = 'fast' | 'high' | 'ultra';
export type CadDisplayMode = 'shaded' | 'edges' | 'wireframe' | 'mesh';
export type CadDisplayQuality = 'low' | 'medium' | 'high';
export type Viewer3dCompViewMode = 'both' | 'compensated' | 'original';
export type Viewer3dClipAxis = 'off' | 'X' | 'Y' | 'Z';

export interface Viewer3dPreferences {
  camModel?: KinematicsModelRef;
  liveModels?: Record<string, KinematicsModelRef>;
  stepFidelity?: BRepExportFidelity;
  rendererId?: RendererBackendId;
  cutSimEnabled?: boolean;
  simEngineId?: StockSimEngineId;
  simQuality?: Viewer3dSimQuality;
  stockOpacity?: number;
  stockColorByTool?: boolean;
  clipAxis?: Viewer3dClipAxis;
  clipFraction?: number;
  clipFlip?: boolean;
  showAxes?: boolean;
  cadMode?: CadDisplayMode;
  cadQuality?: CadDisplayQuality;
  compViewMode?: Viewer3dCompViewMode;
  cameras?: Partial<Record<Viewer3dViewId, CameraViewState>>;
}

export interface CadCanvas2dCameraPref {
  cx: number;
  cy: number;
  zoom: number;
}

export interface CadCamUiPreferences {
  viewportMode?: '2d' | '3d';
  showCodePreview?: boolean;
  selectedPostId?: string;
  snapEnabled?: boolean;
  gridStepMm?: number;
  showDimensions?: boolean;
  canvas2dCamera?: CadCanvas2dCameraPref;
}

function getStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function isValidVec3(v: unknown): v is { x: number; y: number; z: number } {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return isFiniteNum(o.x) && isFiniteNum(o.y) && isFiniteNum(o.z);
}

function isValidCamera3d(v: unknown): v is CameraViewState {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return isValidVec3(o.position) && isValidVec3(o.target);
}

function isValidCamera2d(v: unknown): v is CadCanvas2dCameraPref {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return isFiniteNum(o.cx) && isFiniteNum(o.cy) && isFiniteNum(o.zoom) && o.zoom > 0;
}

export function loadViewer3dPrefs(): Viewer3dPreferences {
  const storage = getStorage();
  if (!storage) return {};
  try {
    const raw = storage.getItem(VIEWER3D_PREFS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return {};

    const out: Viewer3dPreferences = {};
    const cam = parsed.camModel as Partial<KinematicsModelRef> | null;
    if (typeof cam?.pluginId === 'string' && cam.pluginId.trim() && typeof cam.id === 'string' && cam.id.trim()) {
      out.camModel = { pluginId: cam.pluginId, id: cam.id };
    }
    if (parsed.liveModels && typeof parsed.liveModels === 'object') {
      out.liveModels = Object.fromEntries(Object.entries(parsed.liveModels).flatMap(([key, ref]) =>
        ref && typeof ref.id === 'string' && ref.id && typeof ref.pluginId === 'string' && ref.pluginId
          ? [[key, { pluginId: ref.pluginId, id: ref.id }]] : []));
    }
    const fidelity = parsed.stepFidelity;
    if (fidelity === 'fast' || fidelity === 'standard' || fidelity === 'exact') {
      out.stepFidelity = fidelity;
    }
    if (typeof parsed.rendererId === 'string' && parsed.rendererId.trim()) {
      out.rendererId = parsed.rendererId as RendererBackendId;
    }
    if (typeof parsed.cutSimEnabled === 'boolean') {
      out.cutSimEnabled = parsed.cutSimEnabled;
    }
    if (typeof parsed.simEngineId === 'string' && parsed.simEngineId.trim()) {
      out.simEngineId = parsed.simEngineId as StockSimEngineId;
    }
    if (parsed.simQuality === 'fast' || parsed.simQuality === 'high' || parsed.simQuality === 'ultra') {
      out.simQuality = parsed.simQuality;
    }
    if (isFiniteNum(parsed.stockOpacity)) {
      out.stockOpacity = Math.max(0.2, Math.min(1, parsed.stockOpacity));
    }
    if (typeof parsed.stockColorByTool === 'boolean') {
      out.stockColorByTool = parsed.stockColorByTool;
    }
    if (
      parsed.clipAxis === 'off' ||
      parsed.clipAxis === 'X' ||
      parsed.clipAxis === 'Y' ||
      parsed.clipAxis === 'Z'
    ) {
      out.clipAxis = parsed.clipAxis;
    }
    if (isFiniteNum(parsed.clipFraction)) {
      out.clipFraction = Math.max(0, Math.min(1, parsed.clipFraction));
    }
    if (typeof parsed.clipFlip === 'boolean') {
      out.clipFlip = parsed.clipFlip;
    }
    const { cadMode, cadQuality } = parsed;
    if (cadMode === 'shaded' || cadMode === 'edges' || cadMode === 'wireframe' || cadMode === 'mesh') out.cadMode = cadMode;
    else if (typeof parsed.showCadEdges === 'boolean') out.cadMode = parsed.showCadEdges ? 'edges' : 'shaded';
    if (cadQuality === 'low' || cadQuality === 'medium' || cadQuality === 'high') out.cadQuality = cadQuality;
    if (typeof parsed.showAxes === 'boolean') {
      out.showAxes = parsed.showAxes;
    }
    if (
      parsed.compViewMode === 'both' ||
      parsed.compViewMode === 'compensated' ||
      parsed.compViewMode === 'original'
    ) {
      out.compViewMode = parsed.compViewMode;
    }
    if (parsed.cameras && typeof parsed.cameras === 'object') {
      const cams: Partial<Record<Viewer3dViewId, CameraViewState>> = {};
      for (const key of ['cnc', 'cadcam', 'default'] as const) {
        const candidate = (parsed.cameras as Record<string, unknown>)[key];
        if (isValidCamera3d(candidate)) {
          cams[key] = candidate;
        }
      }
      if (Object.keys(cams).length > 0) {
        out.cameras = cams;
      }
    }
    return out;
  } catch {
    return {};
  }
}

const viewer3dListeners = new Set<(prefs: Viewer3dPreferences) => void>();

/** Subscribes to live `Viewer3dPreferences` updates (e.g. changing 3D renderer in App Settings). */
export function subscribeViewer3dPrefs(
  listener: (prefs: Viewer3dPreferences) => void,
): () => void {
  viewer3dListeners.add(listener);
  return () => {
    viewer3dListeners.delete(listener);
  };
}

export function saveViewer3dPrefs(patch: Partial<Viewer3dPreferences>): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    const current = loadViewer3dPrefs();
    const next: Viewer3dPreferences = {
      ...current,
      ...patch,
      ...(patch.cameras
        ? { cameras: { ...current.cameras, ...patch.cameras } }
        : {}),
    };
    storage.setItem(VIEWER3D_PREFS_STORAGE_KEY, JSON.stringify(next));
    for (const listener of viewer3dListeners) {
      listener(next);
    }
  } catch {
    // Ignore quota/storage errors
  }
}

export function saveViewer3dCamera(viewId: Viewer3dViewId, state: CameraViewState): void {
  if (!isValidCamera3d(state)) return;
  saveViewer3dPrefs({ cameras: { [viewId]: state } });
}

export function loadCadCamUiPrefs(): CadCamUiPreferences {
  const storage = getStorage();
  if (!storage) return {};
  try {
    const raw = storage.getItem(CADCAM_UI_PREFS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return {};

    const out: CadCamUiPreferences = {};
    if (parsed.viewportMode === '2d' || parsed.viewportMode === '3d') {
      out.viewportMode = parsed.viewportMode;
    }
    if (typeof parsed.showCodePreview === 'boolean') {
      out.showCodePreview = parsed.showCodePreview;
    }
    if (typeof parsed.selectedPostId === 'string' && parsed.selectedPostId.trim()) {
      out.selectedPostId = parsed.selectedPostId;
    }
    if (typeof parsed.snapEnabled === 'boolean') {
      out.snapEnabled = parsed.snapEnabled;
    }
    if (isFiniteNum(parsed.gridStepMm) && parsed.gridStepMm > 0) {
      out.gridStepMm = parsed.gridStepMm;
    }
    if (typeof parsed.showDimensions === 'boolean') {
      out.showDimensions = parsed.showDimensions;
    }
    if (isValidCamera2d(parsed.canvas2dCamera)) {
      out.canvas2dCamera = parsed.canvas2dCamera;
    }
    return out;
  } catch {
    return {};
  }
}

export function saveCadCamUiPrefs(patch: Partial<CadCamUiPreferences>): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    const current = loadCadCamUiPrefs();
    const next: CadCamUiPreferences = { ...current, ...patch };
    storage.setItem(CADCAM_UI_PREFS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore quota/storage errors
  }
}

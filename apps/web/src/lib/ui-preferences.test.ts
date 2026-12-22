import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CADCAM_UI_PREFS_STORAGE_KEY,
  VIEWER3D_PREFS_STORAGE_KEY,
  loadCadCamUiPrefs,
  loadViewer3dPrefs,
  saveCadCamUiPrefs,
  saveViewer3dCamera,
  saveViewer3dPrefs,
} from './ui-preferences';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

describe('ui-preferences', () => {
  const originalWindow = (globalThis as { window?: unknown }).window;

  beforeEach(() => {
    (globalThis as { window?: unknown }).window = {
      localStorage: createMemoryStorage(),
    };
  });

  afterEach(() => {
    (globalThis as { window?: unknown }).window = originalWindow;
  });

  it('migrates the edge toggle and keeps display quality independent of simulation', () => {
    window.localStorage.setItem(VIEWER3D_PREFS_STORAGE_KEY, JSON.stringify({ showCadEdges: false, cadQuality: 'ultra' }));
    expect(loadViewer3dPrefs()).toEqual({ cadMode: 'shaded' });
    saveViewer3dPrefs({ cadMode: 'wireframe', cadQuality: 'high' });
    saveViewer3dPrefs({ simQuality: 'fast' });
    expect(loadViewer3dPrefs()).toMatchObject({ cadMode: 'wireframe', cadQuality: 'high', simQuality: 'fast' });
  });

  it('keeps only provider and model ids across unrelated viewer preference writes', () => {
    const ref = { pluginId: 'offline', id: 'table' };
    window.localStorage.setItem(VIEWER3D_PREFS_STORAGE_KEY, JSON.stringify({
      liveModels: { machine: { ...ref, params: { x: 123 } }, invalid: { id: 'table' } },
    }));
    saveViewer3dPrefs({ showAxes: true });
    expect(loadViewer3dPrefs().liveModels).toEqual({ machine: ref });
  });

  it('keeps offline selection independent of live mapping and never trusts a stored entry URL', () => {
    const liveModels = { machine: { pluginId: 'provider', id: 'live' } };
    const camModel = { pluginId: 'provider', id: 'offline' };
    window.localStorage.setItem(VIEWER3D_PREFS_STORAGE_KEY, JSON.stringify({
      liveModels, camModel: { ...camModel, entryUrl: 'untrusted' },
    }));
    expect(loadViewer3dPrefs()).toMatchObject({ liveModels });
    expect(loadViewer3dPrefs().camModel).toEqual(camModel);
    saveViewer3dPrefs({ camModel: undefined });
    expect(loadViewer3dPrefs().camModel).toBeUndefined();
    expect(loadViewer3dPrefs().liveModels).toEqual(liveModels);
  });

  it('persists and merges 3D viewer preferences and per-view cameras', () => {
    saveViewer3dPrefs({
      rendererId: 'native-webgpu',
      cutSimEnabled: true,
      simEngineId: 'webgpu-raymarch-3d',
      simQuality: 'ultra',
      stepFidelity: 'exact',
      stockOpacity: 0.65,
      stockColorByTool: true,
      clipAxis: 'Y',
      clipFraction: 0.35,
      clipFlip: true,
      showAxes: false,
      compViewMode: 'compensated',
    });
    saveViewer3dCamera('cadcam', {
      position: { x: 100, y: -120, z: 80 },
      target: { x: 10, y: 20, z: 0 },
    });
    saveViewer3dCamera('cnc', {
      position: { x: 200, y: -200, z: 150 },
      target: { x: 0, y: 0, z: 0 },
    });

    const loaded = loadViewer3dPrefs();
    expect(loaded.rendererId).toBe('native-webgpu');
    expect(loaded.cutSimEnabled).toBe(true);
    expect(loaded.simEngineId).toBe('webgpu-raymarch-3d');
    expect(loaded.simQuality).toBe('ultra');
    expect(loaded.stepFidelity).toBe('exact');
    expect(loaded.stockOpacity).toBe(0.65);
    expect(loaded.stockColorByTool).toBe(true);
    expect(loaded.clipAxis).toBe('Y');
    expect(loaded.clipFraction).toBe(0.35);
    expect(loaded.clipFlip).toBe(true);
    expect(loaded.showAxes).toBe(false);
    expect(loaded.compViewMode).toBe('compensated');
    expect(loaded.cameras?.cadcam?.position.x).toBe(100);
    expect(loaded.cameras?.cnc?.position.x).toBe(200);
  });

  it('persists CAD/CAM UI preferences and 2D camera safely', () => {
    saveCadCamUiPrefs({
      viewportMode: '2d',
      showCodePreview: true,
      selectedPostId: 'heidenhain-tnc',
      snapEnabled: false,
      gridStepMm: 10,
      showDimensions: false,
      canvas2dCamera: { cx: 42.5, cy: -18, zoom: 6.25 },
    });

    const loaded = loadCadCamUiPrefs();
    expect(loaded).toEqual({
      viewportMode: '2d',
      showCodePreview: true,
      selectedPostId: 'heidenhain-tnc',
      snapEnabled: false,
      gridStepMm: 10,
      showDimensions: false,
      canvas2dCamera: { cx: 42.5, cy: -18, zoom: 6.25 },
    });
  });

  it('ignores corrupt JSON and invalid camera values gracefully', () => {
    const ls = (globalThis as unknown as { window: { localStorage: Storage } }).window.localStorage;
    ls.setItem(VIEWER3D_PREFS_STORAGE_KEY, '{not-valid-json');
    ls.setItem(
      CADCAM_UI_PREFS_STORAGE_KEY,
      JSON.stringify({ viewportMode: 'invalid', canvas2dCamera: { cx: 1, cy: 2, zoom: -5 } }),
    );

    expect(loadViewer3dPrefs()).toEqual({});
    expect(loadCadCamUiPrefs()).toEqual({});
  });
});

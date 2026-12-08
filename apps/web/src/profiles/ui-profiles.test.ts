import type { DockviewApi, SerializedDockview } from 'dockview-react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyDefaultDockviewLayout,
  clearSavedLayout,
  COMPACT_WORKSPACE_QUERY,
  loadSavedLayout,
  saveLayout,
  UI_PROFILE_LIST,
  type WorkspaceLayoutMode,
} from './ui-profiles';

function layout(activeGroup: string): SerializedDockview {
  return {
    grid: {
      root: { type: 'branch', data: [] },
      width: 1200,
      height: 800,
      orientation: 'HORIZONTAL',
    },
    panels: {},
    activeGroup,
  } as SerializedDockview;
}

function createDockview() {
  const panels = new Map<string, {
    api: { setActive: ReturnType<typeof vi.fn> };
    group: { api: { setSize: ReturnType<typeof vi.fn> } };
  }>();
  const clear = vi.fn();
  const addPanel = vi.fn((options: Parameters<DockviewApi['addPanel']>[0]) => {
    const panel = {
      api: { setActive: vi.fn() },
      group: { api: { setSize: vi.fn() } },
    };
    panels.set(options.id, panel);
    return panel;
  });
  return {
    api: { clear, addPanel } as unknown as DockviewApi,
    clear,
    addPanel,
    panels,
  };
}

describe('saved workspace layouts', () => {
  let storage: Map<string, string>;

  beforeEach(() => {
    storage = new Map();
    vi.stubGlobal('localStorage', {
      getItem: vi.fn((key: string) => storage.get(key) ?? null),
      setItem: vi.fn((key: string, value: string) => storage.set(key, value)),
      removeItem: vi.fn((key: string) => storage.delete(key)),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('loads legacy desktop v1 entries with the default and explicit desktop mode', () => {
    const saved = layout('legacy');
    storage.set('kmxcnc:dockview-layout:v1:mill-3axis', JSON.stringify(saved));

    expect(loadSavedLayout('mill-3axis')).toEqual(saved);
    expect(loadSavedLayout('mill-3axis', 'desktop')).toEqual(saved);
    expect(loadSavedLayout('mill-3axis', 'compact')).toBeNull();
  });

  it('saves desktop under the legacy key and compact under its own suffix', () => {
    const desktop = layout('desktop');
    const compact = layout('compact');
    saveLayout('mill-3axis', desktop);
    saveLayout('mill-3axis', compact, 'compact');

    expect(storage.get('kmxcnc:dockview-layout:v1:mill-3axis')).toBe(JSON.stringify(desktop));
    expect(storage.get('kmxcnc:dockview-layout:v1:mill-3axis:compact')).toBe(JSON.stringify(compact));
    expect(loadSavedLayout('mill-3axis')).toEqual(desktop);
    expect(loadSavedLayout('mill-3axis', 'compact')).toEqual(compact);

    const updated = layout('updated-desktop');
    saveLayout('mill-3axis', updated, 'desktop');
    expect(loadSavedLayout('mill-3axis')).toEqual(updated);
    expect(loadSavedLayout('mill-3axis', 'compact')).toEqual(compact);
  });

  it.each<WorkspaceLayoutMode>(['desktop', 'compact'])(
    'resets only the selected %s layout without affecting other profiles or modes',
    (mode) => {
      const saved = layout('saved');
      for (const profile of ['mill-3axis', 'laser-compact'] as const) {
        saveLayout(profile, saved, 'desktop');
        saveLayout(profile, saved, 'compact');
      }

      clearSavedLayout('mill-3axis', mode);

      expect(loadSavedLayout('mill-3axis', mode)).toBeNull();
      expect(loadSavedLayout('mill-3axis', mode === 'desktop' ? 'compact' : 'desktop')).toEqual(saved);
      expect(loadSavedLayout('laser-compact', 'desktop')).toEqual(saved);
      expect(loadSavedLayout('laser-compact', 'compact')).toEqual(saved);
    },
  );

  it('defaults reset to desktop and leaves the compact layout intact', () => {
    const saved = layout('saved');
    saveLayout('mill-3axis', saved);
    saveLayout('mill-3axis', saved, 'compact');

    clearSavedLayout('mill-3axis');

    expect(loadSavedLayout('mill-3axis')).toBeNull();
    expect(loadSavedLayout('mill-3axis', 'compact')).toEqual(saved);
  });

  it.each<WorkspaceLayoutMode>(['desktop', 'compact'])(
    'returns null for missing or malformed %s entries',
    (mode) => {
      expect(loadSavedLayout('mill-3axis', mode)).toBeNull();
      const suffix = mode === 'compact' ? ':compact' : '';
      storage.set(`kmxcnc:dockview-layout:v1:mill-3axis${suffix}`, '{broken');
      expect(loadSavedLayout('mill-3axis', mode)).toBeNull();
    },
  );

  it('keeps saved layouts isolated by profile', () => {
    const mill = layout('mill');
    const laser = layout('laser');
    for (const mode of ['desktop', 'compact'] as const) {
      saveLayout('mill-3axis', mill, mode);
      saveLayout('laser-compact', laser, mode);
      expect(loadSavedLayout('mill-3axis', mode)).toEqual(mill);
      expect(loadSavedLayout('laser-compact', mode)).toEqual(laser);
      expect(loadSavedLayout('8axis', mode)).toBeNull();
    }
  });

  it.each<WorkspaceLayoutMode>(['desktop', 'compact'])(
    'handles unavailable storage without throwing in %s mode',
    (mode) => {
      const fail = () => { throw new Error('Storage unavailable'); };
      vi.stubGlobal('localStorage', { getItem: fail, setItem: fail, removeItem: fail });
      expect(loadSavedLayout('mill-3axis', mode)).toBeNull();
      expect(() => saveLayout('mill-3axis', layout('saved'), mode)).not.toThrow();
      expect(() => clearSavedLayout('mill-3axis', mode)).not.toThrow();
    },
  );
});

describe('default workspace layouts', () => {
  it('exports the narrow-width or short-height media query', () => {
    expect(COMPACT_WORKSPACE_QUERY).toBe('(max-width: 899px), (max-height: 499px)');
  });

  it.each(UI_PROFILE_LIST.map((profile) => profile.id))(
    'puts all six panels in the DRO group without pixel sizes for compact %s',
    (profileId) => {
      const { api, clear, addPanel, panels } = createDockview();
      applyDefaultDockviewLayout(api, profileId, 'compact');

      expect(clear).toHaveBeenCalledOnce();
      expect(clear.mock.invocationCallOrder[0]).toBeLessThan(addPanel.mock.invocationCallOrder[0]!);
      expect(addPanel.mock.calls.map(([options]) => options.id)).toEqual([
        'dro', 'controls', 'jog', 'viewer-3d', 'gcode-editor', 'logs',
      ]);
      expect(addPanel.mock.calls[0]?.[0]).toEqual({ id: 'dro', component: 'dro', title: 'DRO' });
      for (const [options] of addPanel.mock.calls.slice(1)) {
        expect(options.component).toBe(options.id);
        expect(options.position).toEqual({ referencePanel: panels.get('dro'), direction: 'within' });
      }
      for (const [id, panel] of panels) {
        expect(panel.group.api.setSize).not.toHaveBeenCalled();
        expect(panel.api.setActive).toHaveBeenCalledTimes(id === 'dro' ? 1 : 0);
      }
      expect(panels.get('dro')!.api.setActive.mock.invocationCallOrder[0])
        .toBeGreaterThan(addPanel.mock.invocationCallOrder[5]!);
    },
  );

  it.each(['mill-3axis', 'mill-4axis-rotary', '8axis', 'lathe-2axis', 'touch-big-jog'] as const)(
    'preserves desktop panel positions and sizes for %s when mode is omitted',
    (profileId) => {
      const { api, clear, addPanel, panels } = createDockview();
      applyDefaultDockviewLayout(api, profileId);

      expect(clear).toHaveBeenCalledOnce();
      expect(addPanel.mock.calls.map(([options]) => [options.id, options.position])).toEqual([
        ['viewer-3d', undefined],
        ['dro', { referencePanel: panels.get('viewer-3d'), direction: 'left' }],
        ['jog', { referencePanel: panels.get('dro'), direction: 'below' }],
        ['logs', { referencePanel: panels.get('viewer-3d'), direction: 'below' }],
        ['controls', { referencePanel: panels.get('viewer-3d'), direction: 'right' }],
        ['gcode-editor', { referencePanel: panels.get('controls'), direction: 'below' }],
      ]);
      for (const [id, size] of [
        ['dro', { width: profileId === '8axis' ? 350 : 300 }],
        ['jog', { height: 270 }],
        ['controls', { width: 360, height: 320 }],
        ['logs', { height: 190 }],
        ['gcode-editor', { height: 360 }],
      ] as const) {
        expect(panels.get(id)!.group.api.setSize).toHaveBeenCalledExactlyOnceWith(size);
      }
      expect(panels.get('viewer-3d')!.group.api.setSize).not.toHaveBeenCalled();
    },
  );

  it('preserves the laser desktop layout and original sizes with explicit desktop mode', () => {
    const { api, clear, addPanel, panels } = createDockview();
    applyDefaultDockviewLayout(api, 'laser-compact', 'desktop');

    expect(clear).toHaveBeenCalledOnce();
    expect(addPanel.mock.calls.map(([options]) => [options.id, options.position])).toEqual([
      ['viewer-3d', undefined],
      ['dro', { referencePanel: panels.get('viewer-3d'), direction: 'left' }],
      ['controls', { referencePanel: panels.get('dro'), direction: 'below' }],
      ['jog', { referencePanel: 'controls', direction: 'below' }],
      ['gcode-editor', { referencePanel: panels.get('viewer-3d'), direction: 'below' }],
      ['logs', { referencePanel: panels.get('gcode-editor'), direction: 'within' }],
    ]);
    expect(panels.get('dro')!.group.api.setSize).toHaveBeenCalledExactlyOnceWith({ width: 320 });
    expect(panels.get('gcode-editor')!.group.api.setSize).toHaveBeenCalledExactlyOnceWith({ height: 220 });
    for (const id of ['viewer-3d', 'controls', 'jog', 'logs']) {
      expect(panels.get(id)!.group.api.setSize).not.toHaveBeenCalled();
    }
  });
});

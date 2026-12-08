import { describe, expect, it } from 'vitest';
import { createEmptyDocument } from '@kmxcnc/igm';
import {
  decodeCamWorkspaceSnapshot,
  encodeCamWorkspaceSnapshot,
  loadCamWorkspaceSnapshot,
  saveCamWorkspaceSnapshot,
} from './cam-workspace-storage';

describe('cam-workspace-storage', () => {
  it('round-trips an IGM project, CAM settings, and UI state', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push({
      id: 'layer-1',
      name: 'Outline',
      visible: true,
      segments: [
        {
          id: 'seg-1',
          type: 'line',
          kind: 'geometry',
          layer: 'layer-1',
          start: { x: 0, y: 0, z: 0 },
          end: { x: 50, y: 0, z: 0 },
        },
      ],
    });

    const record = encodeCamWorkspaceSnapshot({
      name: 'my-bracket',
      savedAt: '2026-12-07T19:30:00.000Z',
      document: doc,
      cam: {
        selectedPostId: 'mill',
        postParamsById: { mill: { cutZ: -3, feedRate: 800 } },
        operations: [
          {
            id: 'op-1',
            name: 'Outline Pocket',
            enabled: true,
            kind: 'pocket',
            target: { type: 'layer', layerId: 'layer-1' },
            pocket: { toolDiameter: 6, depth: 3 },
          },
        ],
        optimize: {
          scale: 1,
          translateToOrigin: true,
          joinAdjacent: true,
          shortestPath: false,
        },
      },
      ui: {
        sidebarTab: 'cam',
        viewportMode: '3d',
        activeLayerId: 'layer-1',
        layerMillPresetIds: { 'layer-1': 'alu-rough' },
        preserveExecutableZ: false,
      },
    });

    const restored = decodeCamWorkspaceSnapshot(record);
    expect(restored).not.toBeNull();
    expect(restored!.savedAt).toBe('2026-12-07T19:30:00.000Z');
    expect(restored!.project.name).toBe('my-bracket');
    expect(restored!.project.document.layers).toHaveLength(1);
    expect(restored!.project.document.layers[0]?.segments).toHaveLength(1);
    expect(restored!.project.cam?.selectedPostId).toBe('mill');
    expect(restored!.project.cam?.operations?.[0]?.kind).toBe('pocket');
    expect(restored!.project.cam?.optimize?.translateToOrigin).toBe(true);
    expect(restored!.ui).toEqual({
      sidebarTab: 'cam',
      viewportMode: '3d',
      activeLayerId: 'layer-1',
      layerMillPresetIds: { 'layer-1': 'alu-rough' },
      preserveExecutableZ: false,
    });
  });

  it('rejects corrupt or unsupported snapshot records gracefully', () => {
    expect(decodeCamWorkspaceSnapshot(null)).toBeNull();
    expect(decodeCamWorkspaceSnapshot({ version: 99, projectJson: '{}' })).toBeNull();
    expect(decodeCamWorkspaceSnapshot({ version: 1, projectJson: 'not-json' })).toBeNull();
  });

  it('sanitizes invalid UI enum values while keeping valid fields', () => {
    const doc = createEmptyDocument(false);
    const record = encodeCamWorkspaceSnapshot({
      name: 'test',
      document: doc,
    });
    const restored = decodeCamWorkspaceSnapshot({
      ...record,
      ui: {
        sidebarTab: 'invalid-tab',
        viewportMode: '2d',
        preserveExecutableZ: true,
      },
    });
    expect(restored?.ui).toEqual({
      viewportMode: '2d',
      preserveExecutableZ: true,
    });
  });

  it('returns null without throwing when IndexedDB is unavailable', async () => {
    const doc = createEmptyDocument(false);
    const saved = await saveCamWorkspaceSnapshot({ name: 'test', document: doc });
    expect(saved).toBeNull();
    const loaded = await loadCamWorkspaceSnapshot();
    expect(loaded).toBeNull();
  });
});

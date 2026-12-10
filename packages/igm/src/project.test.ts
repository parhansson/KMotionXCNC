import { describe, expect, it } from 'vitest';
import {
  cloneIgmDocument,
  createEmptyDocument,
  ensureSegmentIds,
  parseIgmProject,
  serializeIgmProject,
} from './index';

describe('IGM project serialization & segment IDs', () => {
  it('assigns unique IDs to segments missing IDs and preserves existing ones', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push({
      id: 'layer-1',
      name: 'Outline',
      visible: true,
      segments: [
        {
          id: 'fixed-id',
          type: 'line',
          kind: 'geometry',
          start: { x: 0, y: 0, z: 0 },
          end: { x: 50, y: 0, z: 0 },
          layer: 'layer-1',
        },
        {
          type: 'line',
          kind: 'geometry',
          start: { x: 50, y: 0, z: 0 },
          end: { x: 50, y: 30, z: 0 },
          layer: 'layer-1',
        },
      ],
    });

    const normalized = ensureSegmentIds(doc);
    const segs = normalized.layers[0]!.segments;
    expect(segs[0]!.id).toBe('fixed-id');
    expect(segs[1]!.id).toBeTruthy();
    expect(segs[1]!.id).not.toBe('fixed-id');
    expect(normalized.bounds.empty).toBe(false);
    expect(normalized.bounds.max.x).toBe(50);
    expect(normalized.bounds.max.y).toBe(30);
  });

  it('round-trips IgmProjectFile with CAM settings', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push({
      id: 'cuts',
      name: 'Cuts',
      visible: true,
      shapes: [
        {
          id: 'shape-1',
          name: 'Rect 40×25',
          shape: {
            kind: 'rect',
            centerX: 50,
            centerY: 40,
            lengthX: 40,
            widthY: 25,
            cornerRadius: 4,
          },
        },
      ],
      segments: [
        {
          type: 'arc',
          kind: 'geometry',
          start: { x: 10, y: 0, z: 0 },
          end: { x: 0, y: 10, z: 0 },
          center: { x: 0, y: 0 },
          clockwise: false,
          plane: 'XY',
          layer: 'cuts',
          shapeId: 'shape-1',
        },
      ],
    });

    const json = serializeIgmProject({
      name: 'bracket-v2',
      document: doc,
      cam: {
        selectedPostId: 'mill',
        postParamsById: { mill: { feedRate: 600, cutZ: -3 } },
        operations: [
          {
            id: 'op-1',
            name: 'Rect Pocket 40×25',
            enabled: true,
            kind: 'pocket',
            target: { type: 'shapes', shapeIds: ['shape-1'] },
            pocket: { toolDiameter: 6, depth: 6, stepDown: 2, stepOverPct: 50 },
          },
        ],
        optimize: { translateToOrigin: false, joinAdjacent: true, shortestPath: true },
      },
    });

    const loaded = parseIgmProject(json);
    expect(loaded.format).toBe('kmxcnc-igm-project');
    expect(loaded.name).toBe('bracket-v2');
    expect(loaded.document.layers).toHaveLength(1);
    expect(loaded.document.layers[0]!.segments[0]!.id).toBeTruthy();
    expect(loaded.document.layers[0]!.segments[0]!.shapeId).toBe('shape-1');
    expect(loaded.document.layers[0]!.shapes).toHaveLength(1);
    expect(loaded.document.layers[0]!.shapes![0]!.shape).toEqual({
      kind: 'rect',
      centerX: 50,
      centerY: 40,
      lengthX: 40,
      widthY: 25,
      cornerRadius: 4,
    });
    expect(loaded.cam?.operations).toHaveLength(1);
    expect(loaded.cam?.operations![0]!.kind).toBe('pocket');
    expect(loaded.cam?.selectedPostId).toBe('mill');
    expect(loaded.cam?.postParamsById?.mill?.feedRate).toBe(600);
  });

  it('accepts a bare IgmDocument JSON as fallback', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push({
      id: 'base',
      name: 'Base',
      visible: true,
      segments: [
        {
          type: 'line',
          kind: 'geometry',
          start: { x: 0, y: 0, z: 0 },
          end: { x: 10, y: 0, z: 0 },
          layer: 'base',
        },
      ],
    });

    const loaded = parseIgmProject(JSON.stringify(doc), 'raw-model');
    expect(loaded.name).toBe('raw-model');
    expect(loaded.document.layers[0]!.segments[0]!.id).toBeTruthy();
  });

  it('deep-clones IgmDocument for isolated undo snapshots', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push({
      id: 'l1',
      name: 'L1',
      visible: true,
      segments: [
        {
          id: 's1',
          type: 'line',
          kind: 'geometry',
          start: { x: 1, y: 2, z: 0 },
          end: { x: 3, y: 4, z: 0 },
          layer: 'l1',
        },
      ],
    });
    const copy = cloneIgmDocument(doc);
    copy.layers[0]!.segments[0]!.end.x = 999;
    expect(doc.layers[0]!.segments[0]!.end.x).toBe(3);
  });

  it('preserves optional layer elevationZ and reference role on project roundtrip', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push(
      { id: 'step', name: 'Step', visible: true, elevationZ: -6, segments: [] },
      { id: 'clamps', name: 'Clamps', visible: true, elevationZ: 15, role: 'reference', segments: [] },
    );
    const json = serializeIgmProject({ name: 'elev-test', document: doc });
    const parsed = parseIgmProject(json);
    expect(parsed.document.layers[0]!.elevationZ).toBe(-6);
    expect(parsed.document.layers[0]!.role).toBeUndefined();
    expect(parsed.document.layers[1]!.elevationZ).toBe(15);
    expect(parsed.document.layers[1]!.role).toBe('reference');
  });
});

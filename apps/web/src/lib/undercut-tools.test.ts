import { describe, expect, it } from 'vitest';
import type { IgmTool } from '@kmxcnc/igm';
import { buildToolRenderParts } from '@kmxcnc/viewer-3d/theme';
import { parseToolLibraryFile, serializeToolLibraryJson } from './global-tool-library-storage';
import { editLibraryTool, syncHeadAssignments } from './undercut-tools';

const slot: IgmTool = {
  number: 7, type: 'tslot', diameter: 12, length: 40, headHeight: 4, neckDiameter: 6,
  holder: { stickoutMm: 25, segments: [{ height: 10, bottomDiameter: 20, topDiameter: 22 }] },
};

describe('undercut tool library', () => {
  it('binds an inline-edited Auto slot and keeps subsequent library edits in sync', () => {
    const op = { id: 'a', name: 'slot', kind: 'contour' as const, enabled: true,
      target: { type: 'layer' as const, layerId: 'p' }, contour: { toolDiameter: 6, cutZ: -5 } };
    const resolved = { a: { ...slot, type: 'flat' as const } };
    expect(syncHeadAssignments([op], [slot], resolved)[0]).toBe(op);
    const bound = syncHeadAssignments([op], [slot], resolved, 7);
    expect(bound[0]?.contour).toMatchObject({ toolNumber: 7, toolType: 'tslot', toolDiameter: 12, cutZ: -5 });
    expect(syncHeadAssignments(bound, [{ ...slot, type: 'flat', diameter: 10 }], {})[0]?.contour)
      .toMatchObject({ toolNumber: 7, toolType: 'flat', toolDiameter: 10, cutZ: -5 });
  });
  it('initializes dimensions on conversion and preserves them between head shapes', () => {
    const flat: IgmTool = { number: 1, type: 'flat', diameter: 8, length: 30 };
    const tool = editLibraryTool({ ...flat, shapeFile: 'old.wrl' }, { type: 'tslot' });
    expect(tool.shapeFile).toBeUndefined();
    expect(tool.neckDiameter).toBe(4);
    const taper = editLibraryTool({ ...tool, headHeight: 2 }, { type: 'dovetail' });
    expect(taper.headHeight).toBe(2);
    expect(editLibraryTool(taper, { type: 'flat' })).toEqual(flat);
  });

  it.each([{ neckDiameter: 12 }, { headHeight: 25 }, { headHeight: 0 }, { length: 0 },
    { neckDiameter: undefined }, { diameter: NaN }, { shapeFile: 'mesh.stl' },
    { neckLength: 3 }, { shankDiameter: 8 }, { neckLength: 21, shankDiameter: 8 },
    { neckLength: 4, shankDiameter: -1 }])(
    'rejects invalid edits and imports: %o', (patch) => {
      expect(() => editLibraryTool(slot, patch)).toThrow();
      const bad = { ...slot, ...patch };
      expect(parseToolLibraryFile(serializeToolLibraryJson([bad]), 'tools.json')).toEqual([]);
      expect(buildToolRenderParts(bad)).toEqual([]);
    },
  );

  it.each(['tslot', 'dovetail'] as const)('round-trips %s and renders its head, neck and holder', (type) => {
    const tool = { ...slot, type, neckLength: 5, shankDiameter: 10, centerCutting: false };
    const tools = parseToolLibraryFile(serializeToolLibraryJson([tool]), 'tools.json');
    expect(tools).toEqual([tool]);
    const parts = buildToolRenderParts(tools[0]!);
    expect(parts.map((part) => part.role)).toEqual(['tip', 'shank', 'holder']);
    function radii(part: number, z: number) {
      const p = parts[part]!.mesh.positions;
      const result = [];
      for (let i = 0; i < p.length; i += 3) {
        if (p[i + 2] === z) result.push(Math.hypot(p[i]!, p[i + 1]!));
      }
      return Math.max(...result);
    }
    expect(radii(0, 0)).toBeCloseTo(6);
    expect(radii(0, 4)).toBeCloseTo(type === 'tslot' ? 6 : 3);
    expect(radii(1, 4)).toBeCloseTo(3);
    expect(radii(1, 9)).toBeCloseTo(5);
    expect(radii(1, 25)).toBeCloseTo(5);
    expect(radii(2, 25)).toBeCloseTo(10);
    expect(editLibraryTool(tool, { type: 'flat' }).centerCutting).toBeUndefined();
  });
});

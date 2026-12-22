import { expect, it } from 'vitest';
import { createExternalPluginSdk, type IgmSegment, type IgmTool } from '@kmxcnc/plugin-sdk';
import { simulateVoxelStockRemoval } from './index';

const cutter: IgmTool = {
  type: 'tslot', number: 4, diameter: 6, headHeight: 2, neckDiameter: 2, length: 12,
};
const slot: IgmSegment = {
  type: 'line', kind: 'cut', layer: 'path', toolNumber: 1,
  start: { x: -12, y: 0, z: -6 }, end: { x: 0, y: 0, z: -6 },
};
const groove: IgmSegment = { ...slot, toolNumber: 4, sourceRef: { source: 'gcode', key: '23' } };
const retract: IgmSegment = {
  ...groove, kind: 'rapid', start: groove.end, end: { x: 0, y: 0, z: 3 },
  sourceRef: { source: 'gcode', key: '24' },
};

function run(segments: IgmSegment[], progress = 1, tool = cutter, detectCollisions?: boolean) {
  const bounds = { min: { x: -8, y: -8, z: -8 }, max: { x: 8, y: 8, z: 0 }, empty: false };
  return simulateVoxelStockRemoval({
    version: 1, units: 'mm', executable: true, bounds, stock: { type: 'box', ...bounds },
    tools: [{ type: 'flat', number: 1, diameter: 4, length: 12 }, tool],
    layers: [{ id: 'path', name: 'path', visible: true, segments }],
  }, { resolution: 32, progress, detectCollisions }, createExternalPluginSdk());
}

it('only a prior slot clears the neck; later removal cannot erase evidence', () => {
  expect(run([slot, groove]).collisions).toEqual([]);
  expect(run([groove, slot]).collisions).toMatchObject([{
    moveIndex: 0, kind: 'shank-collision', detail: 'T4 neck → stock', toolNumber: 4,
    source: groove.sourceRef, position: { x: expect.any(Number) },
  }]);
  expect(run([groove], 0.1).collisions).toEqual([]);
  expect(run([groove], 1, cutter, false).collisions).toBeUndefined();
});

it('includes the last rapid only at completion and never carves it', () => {
  const path = [slot, groove, retract];
  expect(run(path, 0.99).collisions).toEqual([]);
  expect(run([...path, retract]).collisions).toMatchObject([0, 1].map(() => ({
    kind: 'rapid-crash', detail: 'T4 head → stock', source: retract.sourceRef,
  })));
  expect(run([{ ...groove, kind: 'rapid' }]).collisions?.map(c => c.detail))
    .toEqual(['T4 head → stock', 'T4 neck → stock']);
});

it('checks the leading part first even within one axial cut', () => {
  expect(run([{ ...retract, kind: 'cut', start: retract.end, end: retract.start }]).collisions)
    .toEqual([]);
  expect(run([{ ...retract, kind: 'cut' }]).collisions)
    .toMatchObject([{ detail: 'T4 neck → stock' }]);
});

it('checks exposed shank and holder independently above a cleared neck', () => {
  const tool: IgmTool = {
    ...cutter, type: 'dovetail', neckLength: 1, shankDiameter: 5,
    holder: { stickoutMm: 4, segments: [{ height: 5, bottomDiameter: 8, topDiameter: 10 }] },
  };
  expect(run([slot, groove], 1, tool).collisions).toMatchObject([
    { kind: 'shank-collision', detail: 'T4 shank → stock' },
    { kind: 'holder-collision', detail: 'T4 holder → stock' },
  ]);
});

import { describe, expect, it } from 'vitest';
import {
  createEmptyDocument, parseIgmProject, serializeIgmProject, type CamOperation,
} from '@kmxcnc/igm';
import { applyPresetToCamOperation, createPresetFromCamOperation, duplicateCamOperation } from './cam-operations';
import { resolveOperationCutting, updateOperationCutting } from './cutting-conditions';
import { compileCamOperations } from './cam-compiler';
import { compiledDocumentToProgram } from './cam-to-program';
import { cuttingPresetSchema } from './mill-presets';

const job = { feedRate: 300, plungeFeedRate: 90, spindleSpeed: 6000 };
const helix: CamOperation = {
  id: 'h', name: 'Helix', enabled: true, kind: 'helix',
  target: { type: 'segments', segmentIds: [] },
  helix: { centerX: 0, centerY: 0, radius: 5, clockwise: false,
    startAngleDeg: 0, sweepDeg: 810, startZ: 0, endZ: -4.5, clearanceZ: 5 },
};
const preset = cuttingPresetSchema.parse({ id: 'alu', name: 'Alu', material: 'Aluminium',
  toolDiameter: 6, toolNumber: 3, feedRate: 800, plungeFeed: 200, spindleSpeed: 12000, coolant: 'mist' });
const pocket = { depth: 2, toolDiameter: 6 };

describe('CAM cutting contract', () => {
  it('resolves each value independently and resets only the requested override', () => {
    const op = applyPresetToCamOperation(helix, preset, pocket);
    expect(op.contour).toBeUndefined();
    expect(op.helix).not.toHaveProperty('feed');
    const edited = updateOperationCutting(op, { feedRate: 950, coolant: 'off' });
    expect(resolveOperationCutting(edited, job)).toMatchObject({
      values: { feedRate: 950, plungeFeedRate: 200, spindleSpeed: 12000 },
      sources: { feedRate: 'override', plungeFeedRate: 'preset', spindleSpeed: 'preset' },
      coolant: 'off',
    });
    const reset = updateOperationCutting(edited, { feedRate: undefined, coolant: undefined });
    expect(resolveOperationCutting(reset, job)).toMatchObject({ values: { feedRate: 800 }, coolant: 'mist' });
    expect(resolveOperationCutting(helix, job).values).toEqual(job);
    expect(resolveOperationCutting(helix).values.spindleSpeed).toBe(0);
    expect(createPresetFromCamOperation(edited, { id: 'copy', name: 'Copy', jobDefaults: job }))
      .toMatchObject({ toolNumber: 3, toolDiameter: 6, feedRate: 950, plungeFeed: 200, spindleSpeed: 12000 });
  });

  it('keeps the snapshot independent of the library, duplicate, project reload and job edits', () => {
    const entry = { ...preset };
    const op = applyPresetToCamOperation(helix, entry, pocket);
    entry.feedRate = 999;
    const copy = duplicateCamOperation([op], 'h', 'h2').duplicated!;
    expect(copy.cutting?.snapshot).not.toBe(op.cutting?.snapshot);
    const saved = serializeIgmProject({ document: createEmptyDocument(false), name: 'test',
      cam: { operations: [op] } });
    const restored = parseIgmProject(saved).cam!.operations![0]!;
    expect(resolveOperationCutting(restored, { feedRate: 250 }).values.feedRate).toBe(800);
  });

  it('uses the same speeds in the evaluated path and posted IR, without changing the next operation', () => {
    const a = applyPresetToCamOperation(helix, preset, pocket);
    const b = { ...helix, id: 'second' };
    const { document } = compileCamOperations(createEmptyDocument(false), [a, b], job);
    expect(document.layers.map(layer => layer.segments.filter(s => s.kind === 'cut')
      .map(s => s.feedRate))).toEqual([[200, 800, 800, 800], [90, 300, 300, 300]]);
    const { main } = compiledDocumentToProgram(document, job);
    expect(main.filter(s => s.type === 'polar_arc').map(s => s.feed)).toMatchObject([{ value: 800 }, { value: 300 }]);
    expect(main.flatMap(s => s.type === 'linear' ? [s.feed] : [])).toMatchObject([{ value: 200 }, { value: 90 }]);
    expect(main.find(s => s.type === 'tool_change')).toMatchObject({ tool: 3, spindleSpeed: { value: 12000 } });
    expect(main.find(s => s.type === 'spindle')).toMatchObject({ speed: { value: 6000 } });
  });

  it('migrates a legacy v1 file once, without re-reading its preset', () => {
    const old = { ...helix, presetId: 'alu', spindleSpeed: 7000, coolant: 'flood',
      helix: { ...helix.helix, feed: 510 } };
    const loaded = parseIgmProject(JSON.stringify({ format: 'kmxcnc-igm-project', version: 1,
      document: createEmptyDocument(false), cam: { operations: [old] } }));
    const op = loaded.cam!.operations![0]!;
    expect(resolveOperationCutting(op, job)).toMatchObject({
      values: { feedRate: 510, plungeFeedRate: 90, spindleSpeed: 7000 }, coolant: 'flood',
    });
    expect(op.helix).not.toHaveProperty('feed');
    expect(op).not.toHaveProperty('spindleSpeed');
    const reset = updateOperationCutting(op, { feedRate: undefined });
    expect(resolveOperationCutting(reset, job).values.feedRate).toBe(300);
  });
});

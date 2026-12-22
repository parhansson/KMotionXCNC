import { describe, expect, it } from 'vitest';
import { emitRs274FromProgram, parseGcodeToIgm } from '@kmxcnc/dialect-rs274';
import { evaluateCamPreview } from './cam-pipeline';
import {
  createEmptyDocument, parseIgmProject, serializeIgmProject, type CamOperation,
} from '@kmxcnc/igm';
import { applyPresetToCamOperation, createPresetFromCamOperation, duplicateCamOperation } from './cam-operations';
import { resolveOperationCutting, updateOperationCutting } from './cutting-conditions';
import { compileCamOperations } from './cam-compiler';
import { compiledDocumentToProgram } from './cam-to-program';
import { cuttingPresetSchema } from './mill-presets';
import { calculateMilling, canUseJobTool, jobWarnings, parseMachiningRecord } from './machining-data';
import { resolveJobDefaults } from './cutting-conditions';

const job = { feedRate: 300, plungeFeedRate: 90, spindleSpeed: 6000 };
const helix: CamOperation = {
  id: 'h', name: 'Helix', enabled: true, kind: 'helix',
  target: { type: 'segments', segmentIds: [] },
  helix: { centerX: 0, centerY: 0, radius: 5, clockwise: false,
    startAngleDeg: 0, sweepDeg: 810, startZ: 0, endZ: -4.5, clearanceZ: 5 },
};
const preset = cuttingPresetSchema.parse({ id: 'alu', name: 'Alu', material: 'Aluminium',
  toolDiameter: 6, feedRate: 800, plungeFeed: 200, spindleSpeed: 12000, coolant: 'mist' });
const pocket = { depth: 2, toolDiameter: 6 };

describe('CAM cutting contract', () => {
  const source = { pluginId: 'shop', providerId: 'tools', revision: '2', name: 'Test', id: 'a' };
  const projectTool = { number: 7, type: 'flat' as const, diameter: 6, length: 42, flutes: 3 };
  const setup = {
    toolNumber: 7,
    recipe: { ...source, data: preset },
  };
  it('imports unnumbered tool definitions and strips provider slot assignments', () => {
    const { number, ...definition } = projectTool;
    for (const data of [definition, projectTool]) {
      expect(parseMachiningRecord('tool', { ...source, data }).data).toEqual(definition);
    }
  });

  it('migrates a legacy snapshot without overwriting project or explicit slots', () => {
    const original = { ...projectTool, diameter: 4 };
    const document = { ...createEmptyDocument(false), tools: [original], pendingTools: [{ number: 2 }] };
    const legacy = { ...setup, toolNumber: undefined, tool: { ...source, data: projectTool } };
    const input = { name: 'legacy', document, cam: { jobDefaults: { setup: legacy },
      operations: [{ ...helix, helix: { ...helix.helix!, toolNumber: 1 } }] } };
    for (const json of [serializeIgmProject(input), JSON.stringify({ ...input, format: 'kmxcnc-igm-project', version: 1 })]) {
      const restored = parseIgmProject(json);
      expect(restored.document.pendingTools).toEqual([{ number: 2 }]);
      expect(restored.document.tools).toEqual([original, { ...projectTool, number: 3 }]);
      expect(restored.cam?.jobDefaults?.setup).toEqual({ ...setup, toolNumber: 3 });
      expect(parseIgmProject(serializeIgmProject(restored)).document.tools).toEqual(restored.document.tools);
    }
    expect(document.tools).toEqual([original]);
  });

  it.each([true, false])('uses edited project geometry through RS274 preview (inherit=%s)', useJobTool => {
    const edited = { ...projectTool, diameter: 8, length: 50, type: 'ball' as const };
    const document = { ...createEmptyDocument(false), tools: [edited] };
    const op = { ...helix, useJobTool, helix: { ...helix.helix!, toolNumber: useJobTool ? 3 : 7, toolDiameter: 6 } };
    const result = compileCamOperations(document, [op], { setup }, [projectTool]);
    expect(result.resolvedToolsByOpId.h).toEqual(edited);
    const generatedCode = emitRs274FromProgram(compiledDocumentToProgram(result.document, { setup })).code;
    expect(generatedCode).toMatch(/\bT7\b/);
    const preview = evaluateCamPreview({ generatedCode, optimizedIgm: result.document, positionedIgm: document,
      operations: [op], cutZ: -4.5, toolTable: [projectTool], parseOutputToIgm: parseGcodeToIgm });
    expect(preview.previewActiveTool).toEqual(edited);
    expect(preview.previewIgm.tools).toContainEqual(edited);
  });
  it('calculates by material group, freezes the result and posts it offline', () => {
    const tool = { ...projectTool, cutterMaterial: 'carbide' as const };
    const inputs = { material: { ...source, data: { group: 'Al' } }, toolNumber: tool.number };
    const row = { ...source, data: { material: 'Al', materialGroup: true, minDiameter: 4, maxDiameter: 8,
      vc: 150, fz: 0.04, cutterMaterial: tool.cutterMaterial, toolType: tool.type } };
    const calculation = calculateMilling(row, inputs, tool);
    expect(calculation).toMatchObject({ spindleSpeed: 7958, feedRate: 955 });
    expect(() => calculateMilling(row, inputs, { ...tool, diameter: 9 })).toThrow(/diameter/);
    expect(() => calculateMilling(row, inputs, { ...tool, flutes: undefined })).toThrow(/flutes/);
    row.data.vc = 42;
    expect(calculation.recommendation.data.vc).toBe(150);
    const op = { ...helix, useJobTool: true, cutting: { calculation } };
    expect(resolveOperationCutting(updateOperationCutting(op, { feedRate: 42 }), job).values.feedRate).toBe(42);
    const { document, cam } = parseIgmProject(serializeIgmProject({ document: { ...createEmptyDocument(false), tools: [tool] },
      name: 'calc', cam: { jobDefaults: { setup: inputs }, operations: [op] } }));
    const result = compileCamOperations(document, cam!.operations!, cam!.jobDefaults!);
    const { main } = compiledDocumentToProgram(result.document, cam!.jobDefaults!);
    expect(main.find(s => s.type === 'polar_arc')).toMatchObject({ feed: { value: 955 } });
    expect(main.find(s => s.type === 'tool_change')).toMatchObject({ spindleSpeed: { value: 7958 } });
  });
  it('reopens offline, resolves a job recipe and posts the inherited tool without editing CAD', () => {
    const saved = serializeIgmProject({ document: { ...createEmptyDocument(false), tools: [projectTool] }, name: 'offline',
      cam: { jobDefaults: { setup, plungeFeedRate: 85 }, operations: [{ ...helix, useJobTool: true }] } });
    const { document, cam } = parseIgmProject(saved);
    const defaults = cam!.jobDefaults!;
    const ops = cam!.operations!;
    const result = compileCamOperations(document, ops, defaults);
    expect(result.resolvedToolsByOpId.h).toMatchObject(projectTool);
    expect(result.document.tools).toEqual([projectTool]);
    expect(document.tools).toEqual([projectTool]);
    expect(ops[0]!.helix?.toolNumber).toBeUndefined();
    expect(resolveOperationCutting(ops[0]!, defaults)).toMatchObject({
      values: { feedRate: 800, plungeFeedRate: 85, spindleSpeed: 12000 }, coolant: 'mist', coolantSource: 'job',
    });
    const { main } = compiledDocumentToProgram(result.document, defaults);
    expect(main.find(s => s.type === 'tool_change')).toMatchObject({ tool: 7, spindleSpeed: { value: 12000 } });
    expect(main.find(s => s.type === 'polar_arc')).toMatchObject({ feed: { value: 800 } });
    expect(main.find(s => s.type === 'linear')).toMatchObject({ feed: { value: 85 } });
  });

  it('preserves explicit choices and stops rather than substituting a missing or incompatible tool', () => {
    const bound = { ...helix, useJobTool: true };
    expect(canUseJobTool(helix, { ...projectTool, type: 'drill' })).toBe(false);
    const result = compileCamOperations(createEmptyDocument(false), [bound], { setup }, [projectTool]);
    expect(result.document.layers).toEqual([]);
    expect(result.warnings.join()).toContain('compatible job tool');
    const explicit = applyPresetToCamOperation(bound, { ...preset, toolDiameter: 9 }, pocket);
    expect(explicit.useJobTool).toBe(true);
    expect(explicit.helix).toEqual(bound.helix);
    const compiled = compileCamOperations({ ...createEmptyDocument(false), tools: [projectTool] }, [explicit], { setup });
    expect(compiled.resolvedToolsByOpId.h).toMatchObject(projectTool);
    expect(resolveOperationCutting(explicit, { setup, feedRate: 55 }).values.feedRate).toBe(800);
  });

  it('validates provider limits, warns without clamping and respects explicit zero rpm', () => {
    const data = { maxFeed: 500, maxRpm: 6000, coolant: ['off'] };
    expect(() => parseMachiningRecord('machine', { ...source, data: { ...data, minRpm: 7000 } })).toThrow();
    const machine = { ...source, ...parseMachiningRecord('machine', { ...source, data }) };
    const resolved = resolveJobDefaults({ setup: { ...setup, machine } });
    expect(jobWarnings(resolved, projectTool)).toEqual([
      'RPM outside machine range.',
      'Feed exceeds machine limit.', 'Unsupported coolant.',
    ]);
    expect(resolveOperationCutting(helix, resolved).values.spindleSpeed).toBe(12000);
    expect(resolveOperationCutting(helix, { setup, spindleSpeed: 0 }).values.spindleSpeed).toBe(0);
  });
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
      .toMatchObject({ toolDiameter: 6, feedRate: 950, plungeFeed: 200, spindleSpeed: 12000 });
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
    const a = applyPresetToCamOperation({ ...helix, helix: { ...helix.helix!, toolNumber: 3, toolDiameter: 4 } }, preset, pocket);
    expect(a.helix).toMatchObject({ toolNumber: 3, toolDiameter: 4 });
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

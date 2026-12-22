import { describe, expect, it } from 'vitest';
import { createEmptyDocument, type CamOperation, type IgmTool } from '@kmxcnc/igm';
import {
  buildCamTargetFromSelection,
  createCamOperation,
  createPresetFromCamOperation,
  duplicateCamOperation,
  estimateOperationTimes,
  evaluateCamPipeline,
  extractCamOrderOverlay,
  generateCamCode,
  mergeToolTables,
  moveCamOperation,
  updateCamOperationTarget,
} from './index';

describe('headless CAM pipeline & operation helpers', () => {
  it('merges tool tables with 4-level priority (inferred < machine < compiled < program TOOL DEF)', () => {
    const parsed: IgmTool[] = [
      { number: 1, type: 'flat', diameter: 6, length: 0 }, // inferred placeholder
      { number: 2, type: 'flat', diameter: 12, length: 30, definedInProgram: true }, // explicit TOOL DEF
    ];
    const machine: IgmTool[] = [
      { number: 1, type: 'flat', diameter: 8, length: 40 },
      { number: 2, type: 'flat', diameter: 10, length: 40 },
    ];
    const compiled: IgmTool[] = [
      { number: 1, type: 'flat', diameter: 4, length: 0 },
      { number: 2, type: 'flat', diameter: 5, length: 0 },
    ];

    const merged = mergeToolTables({
      parsedTools: parsed,
      machineTools: machine,
      compiledTools: compiled,
    });

    expect(merged.map((t) => ({ n: t.number, d: t.diameter }))).toEqual([
      { n: 1, d: 4 }, // compiled beats machine & inferred
      { n: 2, d: 12 }, // explicit TOOL DEF beats compiled & machine
    ]);
  });

  it('clears stale startHint and approachPoint when switching operation target', () => {
    const op: CamOperation = {
      id: 'op-1',
      name: 'Contour',
      enabled: true,
      kind: 'contour',
      target: { type: 'shapes', shapeIds: ['old-shape'] },
      contour: {
        cutSide: 'outside',
        compMode: 'controller',
        toolDiameter: 5,
        startHint: { x: -131, y: 157 },
        approachPoint: { x: -116, y: 146 },
        exitPoint: { x: -110, y: 145 },
        leadOut: { mode: 'manual-exit' },
      },
    };

    const updated = updateCamOperationTarget(op, { type: 'shapes', shapeIds: ['new-shape'] });
    expect(updated.target).toEqual({ type: 'shapes', shapeIds: ['new-shape'] });
    expect(updated.contour?.startHint).toBeUndefined();
    expect(updated.contour?.approachPoint).toBeUndefined();
    expect(updated.contour?.exitPoint).toBeUndefined();
    expect(updated.contour?.leadOut).toBeUndefined();
    expect(updated.contour?.toolDiameter).toBe(5);
  });

  it('creates, reorders, and duplicates CAM operations with elevationZ inheritance', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push({
      id: 'top',
      name: 'Top',
      visible: true,
      elevationZ: 10,
      segments: [
        { type: 'line', kind: 'geometry', start: { x: 0, y: 0, z: 0 }, end: { x: 20, y: 0, z: 0 }, layer: 'top' },
      ],
    });

    const defaults = { clearanceZ: 5, cutZ: -1, feedRate: 500, plungeFeedRate: 120 };
    const pocketDefaults = {
      toolDiameter: 6,
      strategy: 'offset' as const,
      depth: 4,
      stepDown: 2,
      stepOverPct: 50,
      retractZ: 5,
      entry: 'plunge' as const,
      feed: 500,
      plungeFeed: 120,
    };

    const op1 = createCamOperation({
      id: 'op-1',
      kind: 'contour',
      target: { type: 'layer', layerId: 'top' },
      label: 'Top',
      doc,
      jobDefaults: defaults,
      defaultPocketConfig: pocketDefaults,
    });
    expect(op1.contour?.topZ).toBe(10);

    const op2 = createCamOperation({
      id: 'op-2',
      kind: 'move',
      target: { type: 'segments', segmentIds: [] },
      label: '',
      doc,
      jobDefaults: defaults,
      defaultPocketConfig: pocketDefaults,
    });
    expect(op2.move?.waypoints[0]?.z).toBe(15);

    const moved = moveCamOperation([op1, op2], 'op-2', 'up');
    expect(moved.map((o) => o.id)).toEqual(['op-2', 'op-1']);

    const { operations: duped, duplicated } = duplicateCamOperation(moved, 'op-2', 'op-2-copy');
    expect(duplicated?.id).toBe('op-2-copy');
    expect(duped.map((o) => o.id)).toEqual(['op-2', 'op-2-copy', 'op-1']);
  });

  it('runs evaluateCamPipeline end-to-end headlessly', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push({
      id: 'l1',
      name: 'L1',
      visible: true,
      segments: [
        { type: 'line', kind: 'geometry', start: { x: 0, y: 0, z: 0 }, end: { x: 30, y: 0, z: 0 }, layer: 'l1' },
      ],
    });

    const mockPost = {
      id: 'mill',
      dialect: 'rs274',
      generate: (d: typeof doc) => `G21\nG0 X0 Y0 Z5\nG1 X${d.layers[0]?.segments[0]?.end.x ?? 0} Y0 Z-2 F400\nM2`,
    };

    const res = evaluateCamPipeline({
      workingIgm: doc,
      operations: [
        {
          id: 'op-1',
          name: 'Edge',
          enabled: true,
          kind: 'contour',
          target: { type: 'layer', layerId: 'l1' },
          contour: { cutSide: 'on', cutZ: -2 },
        },
      ],
      jobDefaults: {
        clearanceZ: 5,
        cutZ: -2,
        passCount: 1,
        feedRate: 400,
        plungeFeedRate: 120,
        spindleSpeed: 0,
      },
      postProcessor: mockPost,
    });

    expect(res.generatedCode).toContain('G1 X30 Y0 Z-2 F400');
    expect(res.optimizedIgm.layers).toHaveLength(1);
    expect(res.preflight.ok).toBe(true);
  });

  it('supports 9-point Work Origin (WCS) presets in evaluateCamGeometry', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push({
      id: 'box',
      name: 'Box',
      visible: true,
      segments: [
        { type: 'line', kind: 'geometry', start: { x: 20, y: 10, z: 0 }, end: { x: 60, y: 10, z: 0 }, layer: 'box' },
        { type: 'line', kind: 'geometry', start: { x: 60, y: 10, z: 0 }, end: { x: 60, y: 30, z: 0 }, layer: 'box' },
      ],
    });

    const mockPost = { id: 'mill', dialect: 'rs274', generate: () => 'G21\nM2' };
    const defaults = { clearanceZ: 5, cutZ: -1, passCount: 1, feedRate: 400, plungeFeedRate: 120, spindleSpeed: 0 };

    const centerRes = evaluateCamPipeline({
      workingIgm: doc,
      operations: [],
      jobDefaults: defaults,
      optimize: { workOrigin: 'center' },
      postProcessor: mockPost,
    });
    expect(centerRes.optimizedIgm.bounds.min.x).toBeCloseTo(-20, 4);
    expect(centerRes.optimizedIgm.bounds.max.x).toBeCloseTo(20, 4);
    expect(centerRes.optimizedIgm.bounds.min.y).toBeCloseTo(-10, 4);
    expect(centerRes.optimizedIgm.bounds.max.y).toBeCloseTo(10, 4);

    const topRightRes = evaluateCamPipeline({
      workingIgm: doc,
      operations: [],
      jobDefaults: defaults,
      optimize: { workOrigin: 'top-right' },
      postProcessor: mockPost,
    });
    expect(topRightRes.optimizedIgm.bounds.max.x).toBeCloseTo(0, 4);
    expect(topRightRes.optimizedIgm.bounds.max.y).toBeCloseTo(0, 4);
  });

  it('estimates per-operation runtime and extracts 2D CAM execution-order overlay', () => {
    const doc = createEmptyDocument(true);
    doc.layers.push(
      {
        id: 'op-1',
        name: 'First',
        visible: true,
        segments: [
          { type: 'line', kind: 'cut', start: { x: 0, y: 0, z: -2 }, end: { x: 60, y: 0, z: -2 }, feedRate: 600, layer: 'op-1' },
        ],
      },
      {
        id: 'op-2',
        name: 'Second',
        visible: true,
        segments: [
          { type: 'line', kind: 'cut', start: { x: 100, y: 50, z: -2 }, end: { x: 160, y: 50, z: -2 }, feedRate: 600, layer: 'op-2' },
        ],
      },
    );

    const times = estimateOperationTimes(doc, 600);
    expect(times.byOpId['op-1']).toBeCloseTo(6, 4);
    expect(times.byOpId['op-2']).toBeCloseTo(6, 4);
    expect(times.totalSec).toBeCloseTo(12, 4);

    const overlay = extractCamOrderOverlay(doc);
    expect(overlay.markers).toHaveLength(2);
    expect(overlay.markers[0]).toMatchObject({ opId: 'op-1', index: 1, x: 0, y: 0 });
    expect(overlay.markers[1]).toMatchObject({ opId: 'op-2', index: 2, x: 100, y: 50 });
    expect(overlay.transfers).toEqual([{ fromX: 60, fromY: 0, toX: 100, toY: 50 }]);
  });

  it('routes laser postprocessors via processType="laser" (not hardcoded id) and forwards layerOverrides', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push({
      id: 'engrave',
      name: 'Engrave',
      visible: true,
      segments: [
        { type: 'line', kind: 'geometry', start: { x: 0, y: 0, z: 0 }, end: { x: 20, y: 0, z: 0 }, layer: 'engrave' },
      ],
    });

    let capturedParams: Record<string, unknown> | undefined;
    const laserLikePost = {
      id: 'laser-ppi',
      dialect: 'rs274',
      processType: 'laser' as const,
      generate: (_doc: typeof doc, params?: Record<string, unknown>) => {
        capturedParams = params;
        return 'G21\nM5';
      },
    };

    const code = generateCamCode({
      optimizedIgm: doc,
      postProcessor: laserLikePost,
      postParams: { ppiMcode: 'M100 P1000 Q100' },
      jobDefaults: {
        clearanceZ: 10,
        cutZ: -2,
        passCount: 2,
        feedRate: 500,
        plungeFeedRate: 150,
        spindleSpeed: 12000,
      },
      laserLayerOverrides: {
        engrave: { presetName: 'Wood', ppiMcode: 'M100 P400 Q40', feedRate: 800, passes: 1 },
      },
    });

    expect(code).toBe('G21\nM5');
    expect(capturedParams?.layerOverrides).toEqual({
      engrave: { presetName: 'Wood', ppiMcode: 'M100 P400 Q40', feedRate: 800, passes: 1 },
    });
    expect(capturedParams?.clearanceZ).toBeUndefined();
    expect(capturedParams?.cutZ).toBeUndefined();
    expect(capturedParams?.spindleSpeed).toBeUndefined();
  });

  it('produces compiledProgram + diagnostics and routes code generation via generateFromProgram when useProgramPipeline is enabled', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push({
      id: 'outer',
      name: 'Outer',
      visible: true,
      segments: [
        {
          id: 's1',
          type: 'line',
          kind: 'geometry',
          start: { x: 0, y: 0, z: 0 },
          end: { x: 30, y: 0, z: 0 },
          layer: 'outer',
        },
        {
          id: 's2',
          type: 'line',
          kind: 'geometry',
          start: { x: 30, y: 0, z: 0 },
          end: { x: 30, y: 20, z: 0 },
          layer: 'outer',
        },
      ],
    });
    const ops: CamOperation[] = [
      {
        id: 'op-c',
        name: 'Profile Cut',
        enabled: true,
        kind: 'contour',
        spindleSpeed: 9000,
        coolant: 'flood',
        target: { type: 'layer', layerId: 'outer' },
        contour: { cutSide: 'on', cutZ: -2, toolNumber: 1 },
      },
    ];

    let capturedProgramOps = 0;
    const programAwarePost = {
      id: 'program-aware',
      dialect: 'rs274',
      processType: 'mill' as const,
      generate: () => 'LEGACY_GENERATE',
      generateFromProgram: (program: { main: unknown[] }) => {
        capturedProgramOps = program.main.length;
        return { code: 'G21\n(Profile Cut)\nM30' };
      },
    };

    const res = evaluateCamPipeline({
      workingIgm: doc,
      operations: ops,
      jobDefaults: {
        clearanceZ: 5,
        cutZ: -2,
        passCount: 1,
        feedRate: 500,
        plungeFeedRate: 150,
        spindleSpeed: 9000,
      },
      postProcessor: programAwarePost,
    });

    expect(res.generatedCode).toBe('G21\n(Profile Cut)\nM30');
    expect(capturedProgramOps).toBeGreaterThan(0);
    expect(res.compiledProgram.main.some((op) => op.type === 'operation_marker')).toBe(true);
    expect(res.programDiagnostics.filter((d) => d.severity === 'error')).toHaveLength(0);
  });

  it('builds semantic CAM targets from hierarchical IgmGroupObjects and creates sanitized presets headlessly', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push({
      id: 'l1',
      name: 'Layer 1',
      visible: true,
      groups: [{ id: 'grp-1', name: 'Bolt Pattern' }],
      segments: [
        {
          id: 'p1',
          type: 'point',
          kind: 'geometry',
          start: { x: 10, y: 10, z: 0 },
          end: { x: 10, y: 10, z: 0 },
          layer: 'l1',
          groupId: 'grp-1',
        },
        {
          id: 'p2',
          type: 'point',
          kind: 'geometry',
          start: { x: 30, y: 10, z: 0 },
          end: { x: 30, y: 10, z: 0 },
          layer: 'l1',
          groupId: 'grp-1',
        },
      ],
    });

    const grpTarget = buildCamTargetFromSelection(doc, new Set(['p1', 'p2']), 'l1');
    expect(grpTarget).toEqual({
      target: { type: 'shapes', shapeIds: ['grp-1'] },
      label: 'Bolt Pattern',
    });

    const partialTarget = buildCamTargetFromSelection(doc, new Set(['p1']), 'l1');
    expect(partialTarget).toEqual({
      target: { type: 'segments', segmentIds: ['p1'] },
      label: 'Selection (1)',
    });

    const preset = createPresetFromCamOperation(
      {
        id: 'op-1',
        name: 'Pocket Alu',
        enabled: true,
        kind: 'pocket',
        spindleSpeed: 14000,
        target: grpTarget.target,
        pocket: {
          toolDiameter: 8,
          toolNumber: 3,
          strategy: 'offset',
          depth: 6,
          stepDown: 1.5,
          stepOverPct: 120, // should clamp to 95
          finishAllowance: 0.2,
          entry: 'helix',
          clockwise: false,
          feed: 900,
          plungeFeed: 200,
        },
      },
      {
        id: 'custom-1',
        name: 'Alu 8mm',
        jobDefaults: { feedRate: 400, plungeFeedRate: 120, spindleSpeed: 10000 },
      },
    );
    expect(preset).not.toHaveProperty('toolNumber');
    expect(preset).toMatchObject({
      id: 'custom-1',
      name: 'Alu 8mm',
      toolDiameter: 8,
      spindleSpeed: 14000,
      feedRate: 900,
      plungeFeed: 200,
      stepDown: 1.5,
      stepOverPct: 95,
      finishAllowance: 0.2,
    });
  });

  it('propagates workingIgm.stock to compiledProgram and preserves it as fallback in evaluateCamPreview', () => {
    const doc = createEmptyDocument(false);
    doc.stock = {
      type: 'box',
      min: { x: 0, y: 0, z: -15 },
      max: { x: 100, y: 60, z: 0 },
    };
    doc.layers.push({
      id: 'outer',
      name: 'Outer',
      visible: true,
      segments: [
        {
          id: 's1',
          type: 'line',
          kind: 'geometry',
          start: { x: 10, y: 10, z: 0 },
          end: { x: 50, y: 10, z: 0 },
          layer: 'outer',
        },
      ],
    });
    const ops: CamOperation[] = [
      {
        id: 'op-1',
        name: 'Cut',
        enabled: true,
        kind: 'contour',
        target: { type: 'layer', layerId: 'outer' },
        contour: { cutSide: 'on', cutZ: -2 },
      },
    ];

    let emittedStock: unknown = null;
    const res = evaluateCamPipeline({
      workingIgm: doc,
      operations: ops,
      jobDefaults: {
        clearanceZ: 5,
        cutZ: -2,
        passCount: 1,
        feedRate: 500,
        plungeFeedRate: 150,
        spindleSpeed: 9000,
      },
      postProcessor: {
        id: 'mock-post',
        dialect: 'heidenhain',
        processType: 'mill',
        generate: () => '',
        generateFromProgram: (program) => {
          emittedStock = program.stock;
          return { code: '0 BEGIN PGM TEST MM\n1 END PGM TEST MM' };
        },
      },
      parseOutputToIgm: () => createEmptyDocument(true),
    });

    expect(emittedStock).toEqual(doc.stock);
    expect(res.compiledProgram.stock).toEqual(doc.stock);
    expect(res.previewIgm.stock).toEqual(doc.stock);
  });
});

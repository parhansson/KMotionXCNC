import { describe, expect, it } from 'vitest';
import { validateIgmProgram, type CamOperation, type IgmDocument } from '@kmxcnc/igm';
import { compileCamOperationsToProgram } from './cam-to-program';
import { evaluateIgmProgram, lowerIgmProgram } from './program-evaluator';

function makeBracketCadDoc(): IgmDocument {
  return {
    version: 1,
    units: 'mm',
    executable: false,
    layers: [
      {
        id: 'profile',
        name: 'Profile',
        visible: true,
        segments: [
          {
            id: 'p1',
            type: 'line',
            kind: 'geometry',
            start: { x: 0, y: 0, z: 0 },
            end: { x: 40, y: 0, z: 0 },
            layer: 'profile',
          },
          {
            id: 'p2',
            type: 'line',
            kind: 'geometry',
            start: { x: 40, y: 0, z: 0 },
            end: { x: 40, y: 20, z: 0 },
            layer: 'profile',
          },
          {
            id: 'p3',
            type: 'line',
            kind: 'geometry',
            start: { x: 40, y: 20, z: 0 },
            end: { x: 0, y: 20, z: 0 },
            layer: 'profile',
          },
          {
            id: 'p4',
            type: 'line',
            kind: 'geometry',
            start: { x: 0, y: 20, z: 0 },
            end: { x: 0, y: 0, z: 0 },
            layer: 'profile',
          },
        ],
      },
      {
        id: 'holes',
        name: 'Holes',
        visible: true,
        segments: [
          {
            id: 'h1',
            type: 'point',
            kind: 'geometry',
            start: { x: 10, y: 10, z: 0 },
            end: { x: 10, y: 10, z: 0 },
            layer: 'holes',
            diameter: 5,
          },
          {
            id: 'h2',
            type: 'point',
            kind: 'geometry',
            start: { x: 30, y: 10, z: 0 },
            end: { x: 30, y: 10, z: 0 },
            layer: 'holes',
            diameter: 5,
          },
        ],
      },
    ],
    bounds: { empty: false, min: { x: 0, y: 0, z: 0 }, max: { x: 40, y: 20, z: 0 } },
  };
}

describe('compileCamOperationsToProgram', () => {
  it('compiles contour + peck drill + move into a valid IgmProgram with operation_markers, modal tool/spindle/coolant, and semantic cycles', () => {
    const doc = makeBracketCadDoc();
    const ops: CamOperation[] = [
      {
        id: 'op-contour',
        name: 'Outer Contour',
        enabled: true,
        kind: 'contour',
        spindleSpeed: 8000,
        coolant: 'flood',
        target: { type: 'layer', layerId: 'profile' },
        contour: {
          cutSide: 'outside',
          compMode: 'cam',
          toolNumber: 1,
          toolDiameter: 6,
          cutZ: -4,
          passCount: 2,
          feed: 500,
        },
      },
      {
        id: 'op-move',
        name: 'Clear Fixture',
        enabled: true,
        kind: 'move',
        target: { type: 'layer', layerId: 'profile' },
        move: {
          waypoints: [
            { z: 25, rapid: true },
            { x: 10, y: 10, rapid: true },
          ],
        },
      },
      {
        id: 'op-drill',
        name: 'Peck Drill Ø5',
        enabled: true,
        kind: 'drill',
        spindleSpeed: 3000,
        coolant: 'mist',
        target: { type: 'layer', layerId: 'holes' },
        drill: {
          toolNumber: 2,
          toolDiameter: 5,
          depth: 10,
          cycle: 'peck',
          peckDepth: 4,
          retractZ: 2,
          plungeFeed: 120,
        },
      },
    ];

    const res = compileCamOperationsToProgram(
      doc,
      ops,
      { clearanceZ: 5, cutZ: -2, feedRate: 400, plungeFeedRate: 120, spindleSpeed: 6000 },
      { programName: 'BRACKET' },
    );

    expect(res.warnings).toHaveLength(0);
    expect(res.program.name).toBe('BRACKET');

    // Central IgmProgram validation must pass with zero errors
    const validation = validateIgmProgram(res.program);
    expect(validation.errors).toHaveLength(0);

    // Operation markers for all 3 operations in order
    const markers = res.program.main.filter((op) => op.type === 'operation_marker');
    expect(markers.map((m) => (m.type === 'operation_marker' ? m.operationId : ''))).toEqual([
      'op-contour',
      'op-move',
      'op-drill',
    ]);

    // Modal tool changes (T1 @ 8000 RPM, T2 @ 3000 RPM)
    const toolChanges = res.program.main.filter((op) => op.type === 'tool_change');
    expect(toolChanges).toHaveLength(2);
    expect(toolChanges[0]).toMatchObject({ tool: 1, spindleSpeed: { type: 'number', value: 8000 } });
    expect(toolChanges[1]).toMatchObject({ tool: 2, spindleSpeed: { type: 'number', value: 3000 } });

    // Modal coolant transitions (flood -> off during move -> mist -> off at end)
    const coolants = res.program.main.filter((op) => op.type === 'coolant');
    expect(coolants.map((c) => (c.type === 'coolant' ? c.mode : ''))).toEqual([
      'flood',
      'off',
      'mist',
      'off',
    ]);

    // Semantic peck_drill cycle ops emitted for both hole positions
    const cycleOps = res.program.main.filter((op) => op.type === 'cycle');
    expect(cycleOps).toHaveLength(2);
    expect(cycleOps[0]).toMatchObject({
      type: 'cycle',
      cycle: { kind: 'peck_drill' },
      at: { x: { value: { value: 10 } }, y: { value: { value: 10 } } },
    });
    expect(cycleOps[1]).toMatchObject({
      type: 'cycle',
      cycle: { kind: 'peck_drill' },
      at: { x: { value: { value: 30 } }, y: { value: { value: 10 } } },
    });

    // Evaluating the IgmProgram produces one layer per operation_marker
    const evaluated = evaluateIgmProgram(res.program);
    expect(evaluated.document.layers.map((l) => l.id)).toEqual([
      'op-contour',
      'op-move',
      'op-drill',
    ]);
    expect(evaluated.document.layers[0]!.segments.length).toBeGreaterThan(0);
    expect(evaluated.document.layers[2]!.segments.some((s) => s.kind === 'cut' && s.end.z <= -9.9)).toBe(
      true,
    );

    // Lowering for a controller without native cycles expands peck_drill into flat rapid/linear ops
    const lowered = lowerIgmProgram(res.program, {
      subroutines: false,
      namedSubroutines: false,
      params: false,
      conditionals: false,
      mixedAbsIncPerBlock: false,
      cycles: [],
      polar: false,
      transforms: false,
    });
    expect(lowered.program.main.filter((op) => op.type === 'cycle')).toHaveLength(0);
    expect(lowered.program.main.some((op) => op.type === 'linear')).toBe(true);
  });

  it('excludes unused project tools and tools from disabled operations from compiled doc and IgmProgram', () => {
    const doc = makeBracketCadDoc();
    doc.tools = [
      { number: 1, type: 'flat', diameter: 4, length: 20, name: 'Unused Ø4' },
      { number: 2, type: 'flat', diameter: 6, length: 30, name: 'Active Ø6' },
      { number: 3, type: 'drill', diameter: 5, length: 40, name: 'Disabled Ø5' },
      { number: 4, type: 'ball', diameter: 10, length: 50, name: 'Unused Ø10' },
    ];

    const ops: CamOperation[] = [
      {
        id: 'op-active',
        name: 'Active Contour',
        kind: 'contour',
        enabled: true,
        target: { type: 'layer', layerId: 'profile' },
        contour: { toolNumber: 2, toolDiameter: 6, cutZ: -2, passCount: 1 },
      },
      {
        id: 'op-disabled',
        name: 'Disabled Drill',
        kind: 'drill',
        enabled: false,
        target: { type: 'layer', layerId: 'holes' },
        drill: { toolNumber: 3, toolDiameter: 5, depth: -10 },
      },
    ];

    const res = compileCamOperationsToProgram(doc, ops, {
      clearanceZ: 5,
      cutZ: -2,
      passCount: 1,
      feedRate: 600,
      plungeFeedRate: 150,
    });

    expect(res.compiledDocument.tools?.map((t) => t.number)).toEqual([2]);
    expect(res.program.tools?.map((t) => t.number)).toEqual([2]);
    // Source project tool library remains intact for the UI
    expect(doc.tools.map((t) => t.number)).toEqual([1, 2, 3, 4]);
  });

  it('auto-resolves tool diameter and type even for a single enabled operation without explicit toolNumber', () => {
    const doc = makeBracketCadDoc();
    doc.tools = [{ number: 1, type: 'flat', diameter: 6, length: 30, name: 'Saved Ø6' }];

    const ops: CamOperation[] = [
      {
        id: 'op-single',
        name: 'Single Contour Ø9',
        kind: 'contour',
        enabled: true,
        target: { type: 'layer', layerId: 'profile' },
        contour: { toolDiameter: 9, toolType: 'ball', cutZ: -2, passCount: 1 },
      },
    ];

    const res = compileCamOperationsToProgram(doc, ops, {
      clearanceZ: 5,
      cutZ: -2,
      passCount: 1,
      feedRate: 600,
      plungeFeedRate: 150,
    });

    expect(res.compiledDocument.tools).toHaveLength(1);
    expect(res.compiledDocument.tools![0]).toMatchObject({ diameter: 9, type: 'ball' });
    expect(res.program.tools).toHaveLength(1);
    expect(res.program.tools![0]).toMatchObject({ diameter: 9, type: 'ball' });
  });
});

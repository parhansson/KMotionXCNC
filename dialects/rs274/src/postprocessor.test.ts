import { describe, expect, it } from 'vitest';
import { applyRadiusCompensation, compileCamOperations } from '@kmxcnc/cam-engine';
import { computeBounds, createEmptyDocument } from '@kmxcnc/igm';
import { parseGcodeToIgm } from './evaluator';
import { MillPostProcessor } from './postprocessor';

describe('MillPostProcessor', () => {
  it('emits T<n> M6 tool changes on 2D CAD contour layers when toolNumber > 0', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push(
      {
        id: 'layer-1',
        name: 'Layer 1',
        visible: true,
        segments: [
          {
            type: 'line',
            kind: 'cut',
            start: { x: 0, y: 0, z: 0 },
            end: { x: 20, y: 0, z: 0 },
            toolNumber: 2,
            feedRate: 450,
            layer: 'layer-1',
          },
        ],
      },
      {
        id: 'layer-2',
        name: 'Layer 2',
        visible: true,
        segments: [
          {
            type: 'line',
            kind: 'cut',
            start: { x: 20, y: 0, z: 0 },
            end: { x: 20, y: 20, z: 0 },
            toolNumber: 5,
            feedRate: 300,
            layer: 'layer-2',
          },
        ],
      },
    );
    doc.bounds = computeBounds(doc);

    const pp = new MillPostProcessor();
    const gcode = pp.generate(doc, { feedRate: 600, cutZ: -2, clearanceZ: 5 });

    expect(gcode).toContain('T2 M6');
    expect(gcode).toContain('T5 M6');
    expect(gcode).toContain('F450');
    expect(gcode).toContain('F300');
  });

  it('does not emit M6 on 2D contours when no toolNumber is specified', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push({
      id: 'layer-1',
      name: 'Layer 1',
      visible: true,
      segments: [
        {
          type: 'line',
          kind: 'cut',
          start: { x: 0, y: 0, z: 0 },
          end: { x: 10, y: 0, z: 0 },
          layer: 'layer-1',
        },
      ],
    });
    doc.bounds = computeBounds(doc);

    const pp = new MillPostProcessor();
    const gcode = pp.generate(doc, { feedRate: 600, cutZ: -1, clearanceZ: 5 });
    expect(gcode).not.toContain('M6');
  });

  it('lowers 2D contour layers with proper rapid/plunge/retract when mixed with a 2.5D pocket layer', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push(
      {
        id: 'outer-frame',
        name: 'outer-frame',
        visible: true,
        segments: [
          { type: 'line', kind: 'geometry', start: { x: 0, y: 0, z: 0 }, end: { x: 40, y: 0, z: 0 }, layer: 'outer-frame' },
          { type: 'line', kind: 'geometry', start: { x: 40, y: 0, z: 0 }, end: { x: 40, y: 30, z: 0 }, layer: 'outer-frame' },
          { type: 'line', kind: 'geometry', start: { x: 40, y: 30, z: 0 }, end: { x: 0, y: 30, z: 0 }, layer: 'outer-frame' },
          { type: 'line', kind: 'geometry', start: { x: 0, y: 30, z: 0 }, end: { x: 0, y: 0, z: 0 }, layer: 'outer-frame' },
        ],
      },
      {
        id: 'mounting-holes',
        name: 'mounting-holes',
        visible: true,
        segments: [
          {
            type: 'arc',
            kind: 'geometry',
            start: { x: 13, y: 15, z: 0 },
            end: { x: 13, y: 15, z: 0 },
            center: { x: 10, y: 15 },
            clockwise: false,
            plane: 'XY',
            layer: 'mounting-holes',
          },
          {
            type: 'arc',
            kind: 'geometry',
            start: { x: 33, y: 15, z: 0 },
            end: { x: 33, y: 15, z: 0 },
            center: { x: 30, y: 15 },
            clockwise: false,
            plane: 'XY',
            layer: 'mounting-holes',
          },
        ],
      },
    );
    doc.bounds = computeBounds(doc);

    const { document: processed } = compileCamOperations(doc, [
      {
        id: 'outer-frame',
        name: 'Outer Frame Pocket',
        enabled: true,
        kind: 'pocket',
        target: { type: 'layer', layerId: 'outer-frame' },
        pocket: {
          toolDiameter: 6,
          toolNumber: 3,
          strategy: 'offset',
          depth: 4,
          stepDown: 2,
          stepOverPct: 50,
          entry: 'plunge',
          clockwise: false,
          feed: 600,
          plungeFeed: 120,
        },
      },
      {
        id: 'mounting-holes',
        name: 'Mounting Holes',
        enabled: true,
        kind: 'contour',
        target: { type: 'layer', layerId: 'mounting-holes' },
      },
    ]);
    expect(processed.executable).toBe(true);

    const pp = new MillPostProcessor();
    // Omit cutZ/clearanceZ just like CadCamWorkspaceView does when preserveExecutableZ is active for pocket layers
    const gcode = pp.generate(processed, { feedRate: 600 });

    // Pocket layer preserves its multi-step Z depths (-2, -4)
    expect(gcode).toContain('Z-2');
    expect(gcode).toContain('Z-4');

    // Both 2D contour holes must have rapid approach at clearanceZ + plunge at cutZ before their G3 circle
    expect(gcode).toContain('G0 X13 Y15');
    expect(gcode).toContain('G1 Z-1');
    expect(gcode).toContain('G3 X13 Y15 I-3 J0');
    expect(gcode).toContain('G0 X33 Y15');
    expect(gcode).toContain('G3 X33 Y15 I-3 J0');

    // Round-trip parse: every parsed G3 arc must have exact radius 3mm (no broken jumps)
    const parsed = parseGcodeToIgm(gcode);
    const arcs = parsed.layers.flatMap((l) => l.segments).filter((s) => s.type === 'arc');
    expect(arcs).toHaveLength(2);
    for (const arc of arcs) {
      const rStart = Math.hypot(arc.start.x - arc.center.x, arc.start.y - arc.center.y);
      const rEnd = Math.hypot(arc.end.x - arc.center.x, arc.end.y - arc.center.y);
      expect(rStart).toBeCloseTo(3, 3);
      expect(rEnd).toBeCloseTo(3, 3);
      expect(arc.start.z).toBeCloseTo(-1, 3);
    }
  });

  it('emits G41/G42 and G40 when contour segments carry controller radius compensation', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push({
      id: 'outer',
      name: 'Outer',
      visible: true,
      segments: [
        { type: 'line', kind: 'geometry', start: { x: 0, y: 0, z: 0 }, end: { x: 20, y: 0, z: 0 }, layer: 'outer' },
        { type: 'line', kind: 'geometry', start: { x: 20, y: 0, z: 0 }, end: { x: 20, y: 20, z: 0 }, layer: 'outer' },
        { type: 'line', kind: 'geometry', start: { x: 20, y: 20, z: 0 }, end: { x: 0, y: 20, z: 0 }, layer: 'outer' },
        { type: 'line', kind: 'geometry', start: { x: 0, y: 20, z: 0 }, end: { x: 0, y: 0, z: 0 }, layer: 'outer' },
      ],
    });
    doc.bounds = computeBounds(doc);

    const { document: processed } = compileCamOperations(doc, [
      {
        id: 'outer',
        name: 'Outer',
        enabled: true,
        kind: 'contour',
        target: { type: 'layer', layerId: 'outer' },
        contour: { cutSide: 'outside', compMode: 'controller', toolNumber: 2, clockwise: false },
      },
    ]);

    const pp = new MillPostProcessor();
    const gcode = pp.generate(processed, { feedRate: 600, cutZ: -2, clearanceZ: 5 });
    expect(gcode).toContain('T2 M6');
    expect(gcode).toContain('G41 D2');
    expect(gcode).toContain('G40');
  });

  it('respects per-layer contour cutZ/passCount and preserves pocket Z with preserveExecutableZ', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push(
      {
        id: 'pocket-layer',
        name: 'Pocket',
        visible: true,
        segments: [
          { type: 'line', kind: 'geometry', start: { x: 0, y: 0, z: 0 }, end: { x: 30, y: 0, z: 0 }, layer: 'pocket-layer' },
          { type: 'line', kind: 'geometry', start: { x: 30, y: 0, z: 0 }, end: { x: 30, y: 20, z: 0 }, layer: 'pocket-layer' },
          { type: 'line', kind: 'geometry', start: { x: 30, y: 20, z: 0 }, end: { x: 0, y: 20, z: 0 }, layer: 'pocket-layer' },
          { type: 'line', kind: 'geometry', start: { x: 0, y: 20, z: 0 }, end: { x: 0, y: 0, z: 0 }, layer: 'pocket-layer' },
        ],
      },
      {
        id: 'deep-contour',
        name: 'Deep Contour',
        visible: true,
        segments: [
          { type: 'line', kind: 'geometry', start: { x: 40, y: 0, z: 0 }, end: { x: 60, y: 0, z: 0 }, layer: 'deep-contour' },
        ],
      },
    );
    doc.bounds = computeBounds(doc);

    const { document: processed } = compileCamOperations(
      doc,
      [
        {
          id: 'pocket-layer',
          name: 'Pocket',
          enabled: true,
          kind: 'pocket',
          target: { type: 'layer', layerId: 'pocket-layer' },
          pocket: { toolDiameter: 6, depth: 4, stepDown: 2, feed: 600, plungeFeed: 120 },
        },
        {
          id: 'deep-contour',
          name: 'Deep Contour',
          enabled: true,
          kind: 'contour',
          target: { type: 'layer', layerId: 'deep-contour' },
          contour: { cutZ: -6, passCount: 2, feed: 400 },
        },
      ],
      { clearanceZ: 8 },
    );

    const pp = new MillPostProcessor();
    const gcode = pp.generate(processed, {
      feedRate: 600,
      clearanceZ: 8,
      cutZ: -1,
      passCount: 1,
      preserveExecutableZ: true,
    });

    // Pocket keeps Z-2 and Z-4 with retract Z8 from jobDefaults
    expect(gcode).toContain('Z-2');
    expect(gcode).toContain('Z-4');
    expect(gcode).toContain('Z8');
    // Contour uses its own per-layer cutZ (-6) across 2 passes (-3 and -6)
    expect(gcode).toContain('G0 X40 Y0');
    expect(gcode).toContain('G1 Z-3');
    expect(gcode).toContain('G1 Z-6');
  });

  it('emits inline G41/G40 on above-part tangent lead-in and roundtrips cleanly through applyRadiusCompensation without gouge', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push({
      id: 'outer',
      name: 'Outer',
      visible: true,
      segments: [
        { type: 'line', kind: 'geometry', start: { x: 0, y: 0, z: 0 }, end: { x: 40, y: 0, z: 0 }, layer: 'outer' },
        { type: 'line', kind: 'geometry', start: { x: 40, y: 0, z: 0 }, end: { x: 40, y: 20, z: 0 }, layer: 'outer' },
        { type: 'line', kind: 'geometry', start: { x: 40, y: 20, z: 0 }, end: { x: 0, y: 20, z: 0 }, layer: 'outer' },
        { type: 'line', kind: 'geometry', start: { x: 0, y: 20, z: 0 }, end: { x: 0, y: 0, z: 0 }, layer: 'outer' },
      ],
    });
    doc.bounds = computeBounds(doc);

    const { document: processed, warnings } = compileCamOperations(
      doc,
      [
        {
          id: 'outer',
          name: 'Outer',
          enabled: true,
          kind: 'contour',
          target: { type: 'layer', layerId: 'outer' },
          contour: {
            cutSide: 'outside',
            compMode: 'controller',
            toolNumber: 1,
            toolDiameter: 6, // R = 3 mm
            topZ: 0,
            cutZ: -4,
            retractZ: 2,
            clearanceZ: 6,
            passCount: 2,
            entryPlane: 'above-part',
          },
        },
      ],
      { clearanceZ: 6, feedRate: 500, plungeFeedRate: 120 },
    );
    expect(warnings).toHaveLength(0);

    const pp = new MillPostProcessor();
    const gcode = pp.generate(processed, {
      feedRate: 500,
      plungeFeedRate: 120,
      clearanceZ: 6,
      preserveExecutableZ: true,
    });

    // Inline G41 D1 on G1 lead-in and inline G40 on G1 exit
    expect(gcode).toMatch(/G1 G41 D1 X20/);
    expect(gcode).toMatch(/G1 G40 X/);

    // Roundtrip parse + radius compensation simulation
    const parsed = parseGcodeToIgm(gcode);
    const compRes = applyRadiusCompensation(parsed, {
      tools: [{ number: 1, type: 'flat', diameter: 6, length: 40 }],
    });
    expect(compRes.compensated).toBe(true);
    expect(compRes.warnings).toHaveLength(0);

    // The vertical plunge down to Z=-2 must happen at the ALREADY compensated Y = 23 (20 + R=3), not on the part wall Y=20!
    const plungeSeg = compRes.document.layers[0]!.segments.find(
      (s) => s.kind === 'cut' && Math.abs(s.start.z - 2) < 1e-3 && Math.abs(s.end.z - -2) < 1e-3,
    );
    expect(plungeSeg).toBeDefined();
    expect(plungeSeg!.start.x).toBeCloseTo(20, 2);
    expect(plungeSeg!.start.y).toBeCloseTo(23, 2);
    expect(plungeSeg!.end.y).toBeCloseTo(23, 2);
  });

  it('emits Move / Safe Transfer waypoints in RS274 between operations on different Z planes', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push({
      id: 'edge',
      name: 'Edge',
      visible: true,
      segments: [
        { type: 'line', kind: 'geometry', start: { x: 0, y: 0, z: 0 }, end: { x: 20, y: 0, z: 0 }, layer: 'edge' },
      ],
    });
    doc.bounds = computeBounds(doc);

    const { document: processed } = compileCamOperations(
      doc,
      [
        {
          id: 'op-cut',
          name: 'Cut',
          enabled: true,
          kind: 'contour',
          target: { type: 'layer', layerId: 'edge' },
          contour: { topZ: 0, cutZ: -2, clearanceZ: 5 },
        },
        {
          id: 'op-transfer',
          name: 'Avoid Clamp',
          enabled: true,
          kind: 'move',
          target: { type: 'segments', segmentIds: [] },
          move: {
            waypoints: [
              { z: 25, rapid: true },
              { x: 80, y: 50, rapid: true },
              { z: 10, rapid: false, feed: 300 },
            ],
          },
        },
      ],
      { clearanceZ: 5, feedRate: 400, plungeFeedRate: 100 },
    );

    const pp = new MillPostProcessor();
    const gcode = pp.generate(processed, { feedRate: 400, clearanceZ: 5, preserveExecutableZ: true });
    expect(gcode).toContain('G0 Z25');
    expect(gcode).toContain('G0 X80 Y50');
    expect(gcode).toContain('G1 Z10 F300');
  });

  it('emits distinct T1/T2 M6 and G41 D1/D2 for multiple controller contours with different tool diameters', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push(
      {
        id: 'small',
        name: 'Small',
        visible: true,
        segments: [
          { type: 'line', kind: 'geometry', start: { x: 0, y: 0, z: 0 }, end: { x: 20, y: 0, z: 0 }, layer: 'small' },
          { type: 'line', kind: 'geometry', start: { x: 20, y: 0, z: 0 }, end: { x: 20, y: 20, z: 0 }, layer: 'small' },
          { type: 'line', kind: 'geometry', start: { x: 20, y: 20, z: 0 }, end: { x: 0, y: 20, z: 0 }, layer: 'small' },
          { type: 'line', kind: 'geometry', start: { x: 0, y: 20, z: 0 }, end: { x: 0, y: 0, z: 0 }, layer: 'small' },
        ],
      },
      {
        id: 'large',
        name: 'Large',
        visible: true,
        segments: [
          { type: 'line', kind: 'geometry', start: { x: 60, y: 0, z: 0 }, end: { x: 80, y: 0, z: 0 }, layer: 'large' },
          { type: 'line', kind: 'geometry', start: { x: 80, y: 0, z: 0 }, end: { x: 80, y: 20, z: 0 }, layer: 'large' },
          { type: 'line', kind: 'geometry', start: { x: 80, y: 20, z: 0 }, end: { x: 60, y: 20, z: 0 }, layer: 'large' },
          { type: 'line', kind: 'geometry', start: { x: 60, y: 20, z: 0 }, end: { x: 60, y: 0, z: 0 }, layer: 'large' },
        ],
      },
    );
    doc.bounds = computeBounds(doc);

    const { document: compiled } = compileCamOperations(
      doc,
      [
        { id: 'op-small', name: 'Small Ø2', enabled: true, kind: 'contour', target: { type: 'layer', layerId: 'small' }, contour: { cutSide: 'outside', compMode: 'controller', toolDiameter: 2, cutZ: -2 } },
        { id: 'op-large', name: 'Large Ø10', enabled: true, kind: 'contour', target: { type: 'layer', layerId: 'large' }, contour: { cutSide: 'outside', compMode: 'controller', toolDiameter: 10, cutZ: -2 } },
      ],
      { clearanceZ: 5, feedRate: 400, plungeFeedRate: 120 },
    );

    const pp = new MillPostProcessor();
    const gcode = pp.generate(compiled, { feedRate: 400, plungeFeedRate: 120, clearanceZ: 5, preserveExecutableZ: true });
    expect(gcode).toContain('T1 M6');
    expect(gcode).toContain('G41 D1');
    expect(gcode).toContain('T2 M6');
    expect(gcode).toContain('G41 D2');

    const parsed = parseGcodeToIgm(gcode);
    const comp = applyRadiusCompensation(parsed, { tools: compiled.tools });
    expect(comp.warnings).toHaveLength(0);
    const cutSegs = comp.document.layers[0]!.segments.filter((s) => s.kind === 'cut' && Math.abs(s.start.z - -2) < 1e-3 && Math.abs(s.end.z - -2) < 1e-3);
    const smallSegs = cutSegs.filter((s) => s.toolNumber === 1);
    const largeSegs = cutSegs.filter((s) => s.toolNumber === 2);
    expect(Math.max(...smallSegs.flatMap((s) => [s.start.x, s.end.x]))).toBeCloseTo(21, 2);
    expect(Math.max(...largeSegs.flatMap((s) => [s.start.x, s.end.x]))).toBeCloseTo(85, 2);
  });

  it('travels horizontally at Safe Transfer Z before dropping to clearanceZ when approaching a 2D contour', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push(
      {
        id: 'left',
        name: 'Left',
        visible: true,
        segments: [
          { type: 'line', kind: 'geometry', start: { x: 0, y: 0, z: 0 }, end: { x: 20, y: 0, z: 0 }, layer: 'left' },
        ],
      },
      {
        id: 'right',
        name: 'Right',
        visible: true,
        segments: [
          { type: 'line', kind: 'geometry', start: { x: 100, y: 50, z: 0 }, end: { x: 120, y: 50, z: 0 }, layer: 'right' },
        ],
      },
    );
    doc.bounds = computeBounds(doc);

    const { document: compiled } = compileCamOperations(
      doc,
      [
        { id: 'op-left', name: 'Left', enabled: true, kind: 'contour', target: { type: 'layer', layerId: 'left' }, contour: { cutSide: 'on' } },
        { id: 'op-transfer', name: 'Safe Transfer', enabled: true, kind: 'move', target: { type: 'segments', segmentIds: [] }, move: { waypoints: [{ z: 40, rapid: true }] } },
        { id: 'op-right', name: 'Right', enabled: true, kind: 'contour', target: { type: 'layer', layerId: 'right' }, contour: { cutSide: 'on' } },
      ],
      { clearanceZ: 5, cutZ: -2, feedRate: 400, plungeFeedRate: 120 },
    );

    const pp = new MillPostProcessor();
    const gcode = pp.generate(compiled, { clearanceZ: 5, cutZ: -2, feedRate: 400, plungeFeedRate: 120, preserveExecutableZ: true });
    const lines = gcode.split('\n');
    const idxLift = lines.findIndex((l) => l.includes('G0 Z40'));
    const idxTravel = lines.findIndex((l, i) => i > idxLift && l.includes('G0 X100 Y50'));
    const idxDrop = lines.findIndex((l, i) => i > idxTravel && l.includes('G0 Z5'));
    expect(idxLift).toBeGreaterThan(-1);
    expect(idxTravel).toBeGreaterThan(idxLift);
    expect(idxDrop).toBeGreaterThan(idxTravel);
  });

  it('emits modal per-operation spindle RPM (S... M3) and coolant (M8/M7/M9) transitions', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push(
      {
        id: 'a',
        name: 'A',
        visible: true,
        segments: [
          { type: 'line', kind: 'geometry', start: { x: 0, y: 0, z: 0 }, end: { x: 20, y: 0, z: 0 }, layer: 'a' },
        ],
      },
      {
        id: 'b',
        name: 'B',
        visible: true,
        segments: [
          { type: 'line', kind: 'geometry', start: { x: 40, y: 0, z: 0 }, end: { x: 60, y: 0, z: 0 }, layer: 'b' },
        ],
      },
    );
    doc.bounds = computeBounds(doc);

    const { document: compiled } = compileCamOperations(
      doc,
      [
        {
          id: 'op-a',
          name: 'Rough',
          enabled: true,
          kind: 'contour',
          target: { type: 'layer', layerId: 'a' },
          spindleSpeed: 8000,
          coolant: 'flood',
          contour: { cutSide: 'on', cutZ: -2 },
        },
        {
          id: 'op-b',
          name: 'Finish',
          enabled: true,
          kind: 'contour',
          target: { type: 'layer', layerId: 'b' },
          spindleSpeed: 16000,
          coolant: 'mist',
          contour: { cutSide: 'on', cutZ: -2 },
        },
      ],
      { clearanceZ: 5, cutZ: -2, feedRate: 400, plungeFeedRate: 120 },
    );

    const pp = new MillPostProcessor();
    const gcode = pp.generate(compiled, { clearanceZ: 5, cutZ: -2, feedRate: 400, preserveExecutableZ: true });
    expect(gcode).toContain('S8000 M3');
    expect(gcode).toContain('M8');
    expect(gcode).toContain('S16000');
    expect(gcode).toContain('M7');
    expect(gcode).toContain('M9');
    expect(gcode).toContain('M5');
  });

  it('emits G2/G3 R-format arcs (positive <=180°, negative >180°, I/J fallback for 360° full circles) and round-trips accurately', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push({
      id: 'arcs',
      name: 'Arcs',
      visible: true,
      segments: [
        // 90° CCW arc: (10, 0) -> (0, 10) around (0, 0), R = +10
        { type: 'arc', kind: 'geometry', start: { x: 10, y: 0, z: 0 }, end: { x: 0, y: 10, z: 0 }, center: { x: 0, y: 0 }, clockwise: false, plane: 'XY', layer: 'arcs' },
        // 270° CCW arc: (0, 10) -> (10, 0) around (0, 0), R = -10
        { type: 'arc', kind: 'geometry', start: { x: 0, y: 10, z: 0 }, end: { x: 10, y: 0, z: 0 }, center: { x: 0, y: 0 }, clockwise: false, plane: 'XY', layer: 'arcs' },
        // 360° full circle around (50, 0), R = 5 -> must fall back to I/J
        { type: 'arc', kind: 'geometry', start: { x: 55, y: 0, z: 0 }, end: { x: 55, y: 0, z: 0 }, center: { x: 50, y: 0 }, clockwise: false, plane: 'XY', layer: 'arcs' },
      ],
    });
    doc.bounds = computeBounds(doc);

    const pp = new MillPostProcessor();
    const gcode = pp.generate(doc, {
      clearanceZ: 5,
      cutZ: -2,
      feedRate: 400,
      custom: { arcFormat: 'r' },
    });

    expect(gcode).toContain('G3 X0 Y10 R10');
    expect(gcode).toContain('G3 X10 Y0 R-10');
    expect(gcode).toContain('G3 X55 Y0 I-5 J0');

    const reparsed = parseGcodeToIgm(gcode);
    const arcs = reparsed.layers[0]!.segments.filter((s) => s.type === 'arc');
    expect(arcs).toHaveLength(3);
    if (arcs[0]!.type === 'arc' && arcs[1]!.type === 'arc' && arcs[2]!.type === 'arc') {
      expect(arcs[0]!.center.x).toBeCloseTo(0, 3);
      expect(arcs[0]!.center.y).toBeCloseTo(0, 3);
      expect(arcs[1]!.center.x).toBeCloseTo(0, 3);
      expect(arcs[1]!.center.y).toBeCloseTo(0, 3);
      expect(arcs[2]!.center.x).toBeCloseTo(50, 3);
      expect(arcs[2]!.center.y).toBeCloseTo(0, 3);
    }
  });

  it('supports per-operation RS274 arcFormat override (mixing I/J and R in the same program)', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push(
      {
        id: 'l-ijk',
        name: 'IJK Arc',
        visible: true,
        segments: [
          {
            id: 'a1',
            type: 'arc',
            kind: 'geometry',
            start: { x: 10, y: 0, z: 0 },
            end: { x: 0, y: 10, z: 0 },
            center: { x: 0, y: 0 },
            clockwise: false,
            plane: 'XY',
            layer: 'l-ijk',
          },
        ],
      },
      {
        id: 'l-rad',
        name: 'Radius Arc',
        visible: true,
        segments: [
          {
            id: 'a2',
            type: 'arc',
            kind: 'geometry',
            start: { x: 50, y: 0, z: 0 },
            end: { x: 40, y: 10, z: 0 },
            center: { x: 40, y: 0 },
            clockwise: false,
            plane: 'XY',
            layer: 'l-rad',
          },
        ],
      },
    );
    doc.bounds = computeBounds(doc);

    const { document: compiled } = compileCamOperations(
      doc,
      [
        {
          id: 'op-ijk',
          name: 'Op IJK',
          enabled: true,
          kind: 'contour',
          target: { type: 'layer', layerId: 'l-ijk' },
          contour: { cutSide: 'on', cutZ: -2, arcFormat: 'ijk' },
        },
        {
          id: 'op-rad',
          name: 'Op Radius',
          enabled: true,
          kind: 'contour',
          target: { type: 'layer', layerId: 'l-rad' },
          contour: { cutSide: 'on', cutZ: -2, arcFormat: 'r' },
        },
      ],
      { clearanceZ: 5, cutZ: -2, feedRate: 400, plungeFeedRate: 120 },
    );

    const pp = new MillPostProcessor();
    const gcode = pp.generate(compiled, { clearanceZ: 5, feedRate: 400, preserveExecutableZ: true });
    expect(gcode).toContain('G3 X0 Y10 I-10 J0');
    expect(gcode).toContain('G3 X40 Y10 R10');
  });
});

import { describe, expect, it } from 'vitest';
import { applyRadiusCompensation, compileCamOperations } from '@kmxcnc/cam-engine';
import { computeBounds, createEmptyDocument } from '@kmxcnc/igm';
import { parseGcodeToIgm } from './gcode-to-igm';
import { MillPostProcessor } from './mill-postprocessor';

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
    const gcode = pp.generate(doc, { feedRate: 600, cutZ: -2, safeZ: 5 });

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
    const gcode = pp.generate(doc, { feedRate: 600, cutZ: -1, safeZ: 5 });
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
    // Omit cutZ/safeZ just like CadCamWorkspaceView does when preserveExecutableZ is active for pocket layers
    const gcode = pp.generate(processed, { feedRate: 600 });

    // Pocket layer preserves its multi-step Z depths (-2, -4)
    expect(gcode).toContain('Z-2');
    expect(gcode).toContain('Z-4');

    // Both 2D contour holes must have rapid approach at safeZ + plunge at cutZ before their G3 circle
    expect(gcode).toContain('G0 X13 Y15 Z5');
    expect(gcode).toContain('G1 X13 Y15 Z-1');
    expect(gcode).toContain('G3 X13 Y15 Z-1 I-3 J0');
    expect(gcode).toContain('G0 X33 Y15 Z5');
    expect(gcode).toContain('G1 X33 Y15 Z-1');
    expect(gcode).toContain('G3 X33 Y15 Z-1 I-3 J0');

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
    const gcode = pp.generate(processed, { feedRate: 600, cutZ: -2, safeZ: 5 });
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
      { safeZ: 8 },
    );

    const pp = new MillPostProcessor();
    const gcode = pp.generate(processed, {
      feedRate: 600,
      safeZ: 8,
      cutZ: -1,
      passCount: 1,
      preserveExecutableZ: true,
    });

    // Pocket keeps Z-2 and Z-4 with retract Z8 from jobDefaults
    expect(gcode).toContain('Z-2');
    expect(gcode).toContain('Z-4');
    expect(gcode).toContain('Z8');
    // Contour uses its own per-layer cutZ (-6) across 2 passes (-3 and -6)
    expect(gcode).toContain('G1 X40 Y0 Z-3');
    expect(gcode).toContain('G1 X40 Y0 Z-6');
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
      { safeZ: 6, feedRate: 500, plungeFeedRate: 120 },
    );
    expect(warnings).toHaveLength(0);

    const pp = new MillPostProcessor();
    const gcode = pp.generate(processed, {
      feedRate: 500,
      plungeFeedRate: 120,
      safeZ: 6,
      preserveExecutableZ: true,
    });

    // Inline G41 D1 G1 at retractZ (+2) and inline G40 G1 exit at retractZ (+2)
    expect(gcode).toMatch(/G41 D1 G1 X20 Y20 Z2/);
    expect(gcode).toMatch(/G40 G1 X.* Y20 Z2/);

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
      { safeZ: 5, feedRate: 400, plungeFeedRate: 100 },
    );

    const pp = new MillPostProcessor();
    const gcode = pp.generate(processed, { feedRate: 400, safeZ: 5, preserveExecutableZ: true });
    expect(gcode).toContain('G0 X20 Y0 Z25');
    expect(gcode).toContain('G0 X80 Y50 Z25');
    expect(gcode).toContain('G1 X80 Y50 Z10 F300');
  });
});

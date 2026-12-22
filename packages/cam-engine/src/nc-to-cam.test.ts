import { describe, expect, it } from 'vitest';
import { createEmptyDocument, type IgmProgram } from '@kmxcnc/igm';
import { extractCamFromIgm } from './nc-to-cam';

describe('extractCamFromIgm (NC -> 2D CAD + CAM operations)', () => {
  it('merges partial declarations and subroutine references without duplicating complete slots', () => {
    const doc = createEmptyDocument(true);
    doc.tools = [
      { number: 2, type: 'ball', diameter: 8, length: 0, name: 'Finish' },
      { number: 3, type: 'drill', diameter: 4, length: 30, flutes: 2 },
    ];
    const program: IgmProgram = {
      version: 1, units: 'mm', main: [{ type: 'tool_change', tool: 3 }],
      pendingTools: [{ number: 2 }, { number: 3 }],
      subroutines: [{ id: 5, body: [{ type: 'tool_change', tool: 7 }] }],
    };
    const { document } = extractCamFromIgm(doc, { program });
    expect(document.tools).toEqual([doc.tools[1]]);
    expect(document.pendingTools).toEqual([
      { number: 2, type: 'ball', diameter: 8, name: 'Finish' }, { number: 7 },
    ]);
  });

  it('keeps a level full circle as contour geometry, not a plunge', () => {
    const doc = createEmptyDocument(true);
    const p = { x: 5, y: 0, z: -2 };
    doc.layers = [{ id: 'cut', name: 'cut', visible: true, segments: [{
      type: 'arc', kind: 'cut', layer: 'cut', start: p, end: p,
      center: { x: 0, y: 0 }, plane: 'XY', clockwise: false, feedRate: 250,
    }] }];
    const result = extractCamFromIgm(doc);
    expect(result.operations).toMatchObject([{ kind: 'contour', contour: { feed: 250 } }]);
    expect(result.document.layers[0]?.segments).toMatchObject([{ type: 'arc' }]);
  });

  it('separates above-part air moves/RR activation from Z-16 contour and extracts controller Contour op', () => {
    const doc = createEmptyDocument(true);
    doc.stock = { type: 'box', min: { x: 0, y: -70, z: -15.2 }, max: { x: 106.86, y: 0, z: 0 } };
    doc.tools = [{ number: 1, type: 'flat', diameter: 5, length: 0, name: 'T1' }];
    doc.layers.push({
      id: 'heidenhain',
      name: 'Program',
      visible: true,
      segments: [
        // Air moves at Z+10 (approach + RR activation)
        { type: 'line', kind: 'rapid', start: { x: 0, y: 0, z: 10 }, end: { x: 20, y: 0, z: 10 }, layer: 'heidenhain', toolNumber: 1, comp: 'none' },
        { type: 'line', kind: 'cut', start: { x: 20, y: 0, z: 10 }, end: { x: 20, y: -10, z: 10 }, feedRate: 300, layer: 'heidenhain', toolNumber: 1, comp: 'right' },
        // Pure Z plunge to Z-16
        { type: 'line', kind: 'cut', start: { x: 20, y: -10, z: 10 }, end: { x: 20, y: -10, z: -16 }, feedRate: 200, layer: 'heidenhain', toolNumber: 1, comp: 'right' },
        // Actual XY contour at Z-16
        { type: 'line', kind: 'cut', start: { x: 20, y: -10, z: -16 }, end: { x: 20, y: -52, z: -16 }, feedRate: 300, layer: 'heidenhain', toolNumber: 1, comp: 'right' },
        { type: 'arc', kind: 'cut', start: { x: 20, y: -52, z: -16 }, end: { x: 32, y: -52, z: -16 }, center: { x: 26, y: -52 }, clockwise: false, plane: 'XY', feedRate: 100, layer: 'heidenhain', toolNumber: 1, comp: 'right' },
        // Retract + air exit
        { type: 'line', kind: 'cut', start: { x: 32, y: -52, z: -16 }, end: { x: 32, y: -52, z: 10 }, feedRate: 100, layer: 'heidenhain', toolNumber: 1, comp: 'right' },
        { type: 'line', kind: 'cut', start: { x: 32, y: -52, z: 10 }, end: { x: 0, y: 0, z: 10 }, feedRate: 500, layer: 'heidenhain', toolNumber: 1, comp: 'none' },
      ],
    });

    const res = extractCamFromIgm(doc);
    expect(res.document.executable).toBe(false);
    expect(res.document.layers).toHaveLength(1);
    // Only the 2 actual XY contour segments at Z-16 (air moves & plunge/retract stripped!)
    expect(res.document.layers[0]!.segments).toHaveLength(2);
    expect(res.document.layers[0]!.segments.every((s) => s.kind === 'geometry' && s.start.z === 0)).toBe(true);

    expect(res.operations).toHaveLength(1);
    const op = res.operations[0]!;
    expect(op.kind).toBe('contour');
    expect(op.contour).toMatchObject({
      cutSide: 'right',
      compMode: 'controller',
      toolNumber: 1,
      toolDiameter: 5,
      cutZ: -16,
      passCount: 1,
      entryPlane: 'above-part',
      plungeFeed: 200,
    });
    expect(res.jobDefaults.clearanceZ).toBe(10);
    expect(res.jobDefaults.plungeFeedRate).toBe(200);
  });

  it('merges repeated multipass XY contours into passCount while separating distinct Z-level contours', () => {
    const doc = createEmptyDocument(true);
    const makePass = (z: number) => [
      { type: 'line' as const, kind: 'rapid' as const, start: { x: 0, y: 0, z: 5 }, end: { x: 0, y: 0, z: 5 }, layer: 'g' },
      { type: 'line' as const, kind: 'cut' as const, start: { x: 0, y: 0, z: 5 }, end: { x: 0, y: 0, z }, feedRate: 100, layer: 'g' },
      { type: 'line' as const, kind: 'cut' as const, start: { x: 0, y: 0, z }, end: { x: 30, y: 0, z }, feedRate: 500, layer: 'g' },
      { type: 'line' as const, kind: 'cut' as const, start: { x: 30, y: 0, z }, end: { x: 30, y: 20, z }, feedRate: 500, layer: 'g' },
      { type: 'line' as const, kind: 'rapid' as const, start: { x: 30, y: 20, z }, end: { x: 30, y: 20, z: 5 }, layer: 'g' },
    ];
    doc.layers.push({
      id: 'g',
      name: 'G',
      visible: true,
      segments: [
        ...makePass(-2),
        ...makePass(-4),
        ...makePass(-6),
        // Different XY contour at Z-10
        { type: 'line', kind: 'rapid', start: { x: 30, y: 20, z: 5 }, end: { x: 80, y: 0, z: 5 }, layer: 'g' },
        { type: 'line', kind: 'cut', start: { x: 80, y: 0, z: 5 }, end: { x: 80, y: 0, z: -10 }, feedRate: 100, layer: 'g' },
        { type: 'line', kind: 'cut', start: { x: 80, y: 0, z: -10 }, end: { x: 110, y: 0, z: -10 }, feedRate: 400, layer: 'g' },
        { type: 'line', kind: 'rapid', start: { x: 110, y: 0, z: -10 }, end: { x: 110, y: 0, z: 5 }, layer: 'g' },
      ],
    });

    const res = extractCamFromIgm(doc);
    expect(res.document.layers).toHaveLength(2);
    expect(res.operations).toHaveLength(2);
    expect(res.operations[0]!.contour).toMatchObject({ cutZ: -6, passCount: 3 });
    expect(res.operations[1]!.contour).toMatchObject({ cutZ: -10, passCount: 1 });
  });

  it('extracts pure vertical plunge/retract sequences as Drill operations with hole circles', () => {
    const doc = createEmptyDocument(true);
    doc.tools = [{ number: 2, type: 'drill', diameter: 6, length: 40 }];
    doc.layers.push({
      id: 'g',
      name: 'G',
      visible: true,
      segments: [
        // Hole 1 at (15, 15) with 2 pecks
        { type: 'line', kind: 'rapid', start: { x: 0, y: 0, z: 5 }, end: { x: 15, y: 15, z: 5 }, layer: 'g', toolNumber: 2 },
        { type: 'line', kind: 'cut', start: { x: 15, y: 15, z: 5 }, end: { x: 15, y: 15, z: -3 }, feedRate: 120, layer: 'g', toolNumber: 2 },
        { type: 'line', kind: 'rapid', start: { x: 15, y: 15, z: -3 }, end: { x: 15, y: 15, z: 5 }, layer: 'g', toolNumber: 2 },
        { type: 'line', kind: 'cut', start: { x: 15, y: 15, z: 5 }, end: { x: 15, y: 15, z: -6 }, feedRate: 120, layer: 'g', toolNumber: 2 },
        { type: 'line', kind: 'rapid', start: { x: 15, y: 15, z: -6 }, end: { x: 15, y: 15, z: 5 }, layer: 'g', toolNumber: 2 },
        // Hole 2 at (45, 15) with 2 pecks
        { type: 'line', kind: 'rapid', start: { x: 15, y: 15, z: 5 }, end: { x: 45, y: 15, z: 5 }, layer: 'g', toolNumber: 2 },
        { type: 'line', kind: 'cut', start: { x: 45, y: 15, z: 5 }, end: { x: 45, y: 15, z: -3 }, feedRate: 120, layer: 'g', toolNumber: 2 },
        { type: 'line', kind: 'rapid', start: { x: 45, y: 15, z: -3 }, end: { x: 45, y: 15, z: 5 }, layer: 'g', toolNumber: 2 },
        { type: 'line', kind: 'cut', start: { x: 45, y: 15, z: 5 }, end: { x: 45, y: 15, z: -6 }, feedRate: 120, layer: 'g', toolNumber: 2 },
        { type: 'line', kind: 'rapid', start: { x: 45, y: 15, z: -6 }, end: { x: 45, y: 15, z: 5 }, layer: 'g', toolNumber: 2 },
      ],
    });

    const res = extractCamFromIgm(doc);
    expect(res.document.layers).toHaveLength(1);
    expect(res.document.layers[0]!.segments).toHaveLength(2);
    expect(res.operations).toHaveLength(1);
    expect(res.operations[0]!.kind).toBe('drill');
    expect(res.operations[0]!.drill).toMatchObject({
      toolNumber: 2,
      toolDiameter: 6,
      depth: 6,
      cycle: 'peck',
      peckDepth: 3,
      plungeFeed: 120,
    });
    expect(res.document.layers[0]!.segments.every((s) => s.type === 'point')).toBe(true);
  });

  it('reconstructs parametric Rect/Circle IgmShapeObjects, PointSegments, and Pocket/Drill ops directly from IgmProgram cycles', () => {
    const doc = createEmptyDocument(true);
    doc.tools = [
      { number: 1, type: 'flat', diameter: 6, length: 40 },
      { number: 2, type: 'drill', diameter: 5, length: 40 },
    ];
    const program: IgmProgram = {
      version: 1,
      units: 'mm',
      sourceDialect: 'heidenhain',
      name: 'CYCLES',
      tools: doc.tools,
      main: [
        { type: 'tool_change', tool: 1 },
        {
          type: 'cycle',
          cycle: {
            kind: 'rect_pocket',
            centerX: { type: 'number', value: 40 },
            centerY: { type: 'number', value: 25 },
            lengthX: { type: 'number', value: 30 },
            widthY: { type: 'number', value: 20 },
            cornerRadius: { type: 'number', value: 4 },
            surfaceZ: { type: 'number', value: 0 },
            depth: { type: 'number', value: -6 },
            stepDown: { type: 'number', value: 2 },
            retractZ: { type: 'number', value: 5 },
            feed: { type: 'number', value: 400 },
            plungeFeed: { type: 'number', value: 120 },
          },
          sourceRef: { source: 'heidenhain', key: '5', line: 5 },
        },
        {
          type: 'cycle',
          cycle: {
            kind: 'circ_pocket',
            centerX: { type: 'number', value: 90 },
            centerY: { type: 'number', value: 25 },
            radius: { type: 'number', value: 12 },
            surfaceZ: { type: 'number', value: 0 },
            depth: { type: 'number', value: -4 },
            stepDown: { type: 'number', value: 2 },
            retractZ: { type: 'number', value: 5 },
            feed: { type: 'number', value: 350 },
          },
          sourceRef: { source: 'heidenhain', key: '6', line: 6 },
        },
        { type: 'tool_change', tool: 2 },
        {
          type: 'cycle',
          cycle: {
            kind: 'peck_drill',
            surfaceZ: { type: 'number', value: 0 },
            depth: { type: 'number', value: -12 },
            retractZ: { type: 'number', value: 2 },
            peckDepth: { type: 'number', value: 4 },
            feed: { type: 'number', value: 100 },
          },
          at: {
            x: { value: { type: 'number', value: 10 } },
            y: { value: { type: 'number', value: 10 } },
          },
          sourceRef: { source: 'heidenhain', key: '8', line: 8 },
        },
        {
          type: 'cycle',
          cycle: {
            kind: 'peck_drill',
            surfaceZ: { type: 'number', value: 0 },
            depth: { type: 'number', value: -12 },
            retractZ: { type: 'number', value: 2 },
            peckDepth: { type: 'number', value: 4 },
            feed: { type: 'number', value: 100 },
          },
          at: {
            x: { value: { type: 'number', value: 10 } },
            y: { value: { type: 'number', value: 40 } },
          },
          sourceRef: { source: 'heidenhain', key: '9', line: 9 },
        },
      ],
      subroutines: [],
    };

    const res = extractCamFromIgm(doc, { program });
    expect(res.document.layers).toHaveLength(3);
    expect(res.operations).toHaveLength(3);

    // 1. Rect pocket -> parametric Rect IgmShapeObject + Pocket op
    expect(res.document.layers[0]!.shapes?.[0]?.shape).toEqual({
      kind: 'rect',
      centerX: 40,
      centerY: 25,
      lengthX: 30,
      widthY: 20,
      cornerRadius: 4,
    });
    expect(res.operations[0]!.kind).toBe('pocket');
    expect(res.operations[0]!.pocket).toMatchObject({
      toolNumber: 1,
      toolDiameter: 6,
      depth: 6,
      stepDown: 2,
      feed: 400,
    });

    // 2. Circular pocket -> parametric Circle IgmShapeObject + Pocket op
    expect(res.document.layers[1]!.shapes?.[0]?.shape).toEqual({
      kind: 'circle',
      centerX: 90,
      centerY: 25,
      diameter: 24,
    });
    expect(res.operations[1]!.kind).toBe('pocket');

    // 3. Peck drill -> grouped PointSegments + Drill op
    expect(res.document.layers[2]!.segments).toHaveLength(2);
    expect(res.document.layers[2]!.segments.every((s) => s.type === 'point')).toBe(true);
    expect(res.operations[2]!.kind).toBe('drill');
    expect(res.operations[2]!.drill).toMatchObject({
      toolNumber: 2,
      toolDiameter: 5,
      depth: 12,
      cycle: 'peck',
      peckDepth: 4,
      retractZ: 2,
      plungeFeed: 100,
    });
  });
});

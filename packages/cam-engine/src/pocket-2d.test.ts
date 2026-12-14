import { describe, expect, it } from 'vitest';
import { createEmptyDocument, type IgmDocument, type IgmSegment } from '@kmxcnc/igm';
import { compileCamOperations } from './cam-compiler';
import type { CompiledCamLayer } from './cam-to-program';
import { extractDrillCenters } from './drill-op';
import { extractClosedLoops, generateContourPocket } from './pocket-2d';
import { optimizeIgm } from './optimizer';
import {
  buildEditablePocketDocument,
  buildParametricPocketContour,
} from './pocket';

function makeRectSegments(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  layer = 'pocket',
): IgmSegment[] {
  return [
    { type: 'line', kind: 'geometry', start: { x: x0, y: y0, z: 0 }, end: { x: x1, y: y0, z: 0 }, layer },
    { type: 'line', kind: 'geometry', start: { x: x1, y: y0, z: 0 }, end: { x: x1, y: y1, z: 0 }, layer },
    { type: 'line', kind: 'geometry', start: { x: x1, y: y1, z: 0 }, end: { x: x0, y: y1, z: 0 }, layer },
    { type: 'line', kind: 'geometry', start: { x: x0, y: y1, z: 0 }, end: { x: x0, y: y0, z: 0 }, layer },
  ];
}

function makeCircleSegment(cx: number, cy: number, r: number, layer = 'pocket'): IgmSegment {
  return {
    type: 'arc',
    kind: 'geometry',
    start: { x: cx + r, y: cy, z: 0 },
    end: { x: cx + r, y: cy, z: 0 },
    center: { x: cx, y: cy },
    clockwise: false,
    plane: 'XY',
    layer,
  };
}

describe('Level 2 2.5D Contour Pocketing (Clipper2)', () => {
  it('chains unordered line & arc segments into closed loops and reports open contours', () => {
    const rect = makeRectSegments(0, 0, 40, 30);
    const circle = makeCircleSegment(20, 15, 6);
    const openSeg: IgmSegment = {
      type: 'line',
      kind: 'geometry',
      start: { x: 100, y: 0, z: 0 },
      end: { x: 120, y: 10, z: 0 },
      layer: 'pocket',
    };
    const { loops, openCount } = extractClosedLoops([rect[2]!, rect[0]!, circle, rect[3]!, openSeg, rect[1]!]);
    expect(loops).toHaveLength(2);
    expect(openCount).toBe(1);
  });

  it('clears a rectangular pocket with a circular island without gouging the island or walls', () => {
    // 60x40 outer pocket with an Ø16 circular island at center (30, 20)
    const segs = [...makeRectSegments(0, 0, 60, 40), makeCircleSegment(30, 20, 8)];
    const toolD = 6;
    const toolR = toolD / 2;

    const res = generateContourPocket(segs, {
      toolDiameter: toolD,
      strategy: 'offset',
      depth: 4,
      stepDown: 2,
      stepOverPct: 50,
      finishAllowance: 0.5,
      entry: 'ramp',
      feed: 400,
      plungeFeed: 120,
    });

    expect(res.warnings).toHaveLength(0);
    expect(res.loopCount).toBe(1);
    expect(res.islandCount).toBe(1);

    const cutSegs = res.segments.filter((s) => s.kind === 'cut');
    expect(cutSegs.length).toBeGreaterThan(20);

    // Every XY cut point must stay strictly inside [3, 57] x [3, 37] and outside island R = 8 + 3 = 11 mm
    for (const s of cutSegs) {
      for (const pt of [s.start, s.end]) {
        expect(pt.x).toBeGreaterThanOrEqual(toolR - 0.05);
        expect(pt.x).toBeLessThanOrEqual(60 - toolR + 0.05);
        expect(pt.y).toBeGreaterThanOrEqual(toolR - 0.05);
        expect(pt.y).toBeLessThanOrEqual(40 - toolR + 0.05);
        const distIsland = Math.hypot(pt.x - 30, pt.y - 20);
        expect(distIsland).toBeGreaterThanOrEqual(8 + toolR - 0.08);
      }
    }

    // Reaches full depth -4 mm
    const minZ = Math.min(...cutSegs.map((s) => Math.min(s.start.z, s.end.z)));
    expect(minZ).toBeCloseTo(-4, 3);
  });

  it('supports zig-zag raster clearing around islands and warns when tool is too large', () => {
    const segs = [...makeRectSegments(0, 0, 50, 30), makeCircleSegment(25, 15, 5)];
    const zz = generateContourPocket(segs, {
      toolDiameter: 4,
      strategy: 'zigzag',
      depth: 2,
      stepDown: 2,
      stepOverPct: 50,
      feed: 500,
      plungeFeed: 150,
    });
    expect(zz.warnings).toHaveLength(0);
    expect(zz.segments.filter((s) => s.kind === 'cut').length).toBeGreaterThan(15);

    const tooBig = generateContourPocket(makeRectSegments(0, 0, 5, 5), {
      toolDiameter: 8,
      depth: 2,
    });
    expect(tooBig.segments).toHaveLength(0);
    expect(tooBig.warnings.some((w) => w.includes('too large'))).toBe(true);
  });

  it('compiles ordered CAM operations (pocket, contour, disabled) cleanly', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push(
      { id: 'outline', name: 'Outline', visible: true, segments: makeRectSegments(0, 0, 100, 80, 'outline') },
      { id: 'cavity', name: 'Cavity', visible: true, segments: makeRectSegments(20, 20, 60, 50, 'cavity') },
      { id: 'notes', name: 'Notes', visible: true, segments: makeRectSegments(0, 0, 5, 5, 'notes') },
    );

    const { document: out, warnings } = compileCamOperations(doc, [
      {
        id: 'op-cavity',
        name: 'Cavity Pocket',
        enabled: true,
        kind: 'pocket',
        target: { type: 'layer', layerId: 'cavity' },
        pocket: { toolDiameter: 6, depth: 3, stepDown: 1.5 },
      },
      {
        id: 'op-outline',
        name: 'Outer Contour',
        enabled: true,
        kind: 'contour',
        target: { type: 'layer', layerId: 'outline' },
      },
      {
        id: 'op-notes',
        name: 'Disabled Notes',
        enabled: false,
        kind: 'contour',
        target: { type: 'layer', layerId: 'notes' },
      },
    ]);

    expect(warnings).toHaveLength(0);
    expect(out.executable).toBe(true);
    // Exact operation order: cavity first, outline second, disabled skipped
    expect(out.layers.map((l) => l.id)).toEqual(['op-cavity', 'op-outline']);
    expect(out.layers[0]!.segments.some((s) => s.kind === 'cut' && s.end.z === -3)).toBe(true);
    // Simple axis-aligned rectangle pocket is automatically tagged with rect_pocket semanticCycle
    expect((out.layers[0] as CompiledCamLayer).semanticCycle?.kind).toBe('rect_pocket');
  });

  it('auto-detects semanticCycle for sharp/rounded rectangles and circles, but not pockets with islands', () => {
    const doc = createEmptyDocument(false);
    // Rounded rectangle 100x60 with cornerRadius 6 centered at (60, 40)
    const roundedRect: IgmSegment[] = [
      { type: 'line', kind: 'geometry', start: { x: 16, y: 70, z: 0 }, end: { x: 104, y: 70, z: 0 }, layer: 'rrect' },
      { type: 'arc', kind: 'geometry', start: { x: 104, y: 70, z: 0 }, end: { x: 110, y: 64, z: 0 }, center: { x: 104, y: 64 }, clockwise: true, plane: 'XY', layer: 'rrect' },
      { type: 'line', kind: 'geometry', start: { x: 110, y: 64, z: 0 }, end: { x: 110, y: 16, z: 0 }, layer: 'rrect' },
      { type: 'arc', kind: 'geometry', start: { x: 110, y: 16, z: 0 }, end: { x: 104, y: 10, z: 0 }, center: { x: 104, y: 16 }, clockwise: true, plane: 'XY', layer: 'rrect' },
      { type: 'line', kind: 'geometry', start: { x: 104, y: 10, z: 0 }, end: { x: 16, y: 10, z: 0 }, layer: 'rrect' },
      { type: 'arc', kind: 'geometry', start: { x: 16, y: 10, z: 0 }, end: { x: 10, y: 16, z: 0 }, center: { x: 16, y: 16 }, clockwise: true, plane: 'XY', layer: 'rrect' },
      { type: 'line', kind: 'geometry', start: { x: 10, y: 16, z: 0 }, end: { x: 10, y: 64, z: 0 }, layer: 'rrect' },
      { type: 'arc', kind: 'geometry', start: { x: 10, y: 64, z: 0 }, end: { x: 16, y: 70, z: 0 }, center: { x: 16, y: 64 }, clockwise: true, plane: 'XY', layer: 'rrect' },
    ];
    doc.layers.push(
      { id: 'rrect', name: 'Rounded', visible: true, segments: roundedRect },
      { id: 'circ', name: 'Circle', visible: true, segments: [makeCircleSegment(60, 40, 16, 'circ')] },
      {
        id: 'island',
        name: 'With Island',
        visible: true,
        segments: [...makeRectSegments(0, 0, 60, 40, 'island'), makeCircleSegment(30, 20, 6, 'island')],
      },
    );

    const { document: out } = compileCamOperations(doc, [
      { id: 'rrect', name: 'Rounded', enabled: true, kind: 'pocket', target: { type: 'layer', layerId: 'rrect' }, pocket: { toolDiameter: 6, depth: 4, stepDown: 2 } },
      { id: 'circ', name: 'Circle', enabled: true, kind: 'pocket', target: { type: 'layer', layerId: 'circ' }, pocket: { toolDiameter: 6, depth: 4, stepDown: 2 } },
      { id: 'island', name: 'With Island', enabled: true, kind: 'pocket', target: { type: 'layer', layerId: 'island' }, pocket: { toolDiameter: 6, depth: 4, stepDown: 2 } },
    ]);

    const rrectLayer = out.layers.find((l) => l.id === 'rrect') as CompiledCamLayer;
    expect(rrectLayer.semanticCycle?.kind).toBe('rect_pocket');
    if (rrectLayer.semanticCycle?.kind === 'rect_pocket') {
      expect(rrectLayer.semanticCycle.lengthX).toEqual({ type: 'number', value: 100 });
      expect(rrectLayer.semanticCycle.widthY).toEqual({ type: 'number', value: 60 });
      expect(rrectLayer.semanticCycle.cornerRadius).toEqual({ type: 'number', value: 6 });
    }

    const circLayer = out.layers.find((l) => l.id === 'circ') as CompiledCamLayer;
    expect(circLayer.semanticCycle?.kind).toBe('circ_pocket');
    if (circLayer.semanticCycle?.kind === 'circ_pocket') {
      expect(circLayer.semanticCycle.radius).toEqual({ type: 'number', value: 16 });
    }

    const islandLayer = out.layers.find((l) => l.id === 'island') as CompiledCamLayer;
    expect(islandLayer.semanticCycle).toBeUndefined();
  });

  it('supports contour radius compensation in both CAM offset mode and Controller mode', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push(
      { id: 'outer', name: 'Outer', visible: true, segments: makeRectSegments(0, 0, 40, 20, 'outer') },
      { id: 'hole', name: 'Hole', visible: true, segments: [makeCircleSegment(20, 10, 6, 'hole')] },
    );

    // 1. In CAM (Offset) with Ø4 mm tool: outer grows by +2 mm to [-2..42] x [-2..22], hole shrinks by -2 mm to R=4
    const camRes = compileCamOperations(doc, [
      {
        id: 'outer',
        name: 'Outer',
        enabled: true,
        kind: 'contour',
        target: { type: 'layer', layerId: 'outer' },
        contour: { cutSide: 'outside', compMode: 'cam', toolDiameter: 4, clockwise: false },
      },
      {
        id: 'hole',
        name: 'Hole',
        enabled: true,
        kind: 'contour',
        target: { type: 'layer', layerId: 'hole' },
        contour: { cutSide: 'inside', compMode: 'cam', toolDiameter: 4, clockwise: false },
      },
    ]);
    expect(camRes.warnings).toHaveLength(0);
    const outerSegs = camRes.document.layers.find((l) => l.id === 'outer')!.segments;
    const xs = outerSegs.flatMap((s) => [s.start.x, s.end.x]);
    const ys = outerSegs.flatMap((s) => [s.start.y, s.end.y]);
    expect(Math.min(...xs)).toBeCloseTo(-2, 1);
    expect(Math.max(...xs)).toBeCloseTo(42, 1);
    expect(Math.min(...ys)).toBeCloseTo(-2, 1);
    expect(Math.max(...ys)).toBeCloseTo(22, 1);
    expect(outerSegs.every((s) => s.comp === 'none')).toBe(true);

    const holeArc = camRes.document.layers.find((l) => l.id === 'hole')!.segments[0]!;
    expect(holeArc.type).toBe('arc');
    if (holeArc.type === 'arc') {
      const r = Math.hypot(holeArc.start.x - holeArc.center.x, holeArc.start.y - holeArc.center.y);
      expect(r).toBeCloseTo(4, 3);
      expect(holeArc.clockwise).toBe(false); // inside + climb -> CCW
    }

    // 2. Controller mode: preserves original contour and emits automatic above-part lead-in + compensated plunge + G40/R0 exit
    const ctrlRes = compileCamOperations(doc, [
      {
        id: 'outer',
        name: 'Outer',
        enabled: true,
        kind: 'contour',
        target: { type: 'layer', layerId: 'outer' },
        contour: { cutSide: 'outside', compMode: 'controller', toolNumber: 2, toolDiameter: 6, clockwise: false },
      },
      {
        id: 'hole',
        name: 'Hole',
        enabled: true,
        kind: 'contour',
        target: { type: 'layer', layerId: 'hole' },
        contour: { cutSide: 'inside', compMode: 'controller', toolNumber: 2, toolDiameter: 6, clockwise: true },
      },
    ]);
    expect(ctrlRes.warnings).toHaveLength(0);
    expect(ctrlRes.document.executable).toBe(true);
    const outerCtrlSegs = ctrlRes.document.layers.find((l) => l.id === 'outer')!.segments;
    const holeCtrlSegs = ctrlRes.document.layers.find((l) => l.id === 'hole')!.segments;
    expect(outerCtrlSegs.some((s) => s.kind === 'cut' && s.comp === 'left')).toBe(true);
    expect(outerCtrlSegs.some((s) => s.kind === 'cut' && s.comp === 'none')).toBe(true); // lead-out deactivation
    expect(holeCtrlSegs.some((s) => s.kind === 'cut' && s.comp === 'right')).toBe(true);
    expect(holeCtrlSegs.some((s) => s.kind === 'cut' && s.comp === 'none')).toBe(true); // lead-out deactivation

    // Explicitly disabling lead-in keeps pure 2D compensated segments
    const ctrlNoLead = compileCamOperations(doc, [
      {
        id: 'outer',
        name: 'Outer',
        enabled: true,
        kind: 'contour',
        target: { type: 'layer', layerId: 'outer' },
        contour: {
          cutSide: 'outside',
          compMode: 'controller',
          toolNumber: 2,
          clockwise: false,
          leadIn: { mode: 'none' },
          leadOut: { mode: 'none' },
        },
      },
    ]);
    expect(ctrlNoLead.document.layers[0]!.segments.every((s) => s.comp === 'left')).toBe(true);
  });

  it('builds editable 2D pocket contours and detects semantic cycles for rect, circle, and angled slot', () => {
    const baseSpec = {
      centerX: 50,
      centerY: 40,
      toolDiameter: 6,
      surfaceZ: 0,
      depth: 6,
      retractZ: 5,
      stepDown: 2,
      stepOverPct: 50,
      feed: 400,
      plungeFeed: 120,
      clockwise: false,
    };

    const rectDoc = buildEditablePocketDocument({
      ...baseSpec,
      kind: 'rect_pocket',
      lengthX: 40,
      widthY: 24,
      cornerRadius: 4,
    });
    expect(rectDoc.executable).toBe(false);
    const rectShapeId = rectDoc.layers[0]!.shapes![0]!.id;
    expect(rectDoc.layers[0]!.shapes![0]!.shape.kind).toBe('rect');
    expect(rectDoc.layers[0]!.segments).toHaveLength(8); // 4 lines + 4 corner arcs

    const circDoc = buildEditablePocketDocument({
      ...baseSpec,
      kind: 'circ_pocket',
      diameter: 30,
    });
    const circShapeId = circDoc.layers[0]!.shapes![0]!.id;
    expect(circDoc.layers[0]!.shapes![0]!.shape.kind).toBe('circle');
    expect(circDoc.layers[0]!.segments).toHaveLength(1);

    const slotSegs = buildParametricPocketContour(
      { kind: 'slot', centerX: 60, centerY: 30, length: 35, width: 12, angleDeg: 30 },
      'features',
    ).map((s) => ({ ...s, shapeId: 'slot-1' }));
    expect(slotSegs).toHaveLength(4); // 2 parallel lines + 2 semicircles

    // All three shapes live together on one CAD layer 'features'
    const combined = createEmptyDocument(false);
    combined.layers.push({
      id: 'features',
      name: 'Features',
      visible: true,
      shapes: [
        rectDoc.layers[0]!.shapes![0]!,
        circDoc.layers[0]!.shapes![0]!,
        {
          id: 'slot-1',
          name: 'Slot 35×12',
          shape: { kind: 'slot', centerX: 60, centerY: 30, length: 35, width: 12, angleDeg: 30 },
        },
      ],
      segments: [
        ...rectDoc.layers[0]!.segments,
        ...circDoc.layers[0]!.segments,
        ...slotSegs,
      ],
    });

    const pocketCfg = { toolDiameter: 6, depth: 6, stepDown: 2, stepOverPct: 50 };
    const { document: out, warnings } = compileCamOperations(combined, [
      { id: 'r', name: 'Rect', enabled: true, kind: 'pocket', target: { type: 'shapes', shapeIds: [rectShapeId] }, pocket: pocketCfg },
      { id: 'c', name: 'Circ', enabled: true, kind: 'pocket', target: { type: 'shapes', shapeIds: [circShapeId] }, pocket: pocketCfg },
      { id: 's', name: 'Slot', enabled: true, kind: 'pocket', target: { type: 'shapes', shapeIds: ['slot-1'] }, pocket: pocketCfg },
    ]);
    expect(warnings).toHaveLength(0);

    const rLayer = out.layers.find((l) => l.id === 'r') as CompiledCamLayer;
    expect(rLayer.semanticCycle?.kind).toBe('rect_pocket');
    if (rLayer.semanticCycle?.kind === 'rect_pocket') {
      expect(rLayer.semanticCycle.lengthX).toEqual({ type: 'number', value: 40 });
      expect(rLayer.semanticCycle.widthY).toEqual({ type: 'number', value: 24 });
      expect(rLayer.semanticCycle.cornerRadius).toEqual({ type: 'number', value: 4 });
    }

    const cLayer = out.layers.find((l) => l.id === 'c') as CompiledCamLayer;
    expect(cLayer.semanticCycle?.kind).toBe('circ_pocket');
    if (cLayer.semanticCycle?.kind === 'circ_pocket') {
      expect(cLayer.semanticCycle.radius).toEqual({ type: 'number', value: 15 });
    }

    const sLayer = out.layers.find((l) => l.id === 's') as CompiledCamLayer;
    expect(sLayer.semanticCycle?.kind).toBe('slot');
    if (sLayer.semanticCycle?.kind === 'slot') {
      expect(sLayer.semanticCycle.centerX.type === 'number' && sLayer.semanticCycle.centerX.value).toBeCloseTo(60, 3);
      expect(sLayer.semanticCycle.centerY.type === 'number' && sLayer.semanticCycle.centerY.value).toBeCloseTo(30, 3);
      expect(sLayer.semanticCycle.length.type === 'number' && sLayer.semanticCycle.length.value).toBeCloseTo(35, 3);
      expect(sLayer.semanticCycle.width.type === 'number' && sLayer.semanticCycle.width.value).toBeCloseTo(12, 3);
      expect(sLayer.semanticCycle.angleDeg?.type === 'number' && sLayer.semanticCycle.angleDeg.value).toBeCloseTo(30, 3);
    }
  });

  it('builds sharp and rounded parametric polygon contours (hexagon, octagon)', () => {
    const sharpHex = buildParametricPocketContour(
      { kind: 'polygon', centerX: 50, centerY: 40, sides: 6, radius: 20, angleDeg: 0, cornerRadius: 0 },
      'poly',
    );
    expect(sharpHex).toHaveLength(6);
    expect(sharpHex.every((s) => s.type === 'line')).toBe(true);
    // Closed loop: last end meets first start
    expect(sharpHex[5]!.end.x).toBeCloseTo(sharpHex[0]!.start.x, 5);
    expect(sharpHex[5]!.end.y).toBeCloseTo(sharpHex[0]!.start.y, 5);

    const roundedOct = buildParametricPocketContour(
      { kind: 'polygon', centerX: 0, centerY: 0, sides: 8, radius: 25, angleDeg: 22.5, cornerRadius: 3 },
      'poly',
    );
    expect(roundedOct).toHaveLength(16); // 8 lines + 8 corner arcs
    expect(roundedOct.filter((s) => s.type === 'line')).toHaveLength(8);
    expect(roundedOct.filter((s) => s.type === 'arc')).toHaveLength(8);
    // Continuous closed loop
    for (let i = 0; i < roundedOct.length; i++) {
      const a = roundedOct[i]!;
      const b = roundedOct[(i + 1) % roundedOct.length]!;
      expect(a.end.x).toBeCloseTo(b.start.x, 4);
      expect(a.end.y).toBeCloseTo(b.start.y, 4);
    }
  });

  it('supports Left/Right radius compensation and Reverse on open contours in CAM & Controller modes', () => {
    const openDoc: IgmDocument = {
      version: 1,
      units: 'mm',
      executable: false,
      layers: [
        {
          id: 'edge',
          name: 'Edge',
          visible: true,
          segments: [
            {
              id: 'l1',
              type: 'line',
              kind: 'geometry',
              start: { x: 0, y: 0, z: 0 },
              end: { x: 40, y: 0, z: 0 },
              layer: 'edge',
            },
          ],
        },
      ],
      bounds: { empty: false, min: { x: 0, y: 0, z: 0 }, max: { x: 40, y: 0, z: 0 } },
    };

    // 1. Left CAM offset of +X line with Ø6 mm tool -> shifted to y = +3
    const leftCam = compileCamOperations(openDoc, [
      {
        id: 'op-left',
        name: 'Left CAM',
        enabled: true,
        kind: 'contour',
        target: { type: 'layer', layerId: 'edge' },
        contour: { cutSide: 'left', compMode: 'cam', toolDiameter: 6 },
      },
    ]);
    expect(leftCam.warnings).toHaveLength(0);
    // Must not emit any stray uncompensated lead-out connector back to y=0!
    expect(leftCam.document.layers[0]!.segments).toHaveLength(1);
    const leftSeg = leftCam.document.layers[0]!.segments[0]!;
    expect(leftSeg.start.x).toBeCloseTo(0, 4);
    expect(leftSeg.start.y).toBeCloseTo(3, 4);
    expect(leftSeg.end.x).toBeCloseTo(40, 4);
    expect(leftSeg.end.y).toBeCloseTo(3, 4);
    expect(leftSeg.comp).toBe('none');

    // 2. Left CAM offset with reverse: true -> runs (40,0)->(0,0), left of -X is y = -3
    const leftRev = compileCamOperations(openDoc, [
      {
        id: 'op-left-rev',
        name: 'Left Rev',
        enabled: true,
        kind: 'contour',
        target: { type: 'layer', layerId: 'edge' },
        contour: { cutSide: 'left', compMode: 'cam', toolDiameter: 6, reverse: true },
      },
    ]);
    expect(leftRev.warnings).toHaveLength(0);
    const revSeg = leftRev.document.layers[0]!.segments[0]!;
    expect(revSeg.start.x).toBeCloseTo(40, 4);
    expect(revSeg.start.y).toBeCloseTo(-3, 4);
    expect(revSeg.end.x).toBeCloseTo(0, 4);
    expect(revSeg.end.y).toBeCloseTo(-3, 4);

    // 3. Right Controller compensation -> emits above-part tangent lead-in, compensated plunge, cut, and R0/G40 exit
    const rightCtrl = compileCamOperations(
      openDoc,
      [
        {
          id: 'op-right-ctrl',
          name: 'Right Ctrl',
          enabled: true,
          kind: 'contour',
          target: { type: 'layer', layerId: 'edge' },
          contour: { cutSide: 'right', compMode: 'controller', toolDiameter: 6, cutZ: -3 },
        },
      ],
      { clearanceZ: 5, feedRate: 500, plungeFeedRate: 120 },
    );
    expect(rightCtrl.warnings).toHaveLength(0);
    const ctrlSegs = rightCtrl.document.layers[0]!.segments;
    // Lead-in segment in air at retractZ (+2): (-3.75, 0, +2) -> (0, 0, +2) with comp='right'
    const leadIn = ctrlSegs.find((s) => s.kind === 'cut' && s.comp === 'right' && s.start.z === 2 && s.end.z === 2);
    expect(leadIn).toBeDefined();
    expect(leadIn!.start.x).toBeLessThan(0);
    expect(leadIn!.end.x).toBeCloseTo(0, 4);
    // Vertical plunge at (0, 0) keeping comp='right' from Z+2 down to Z-3
    const plunge = ctrlSegs.find((s) => s.kind === 'cut' && s.comp === 'right' && s.start.z === 2 && s.end.z === -3);
    expect(plunge).toBeDefined();
    expect(plunge!.start.x).toBeCloseTo(0, 4);
    expect(plunge!.start.y).toBeCloseTo(0, 4);
    // Main contour cut at Z=-3 with comp='right'
    const mainCut = ctrlSegs.find((s) => s.kind === 'cut' && s.comp === 'right' && s.start.z === -3 && s.end.z === -3);
    expect(mainCut).toBeDefined();
    expect(mainCut!.end.x).toBeCloseTo(40, 4);
    // Deactivation exit move at retractZ with comp='none'
    const exitMove = ctrlSegs.find((s) => s.kind === 'cut' && s.comp === 'none' && s.start.z === 2 && s.end.z === 2);
    expect(exitMove).toBeDefined();
    expect(exitMove!.end.x).toBeGreaterThan(40);
  });

  it('supports contour 4-level Z-stack (topZ, cutZ, retractZ, clearanceZ), smart midpoint start, cut-plane arc lead-in, and length warnings', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push({
      id: 'step',
      name: 'Step Feature',
      visible: true,
      segments: makeRectSegments(0, 0, 50, 20, 'step'),
    });

    // 1. Z-stack on a recessed feature: topZ = -6, cutZ = -12, passCount = 2 => passes at -9 and -12 (no air cutting!)
    const zRes = compileCamOperations(
      doc,
      [
        {
          id: 'op-step',
          name: 'Recessed Contour',
          enabled: true,
          kind: 'contour',
          target: { type: 'layer', layerId: 'step' },
          contour: {
            cutSide: 'outside',
            compMode: 'controller',
            toolDiameter: 6,
            topZ: -6,
            cutZ: -12,
            retractZ: -4,
            clearanceZ: 10,
            passCount: 2,
          },
        },
      ],
      { clearanceZ: 10, feedRate: 400, plungeFeedRate: 100 },
    );
    expect(zRes.warnings).toHaveLength(0);
    const segs = zRes.document.layers[0]!.segments;
    const cutZs = new Set(
      segs
        .filter((s) => s.kind === 'cut' && Math.abs(s.start.z - s.end.z) < 1e-6)
        .map((s) => Number(s.start.z.toFixed(3))),
    );
    // Retract plane (-4) for above-part lead-in/out + exact pass depths (-9, -12) — never 0 or -3!
    expect(cutZs.has(-4)).toBe(true);
    expect(cutZs.has(-9)).toBe(true);
    expect(cutZs.has(-12)).toBe(true);
    expect(cutZs.has(-3)).toBe(false);

    // Smart midpoint start: longest edge is length 50 -> starts at X=25 (midpoint), not at corner X=0!
    const preview = zRes.previewsByOpId['op-step']?.[0];
    expect(preview).toBeDefined();
    expect(preview!.startPoint.x).toBeCloseTo(25, 3);

    // 2. Cut-plane tangential arc lead-in + too-short lead-in warning
    const arcRes = compileCamOperations(
      doc,
      [
        {
          id: 'op-arc',
          name: 'Arc Entry',
          enabled: true,
          kind: 'contour',
          target: { type: 'layer', layerId: 'step' },
          contour: {
            cutSide: 'outside',
            compMode: 'controller',
            toolDiameter: 8, // R = 4 mm
            cutZ: -3,
            entryPlane: 'cut-plane',
            leadIn: { mode: 'arc', lengthMm: 3, radiusMm: 6 }, // 3 <= R=4 => warning!
          },
        },
      ],
      { clearanceZ: 5, feedRate: 400, plungeFeedRate: 100 },
    );
    expect(arcRes.warnings.some((w) => w.includes('exceed tool radius'))).toBe(true);
    const arcSegs = arcRes.document.layers[0]!.segments;
    // Plunge happens at P_pre with comp='none', followed by linear activation + tangent arc with comp='left'
    const uncompPlunge = arcSegs.find((s) => s.kind === 'cut' && s.comp === 'none' && s.start.z > s.end.z);
    expect(uncompPlunge).toBeDefined();
    const leadArcs = arcSegs.filter((s) => s.type === 'arc' && s.comp === 'left');
    expect(leadArcs.length).toBe(2); // 1 lead-in arc + 1 lead-out arc
  });

  it('excludes reference layers from CAM compilation so fixtures/construction lines are never cut', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push(
      { id: 'part', name: 'Part', visible: true, elevationZ: 0, segments: makeRectSegments(0, 0, 30, 20, 'part') },
      { id: 'clamps', name: 'Clamps', visible: true, elevationZ: 15, role: 'reference', segments: makeRectSegments(5, 5, 10, 10, 'clamps') },
    );

    const res = compileCamOperations(doc, [
      { id: 'op-part', name: 'Part', enabled: true, kind: 'contour', target: { type: 'layer', layerId: 'part' } },
      { id: 'op-clamps', name: 'Clamps', enabled: true, kind: 'contour', target: { type: 'layer', layerId: 'clamps' } },
    ]);
    expect(res.document.layers.map((l) => l.id)).toEqual(['op-part']);
    expect(res.warningsByOpId['op-clamps']?.length).toBeGreaterThan(0);
  });

  it('supports interactive startHint (rotates/splits closed loops & circles) and manual approachPoint', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push(
      { id: 'box', name: 'Box', visible: true, segments: makeRectSegments(0, 0, 40, 20, 'box') },
      { id: 'ring', name: 'Ring', visible: true, segments: [makeCircleSegment(20, 10, 10, 'ring')] },
    );

    // 1. Pick startHint on the right edge (40, 14) of the rectangle + custom approachPoint in cut-plane
    const boxRes = compileCamOperations(
      doc,
      [
        {
          id: 'op-box',
          name: 'Box',
          enabled: true,
          kind: 'contour',
          target: { type: 'layer', layerId: 'box' },
          contour: {
            cutSide: 'outside',
            compMode: 'controller',
            toolDiameter: 6,
            cutZ: -2,
            entryPlane: 'cut-plane',
            leadIn: { mode: 'normal-line', lengthMm: 5 },
            startHint: { x: 42, y: 14 },
            approachPoint: { x: 50, y: 14 },
          },
        },
        {
          id: 'op-ring',
          name: 'Ring',
          enabled: true,
          kind: 'contour',
          target: { type: 'layer', layerId: 'ring' },
          contour: {
            cutSide: 'outside',
            compMode: 'controller',
            toolDiameter: 6,
            cutZ: -2,
            entryPlane: 'above-part',
            startHint: { x: 20, y: 25 }, // top of circle -> projects to (20, 20)
          },
        },
      ],
      { clearanceZ: 5, feedRate: 400, plungeFeedRate: 120 },
    );
    expect(boxRes.warnings).toHaveLength(0);
    const boxPrev = boxRes.previewsByOpId['op-box']?.[0]!;
    expect(boxPrev.startPoint.x).toBeCloseTo(40, 2);
    expect(boxPrev.startPoint.y).toBeCloseTo(14, 2);
    expect(boxPrev.prePoint.x).toBeCloseTo(50, 2);
    expect(boxPrev.prePoint.y).toBeCloseTo(14, 2);

    const ringPrev = boxRes.previewsByOpId['op-ring']?.[0]!;
    expect(ringPrev.startPoint.x).toBeCloseTo(20, 2);
    expect(ringPrev.startPoint.y).toBeCloseTo(20, 2);

    // 2. Too-close approachPoint warns when <= toolRadius in controller mode
    const warnRes = compileCamOperations(doc, [
      {
        id: 'op-close',
        name: 'Close',
        enabled: true,
        kind: 'contour',
        target: { type: 'layer', layerId: 'box' },
        contour: {
          cutSide: 'outside',
          compMode: 'controller',
          toolDiameter: 8, // R = 4 mm
          entryPlane: 'cut-plane',
          startHint: { x: 40, y: 10 },
          approachPoint: { x: 42, y: 10 }, // distance 2 <= R=4
        },
      },
    ]);
    expect(warnRes.warningsByOpId['op-close']?.some((w) => w.includes('Manual approach point'))).toBe(true);
  });

  it('compiles explicit Move / Safe Transfer operations in exact order with partial-axis inheritance', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push(
      { id: 'left', name: 'Left', visible: true, segments: makeRectSegments(0, 0, 20, 20, 'left') },
      { id: 'right', name: 'Right', visible: true, segments: makeRectSegments(100, 0, 120, 20, 'right') },
    );

    const res = compileCamOperations(
      doc,
      [
        {
          id: 'op-1',
          name: 'Left Contour',
          enabled: true,
          kind: 'contour',
          target: { type: 'layer', layerId: 'left' },
          contour: { topZ: 0, cutZ: -2, clearanceZ: 5 },
        },
        {
          id: 'op-move',
          name: 'Clear Clamp',
          enabled: true,
          kind: 'move',
          target: { type: 'segments', segmentIds: [] },
          move: {
            waypoints: [
              { z: 25, rapid: true },
              { x: 60, y: 40, rapid: true },
              { x: 100, y: 40, z: 15, rapid: false, feed: 800 },
            ],
          },
        },
        {
          id: 'op-2',
          name: 'Right Contour',
          enabled: true,
          kind: 'contour',
          target: { type: 'layer', layerId: 'right' },
          contour: { topZ: -5, cutZ: -8, clearanceZ: 5 },
        },
        {
          id: 'op-empty-move',
          name: 'Empty Move',
          enabled: true,
          kind: 'move',
          target: { type: 'segments', segmentIds: [] },
          move: { waypoints: [] },
        },
      ],
      { clearanceZ: 5, feedRate: 400, plungeFeedRate: 120 },
    );

    expect(res.document.executable).toBe(true);
    expect(res.document.layers.map((l) => l.id)).toEqual(['op-1', 'op-move', 'op-2']);
    expect(res.warningsByOpId['op-empty-move']?.some((w) => w.includes('no waypoints'))).toBe(true);

    const moveSegs = res.document.layers[1]!.segments;
    expect(moveSegs).toHaveLength(3);
    // Waypoint 1: rapid lift to Z+25 preserving previous XY
    expect(moveSegs[0]!.kind).toBe('rapid');
    expect(moveSegs[0]!.end.z).toBe(25);
    expect(moveSegs[0]!.end.x).toBeCloseTo(moveSegs[0]!.start.x, 4);
    // Waypoint 2: rapid XY to (60, 40) preserving Z=25
    expect(moveSegs[1]!.kind).toBe('rapid');
    expect(moveSegs[1]!.end).toMatchObject({ x: 60, y: 40, z: 25 });
    // Waypoint 3: linear feed F800 to (100, 40, 15) with comp='none'
    expect(moveSegs[2]!.kind).toBe('cut');
    expect(moveSegs[2]!.feedRate).toBe(800);
    expect(moveSegs[2]!.comp).toBe('none');
    expect(moveSegs[2]!.end).toMatchObject({ x: 100, y: 40, z: 15 });
  });

  it('closes wrap-around corners and suppresses stray lead-out connector for Left/Right CAM offset on closed loops', () => {
    // Reproduces sample-bracket.igm.json: CCW 125x55 rect with cutSide='right', compMode='cam', Ø2mm tool
    const doc = createEmptyDocument(false);
    doc.layers.push({
      id: 'features',
      name: 'Features',
      visible: true,
      segments: makeRectSegments(115, 190, 240, 245, 'features'),
    });

    // 1. Right (outside) CAM offset with tangent lead-in/lead-out and startHint
    const outsideRes = compileCamOperations(
      doc,
      [
        {
          id: 'op-rect-right',
          name: 'Rect Right CAM',
          enabled: true,
          kind: 'contour',
          target: { type: 'layer', layerId: 'features' },
          contour: {
            cutSide: 'right',
            compMode: 'cam',
            toolDiameter: 2,
            topZ: 0,
            cutZ: -1,
            leadIn: { mode: 'tangent-line', lengthMm: 3 },
            leadOut: { mode: 'tangent-line' },
            startHint: { x: -34.8, y: 115.43 },
          },
        },
      ],
      { clearanceZ: 10, feedRate: 600, plungeFeedRate: 120 },
    );

    expect(outsideRes.warnings).toHaveLength(0);
    const prev = outsideRes.previewsByOpId['op-rect-right']?.[0]!;
    expect(prev).toBeDefined();
    // Loop must be recognized as CLOSED (all 4 corner arcs stitched, no stray connector to (115, 190))
    expect(prev.closed).toBe(true);
    expect(prev.startPoint.x).toBeCloseTo(prev.endPoint.x, 3);
    expect(prev.startPoint.y).toBeCloseTo(prev.endPoint.y, 3);
    // Start & end tangents match smoothly on the 4th corner arc -> lead-in & lead-out are collinear
    const dotTan =
      prev.startTangent.x * prev.endTangent.x + prev.startTangent.y * prev.endTangent.y;
    expect(dotTan).toBeCloseTo(1, 3);
    // Lead-out must start at endPoint (offset path), never at uncompensated corner (115, 190)
    expect(prev.leadOutSegments).toHaveLength(1);
    expect(prev.leadOutSegments[0]!.start.x).toBeCloseTo(prev.endPoint.x, 3);
    expect(prev.leadOutSegments[0]!.start.y).toBeCloseTo(prev.endPoint.y, 3);

    // 2. Left (inside) CAM offset on closed CCW rect trims all 4 corners to [116..239] x [191..244]
    const insideRes = compileCamOperations(doc, [
      {
        id: 'op-rect-left',
        name: 'Rect Left CAM',
        enabled: true,
        kind: 'contour',
        target: { type: 'layer', layerId: 'features' },
        contour: { cutSide: 'left', compMode: 'cam', toolDiameter: 2 },
      },
    ]);
    expect(insideRes.warnings).toHaveLength(0);
    const inSegs = insideRes.document.layers[0]!.segments;
    expect(inSegs).toHaveLength(4);
    // Closed: last segment end meets first segment start at (116, 191)
    expect(inSegs[0]!.start.x).toBeCloseTo(116, 3);
    expect(inSegs[0]!.start.y).toBeCloseTo(191, 3);
    expect(inSegs[3]!.end.x).toBeCloseTo(116, 3);
    expect(inSegs[3]!.end.y).toBeCloseTo(191, 3);
  });

  it('offsets disconnected shapes on the same layer independently without cross-shape arcs or stale cornerFeatures', () => {
    const doc = createEmptyDocument(false);
    // Two separate rectangles + a circle on one layer, plus a fillet cornerFeature on the second rect
    const rectB: IgmSegment[] = [
      { type: 'line', kind: 'geometry', start: { x: -185, y: 160, z: 0 }, end: { x: -30, y: 160, z: 0 }, layer: 'features' },
      { type: 'line', kind: 'geometry', start: { x: -30, y: 160, z: 0 }, end: { x: -30, y: 235, z: 0 }, layer: 'features' },
      {
        type: 'arc',
        kind: 'geometry',
        start: { x: -30, y: 235, z: 0 },
        end: { x: -50, y: 255, z: 0 },
        center: { x: -50, y: 235 },
        clockwise: false,
        plane: 'XY',
        layer: 'features',
        cornerFeature: { kind: 'fillet', radius: 20, cornerX: -30, cornerY: 255 },
      },
      { type: 'line', kind: 'geometry', start: { x: -50, y: 255, z: 0 }, end: { x: -185, y: 255, z: 0 }, layer: 'features' },
      { type: 'line', kind: 'geometry', start: { x: -185, y: 255, z: 0 }, end: { x: -185, y: 160, z: 0 }, layer: 'features' },
    ];
    doc.layers.push({
      id: 'features',
      name: 'Features',
      visible: true,
      segments: [
        ...makeRectSegments(170, 215, 180, 225, 'features'),
        makeCircleSegment(170, 220, 20, 'features'),
        ...rectB,
      ],
    });

    const res = compileCamOperations(
      doc,
      [
        {
          id: 'op-features',
          name: 'Features Right CAM',
          enabled: true,
          kind: 'contour',
          target: { type: 'layer', layerId: 'features' },
          contour: {
            cutSide: 'right',
            compMode: 'cam',
            toolDiameter: 2,
            topZ: 11,
            cutZ: -1,
            entryPlane: 'cut-plane',
            leadIn: { mode: 'arc' },
          },
        },
      ],
      { clearanceZ: 10, feedRate: 600, plungeFeedRate: 120 },
    );

    expect(res.warnings).toHaveLength(0);
    // All 3 shapes produce 3 independent closed lead-in/lead-out previews
    expect(res.previewsByOpId['op-features']).toHaveLength(3);
    for (const p of res.previewsByOpId['op-features']!) {
      expect(p.closed).toBe(true);
    }

    // Every emitted arc must have equal start & end radius (no corrupt cross-shape jump arc!)
    // and no offset arc may carry stale un-offset cornerFeature metadata.
    const arcs = res.document.layers[0]!.segments.filter((s) => s.type === 'arc');
    expect(arcs.length).toBeGreaterThan(5);
    for (const a of arcs) {
      const rStart = Math.hypot(a.start.x - a.center.x, a.start.y - a.center.y);
      const rEnd = Math.hypot(a.end.x - a.center.x, a.end.y - a.center.y);
      expect(Math.abs(rStart - rEnd)).toBeLessThan(0.01);
      expect(a.cornerFeature).toBeUndefined();
    }
  });

  it('preserves exact ArcSegments for Outside & Inside CAM contour offset and falls back to Clipper2 on tight inner corners', () => {
    // 1. Rounded rectangle 100x60 with R6 corner arcs (same shape as sample-bracket outer-frame)
    const roundedSegs = buildParametricPocketContour(
      { kind: 'rect', centerX: 60, centerY: 40, lengthX: 100, widthY: 60, cornerRadius: 6 },
      'frame',
    );
    const doc = createEmptyDocument(false);
    doc.layers.push({ id: 'frame', name: 'Frame', visible: true, segments: roundedSegs });

    // Outside CAM offset with Ø6 mm tool (R=3) -> 4 lines + 4 exact R9 arcs (NOT ~100 Clipper2 lines!)
    const outRes = compileCamOperations(doc, [
      {
        id: 'op-out',
        name: 'Outer Exact',
        enabled: true,
        kind: 'contour',
        target: { type: 'layer', layerId: 'frame' },
        contour: { cutSide: 'outside', compMode: 'cam', toolDiameter: 6, clockwise: false },
      },
    ]);
    expect(outRes.warnings).toHaveLength(0);
    const outSegs = outRes.document.layers[0]!.segments;
    expect(outSegs).toHaveLength(8);
    const outArcs = outSegs.filter((s) => s.type === 'arc');
    expect(outArcs).toHaveLength(4);
    for (const a of outArcs) {
      const r = Math.hypot(a.start.x - a.center.x, a.start.y - a.center.y);
      expect(r).toBeCloseTo(9, 2); // 6 + 3 = 9 mm exact arc!
      expect(a.clockwise).toBe(true); // outside + climb -> CW
    }

    // Outside Conventional (clockwise: true) -> CCW exact R9 arcs in CAM, and G42/RR ('right') in Controller mode
    const outConvCtrl = compileCamOperations(doc, [
      {
        id: 'op-out-conv',
        name: 'Outer Conv Ctrl',
        enabled: true,
        kind: 'contour',
        target: { type: 'layer', layerId: 'frame' },
        contour: { cutSide: 'outside', compMode: 'controller', toolDiameter: 6, clockwise: true },
      },
    ]);
    expect(outConvCtrl.warnings).toHaveLength(0);
    expect(outConvCtrl.document.layers[0]!.segments.some((s) => s.comp === 'right')).toBe(true);

    // Inside CAM offset with Ø6 mm tool (R=3 < R6) -> 4 lines + 4 exact R3 arcs!
    const inExactRes = compileCamOperations(doc, [
      {
        id: 'op-in-exact',
        name: 'Inner Exact',
        enabled: true,
        kind: 'contour',
        target: { type: 'layer', layerId: 'frame' },
        contour: { cutSide: 'inside', compMode: 'cam', toolDiameter: 6, clockwise: false },
      },
    ]);
    expect(inExactRes.warnings).toHaveLength(0);
    const inExactSegs = inExactRes.document.layers[0]!.segments;
    expect(inExactSegs).toHaveLength(8);
    const inExactArcs = inExactSegs.filter((s) => s.type === 'arc');
    expect(inExactArcs).toHaveLength(4);
    for (const a of inExactArcs) {
      const r = Math.hypot(a.start.x - a.center.x, a.start.y - a.center.y);
      expect(r).toBeCloseTo(3, 2); // 6 - 3 = 3 mm exact arc!
      expect(a.clockwise).toBe(false); // inside + climb -> CCW
    }

    // Inside CAM offset with Ø16 mm tool (R=8 > R6 corner radius) -> safely falls back to Clipper2 without gouging
    const inFallbackRes = compileCamOperations(doc, [
      {
        id: 'op-in-fb',
        name: 'Inner Fallback',
        enabled: true,
        kind: 'contour',
        target: { type: 'layer', layerId: 'frame' },
        contour: { cutSide: 'inside', compMode: 'cam', toolDiameter: 16, clockwise: false },
      },
    ]);
    expect(inFallbackRes.warnings).toHaveLength(0);
    const fbSegs = inFallbackRes.document.layers[0]!.segments;
    expect(fbSegs.length).toBeGreaterThanOrEqual(4);
    const fbXs = fbSegs.flatMap((s) => [s.start.x, s.end.x]);
    const fbYs = fbSegs.flatMap((s) => [s.start.y, s.end.y]);
    // Outer frame is [10..110] x [10..70]; inset by R=8 => [18..102] x [18..62]
    expect(Math.min(...fbXs)).toBeCloseTo(18, 1);
    expect(Math.max(...fbXs)).toBeCloseTo(102, 1);
    expect(Math.min(...fbYs)).toBeCloseTo(18, 1);
    expect(Math.max(...fbYs)).toBeCloseTo(62, 1);
  });

  it('auto-assigns distinct tool numbers for Default-tool ops with different diameters, deduplicates identical diameters, and warns on explicit T<n> conflicts', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push(
      { id: 'a', name: 'A', visible: true, segments: makeRectSegments(0, 0, 20, 20, 'a') },
      { id: 'b', name: 'B', visible: true, segments: makeRectSegments(40, 0, 60, 20, 'b') },
      { id: 'c', name: 'C', visible: true, segments: makeRectSegments(80, 0, 100, 20, 'c') },
    );

    // 1. Default tool with Ø2, Ø10, Ø2 -> auto-assigned T1 (Ø2), T2 (Ø10), and T1 reused for C (Ø2)
    const multiRes = compileCamOperations(doc, [
      { id: 'op-a', name: 'A', enabled: true, kind: 'contour', target: { type: 'layer', layerId: 'a' }, contour: { cutSide: 'outside', compMode: 'controller', toolDiameter: 2 } },
      { id: 'op-b', name: 'B', enabled: true, kind: 'contour', target: { type: 'layer', layerId: 'b' }, contour: { cutSide: 'outside', compMode: 'controller', toolDiameter: 10 } },
      { id: 'op-c', name: 'C', enabled: true, kind: 'contour', target: { type: 'layer', layerId: 'c' }, contour: { cutSide: 'outside', compMode: 'controller', toolDiameter: 2 } },
    ]);
    expect(multiRes.warnings).toHaveLength(0);
    expect(multiRes.document.tools?.map((t) => ({ number: t.number, diameter: t.diameter }))).toEqual([
      { number: 1, diameter: 2 },
      { number: 2, diameter: 10 },
    ]);
    expect(multiRes.document.layers[0]!.segments.every((s) => s.toolNumber === 1)).toBe(true);
    expect(multiRes.document.layers[1]!.segments.every((s) => s.toolNumber === 2)).toBe(true);
    expect(multiRes.document.layers[2]!.segments.every((s) => s.toolNumber === 1)).toBe(true);

    // 2. Explicit same T1 with conflicting diameters -> warns on second op
    const conflictRes = compileCamOperations(doc, [
      { id: 'op-a', name: 'A', enabled: true, kind: 'contour', target: { type: 'layer', layerId: 'a' }, contour: { cutSide: 'outside', compMode: 'controller', toolNumber: 1, toolDiameter: 2 } },
      { id: 'op-b', name: 'B', enabled: true, kind: 'contour', target: { type: 'layer', layerId: 'b' }, contour: { cutSide: 'outside', compMode: 'controller', toolNumber: 1, toolDiameter: 10 } },
    ]);
    expect(conflictRes.warningsByOpId['op-b']?.some((w) => w.includes('conflicting diameters'))).toBe(true);
  });

  it('preserves Safe Transfer Z height when approaching a following Pocket or 3D Contour (no diagonal dive)', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push(
      { id: 'left', name: 'Left', visible: true, segments: makeRectSegments(0, 0, 20, 20, 'left') },
      { id: 'right', name: 'Right', visible: true, segments: makeRectSegments(80, 50, 110, 80, 'right') },
    );

    // 1) Contour -> Safe Transfer Z+40 -> Pocket
    const resPocket = compileCamOperations(
      doc,
      [
        {
          id: 'op-1',
          name: 'Left Contour',
          enabled: true,
          kind: 'contour',
          target: { type: 'layer', layerId: 'left' },
          contour: { topZ: 0, cutZ: -2, clearanceZ: 5 },
        },
        {
          id: 'op-transfer',
          name: 'Safe Transfer',
          enabled: true,
          kind: 'move',
          target: { type: 'segments', segmentIds: [] },
          move: { waypoints: [{ z: 40, rapid: true }] },
        },
        {
          id: 'op-2',
          name: 'Right Pocket',
          enabled: true,
          kind: 'pocket',
          target: { type: 'layer', layerId: 'right' },
          pocket: {
            toolDiameter: 6,
            depth: 4,
            stepDown: 2,
            retractZ: 5,
            entry: 'plunge',
          },
        },
      ],
      { clearanceZ: 5, feedRate: 400, plungeFeedRate: 120 },
    );

    const pocketSegs = resPocket.document.layers[2]!.segments;
    // First segment of pocket must travel horizontally at Z=40 (Safe Transfer height) to pocket start XY
    expect(pocketSegs[0]!.kind).toBe('rapid');
    expect(pocketSegs[0]!.start.z).toBe(40);
    expect(pocketSegs[0]!.end.z).toBe(40);
    expect(pocketSegs[0]!.end.x).toBeGreaterThan(80);
    expect(pocketSegs[0]!.end.y).toBeGreaterThan(50);
    // Second segment must drop vertically in Z to retractZ=5 at that same XY
    expect(pocketSegs[1]!.kind).toBe('rapid');
    expect(pocketSegs[1]!.start.x).toBeCloseTo(pocketSegs[1]!.end.x, 4);
    expect(pocketSegs[1]!.start.y).toBeCloseTo(pocketSegs[1]!.end.y, 4);
    expect(pocketSegs[1]!.start.z).toBe(40);
    expect(pocketSegs[1]!.end.z).toBe(5);

    // 2) Contour -> Safe Transfer Z+40 -> 3D Contour
    const resContour = compileCamOperations(
      doc,
      [
        {
          id: 'op-1',
          name: 'Left Contour',
          enabled: true,
          kind: 'contour',
          target: { type: 'layer', layerId: 'left' },
          contour: { topZ: 0, cutZ: -2, clearanceZ: 5 },
        },
        {
          id: 'op-transfer',
          name: 'Safe Transfer',
          enabled: true,
          kind: 'move',
          target: { type: 'segments', segmentIds: [] },
          move: { waypoints: [{ z: 40, rapid: true }] },
        },
        {
          id: 'op-2',
          name: 'Right Contour',
          enabled: true,
          kind: 'contour',
          target: { type: 'layer', layerId: 'right' },
          contour: { topZ: 0, cutZ: -2, clearanceZ: 5 },
        },
      ],
      { clearanceZ: 5, feedRate: 400, plungeFeedRate: 120 },
    );

    const rightSegs = resContour.document.layers[2]!.segments;
    expect(rightSegs[0]!.kind).toBe('rapid');
    expect(rightSegs[0]!.start.z).toBe(40);
    expect(rightSegs[0]!.end.z).toBe(40);
    expect(rightSegs[0]!.end.x).toBeGreaterThanOrEqual(80);
    expect(rightSegs[0]!.end.y).toBeCloseTo(50, 4);
    expect(rightSegs[1]!.kind).toBe('rapid');
    expect(rightSegs[1]!.start.x).toBeCloseTo(rightSegs[1]!.end.x, 4);
    expect(rightSegs[1]!.start.y).toBeCloseTo(rightSegs[1]!.end.y, 4);
    expect(rightSegs[1]!.start.z).toBe(40);
    expect(rightSegs[1]!.end.z).toBe(5);
  });

  it('compiles Drill operations with circle center extraction, diameter filtering, peck retracts, and Safe Transfer preservation', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push({
      id: 'holes',
      name: 'Holes',
      visible: true,
      segments: [
        // Ø6 hole at (20, 20)
        { type: 'arc', kind: 'geometry', start: { x: 23, y: 20, z: 0 }, end: { x: 23, y: 20, z: 0 }, center: { x: 20, y: 20 }, clockwise: false, plane: 'XY', layer: 'holes' },
        // Ø12 hole at (80, 20)
        { type: 'arc', kind: 'geometry', start: { x: 86, y: 20, z: 0 }, end: { x: 86, y: 20, z: 0 }, center: { x: 80, y: 20 }, clockwise: false, plane: 'XY', layer: 'holes' },
      ],
    });

    const res = compileCamOperations(
      doc,
      [
        {
          id: 'op-transfer',
          name: 'Safe Transfer',
          enabled: true,
          kind: 'move',
          target: { type: 'segments', segmentIds: [] },
          move: { waypoints: [{ z: 35, rapid: true }] },
        },
        {
          id: 'op-drill',
          name: 'Drill Ø6',
          enabled: true,
          kind: 'drill',
          target: { type: 'layer', layerId: 'holes' },
          drill: {
            toolDiameter: 6,
            depth: 6,
            retractZ: 5,
            cycle: 'peck',
            peckDepth: 2,
            plungeFeed: 100,
            minHoleDiameter: 5,
            maxHoleDiameter: 7,
          },
        },
      ],
      { clearanceZ: 5, feedRate: 400, plungeFeedRate: 100 },
    );

    expect(res.warnings).toHaveLength(0);
    const drillSegs = res.document.layers[1]!.segments;
    // First move travels horizontally at Safe Transfer Z=35 to hole (20, 20)
    expect(drillSegs[0]!.kind).toBe('rapid');
    expect(drillSegs[0]!.start.z).toBe(35);
    expect(drillSegs[0]!.end).toMatchObject({ x: 20, y: 20, z: 35 });
    // Second move drops vertically to retractZ=5
    expect(drillSegs[1]!.end).toMatchObject({ x: 20, y: 20, z: 5 });
    // 3 pecks (Z=-2, -4, -6) for only the Ø6 hole (Ø12 filtered out)
    const cutSegs = drillSegs.filter((s) => s.kind === 'cut');
    expect(cutSegs.map((s) => s.end.z)).toEqual([-2, -4, -6]);
    expect(cutSegs.every((s) => s.end.x === 20 && s.end.y === 20)).toBe(true);
  });

  it('generates holding tabs (bridges) on deep Contour passes while leaving shallow passes untouched', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push({
      id: 'frame',
      name: 'Frame',
      visible: true,
      segments: makeRectSegments(0, 0, 60, 40, 'frame'),
    });

    const res = compileCamOperations(
      doc,
      [
        {
          id: 'op-tabbed',
          name: 'Tabbed Contour',
          enabled: true,
          kind: 'contour',
          target: { type: 'layer', layerId: 'frame' },
          contour: {
            cutSide: 'on',
            topZ: 0,
            cutZ: -4,
            passCount: 2, // Pass 1 at Z=-2 (above tabTopZ=-2.5), Pass 2 at Z=-4 (below tabTopZ=-2.5)
            tabs: { count: 2, widthMm: 6, heightMm: 1.5 },
          },
        },
      ],
      { clearanceZ: 5, feedRate: 400, plungeFeedRate: 120 },
    );

    const segs = res.document.layers[0]!.segments;
    // Horizontal cuts at tabTopZ = -4 + 1.5 = -2.5 (exactly 2 tabs on the Z=-4 pass)
    const tabTopCuts = segs.filter(
      (s) =>
        s.kind === 'cut' &&
        Math.abs(s.start.z - -2.5) < 1e-4 &&
        Math.abs(s.end.z - -2.5) < 1e-4 &&
        Math.hypot(s.end.x - s.start.x, s.end.y - s.start.y) > 1,
    );
    expect(tabTopCuts).toHaveLength(2);
    for (const t of tabTopCuts) {
      expect(Math.hypot(t.end.x - t.start.x, t.end.y - t.start.y)).toBeCloseTo(6, 2);
    }
  });

  it('supports helical ramp entry on Pocket and rough + finish pass (finishAllowance) on Contour', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push({
      id: 'box',
      name: 'Box',
      visible: true,
      segments: makeRectSegments(0, 0, 40, 30, 'box'),
    });

    // 1. Helical ramp pocket entry produces continuous 3D descending cuts followed by flat cleanup
    const helixRes = generateContourPocket(
      doc.layers[0]!.segments,
      { toolDiameter: 6, depth: 3, stepDown: 3, retractZ: 5, entry: 'helix' },
      'op-helix',
    );
    const rampingSegs = helixRes.segments.filter(
      (s) => s.kind === 'cut' && s.end.z < s.start.z - 1e-4 && Math.hypot(s.end.x - s.start.x, s.end.y - s.start.y) > 1e-4,
    );
    expect(rampingSegs.length).toBeGreaterThanOrEqual(4);

    // 2. Contour finishAllowance=0.5 with Ø6 outside offset -> roughs at +3.5 (maxX=43.5), then finishes at +3.0 (maxX=43.0)
    const finRes = compileCamOperations(
      doc,
      [
        {
          id: 'op-fin',
          name: 'Finish Contour',
          enabled: true,
          kind: 'contour',
          target: { type: 'layer', layerId: 'box' },
          contour: {
            cutSide: 'outside',
            compMode: 'cam',
            toolDiameter: 6,
            topZ: 0,
            cutZ: -4,
            passCount: 2,
            finishAllowance: 0.5,
          },
        },
      ],
      { clearanceZ: 5, feedRate: 400, plungeFeedRate: 120 },
    );
    const cutXs = finRes.document.layers[0]!.segments
      .filter((s) => s.kind === 'cut' && Math.abs(s.end.z - -4) < 1e-3)
      .map((s) => s.end.x);
    expect(Math.max(...cutXs)).toBeCloseTo(43.5, 2);
    expect(cutXs.some((x) => Math.abs(x - 43.0) < 0.05)).toBe(true);
  });

  it('preserves PointSegments through optimizeIgm(removeSingularities) and drills both points and circles', () => {
    const doc = createEmptyDocument(false);
    doc.layers.push({
      id: 'holes',
      name: 'Holes',
      visible: true,
      segments: [
        {
          id: 'pt-1',
          type: 'point',
          kind: 'geometry',
          start: { x: 10, y: 15, z: 0 },
          end: { x: 10, y: 15, z: 0 },
          layer: 'holes',
        },
        {
          id: 'circ-1',
          type: 'arc',
          kind: 'geometry',
          start: { x: 35, y: 15, z: 0 },
          end: { x: 35, y: 15, z: 0 },
          center: { x: 30, y: 15, z: 0 },
          clockwise: false,
          plane: 'XY',
          layer: 'holes',
        },
      ],
    });

    const opt = optimizeIgm(doc, { removeSingularities: true });
    expect(opt.layers[0]!.segments).toHaveLength(2);

    const centers = extractDrillCenters(opt.layers[0]!.segments, { maxHoleDiameter: 12 });
    expect(centers).toHaveLength(2);
    expect(centers[0]).toMatchObject({ x: 10, y: 15, diameter: 0 });
    expect(centers[1]).toMatchObject({ x: 30, y: 15, diameter: 10 });

    const compiled = compileCamOperations(
      opt,
      [
        {
          id: 'op-drill',
          name: 'Drill Points & Circles',
          enabled: true,
          kind: 'drill',
          target: { type: 'layer', layerId: 'holes' },
          drill: {
            toolDiameter: 5,
            depth: 10,
            cycle: 'peck',
            peckDepth: 5,
            retractZ: 2,
            plungeFeed: 120,
          },
        },
      ],
      { clearanceZ: 5, feedRate: 400, plungeFeedRate: 120 },
    );
    expect(compiled.warnings).toHaveLength(0);
    const drillCuts = compiled.document.layers[0]!.segments.filter((s) => s.kind === 'cut');
    expect(drillCuts.some((s) => Math.abs(s.end.x - 10) < 1e-3 && Math.abs(s.end.y - 15) < 1e-3)).toBe(
      true,
    );
    expect(drillCuts.some((s) => Math.abs(s.end.x - 30) < 1e-3 && Math.abs(s.end.y - 15) < 1e-3)).toBe(
      true,
    );
  });

  it('recursively resolves nested IgmGroupObjects when targeted by CAM operations', () => {
    const doc: IgmDocument = {
      version: 1,
      units: 'mm',
      executable: false,
      layers: [
        {
          id: 'nested',
          name: 'Nested',
          visible: true,
          groups: [
            { id: 'grp-outer', name: 'Outer' },
            { id: 'grp-inner', name: 'Inner', parentGroupId: 'grp-outer' },
          ],
          shapes: [
            {
              id: 'circ-1',
              name: 'Hole 1',
              groupId: 'grp-inner',
              shape: { kind: 'circle', centerX: 10, centerY: 10, diameter: 8 },
            },
          ],
          segments: [
            {
              id: 'c1',
              type: 'arc',
              kind: 'geometry',
              start: { x: 14, y: 10, z: 0 },
              end: { x: 14, y: 10, z: 0 },
              center: { x: 10, y: 10, z: 0 },
              clockwise: false,
              plane: 'XY',
              layer: 'nested',
              shapeId: 'circ-1',
            },
            {
              id: 'p1',
              type: 'point',
              kind: 'geometry',
              start: { x: 30, y: 10, z: 0 },
              end: { x: 30, y: 10, z: 0 },
              layer: 'nested',
              groupId: 'grp-outer',
            },
          ],
        },
      ],
      bounds: { empty: false, min: { x: 6, y: 6, z: 0 }, max: { x: 30, y: 14, z: 0 } },
    };

    const compiled = compileCamOperations(
      doc,
      [
        {
          id: 'op-nested-drill',
          name: 'Drill Outer Group',
          enabled: true,
          kind: 'drill',
          target: { type: 'shapes', shapeIds: ['grp-outer'] },
          drill: {
            toolDiameter: 5,
            depth: 8,
            cycle: 'simple',
            retractZ: 2,
            plungeFeed: 120,
          },
        },
      ],
      { clearanceZ: 5, feedRate: 400, plungeFeedRate: 120 },
    );
    expect(compiled.warnings).toHaveLength(0);
    const cuts = compiled.document.layers[0]!.segments.filter((s) => s.kind === 'cut');
    expect(cuts.some((s) => Math.abs(s.end.x - 10) < 1e-3 && Math.abs(s.end.y - 10) < 1e-3)).toBe(true);
    expect(cuts.some((s) => Math.abs(s.end.x - 30) < 1e-3 && Math.abs(s.end.y - 10) < 1e-3)).toBe(true);
  });
});

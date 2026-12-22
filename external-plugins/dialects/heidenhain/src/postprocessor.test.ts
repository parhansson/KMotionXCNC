import { describe, expect, it } from 'vitest';
import {
  type ArcSegment,
  type IgmDocument,
  computeBounds,
  createEmptyDocument,
} from '@kmxcnc/igm';
import {
  PostProcessorRegistry,
  applyRadiusCompensation,
  compileCamOperations,
  extractCamFromIgm,
  generatePocketIgm,
  igmToGcode,
  runPostProcessor,
} from '@kmxcnc/cam-engine';
import { createExternalPluginSdk } from '@kmxcnc/plugin-sdk';
import { parseGcodeToIgm } from '@kmxcnc/dialect-rs274';
import {
  HEIDENHAIN_POSTPROCESSOR_FIELDS,
  HeidenhainPostProcessor as RawHeidenhainPostProcessor,
  evaluateHeidenhainToIgm as rawEvaluateHeidenhainToIgm,
  parseHeidenhainToAst,
} from './index';

const testSdk = createExternalPluginSdk();
class HeidenhainPostProcessor extends RawHeidenhainPostProcessor {
  constructor() {
    super(testSdk);
  }
}
const evaluateHeidenhainToIgm = (
  ast: Parameters<typeof rawEvaluateHeidenhainToIgm>[0],
  opts?: Parameters<typeof rawEvaluateHeidenhainToIgm>[1],
) => rawEvaluateHeidenhainToIgm(ast, opts, testSdk);

function makeCadGeometryDoc(): IgmDocument {
  const doc = createEmptyDocument(false, { sourceFile: 'bracket.svg' });
  doc.layers.push({
    id: 'layer-1',
    name: 'Contour',
    visible: true,
    segments: [
      {
        type: 'line',
        kind: 'cut',
        start: { x: 0, y: 0, z: 0 },
        end: { x: 40, y: 0, z: 0 },
        layer: 'layer-1',
      },
      // 90 deg CCW arc from (40, 0) to (50, 10), center (40, 10)
      {
        type: 'arc',
        kind: 'cut',
        start: { x: 40, y: 0, z: 0 },
        end: { x: 50, y: 10, z: 0 },
        center: { x: 40, y: 10 },
        clockwise: false,
        plane: 'XY',
        layer: 'layer-1',
      },
      // 90 deg CW arc from (50, 10) to (60, 20), center (60, 10)
      {
        type: 'arc',
        kind: 'cut',
        start: { x: 50, y: 10, z: 0 },
        end: { x: 60, y: 20, z: 0 },
        center: { x: 60, y: 10 },
        clockwise: true,
        plane: 'XY',
        layer: 'layer-1',
      },
      {
        type: 'line',
        kind: 'cut',
        start: { x: 60, y: 20, z: 0 },
        end: { x: 60, y: 40, z: 0 },
        layer: 'layer-1',
      },
    ],
  });
  doc.bounds = computeBounds(doc);
  return doc;
}

describe('HeidenhainPostProcessor', () => {
  it('exposes expected metadata and parameter schema fields', () => {
    const pp = new HeidenhainPostProcessor();
    expect(pp.id).toBe('heidenhain');
    expect(pp.name).toBe('Heidenhain Klartext (.h)');
    expect(pp.dialect).toBe('heidenhain');
    expect(pp.fileExtension).toBe('.h');
    expect(pp.paramsSchema).toBe(HEIDENHAIN_POSTPROCESSOR_FIELDS);

    const fieldNames = HEIDENHAIN_POSTPROCESSOR_FIELDS.map((f) => f.name);
    expect(fieldNames).toEqual([
      'controllerFlavour',
      'toolNumber',
      'unit',
      'nativeCorners',
      'nativeMirroring',
      'arcFormat',
    ]);
  });

  it('posts CAD/SVG geometry IGM with multipass, clearanceZ, cutZ, lines & arcs and round-trips through parser+evaluator', () => {
    const doc = makeCadGeometryDoc();
    const pp = new HeidenhainPostProcessor();
    const result = pp.generateResult(doc, {
      feedRate: 500,
      clearanceZ: 5,
      cutZ: -4,
      passCount: 2,
      spindleSpeed: 8000,
      custom: { toolNumber: 2 },
    });

    expect(result.warnings).toHaveLength(0);
    const lines = result.code.trimEnd().split('\n');

    // 0-based sequential Heidenhain block numbers
    lines.forEach((line, idx) => {
      expect(line.startsWith(`${idx} `)).toBe(true);
    });
    expect(lines[0]).toBe('0 BEGIN PGM bracket MM');
    expect(lines[lines.length - 1]).toMatch(/^\d+ END PGM bracket MM$/);
    expect(result.code).toContain('TOOL CALL 2 Z S8000');
    expect(result.code).toContain('L Z+5 R0 FMAX');
    expect(result.code).toContain('L Z-2 R0 F500');
    expect(result.code).toContain('L Z-4 R0');
    expect(result.code).toContain('CC X+40 Y+10');
    expect(result.code).toContain('C X+50 Y+10 DR+ R0');
    expect(result.code).toContain('CC X+60 Y+10');
    expect(result.code).toContain('C X+60 Y+20 DR- R0');

    // Round-trip back through parseHeidenhainToAst + evaluateHeidenhainToIgm
    const ast = parseHeidenhainToAst(result.code);
    expect(ast.warnings).toHaveLength(0);
    expect(ast.name).toBe('bracket');
    expect(ast.units).toBe('mm');

    const evalRes = evaluateHeidenhainToIgm(ast);
    expect(evalRes.warnings).toHaveLength(0);
    expect(evalRes.truncated).toBe(false);
    expect(evalRes.document.bounds.min.x).toBeCloseTo(0, 3);
    expect(evalRes.document.bounds.max.x).toBeCloseTo(60, 3);
    expect(evalRes.document.bounds.min.y).toBeCloseTo(0, 3);
    expect(evalRes.document.bounds.max.y).toBeCloseTo(40, 3);
    expect(evalRes.document.bounds.min.z).toBeCloseTo(-4, 3);
    expect(evalRes.document.bounds.max.z).toBeCloseTo(5, 3);

    const rtArcs = evalRes.document.layers[0]!.segments.filter(
      (s): s is ArcSegment => s.type === 'arc',
    );
    // 2 arcs per pass * 2 passes = 4 arcs
    expect(rtArcs).toHaveLength(4);
    expect(rtArcs[0]!.clockwise).toBe(false);
    expect(rtArcs[0]!.center.x).toBeCloseTo(40, 3);
    expect(rtArcs[0]!.center.y).toBeCloseTo(10, 3);
    expect(rtArcs[1]!.clockwise).toBe(true);
    expect(rtArcs[1]!.center.x).toBeCloseTo(60, 3);
    expect(rtArcs[1]!.center.y).toBeCloseTo(10, 3);
  });

  it('posts executable G-code IGM with stock, tools, rapids, arcs, and lineMap, and round-trips accurately', () => {
    const gcode = [
      '(STOCK/BLOCK, 100, 80, 20, 0, 0, 20)', // line 1
      'G21 G90 G17', // line 2
      'T1 M6', // line 3
      'G0 X10 Y10 Z5', // line 4
      'G1 Z-2 F200', // line 5
      'G2 X20 Y10 I5 J0 F400', // line 6 (CW arc, center (15, 10))
      'G3 X30 Y10 I5 J0 F400', // line 7 (CCW arc, center (25, 10))
      'T3 M6', // line 8
      'G1 X50 Y20 Z-3 F600', // line 9
      'G0 Z10', // line 10
      'M30', // line 11
    ].join('\n');

    const execDoc = parseGcodeToIgm(gcode);
    const pp = new HeidenhainPostProcessor();
    const res = pp.generateResult(execDoc, {
      custom: { programName: 'EXEC_PART' },
    });

    expect(res.warnings).toHaveLength(0);
    expect(res.code).toContain('0 BEGIN PGM EXEC_PART MM');
    expect(res.code).toContain('BLK FORM 0.1 Z X+0 Y+0 Z-20');
    expect(res.code).toContain('BLK FORM 0.2 X+100 Y+80 Z+0');
    expect(res.code).toContain('TOOL CALL 1 Z');
    expect(res.code).toContain('TOOL CALL 3 Z');
    expect(res.code).toContain('L X+10 Y+10 R0 FMAX');
    expect(res.code).toContain('CC X+15 Y+10');
    expect(res.code).toContain('C X+20 Y+10 DR- R0 F400');
    expect(res.code).toContain('CC X+25 Y+10');
    expect(res.code).toContain('C X+30 Y+10 DR+ R0');
    expect(res.code).toContain('END PGM EXEC_PART MM');

    // Verify lineMap maps output lines back to G-code source lines
    const outLines = res.code.trimEnd().split('\n');
    const findOutLine = (needle: string): number => {
      const idx = outLines.findIndex((l) => l.includes(needle));
      expect(idx).toBeGreaterThanOrEqual(0);
      return idx + 1;
    };
    expect(res.lineMap[findOutLine('L X+10 Y+10 R0 FMAX')]).toBe(4);
    expect(res.lineMap[findOutLine('C X+20 Y+10 DR-')]).toBe(6);
    expect(res.lineMap[findOutLine('C X+30 Y+10 DR+')]).toBe(7);
    expect(res.lineMap[findOutLine('L X+50 Y+20 Z-3 R0 F600')]).toBe(9);

    // Round-trip back through parseHeidenhainToAst + evaluateHeidenhainToIgm
    const ast = parseHeidenhainToAst(res.code);
    expect(ast.warnings).toHaveLength(0);
    const rt = evaluateHeidenhainToIgm(ast);
    expect(rt.warnings).toHaveLength(0);
    expect(rt.document.stock).toEqual({
      type: 'box',
      min: { x: 0, y: 0, z: -20 },
      max: { x: 100, y: 80, z: 0 },
    });
    expect(rt.document.pendingTools?.map((t) => t.number)).toEqual([1, 3]);
    expect(rt.document.bounds.min.x).toBeCloseTo(execDoc.bounds.min.x, 3);
    expect(rt.document.bounds.max.x).toBeCloseTo(execDoc.bounds.max.x, 3);
    expect(rt.document.bounds.min.y).toBeCloseTo(execDoc.bounds.min.y, 3);
    expect(rt.document.bounds.max.y).toBeCloseTo(execDoc.bounds.max.y, 3);
    expect(rt.document.bounds.min.z).toBeCloseTo(execDoc.bounds.min.z, 3);
    expect(rt.document.bounds.max.z).toBeCloseTo(execDoc.bounds.max.z, 3);

    const rtArcs = rt.document.layers[0]!.segments.filter(
      (s): s is ArcSegment => s.type === 'arc',
    );
    expect(rtArcs).toHaveLength(2);
    expect(rtArcs[0]!.clockwise).toBe(true);
    expect(rtArcs[1]!.clockwise).toBe(false);
  });

  it('supports INCH unit output and round-trips back to canonical mm', () => {
    const doc = createEmptyDocument(true, { programName: 'INCH_PART' });
    doc.stock = {
      type: 'box',
      min: { x: 0, y: 0, z: -25.4 },
      max: { x: 101.6, y: 50.8, z: 0 },
    };
    doc.layers.push({
      id: 'main',
      name: 'Main',
      visible: true,
      segments: [
        {
          type: 'line',
          kind: 'rapid',
          start: { x: 0, y: 0, z: 0 },
          end: { x: 25.4, y: 50.8, z: 0 },
          layer: 'main',
        },
        {
          type: 'line',
          kind: 'cut',
          start: { x: 25.4, y: 50.8, z: 0 },
          end: { x: 50.8, y: 50.8, z: 0 },
          feedRate: 254,
          layer: 'main',
        },
      ],
    });
    doc.bounds = computeBounds(doc);

    const pp = new HeidenhainPostProcessor();
    const code = pp.generate(doc, { unit: 'in' });
    expect(code).toContain('0 BEGIN PGM INCH_PART INCH');
    expect(code).toContain('BLK FORM 0.1 Z X+0 Y+0 Z-1');
    expect(code).toContain('BLK FORM 0.2 X+4 Y+2 Z+0');
    expect(code).toContain('L X+1 Y+2 Z+0 R0 FMAX');
    expect(code).toContain('L X+2 R0 F10');
    expect(code).toContain('END PGM INCH_PART INCH');

    const rt = evaluateHeidenhainToIgm(parseHeidenhainToAst(code));
    expect(rt.warnings).toHaveLength(0);
    expect(rt.stockBounds?.max.x).toBeCloseTo(101.6, 3);
    expect(rt.document.bounds.max.x).toBeCloseTo(50.8, 3);
    const cut = rt.document.layers[0]!.segments.find((s) => s.kind === 'cut');
    expect(cut?.feedRate).toBeCloseTo(254, 3);
  });

  it('includes rotary A/B/C axes and warns when linearizing non-G17 arcs', () => {
    const doc = createEmptyDocument(true, { programName: 'ROT_TEST' });
    doc.layers.push({
      id: 'main',
      name: 'Main',
      visible: true,
      segments: [
        {
          type: 'line',
          kind: 'cut',
          start: { x: 0, y: 0, z: 0, a: 0 },
          end: { x: 10, y: 0, z: 0, a: 45, c: -90 },
          feedRate: 300,
          layer: 'main',
        },
        {
          type: 'arc',
          kind: 'cut',
          start: { x: 10, y: 0, z: 0 },
          end: { x: 20, y: 0, z: 0 },
          center: { x: 15, y: 0, z: 0 },
          clockwise: true,
          plane: 'ZX',
          feedRate: 300,
          layer: 'main',
        },
      ],
    });
    doc.bounds = computeBounds(doc);

    const pp = new HeidenhainPostProcessor();
    const res = pp.generateResult(doc);
    expect(res.code).toContain('L X+10 A+45 C-90 R0 F300');
    expect(res.warnings.some((w) => w.includes('ZX'))).toBe(true);
    const ast = parseHeidenhainToAst(res.code);
    expect(ast.warnings).toHaveLength(0);
  });

  it('works when registered in a PostProcessorRegistry via runPostProcessor & igmToGcode', () => {
    const registry = new PostProcessorRegistry([new HeidenhainPostProcessor()]);
    const pp = registry.get('heidenhain');
    expect(pp).toBeInstanceOf(HeidenhainPostProcessor);
    expect(pp?.dialect).toBe('heidenhain');
    expect(pp?.fileExtension).toBe('.h');

    const doc = makeCadGeometryDoc();
    const res = runPostProcessor(doc, { feedRate: 400, cutZ: -1 }, 'heidenhain', registry);
    expect(res.code).toContain('0 BEGIN PGM bracket MM');
    expect(res.code).toContain('END PGM bracket MM');
    expect(res.warnings).toHaveLength(0);

    const code = igmToGcode(doc, { feedRate: 400, cutZ: -1 }, 'heidenhain', registry);
    expect(code).toBe(res.code);
  });

  it('emits native pocket cycles per controller flavour (TNC 640 vs TNC 155 vs TNC 145)', () => {
    const rectDoc = generatePocketIgm({
      kind: 'rect_pocket',
      centerX: 40,
      centerY: 30,
      lengthX: 30,
      widthY: 20,
      cornerRadius: 4,
      toolDiameter: 6,
      surfaceZ: 0,
      depth: 6,
      retractZ: 5,
      stepDown: 2,
      stepOverPct: 50,
      feed: 400,
      plungeFeed: 120,
      clockwise: false,
    });
    const circDoc = generatePocketIgm({
      kind: 'circ_pocket',
      centerX: 80,
      centerY: 30,
      diameter: 24,
      toolDiameter: 6,
      surfaceZ: 0,
      depth: 4,
      retractZ: 5,
      stepDown: 2,
      stepOverPct: 50,
      feed: 400,
      plungeFeed: 120,
      clockwise: false,
    });
    const combined = {
      ...rectDoc,
      layers: [...rectDoc.layers, ...circDoc.layers],
    };

    const pp = new HeidenhainPostProcessor();

    // 1. TNC 640 / iTNC 530 -> CYCL DEF 251 & CYCL DEF 252
    const tnc640 = pp.generateResult(combined, {
      custom: { controllerFlavour: 'tnc640' },
    });
    expect(tnc640.code).toContain('CYCL DEF 251 RECTANGULAR POCKET');
    expect(tnc640.code).toContain('CYCL DEF 252 CIRCULAR POCKET');
    expect(parseHeidenhainToAst(tnc640.code).warnings).toHaveLength(0);

    // 2. TNC 155 -> legacy CYCL DEF 4 & CYCL DEF 5
    const tnc155 = pp.generateResult(combined, {
      custom: { controllerFlavour: 'tnc155' },
    });
    expect(tnc155.code).toContain('CYCL DEF 4.0 POCKET MILLING');
    expect(tnc155.code).toContain('CYCL DEF 5.0 CIRCULAR POCKET');
    expect(tnc155.code).not.toContain('CYCL DEF 251');
    expect(tnc155.code).not.toContain('CYCL DEF 252');
    expect(parseHeidenhainToAst(tnc155.code).warnings).toHaveLength(0);

    // 3. TNC 145 -> legacy CYCL DEF 4 for rect pocket, lowered L/CC/C for circular pocket
    const tnc145 = pp.generateResult(combined, {
      custom: { controllerFlavour: 'tnc145' },
    });
    expect(tnc145.code).toContain('CYCL DEF 4.0 POCKET MILLING');
    expect(tnc145.code).not.toContain('CYCL DEF 5.0');
    expect(tnc145.code).toContain('CC X+80 Y+30');
    expect(parseHeidenhainToAst(tnc145.code).warnings).toHaveLength(0);
  });

  it('emits TOOL CALL on 2D CAD contour layers when toolNumber > 0', () => {
    const doc = createEmptyDocument(false, { programName: 'CONTOUR_TOOL' });
    doc.layers.push({
      id: 'layer-1',
      name: 'Contour',
      visible: true,
      segments: [
        {
          type: 'line',
          kind: 'cut',
          start: { x: 0, y: 0, z: 0 },
          end: { x: 25, y: 0, z: 0 },
          toolNumber: 3,
          feedRate: 500,
          layer: 'layer-1',
        },
      ],
    });
    doc.bounds = computeBounds(doc);

    const pp = new HeidenhainPostProcessor();
    const code = pp.generate(doc, { feedRate: 600, cutZ: -2, clearanceZ: 5 });
    expect(code).toContain('TOOL CALL 3 Z');
    expect(code).toContain('F500');
  });

  it('auto-emits CYCL DEF 4/5 (TNC 155) and CYCL DEF 251/252 (TNC 640) for Level 2 rectangle and circle pockets', () => {
    const doc = createEmptyDocument(false, { programName: 'AUTO_CYCL' });
    doc.layers.push(
      {
        id: 'pocket-rect',
        name: 'Pocket Rect',
        visible: true,
        segments: [
          { type: 'line', kind: 'geometry', start: { x: 30, y: 85, z: 0 }, end: { x: 120, y: 85, z: 0 }, layer: 'pocket-rect' },
          { type: 'line', kind: 'geometry', start: { x: 120, y: 85, z: 0 }, end: { x: 120, y: 115, z: 0 }, layer: 'pocket-rect' },
          { type: 'line', kind: 'geometry', start: { x: 120, y: 115, z: 0 }, end: { x: 30, y: 115, z: 0 }, layer: 'pocket-rect' },
          { type: 'line', kind: 'geometry', start: { x: 30, y: 115, z: 0 }, end: { x: 30, y: 85, z: 0 }, layer: 'pocket-rect' },
        ],
      },
      {
        id: 'pocket-circ',
        name: 'Pocket Circ',
        visible: true,
        segments: [
          {
            type: 'arc',
            kind: 'geometry',
            start: { x: 76, y: 40, z: 0 },
            end: { x: 76, y: 40, z: 0 },
            center: { x: 60, y: 40 },
            clockwise: false,
            plane: 'XY',
            layer: 'pocket-circ',
          },
        ],
      },
    );
    doc.bounds = computeBounds(doc);

    const { document: processed } = compileCamOperations(doc, [
      {
        id: 'pocket-rect',
        name: 'Rect Pocket',
        enabled: true,
        kind: 'pocket',
        target: { type: 'layer', layerId: 'pocket-rect' },
        pocket: { toolDiameter: 10, toolNumber: 1, depth: 4, stepDown: 2, feed: 600, plungeFeed: 120 },
      },
      {
        id: 'pocket-circ',
        name: 'Circ Pocket',
        enabled: true,
        kind: 'pocket',
        target: { type: 'layer', layerId: 'pocket-circ' },
        pocket: { toolDiameter: 6, toolNumber: 2, depth: 4, stepDown: 2, feed: 500, plungeFeed: 100 },
      },
    ]);

    const pp = new HeidenhainPostProcessor();
    const tnc155 = pp.generateResult(processed, { custom: { controllerFlavour: 'tnc155' } });
    expect(tnc155.code).toContain('TOOL CALL 1 Z');
    expect(tnc155.code).toContain('CYCL DEF 4.0 POCKET MILLING');
    expect(tnc155.code).toContain('TOOL CALL 2 Z');
    expect(tnc155.code).toContain('CYCL DEF 5.0 CIRCULAR POCKET');
    expect(parseHeidenhainToAst(tnc155.code).warnings).toHaveLength(0);

    const tnc640 = pp.generateResult(processed, { custom: { controllerFlavour: 'tnc640' } });
    expect(tnc640.code).toContain('CYCL DEF 251 RECTANGULAR POCKET');
    expect(tnc640.code).toContain('CYCL DEF 252 CIRCULAR POCKET');
    expect(parseHeidenhainToAst(tnc640.code).warnings).toHaveLength(0);
  });

  it('uses hybrid inscribed CYCL DEF 4 + rounded L/CC/C finish passes on TNC 155 for rounded rectangular pockets', () => {
    const doc = generatePocketIgm({
      kind: 'rect_pocket',
      centerX: 60,
      centerY: 40,
      lengthX: 100,
      widthY: 60,
      cornerRadius: 6,
      toolDiameter: 2,
      toolNumber: 1,
      surfaceZ: 0,
      depth: 4,
      retractZ: 5,
      stepDown: 2,
      stepOverPct: 50,
      feed: 600,
      plungeFeed: 120,
      clockwise: false,
    });

    const pp = new HeidenhainPostProcessor();
    const tnc155 = pp.generateResult(doc, { custom: { controllerFlavour: 'tnc155' } });

    // Roughing uses inscribed CYCL DEF 4 (< 100 x 60 so corners are not gouged)
    expect(tnc155.code).toContain('CYCL DEF 4.0 POCKET MILLING');
    expect(tnc155.code).not.toContain('CYCL DEF 4.4 X 100');
    expect(tnc155.code).not.toContain('CYCL DEF 4.5 Y 60');

    // Followed by rounded corner finish arcs (tool-center corner radius = 6 - 1 = 5 mm)
    expect(tnc155.code).toContain('CC X+104 Y+16');
    expect(tnc155.code).toContain('C X+109 Y+16 DR+');
    expect(parseHeidenhainToAst(tnc155.code).warnings).toHaveLength(0);

    // Verify evaluated round-trip arcs have exact radius 5 mm at Z=-4
    const rt = evaluateHeidenhainToIgm(parseHeidenhainToAst(tnc155.code));
    const finishArcs = rt.document.layers
      .flatMap((l) => l.segments)
      .filter((s) => s.type === 'arc' && Math.abs(s.start.z - -4) < 1e-3);
    expect(finishArcs.length).toBeGreaterThanOrEqual(4);
    for (const a of finishArcs.slice(-4)) {
      if (a.type === 'arc') {
        const r = Math.hypot(a.start.x - a.center.x, a.start.y - a.center.y);
        expect(r).toBeCloseTo(5, 2);
      }
    }
  });

  it('emits RL / RR on contour cuts when controller radius compensation is enabled', () => {
    const doc = createEmptyDocument(false, { programName: 'COMP_TEST' });
    doc.layers.push({
      id: 'outer',
      name: 'Outer',
      visible: true,
      segments: [
        { type: 'line', kind: 'geometry', start: { x: 0, y: 0, z: 0 }, end: { x: 30, y: 0, z: 0 }, layer: 'outer' },
        { type: 'line', kind: 'geometry', start: { x: 30, y: 0, z: 0 }, end: { x: 30, y: 20, z: 0 }, layer: 'outer' },
        { type: 'line', kind: 'geometry', start: { x: 30, y: 20, z: 0 }, end: { x: 0, y: 20, z: 0 }, layer: 'outer' },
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
        contour: { cutSide: 'outside', compMode: 'controller', toolNumber: 1, clockwise: false },
      },
    ]);

    const pp = new HeidenhainPostProcessor();
    const code = pp.generate(processed, { feedRate: 500, cutZ: -2, clearanceZ: 5 });
    expect(code).toContain('TOOL CALL 1 Z');
    expect(code).toContain(' RL F500');
    expect(code).toContain('R0 FMAX');
    expect(parseHeidenhainToAst(code).warnings).toHaveLength(0);
  });

  it('emits native RND and CHF blocks for first-class cornerFeature segments (and falls back when disabled)', () => {
    const doc = createEmptyDocument(false, { programName: 'CORNER_TEST' });
    doc.layers.push({
      id: 'profile',
      name: 'Profile',
      visible: true,
      segments: [
        { type: 'line', kind: 'geometry', start: { x: 0, y: 0, z: 0 }, end: { x: 45, y: 0, z: 0 }, layer: 'profile' },
        {
          type: 'arc',
          kind: 'geometry',
          start: { x: 45, y: 0, z: 0 },
          end: { x: 50, y: 5, z: 0 },
          center: { x: 45, y: 5, z: 0 },
          clockwise: false,
          plane: 'XY',
          layer: 'profile',
          cornerFeature: { kind: 'fillet', radius: 5, cornerX: 50, cornerY: 0 },
        },
        { type: 'line', kind: 'geometry', start: { x: 50, y: 5, z: 0 }, end: { x: 50, y: 37, z: 0 }, layer: 'profile' },
        {
          type: 'line',
          kind: 'geometry',
          start: { x: 50, y: 37, z: 0 },
          end: { x: 47, y: 40, z: 0 },
          layer: 'profile',
          cornerFeature: { kind: 'chamfer', size: 3, cornerX: 50, cornerY: 40 },
        },
        { type: 'line', kind: 'geometry', start: { x: 47, y: 40, z: 0 }, end: { x: 0, y: 40, z: 0 }, layer: 'profile' },
      ],
    });
    doc.bounds = computeBounds(doc);

    const pp = new HeidenhainPostProcessor();
    const nativeCode = pp.generate(doc, { feedRate: 500, cutZ: -2, clearanceZ: 5 });
    expect(nativeCode).toContain('L X+50 Y+0 R0');
    expect(nativeCode).toContain('RND R5');
    expect(nativeCode).toContain('L X+50 Y+40 R0');
    expect(nativeCode).toContain('CHF 3');
    expect(nativeCode).not.toContain('CC ');
    expect(parseHeidenhainToAst(nativeCode).warnings).toHaveLength(0);

    // Round-trip evaluation of emitted native RND/CHF recovers exact geometry
    const rt = evaluateHeidenhainToIgm(parseHeidenhainToAst(nativeCode));
    expect(rt.warnings).toHaveLength(0);
    expect(rt.document.layers[0]!.segments.some((s) => s.type === 'arc')).toBe(true);

    // With nativeCorners disabled, emits explicit CC/C and L segments instead
    const loweredCode = pp.generate(doc, {
      feedRate: 500,
      cutZ: -2,
      clearanceZ: 5,
      custom: { nativeCorners: false },
    });
    expect(loweredCode).not.toContain('RND ');
    expect(loweredCode).not.toContain('CHF ');
    expect(loweredCode).toContain('CC X+45 Y+5');
  });

  it('emits native CYCL DEF 8.0 MIRRORING when CAM mirroring is enabled', () => {
    const doc = makeCadGeometryDoc();
    const pp = new HeidenhainPostProcessor();
    const code = pp.generate(doc, {
      feedRate: 500,
      cutZ: -2,
      clearanceZ: 5,
      custom: { mirrorX: true, mirrorY: false },
    });
    expect(code).toContain('CYCL DEF 8.0 MIRRORING');
    expect(code).toContain('CYCL DEF 8.1 X');
    // Cancels mirroring cleanly before END PGM
    expect(code).toMatch(/CYCL DEF 8\.1\n(?:\d+ M30\n)?\d+ END PGM/);
    expect(parseHeidenhainToAst(code).warnings).toHaveLength(0);
  });

  it('emits TNC 155 above-part RL lead-in, compensated Z plunge, preserved RND corners, and R0 XY exit', () => {
    const doc = createEmptyDocument(false, { programName: 'TNC155_LEADIN' });
    // 50x30 rectangle with R5 fillet cornerFeature on top-right corner
    doc.layers.push({
      id: 'plate',
      name: 'Plate',
      visible: true,
      segments: [
        { type: 'line', kind: 'geometry', start: { x: 0, y: 0, z: 0 }, end: { x: 50, y: 0, z: 0 }, layer: 'plate' },
        { type: 'line', kind: 'geometry', start: { x: 50, y: 0, z: 0 }, end: { x: 50, y: 25, z: 0 }, layer: 'plate' },
        {
          type: 'arc',
          kind: 'geometry',
          start: { x: 50, y: 25, z: 0 },
          end: { x: 45, y: 30, z: 0 },
          center: { x: 45, y: 25 },
          clockwise: false,
          plane: 'XY',
          layer: 'plate',
          cornerFeature: { kind: 'fillet', radius: 5, cornerX: 50, cornerY: 30 },
        },
        { type: 'line', kind: 'geometry', start: { x: 45, y: 30, z: 0 }, end: { x: 0, y: 30, z: 0 }, layer: 'plate' },
        { type: 'line', kind: 'geometry', start: { x: 0, y: 30, z: 0 }, end: { x: 0, y: 0, z: 0 }, layer: 'plate' },
      ],
    });
    doc.bounds = computeBounds(doc);

    const { document: processed, warnings } = compileCamOperations(
      doc,
      [
        {
          id: 'plate',
          name: 'Plate Outer',
          enabled: true,
          kind: 'contour',
          target: { type: 'layer', layerId: 'plate' },
          contour: {
            cutSide: 'outside',
            compMode: 'controller',
            toolNumber: 1,
            toolDiameter: 6, // R = 3 mm
            topZ: 0,
            cutZ: -4,
            retractZ: 2,
            clearanceZ: 8,
            passCount: 1,
            entryPlane: 'above-part',
          },
        },
      ],
      { clearanceZ: 8, feedRate: 400, plungeFeedRate: 120 },
    );
    expect(warnings).toHaveLength(0);

    const pp = new HeidenhainPostProcessor();
    const res = pp.generateResult(processed, {
      feedRate: 400,
      plungeFeedRate: 120,
      clearanceZ: 8,
      preserveExecutableZ: true,
      custom: { controllerFlavour: 'tnc155', nativeCorners: true },
    });

    expect(res.warnings).toHaveLength(0);
    // Pure TNC 155 L/RND blocks (no APPR/DEP), RL engages in air at Z+2, plunge keeps RL at Z-4, R0 deactivates on XY exit at Z+2
    expect(res.code).not.toContain('APPR');
    expect(res.code).toContain('RND R5');
    expect(res.code).toMatch(/L X\+25 RL F400/);
    expect(res.code).toMatch(/L Z-4 RL F120/);
    expect(res.code).toMatch(/L X\+.* R0/);

    // Roundtrip parse + evaluate + radius compensation simulation
    const ast = parseHeidenhainToAst(res.code);
    expect(ast.warnings).toHaveLength(0);
    const evalRes = evaluateHeidenhainToIgm(ast);
    const compRes = applyRadiusCompensation(evalRes.document, {
      tools: [{ number: 1, type: 'flat', diameter: 6, length: 40 }],
    });
    expect(compRes.compensated).toBe(true);
    expect(compRes.warnings).toHaveLength(0);

    // Compensated plunge at bottom edge (CW outside = moving -X at y=0 => tool left is y = -3!)
    const plungeSeg = compRes.document.layers[0]!.segments.find(
      (s) => s.kind === 'cut' && Math.abs(s.start.z - 2) < 1e-3 && Math.abs(s.end.z - -4) < 1e-3,
    );
    expect(plungeSeg).toBeDefined();
    expect(plungeSeg!.start.x).toBeCloseTo(25, 2);
    expect(plungeSeg!.start.y).toBeCloseTo(-3, 2);
    expect(plungeSeg!.end.y).toBeCloseTo(-3, 2);
  });

  it('emits TNC 155 Move / Safe Transfer waypoints cleanly in Klartext', () => {
    const doc = createEmptyDocument(false, { programName: 'TNC155_MOVE' });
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

    const pp = new HeidenhainPostProcessor();
    const res = pp.generateResult(processed, {
      feedRate: 400,
      clearanceZ: 5,
      preserveExecutableZ: true,
      custom: { controllerFlavour: 'tnc155' },
    });
    expect(res.code).toContain('L Z+25 R0 FMAX');
    expect(res.code).toContain('L X+80 Y+50 R0 FMAX');
    expect(res.code).toContain('L Z+10 R0 F300');
    expect(parseHeidenhainToAst(res.code).warnings).toHaveLength(0);
  });

  it('emits TNC 155 TOOL DEF + TOOL CALL for multiple controller contours with different diameters and roundtrips exact per-tool offsets', () => {
    const doc = createEmptyDocument(false, { programName: 'MULTI_TOOL' });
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

    const { document: compiled, warnings } = compileCamOperations(
      doc,
      [
        {
          id: 'op-small',
          name: 'Small Ø2',
          enabled: true,
          kind: 'contour',
          target: { type: 'layer', layerId: 'small' },
          contour: { cutSide: 'outside', compMode: 'controller', toolDiameter: 2, cutZ: -2 },
        },
        {
          id: 'op-large',
          name: 'Large Ø10',
          enabled: true,
          kind: 'contour',
          target: { type: 'layer', layerId: 'large' },
          contour: { cutSide: 'outside', compMode: 'controller', toolDiameter: 10, cutZ: -2 },
        },
      ],
      { clearanceZ: 5, feedRate: 400, plungeFeedRate: 120 },
    );
    expect(warnings).toHaveLength(0);

    const pp = new HeidenhainPostProcessor();
    const res = pp.generateResult(compiled, {
      feedRate: 400,
      plungeFeedRate: 120,
      clearanceZ: 5,
      preserveExecutableZ: true,
      custom: { controllerFlavour: 'tnc155' },
    });

    expect(res.code).toContain('TOOL DEF 1 L+0 R+1');
    expect(res.code).toContain('TOOL DEF 2 L+0 R+5');
    expect(res.code).toContain('TOOL CALL 1 Z');
    expect(res.code).toContain('TOOL CALL 2 Z');

    // Roundtrip without external toolTable: TOOL DEF alone drives exact Ø2 (+1mm) & Ø10 (+5mm) offsets!
    const ast = parseHeidenhainToAst(res.code);
    expect(ast.warnings).toHaveLength(0);
    const ev = evaluateHeidenhainToIgm(ast);
    expect(ev.document.pendingTools).toEqual([
      { number: 1, diameter: 2 },
      { number: 2, diameter: 10 },
    ]);

    const comp = applyRadiusCompensation(ev.document);
    expect(comp.warnings).toHaveLength(0);
    const cutSegs = comp.document.layers[0]!.segments.filter((s) => s.kind === 'cut' && Math.abs(s.start.z - -2) < 1e-3 && Math.abs(s.end.z - -2) < 1e-3);
    const smallSegs = cutSegs.filter((s) => s.toolNumber === 1);
    const largeSegs = cutSegs.filter((s) => s.toolNumber === 2);
    // Small [0..20] + R1 => maxX = 21, minX = -1
    expect(Math.max(...smallSegs.flatMap((s) => [s.start.x, s.end.x]))).toBeCloseTo(21, 2);
    expect(Math.min(...smallSegs.flatMap((s) => [s.start.x, s.end.x]))).toBeCloseTo(-1, 2);
    // Large [60..80] + R5 => maxX = 85, minX = 55
    expect(Math.max(...largeSegs.flatMap((s) => [s.start.x, s.end.x]))).toBeCloseTo(85, 2);
    expect(Math.min(...largeSegs.flatMap((s) => [s.start.x, s.end.x]))).toBeCloseTo(55, 2);
  });

  it('respects exact CAM operation order when interleaving native CYCL DEF pockets, Safe Transfer moves, and contours', () => {
    const makeRect = (x0: number, y0: number, x1: number, y1: number, layer: string) => [
      { type: 'line' as const, kind: 'geometry' as const, start: { x: x0, y: y0, z: 0 }, end: { x: x1, y: y0, z: 0 }, layer },
      { type: 'line' as const, kind: 'geometry' as const, start: { x: x1, y: y0, z: 0 }, end: { x: x1, y: y1, z: 0 }, layer },
      { type: 'line' as const, kind: 'geometry' as const, start: { x: x1, y: y1, z: 0 }, end: { x: x0, y: y1, z: 0 }, layer },
      { type: 'line' as const, kind: 'geometry' as const, start: { x: x0, y: y1, z: 0 }, end: { x: x0, y: y0, z: 0 }, layer },
    ];
    const doc = createEmptyDocument(false, { programName: 'OP_ORDER' });
    doc.layers.push(
      { id: 'p1', name: 'Pocket 1', visible: true, segments: makeRect(0, 0, 30, 20, 'p1') },
      { id: 'p2', name: 'Pocket 2', visible: true, segments: makeRect(80, 0, 110, 20, 'p2') },
    );
    doc.bounds = computeBounds(doc);

    const { document: compiled } = compileCamOperations(
      doc,
      [
        {
          id: 'op-p1',
          name: 'Pocket 1',
          enabled: true,
          kind: 'pocket',
          target: { type: 'layer', layerId: 'p1' },
          pocket: { toolDiameter: 6, depth: 4, stepDown: 2, retractZ: 5 },
        },
        {
          id: 'op-transfer',
          name: 'Safe Transfer',
          enabled: true,
          kind: 'move',
          target: { type: 'segments', segmentIds: [] },
          move: { waypoints: [{ z: 45, rapid: true }] },
        },
        {
          id: 'op-p2',
          name: 'Pocket 2',
          enabled: true,
          kind: 'pocket',
          target: { type: 'layer', layerId: 'p2' },
          pocket: { toolDiameter: 6, depth: 4, stepDown: 2, retractZ: 5 },
        },
      ],
      { clearanceZ: 5, feedRate: 400, plungeFeedRate: 120 },
    );

    const pp = new HeidenhainPostProcessor();
    const res = pp.generateResult(compiled, {
      feedRate: 400,
      clearanceZ: 5,
      preserveExecutableZ: true,
      custom: { controllerFlavour: 'tnc155' },
    });

    const lines = res.code.split('\n');
    const idxP1 = lines.findIndex((l) => l.includes('L X+15 Y+10 R0 FMAX'));
    const idxTransfer = lines.findIndex((l) => l.includes('Z+45 R0 FMAX'));
    const idxP2 = lines.findIndex((l) => l.includes('L X+95 Y+10 R0 FMAX'));

    expect(idxP1).toBeGreaterThan(-1);
    expect(idxTransfer).toBeGreaterThan(idxP1);
    expect(idxP2).toBeGreaterThan(idxTransfer);
    expect(parseHeidenhainToAst(res.code).warnings).toHaveLength(0);
  });

  it('preserves Heidenhain RND R Q1 as first-class fillet cornerFeature through NC -> CAD+CAM -> Heidenhain round-trip', () => {
    const src = [
      '0 BEGIN PGM RND_RT MM',
      '1 BLK FORM 0.1 Z X+0 Y-70 Z-15.2',
      '2 BLK FORM 0.2 X+106 Y+0 Z+0',
      '3 TOOL DEF 1 L+0 R+2.5',
      '4 TOOL CALL 1 Z S2500',
      '5 FN0: Q1 = +2.6',
      '6 L Z+10 R0 FMAX M3',
      '7 L X+38 Y-15 RR F300',
      '8 L Z-16 F200',
      '9 L X+59 Y-15 F300',
      '10 RND R Q1',
      '11 L X+55 Y-23',
      '12 RND R Q1',
      '13 CC X+59 Y-23',
      '14 CP IPA+250 DR+ F100',
      '15 L Z+10 FMAX',
      '16 END PGM RND_RT MM',
    ].join('\n');

    const evalRes = evaluateHeidenhainToIgm(parseHeidenhainToAst(src));
    const extracted = extractCamFromIgm(evalRes.document);
    const filletSegs = extracted.document.layers[0]!.segments.filter(
      (s) => (s.type === 'line' || s.type === 'arc') && s.cornerFeature?.kind === 'fillet',
    );
    expect(filletSegs).toHaveLength(2);
    const firstFillet = filletSegs[0]!;
    expect(
      (firstFillet.type === 'line' || firstFillet.type === 'arc') && firstFillet.cornerFeature,
    ).toMatchObject({ kind: 'fillet', radius: 2.6 });

    expect(extracted.document.pendingTools).toEqual([{ number: 1, diameter: 5 }]);
    expect(compileCamOperations(extracted.document, extracted.operations, extracted.jobDefaults)
      .warnings.join(' ')).toContain('match incomplete T1');
    // Complete the imported radius-only slot before regenerating machining instructions.
    extracted.document.tools = [{ number: 1, diameter: 5, type: 'flat', length: 32 }];
    extracted.document.pendingTools = [];
    const compiled = compileCamOperations(
      extracted.document,
      extracted.operations,
      extracted.jobDefaults,
      extracted.document.tools,
    );
    const pp = new HeidenhainPostProcessor();
    const out = pp.generateResult(compiled.document, {
      feedRate: extracted.jobDefaults.feedRate,
      clearanceZ: extracted.jobDefaults.clearanceZ,
      preserveExecutableZ: true,
      custom: { controllerFlavour: 'tnc155', nativeCorners: true },
    });

    expect(out.code).toContain('RND R2.6');
    expect(parseHeidenhainToAst(out.code).warnings).toHaveLength(0);
  });

  it('emits native CYCL DEF 1.0 PECKING (TNC 155) and CYCL DEF 200 (TNC 640) for CAM Drill operations', () => {
    const doc = createEmptyDocument(false, { programName: 'DRILL_DEMO' });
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
          id: 'pt-2',
          type: 'point',
          kind: 'geometry',
          start: { x: 30, y: 15, z: 0 },
          end: { x: 30, y: 15, z: 0 },
          layer: 'holes',
        },
      ],
    });
    doc.bounds = computeBounds(doc);

    const compiled = compileCamOperations(
      doc,
      [
        {
          id: 'op-drill',
          name: 'Peck Drill',
          enabled: true,
          kind: 'drill',
          target: { type: 'layer', layerId: 'holes' },
          drill: {
            toolNumber: 1,
            toolDiameter: 5,
            depth: 12,
            cycle: 'peck',
            peckDepth: 4,
            retractZ: 2,
            plungeFeed: 120,
          },
        },
      ],
      { clearanceZ: 5, feedRate: 400, plungeFeedRate: 120 },
    );

    const pp = new HeidenhainPostProcessor();

    // TNC 155: single CYCL DEF 1.0 PECKING followed by two M99 hole calls
    const tnc155 = pp.generateResult(compiled.document, {
      clearanceZ: 5,
      custom: { controllerFlavour: 'tnc155' },
    });
    expect(tnc155.code).toContain('CYCL DEF 1.0 PECKING');
    expect(tnc155.code).toContain('CYCL DEF 1.1 SET UP -2');
    expect(tnc155.code).toContain('CYCL DEF 1.2 DEPTH -12');
    expect(tnc155.code).toContain('CYCL DEF 1.3 PECKG -4');
    expect(tnc155.code).toContain('CYCL DEF 1.5 F120');
    expect(tnc155.code.match(/CYCL DEF 1\.0 PECKING/g)).toHaveLength(1);
    expect(tnc155.code).toContain('L X+10 Y+15 R0 FMAX M99');
    expect(tnc155.code).toContain('L X+30 Y+15 R0 FMAX M99');
    expect(parseHeidenhainToAst(tnc155.code).warnings).toHaveLength(0);

    // TNC 640: single CYCL DEF 200 DRILLING followed by two M99 hole calls
    const tnc640 = pp.generateResult(compiled.document, {
      clearanceZ: 5,
      custom: { controllerFlavour: 'tnc640' },
    });
    expect(tnc640.code).toContain('CYCL DEF 200 DRILLING ~');
    expect(tnc640.code.match(/CYCL DEF 200 DRILLING/g)).toHaveLength(1);
    expect(tnc640.code).toContain('L X+10 Y+15 R0 FMAX M99');
    expect(tnc640.code).toContain('L X+30 Y+15 R0 FMAX M99');
  });

  it('preserves polar CP IPA arcs across NC import -> CAD+CAM -> Heidenhain and supports per-operation arcFormat override', () => {
    const src = [
      '0 BEGIN PGM POLAR_RT MM',
      '1 TOOL DEF 1 L+0 R+3',
      '2 TOOL CALL 1 Z S2000',
      '3 L X+20 Y-10 Z+10 R0 FMAX',
      '4 L Z-5 R0 F200',
      '5 CC X+26 Y-10',
      '6 CP IPA+180 DR+ R0 F300',
      '7 L Z+10 R0 FMAX',
      '8 END PGM POLAR_RT MM',
    ].join('\n');

    // 1. Parse -> evaluate -> extract CAD + CAM
    const ast = parseHeidenhainToAst(src);
    const ev = evaluateHeidenhainToIgm(ast);
    const importedArc = ev.document.layers[0]!.segments.find((s) => s.type === 'arc');
    expect(importedArc?.type === 'arc' && importedArc.polarHint).toEqual({
      mode: 'incremental',
      angleDeg: 180,
    });

    // 2. Compile with two operations: Op A in Auto (preserves CP IPA+180), Op B forced Cartesian (C X/Y)
    const doc = createEmptyDocument(false, { programName: 'POLAR_OPS' });
    doc.layers.push(
      {
        id: 'l-polar',
        name: 'Polar Layer',
        visible: true,
        segments: [
          {
            id: 'a1',
            type: 'arc',
            kind: 'geometry',
            start: { x: 20, y: -10, z: 0 },
            end: { x: 32, y: -10, z: 0 },
            center: { x: 26, y: -10 },
            clockwise: false,
            plane: 'XY',
            layer: 'l-polar',
            polarHint: { mode: 'incremental', angleDeg: 180 },
          },
        ],
      },
      {
        id: 'l-cart',
        name: 'Cart Layer',
        visible: true,
        segments: [
          {
            id: 'a2',
            type: 'arc',
            kind: 'geometry',
            start: { x: 50, y: -10, z: 0 },
            end: { x: 62, y: -10, z: 0 },
            center: { x: 56, y: -10 },
            clockwise: false,
            plane: 'XY',
            layer: 'l-cart',
            polarHint: { mode: 'incremental', angleDeg: 180 },
          },
        ],
      },
    );
    doc.bounds = computeBounds(doc);

    const compiled = compileCamOperations(
      doc,
      [
        {
          id: 'op-polar',
          name: 'Polar Op',
          enabled: true,
          kind: 'contour',
          target: { type: 'layer', layerId: 'l-polar' },
          contour: { cutSide: 'on', cutZ: -4, arcFormat: 'polar' },
        },
        {
          id: 'op-cart',
          name: 'Cartesian Op',
          enabled: true,
          kind: 'contour',
          target: { type: 'layer', layerId: 'l-cart' },
          contour: { cutSide: 'on', cutZ: -4, arcFormat: 'cartesian' },
        },
      ],
      { clearanceZ: 5, cutZ: -4, feedRate: 300, plungeFeedRate: 120 },
    );

    const pp = new HeidenhainPostProcessor();
    const out = pp.generateResult(compiled.document, {
      clearanceZ: 5,
      custom: { controllerFlavour: 'tnc155' },
    });
    expect(out.code).toContain('CC X+26 Y-10');
    expect(out.code).toContain('CP IPA+180 DR+');
    expect(out.code).toContain('CC X+56 Y-10');
    expect(out.code).toContain('C X+62 Y-10 DR+');
    expect(parseHeidenhainToAst(out.code).warnings).toHaveLength(0);
  });
});

import { describe, expect, it } from 'vitest';
import helixSample from '../../../../doc/samples/helix-roundtrip.h?raw';
import {
  PluginRegistry,
  compileBetweenDialects,
  createExternalPluginSdk,
  verifyDialectContract,
} from '@kmxcnc/plugin-sdk';
import { parseSvgToIgm } from '@kmxcnc/cad-importers';
import {
  applyRadiusCompensation,
  compiledDocumentToProgram,
  compileCamOperations,
  extractCamFromIgm,
  hasRadiusCompensation,
} from '@kmxcnc/cam-engine';
import {
  MillPostProcessor,
  emitRs274FromProgram,
  parseGcodeToIgm,
  parseGcodeToProgram,
  rs274Plugin,
} from '@kmxcnc/dialect-rs274';
import createHeidenhainPlugin, {
  HEIDENHAIN_KLARTEXT_CAPABILITIES,
  HeidenhainPostProcessor,
  emitHeidenhainFromProgram as rawEmitHeidenhainFromProgram,
  heidenhainAstToProgram as rawHeidenhainAstToProgram,
  parseHeidenhainToAst,
  parseHeidenhainToIgm as rawParseHeidenhainToIgm,
} from './index.js';

const testSdk = createExternalPluginSdk({
  editor: {
    createStreamLanguage: (tokenizer, theme) => ({ tokenizer, theme }),
  },
});
const heidenhainPlugin = createHeidenhainPlugin(testSdk);
const heidenhainDialect = heidenhainPlugin.dialects![0]!;
const heidenhainPostProcessor = new HeidenhainPostProcessor(testSdk);
const emitHeidenhainFromProgram = (
  prog: Parameters<typeof rawEmitHeidenhainFromProgram>[0],
  params?: Parameters<typeof rawEmitHeidenhainFromProgram>[1],
) => rawEmitHeidenhainFromProgram(prog, params, testSdk);
const heidenhainAstToProgram = (ast: Parameters<typeof rawHeidenhainAstToProgram>[0]) =>
  rawHeidenhainAstToProgram(ast, testSdk);
const parseHeidenhainToIgm = (
  src: string,
  opts?: Parameters<typeof rawParseHeidenhainToIgm>[1],
) => rawParseHeidenhainToIgm(src, opts, testSdk);

it.each([-810, 810])('keeps %s degrees in one native TNC 640 CP helix block', angle => {
  const sweep = angle < 0 ? '-810' : '+810';
  const dr = angle < 0 ? '-' : '+';
  const source = helixSample.replace('IPA+810', `IPA${sweep}`).replace('DR+', `DR${dr}`);
  const program = heidenhainAstToProgram(parseHeidenhainToAst(source));
  const { code } = emitHeidenhainFromProgram(program);
  expect(code.match(/\bCP\b/g)).toHaveLength(1);
  expect(code).toContain(`CP IPA${sweep} IZ-4.5 DR${dr}`);
  const arcs = parseHeidenhainToIgm(code).document.layers.flatMap(l => l.segments.filter(s => s.type === 'arc'));
  expect(arcs.map(s => s.end.z)).toEqual([0, -2, -2.5]);
  expect(arcs.at(-1)?.end.y).toBeCloseTo(angle < 0 ? 5 : 15);
  const legacy = emitHeidenhainFromProgram(program, { custom: { controllerFlavour: 'tnc155' } });
  expect(legacy.code.match(/\bCP\b/g)).toHaveLength(3);
  const converted = compileHeidenhainToRs274(source);
  const convertedArcs = parseGcodeToIgm(converted.gcode).layers.flatMap(l => l.segments.filter(s => s.type === 'arc'));
  expect(convertedArcs.map(s => s.end.z)).toEqual([0, -2, -2.5]);
  expect(convertedArcs.at(-1)?.end.y).toBeCloseTo(angle < 0 ? 5 : 15);
  for (const [doc, ir] of [
    [parseHeidenhainToIgm(source).document, program],
    [parseGcodeToIgm(converted.gcode), parseGcodeToProgram(converted.gcode)],
  ] as const) {
    const imported = extractCamFromIgm(doc, { program: ir });
    expect(imported.operations).toHaveLength(1);
    const circle = imported.document.layers[0]!.segments[0]!;
    expect(imported.document.layers[0]!.segments).toHaveLength(1);
    expect(circle.end).toEqual(circle.start);
    const candidate = imported.operations[0]!;
    expect(candidate?.helix).toMatchObject({ sweepDeg: 810, clockwise: angle < 0,
      startZ: 2, endZ: -2.5, originalProgram: ir });
    expect(candidate.helix?.radius).toBeUndefined();
    const compiled = compileCamOperations(imported.document, [candidate]);
    const regenerated = compiledDocumentToProgram(compiled.document, imported.jobDefaults);
    expect(emitHeidenhainFromProgram(regenerated).code).toContain(`CP IPA${sweep} IZ-4.5 DR${dr}`);
    const roundtrip = parseGcodeToIgm(emitRs274FromProgram(regenerated).code);
    expect(roundtrip.layers.flatMap(l => l.segments.filter(s => s.type === 'arc')
      .map(s => s.end.z))).toEqual([0, -2, -2.5]);
    const edited = { ...candidate, helix: { ...candidate.helix!, sweepDeg: 540, endZ: -1 } };
    const editedProgram = compiledDocumentToProgram(compileCamOperations(imported.document, [edited]).document);
    expect(editedProgram.main.filter(op => op.type === 'polar_arc')).toMatchObject([
      { angle: { value: { value: Math.sign(angle) * 540 } }, z: { value: { value: -3 } } },
    ]);
    expect(compileCamOperations(doc, [candidate]).document.layers).toHaveLength(0);
    expect(extractCamFromIgm(roundtrip).operations[0]?.helix?.sweepDeg).toBeCloseTo(810);
    circle.start.x = circle.end.x = 17;
    const resized = compileCamOperations(imported.document, [candidate]);
    expect(resized.document.layers[0]!.segments.find(s => s.type === 'arc')?.start.x).toBeCloseTo(17);
    const mixed = parseGcodeToIgm(converted.gcode.replace(/G3 |G2 /, m => `G1 Z1 F120\n${m}`));
    expect(extractCamFromIgm(mixed).preservedPath).toBe(true);
    const posted = emitRs274FromProgram(compiledDocumentToProgram(doc));
    const back = parseGcodeToIgm(posted.code).layers.flatMap(l => l.segments.filter(s => s.type === 'arc'));
    expect(back.map(s => s.end.z)).toEqual([0, -2, -2.5]);
    expect(back.at(-1)?.end.y).toBeCloseTo(angle < 0 ? 5 : 15);
  }
});

it('keeps a sub-turn ramp as one planar CAD arc and a Helix operation', () => {
  const doc = parseGcodeToIgm('G90 G0 X15 Y10 Z2\nG3 X10 Y15 I-5 J0 Z-1 F250');
  const result = extractCamFromIgm(doc);
  expect(result.operations[0]?.helix?.sweepDeg).toBeCloseTo(90);
  expect(result.document.layers[0]?.segments).toMatchObject([
    { type: 'arc', start: { x: 15, z: 0 }, end: { x: 10, y: 15, z: 0 } },
  ]);
});

it('splits above the TNC 640 post limit without repeating the full Z increment', () => {
  const source = ['0 BEGIN PGM HELIX MM', '1 L X+15 Y+10 Z+2 R0 FMAX', '2 CC X+10 Y+10',
    '3 CP IPA+1170 IZ-6.5 DR+ R0 F250', '4 END PGM HELIX MM'].join('\n');
  const { code } = emitHeidenhainFromProgram(heidenhainAstToProgram(parseHeidenhainToAst(source)));
  expect(code).toContain('CP IPA+1080 IZ-6 DR+');
  expect(code).toContain('CP IPA+90 IZ-0.5 DR+');
});

function compileHeidenhainToRs274(source: string, mode: 'structured' | 'flattened' = 'structured') {
  const registry = new PluginRegistry();
  registry.register(rs274Plugin);
  registry.register(heidenhainPlugin);
  const res = compileBetweenDialects({
    source,
    fromDialect: 'heidenhain',
    toDialect: 'gcode',
    pluginRegistry: registry,
    mode,
  });
  return { ...res, gcode: res.code };
}

describe('@kmxcnc/dialect-heidenhain', () => {
  it('registers dialect and postprocessor via PluginRegistry', () => {
    const registry = new PluginRegistry();
    registry.register(heidenhainPlugin);

    expect(registry.getDialects()).toHaveLength(1);
    expect(registry.getDialect('heidenhain')?.badge).toBe('KLARTEXT .H');
    expect(registry.detectDialect('gcode/bracket.h')?.id).toBe('heidenhain');
    expect(registry.detectDialect('gcode/BRACKET.H')?.id).toBe('heidenhain');
    expect(registry.detectDialect('gcode/bracket.ngc')).toBeUndefined();

    const posts = registry.getPostProcessors();
    expect(posts).toHaveLength(1);
    expect(posts[0]?.id).toBe('heidenhain');
    expect(posts[0]?.fileExtension).toBe('.h');
    expect(typeof posts[0]?.process).toBe('function');
  });

  it('parses Klartext to IGM and compiles to RS274 via the generic PluginDialect contract', () => {
    const src = [
      '0 BEGIN PGM DEMO MM',
      '1 BLK FORM 0.1 Z X+0 Y+0 Z-10',
      '2 BLK FORM 0.2 X+50 Y+50 Z+0',
      '3 TOOL CALL 1 Z S3000',
      '4 L X+0 Y+0 Z+5 R0 FMAX',
      '5 L Z-2 R0 F200',
      '6 L X+40 Y+0 R0 F500',
      '7 END PGM DEMO MM',
    ].join('\n');

    const parsed = heidenhainDialect.parseToIgm(src);
    expect(parsed.document.layers.length).toBeGreaterThan(0);
    expect(parsed.stockBounds?.max.x).toBe(50);

    const compiled = compileHeidenhainToRs274(src, 'structured');
    expect(compiled.usedMode).toBe('structured');
    expect(compiled.gcode).toContain('T1 M6');
    expect(compiled.gcode).toContain('G1 X40 Y0');
    expect(Object.keys(compiled.lineMap).length).toBeGreaterThan(0);
  });

  it('post-processes an SVG IGM document into Klartext .h via PluginPostProcessor', () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40" width="40mm" height="40mm">
      <circle cx="20" cy="20" r="10" />
    </svg>`;
    const igm = parseSvgToIgm(svg);
    const klartext = heidenhainPostProcessor.process(igm, { feedRate: 500, clearanceZ: 5, cutZ: -1 });
    expect(klartext).toContain('0 BEGIN PGM');
    expect(klartext).toContain('CC X');
    expect(klartext).toContain('END PGM');
  });

  it('applies 2D cutter radius compensation to Heidenhain RL/RR arcs and warns on inner-arc gouge', () => {
    const klartext = [
      '0 BEGIN PGM CIRCLE MM',
      '1 TOOL CALL 1 Z S6000',
      '2 CC X0 Y0',
      '3 L X20 Y0 RL F400',
      '4 C X20 Y0 DR+ RL',
      '5 L X0 Y0 R0',
      '6 END PGM CIRCLE MM',
    ].join('\n');

    const raw = parseHeidenhainToIgm(klartext, { toolDiameter: 10 }).document;
    expect(hasRadiusCompensation(raw)).toBe(true);

    const res = applyRadiusCompensation(raw, {
      tools: [{ number: 1, type: 'flat', diameter: 10, length: 40 }],
    });
    expect(res.compensated).toBe(true);
    expect(res.warnings).toHaveLength(0);

    const compArc = res.document.layers[0]!.segments.find((s) => s.type === 'arc');
    expect(compArc).toBeDefined();
    if (compArc && compArc.type === 'arc') {
      const rOff = Math.hypot(compArc.start.x - compArc.center.x, compArc.start.y - compArc.center.y);
      expect(rOff).toBeCloseTo(15, 2);
    }

    const gougeRes = applyRadiusCompensation(raw, {
      tools: [{ number: 1, type: 'flat', diameter: 50, length: 40 }],
    });
    expect(gougeRes.warnings.length).toBeGreaterThan(0);
    expect(gougeRes.warnings[0]).toMatch(/exceeds inner arc radius/i);
  });

  it('inserts BLK FORM stock headers via applyStockToSource and provides editorLanguage', () => {
    const src = '0 BEGIN PGM TEST MM\n1 L X+10 Y+10 R0 FMAX\n2 END PGM TEST MM';
    const updated = heidenhainDialect.applyStockToSource?.(src, {
      type: 'box',
      min: { x: 0, y: 0, z: -15 },
      max: { x: 100, y: 60, z: 0 },
    });
    expect(updated).toContain('1 BLK FORM 0.1 Z X+0 Y+0 Z-15');
    expect(updated).toContain('2 BLK FORM 0.2 X+100 Y+60 Z+0');

    const cylUpdated = heidenhainDialect.applyStockToSource?.(updated!, {
      type: 'cylinder',
      center: { x: 0, y: 0, z: -12.5 },
      radius: 40,
      height: 25,
      axis: 'Z',
    });
    expect(cylUpdated).toContain('1 BLK FORM CYLINDER Z R40 L25 DIST+0');
    expect(cylUpdated).not.toContain('BLK FORM 0.1');

    const parsedCyl = heidenhainDialect.parseToIgm(cylUpdated!);
    expect(parsedCyl.document.stock).toEqual({
      type: 'cylinder',
      axis: 'Z',
      radius: 40,
      height: 25,
      center: { x: 0, y: 0, z: -12.5 },
    });

    const emittedTnc640 = heidenhainPostProcessor.generateFromProgram(
      heidenhainDialect.parseToProgram!(cylUpdated!),
      { custom: { controllerFlavour: 'tnc640' } },
    );
    expect(emittedTnc640.code).toContain('BLK FORM CYLINDER Z R40 L25 DIST+0');

    const emittedTnc155 = heidenhainPostProcessor.generateFromProgram(
      heidenhainDialect.parseToProgram!(cylUpdated!),
      { custom: { controllerFlavour: 'tnc155' } },
    );
    expect(emittedTnc155.code).not.toContain('BLK FORM CYLINDER');
    expect(emittedTnc155.warnings.some((w) => /BLK FORM CYLINDER/i.test(w))).toBe(true);

    expect(heidenhainDialect.editorLanguage?.('dark')).toBeDefined();
  });

  it('converts RS274 with subroutines, #-params, and G83 peck drill -> Heidenhain .h -> RS274 structurally', () => {
    const rs274 = [
      '(STOCK/BLOCK, 100, 60, 15, 0, 0, 15)',
      'G21 G90 G17',
      'T3 M6',
      'S5000 M3',
      '#1 = 10',
      '#2 = [#1 + 5]',
      'G0 X#1 Y#2 Z5',
      'M98 P20 L3',
      'G83 X50 Y30 Z-12 R2 Q4 F180',
      'G80',
      'M30',
      'O20',
      'G91',
      'G1 X8 F400',
      'G90',
      'M99',
    ].join('\n');

    // RS274 -> IgmProgram -> Heidenhain Klartext (.h)
    const prog1 = parseGcodeToProgram(rs274, { programName: 'ROUNDTRIP' });
    const hhRes = heidenhainDialect.emitFromProgram!(prog1);
    expect(hhRes.warnings).toHaveLength(0);
    expect(hhRes.code).toContain('0 BEGIN PGM ROUNDTRIP MM');
    expect(hhRes.code).toContain('BLK FORM 0.1 Z X+0 Y+0 Z-15');
    expect(hhRes.code).toContain('BLK FORM 0.2 X+100 Y+60 Z+0');
    expect(hhRes.code).toContain('TOOL CALL 3 Z');
    expect(hhRes.code).toContain('FN 0: Q1 = +10');
    expect(hhRes.code).toContain('FN 1: Q2 = Q1 + +5');
    expect(hhRes.code).toContain('CALL LBL 20 REP 2');
    expect(hhRes.code).toContain('LBL 20');
    expect(hhRes.code).toContain('LBL 0');
    expect(hhRes.code).toContain('CYCL DEF 200 DRILLING');
    expect(hhRes.code).toContain('L X+50 Y+30 R0 FMAX M99');

    // Heidenhain Klartext (.h) -> IgmProgram -> RS274 (.ngc)
    const prog2 = heidenhainDialect.parseToProgram!(hhRes.code);
    expect(prog2.subroutines).toHaveLength(1);
    expect(prog2.subroutines[0]?.id).toBe(20);

    const mill = new MillPostProcessor();
    const backToRs274 = mill.generateFromProgram(prog2);
    expect(backToRs274.warnings).toHaveLength(0);
    expect(backToRs274.code).toContain('T3 M6');
    expect(backToRs274.code).toContain('#1 = 10');
    expect(backToRs274.code).toContain('#2 = [#1 + 5]');
    expect(backToRs274.code).toContain('M98 P20 L3');
    expect(backToRs274.code).toContain('O20');
    expect(backToRs274.code).toContain('M99');
    expect(backToRs274.code).toContain('G83');
  });

  it('converts CYCL DEF 220 (explicit CYCL CALL & auto-flush), 251/4, and 252/5 into IgmProgram cycles and round-trips to Klartext', () => {
    expect(HEIDENHAIN_KLARTEXT_CAPABILITIES.cycles).toEqual(
      expect.arrayContaining(['drill', 'peck_drill', 'bolt_circle', 'rect_pocket', 'circ_pocket']),
    );

    const src = [
      '0 BEGIN PGM CYCLES_IR MM',
      '1 TOOL CALL 1 Z S6000',
      '2 CYCL DEF 200 DRILLING',
      '  Q200=+2',
      '  Q201=-12',
      '  Q202=+4',
      '  Q203=+0',
      '  Q204=+10',
      '  Q206=+180',
      '3 CYCL DEF 220 POLAR PATTERN',
      '  Q216=+50',
      '  Q217=+40',
      '  Q244=+60',
      '  Q245=+15',
      '  Q241=+6',
      '  Q247=+60',
      // No explicit CYCL CALL here — tests pendingAutoCycle220 auto-flush before next statement!
      '4 L X+80 Y+30 Z+5 R0 FMAX',
      '5 CYCL DEF 251 RECTANGULAR POCKET',
      '  Q218=+40',
      '  Q219=+24',
      '  Q220=+4',
      '  Q200=+2',
      '  Q201=-8',
      '  Q202=+2',
      '  Q203=+0',
      '  Q206=+120',
      '  Q207=+450',
      '6 CYCL CALL',
      '7 CYCL DEF 252 CIRCULAR POCKET',
      '  Q223=+30',
      '  Q200=+2',
      '  Q201=-6',
      '  Q202=+3',
      '  Q203=+0',
      '  Q206=+100',
      '  Q207=+400',
      '8 L X+120 Y+50 R0 FMAX M99',
      '9 END PGM CYCLES_IR MM',
    ].join('\n');

    const ast = parseHeidenhainToAst(src);
    expect(ast.warnings).toHaveLength(0);

    const prog = heidenhainAstToProgram(ast);
    const cycleOps = prog.main.filter((op) => op.type === 'cycle');
    expect(cycleOps).toHaveLength(3);

    // 1. Bolt circle (auto-flushed from CYCL DEF 220)
    const bcOp = cycleOps[0]!;
    expect(bcOp.type === 'cycle' && bcOp.cycle.kind).toBe('bolt_circle');
    if (bcOp.type === 'cycle' && bcOp.cycle.kind === 'bolt_circle') {
      expect(bcOp.cycle.centerX).toEqual({ type: 'number', value: 50 });
      expect(bcOp.cycle.centerY).toEqual({ type: 'number', value: 40 });
      expect(bcOp.cycle.radius).toEqual({ type: 'number', value: 30 });
      expect(bcOp.cycle.startAngleDeg).toEqual({ type: 'number', value: 15 });
      expect(bcOp.cycle.holeCount).toEqual({ type: 'number', value: 6 });
      expect(bcOp.cycle.angleStepDeg).toEqual({ type: 'number', value: 60 });
      expect(bcOp.cycle.drill.kind).toBe('peck_drill');
    }

    // 2. Rectangular pocket (CYCL DEF 251 at current position (80, 30))
    const rpOp = cycleOps[1]!;
    expect(rpOp.type === 'cycle' && rpOp.cycle.kind).toBe('rect_pocket');
    if (rpOp.type === 'cycle' && rpOp.cycle.kind === 'rect_pocket') {
      expect(rpOp.cycle.centerX).toEqual({ type: 'number', value: 80 });
      expect(rpOp.cycle.centerY).toEqual({ type: 'number', value: 30 });
      expect(rpOp.cycle.lengthX).toEqual({ type: 'number', value: 40 });
      expect(rpOp.cycle.widthY).toEqual({ type: 'number', value: 24 });
      expect(rpOp.cycle.cornerRadius).toEqual({ type: 'number', value: 4 });
      expect(rpOp.cycle.depth).toEqual({ type: 'number', value: -8 });
      expect(rpOp.cycle.stepDown).toEqual({ type: 'number', value: 2 });
      expect(rpOp.cycle.plungeFeed).toEqual({ type: 'number', value: 120 });
      expect(rpOp.cycle.feed).toEqual({ type: 'number', value: 450 });
    }

    // 3. Circular pocket (CYCL DEF 252 triggered via L X+120 Y+50 M99)
    const cpOp = cycleOps[2]!;
    expect(cpOp.type === 'cycle' && cpOp.cycle.kind).toBe('circ_pocket');
    if (cpOp.type === 'cycle' && cpOp.cycle.kind === 'circ_pocket') {
      expect(cpOp.cycle.centerX).toEqual({ type: 'number', value: 120 });
      expect(cpOp.cycle.centerY).toEqual({ type: 'number', value: 50 });
      expect(cpOp.cycle.radius).toEqual({ type: 'number', value: 15 });
      expect(cpOp.cycle.depth).toEqual({ type: 'number', value: -6 });
      expect(cpOp.cycle.stepDown).toEqual({ type: 'number', value: 3 });
      expect(cpOp.cycle.plungeFeed).toEqual({ type: 'number', value: 100 });
      expect(cpOp.cycle.feed).toEqual({ type: 'number', value: 400 });
    }

    // Round-trip back to Klartext
    const emitted = emitHeidenhainFromProgram(prog);
    expect(emitted.warnings).toHaveLength(0);
    expect(emitted.code).toContain('CYCL DEF 200 DRILLING');
    expect(emitted.code).toContain('CYCL DEF 220 POLAR PATTERN');
    expect(emitted.code).toContain('Q244=60');
    expect(emitted.code).toContain('Q245=+15');
    expect(emitted.code).toContain('Q241=6');
    expect(emitted.code).toContain('Q247=+60');
    expect(emitted.code).toContain('CYCL DEF 251 RECTANGULAR POCKET');
    expect(emitted.code).toContain('Q218=40');
    expect(emitted.code).toContain('Q219=24');
    expect(emitted.code).toContain('Q220=4');
    expect(emitted.code).toContain('CYCL DEF 252 CIRCULAR POCKET');
    expect(emitted.code).toContain('Q223=30');

    // Re-parse emitted Klartext cleanly with zero warnings
    const reparsedAst = parseHeidenhainToAst(emitted.code);
    expect(reparsedAst.warnings).toHaveLength(0);
    const reparsedProg = heidenhainAstToProgram(reparsedAst);
    const reparsedCycles = reparsedProg.main.filter((op) => op.type === 'cycle');
    expect(reparsedCycles).toHaveLength(3);
    expect(reparsedCycles.map((op) => (op.type === 'cycle' ? op.cycle.kind : ''))).toEqual([
      'bolt_circle',
      'rect_pocket',
      'circ_pocket',
    ]);

    // Legacy CYCL DEF 4 (rect pocket) & CYCL DEF 5 (circ pocket) + legacy Q222/Q224/Q225 on 220
    const legacySrc = [
      '0 BEGIN PGM LEGACY_CYCL MM',
      '1 L X+10 Y+20 R0 FMAX',
      '2 CYCL DEF 4.0 POCKET MILLING',
      '3 CYCL DEF 4.1 SET UP 2',
      '4 CYCL DEF 4.2 DEPTH -5',
      '5 CYCL DEF 4.3 PLNGNG 2.5',
      '6 CYCL DEF 4.4 X 30',
      '7 CYCL DEF 4.5 Y 16',
      '8 CYCL DEF 4.6 F 350',
      '9 CYCL CALL',
      '10 CYCL DEF 5.0 CIRCULAR POCKET',
      '11 CYCL DEF 5.1 SET UP 2',
      '12 CYCL DEF 5.2 DEPTH -4',
      '13 CYCL DEF 5.3 PLNGNG 2',
      '14 CYCL DEF 5.4 RADIUS 12',
      '15 CYCL DEF 5.5 F 300',
      '16 M99',
      '17 END PGM LEGACY_CYCL MM',
    ].join('\n');
    const legacyProg = heidenhainAstToProgram(parseHeidenhainToAst(legacySrc));
    const legacyCycles = legacyProg.main.filter((op) => op.type === 'cycle');
    expect(legacyCycles).toHaveLength(2);
    if (legacyCycles[0]?.type === 'cycle' && legacyCycles[0].cycle.kind === 'rect_pocket') {
      expect(legacyCycles[0].cycle.centerX).toEqual({ type: 'number', value: 10 });
      expect(legacyCycles[0].cycle.centerY).toEqual({ type: 'number', value: 20 });
      expect(legacyCycles[0].cycle.lengthX).toEqual({ type: 'number', value: 30 });
      expect(legacyCycles[0].cycle.widthY).toEqual({ type: 'number', value: 16 });
    } else {
      expect.unreachable('Expected rect_pocket from CYCL DEF 4');
    }
    if (legacyCycles[1]?.type === 'cycle' && legacyCycles[1].cycle.kind === 'circ_pocket') {
      expect(legacyCycles[1].cycle.radius).toEqual({ type: 'number', value: 12 });
      expect(legacyCycles[1].cycle.depth).toEqual({ type: 'number', value: -4 });
    } else {
      expect.unreachable('Expected circ_pocket from CYCL DEF 5');
    }
  });

  it('round-trips polar (CC/LP/CP), inline labels (FN 9..12 / section repeat), and transforms (CYCL DEF 7/8/10) through IgmProgram', () => {
    expect(HEIDENHAIN_KLARTEXT_CAPABILITIES.polar).toBe(true);
    expect(HEIDENHAIN_KLARTEXT_CAPABILITIES.transforms).toBe(true);
    expect(HEIDENHAIN_KLARTEXT_CAPABILITIES.incrementalArcs).toBe(true);

    const src = [
      '0 BEGIN PGM FULL_IR MM',
      '1 CYCL DEF 7.0 DATUM SHIFT',
      '2 CYCL DEF 7.1 X+10',
      '3 CYCL DEF 7.2 Y+20',
      '4 CYCL DEF 8.0 MIRRORING',
      '5 CYCL DEF 8.1 X',
      '6 CYCL DEF 10.0 ROTATION',
      '7 CYCL DEF 10.1 ROT+45',
      '8 CC X+30 Y+30',
      '9 LP PR+15 PA+0 R0 FMAX',
      '10 CP IPA+90 IZ-2 DR+ R0 F400',
      '11 Q1 = 0',
      '12 LBL 1',
      '13 Q1 = Q1 + 1',
      '14 L IX+5 R0 F500',
      '15 FN 12: IF +Q1 LT +3 GOTO LBL 1',
      '16 LBL 2',
      '17 L IY+4 R0 F500',
      '18 CALL LBL 2 REP 2',
      '19 M30',
      '20 LBL 10',
      '21 L IX+2 R0 F500',
      '22 LBL 0',
      '23 END PGM FULL_IR MM',
    ].join('\n');

    const prog = heidenhainAstToProgram(parseHeidenhainToAst(src));
    // LBL 1 and LBL 2 are inline labels (no LBL 0), LBL 10 is a subroutine
    expect(prog.subroutines.map((s) => s.id)).toEqual([10]);
    expect(prog.main.filter((op) => op.type === 'label').map((op) => op.type === 'label' && op.id)).toEqual([
      1,
      2,
    ]);
    expect(prog.main.some((op) => op.type === 'if_goto' && op.op === '<' && op.targetLabel === 1)).toBe(true);
    expect(
      prog.main.some((op) => op.type === 'sub_call' && op.target === 2 && op.sectionRepeat === true),
    ).toBe(true);
    expect(prog.main.some((op) => op.type === 'pole')).toBe(true);
    expect(prog.main.some((op) => op.type === 'polar_linear')).toBe(true);
    expect(prog.main.some((op) => op.type === 'polar_arc')).toBe(true);
    expect(prog.main.filter((op) => op.type === 'transform')).toHaveLength(3);

    // Emit back to Heidenhain Klartext and re-parse with zero warnings
    const emitted = emitHeidenhainFromProgram(prog);
    expect(emitted.warnings).toHaveLength(0);
    expect(emitted.code).toContain('CYCL DEF 7.0 DATUM SHIFT');
    expect(emitted.code).toContain('CYCL DEF 8.0 MIRRORING');
    expect(emitted.code).toContain('CYCL DEF 8.1 X');
    expect(emitted.code).toContain('CYCL DEF 10.0 ROTATION');
    expect(emitted.code).toContain('CYCL DEF 10.1 ROT+45');
    expect(emitted.code).toContain('CC X+30 Y+30');
    expect(emitted.code).toContain('LP PR+15 PA+0 R0 FMAX');
    expect(emitted.code).toContain('CP IPA+90 IZ-2 DR+ R0 F400');
    expect(emitted.code).toContain('FN 12: IF Q1 LT +3 GOTO LBL 1');
    expect(emitted.code).toContain('CALL LBL 2 REP 2');

    const reparsedAst = parseHeidenhainToAst(emitted.code);
    expect(reparsedAst.warnings).toHaveLength(0);

    // Compiling transforms to RS274 triggers automatic flattening with warning
    const rs = compileHeidenhainToRs274(src, 'structured');
    expect(rs.usedMode).toBe('flattened');
    expect(rs.fellBack).toBe(true);
    expect(rs.warnings.some((w) => /transform/i.test(w))).toBe(true);
  });

  it('resolves CHF chamfer, RND corner rounding, CT tangential arc, and APPR LT / DEP LT moves', () => {
    const src = [
      '0 BEGIN PGM CONTOUR_FEATURES MM',
      '1 TOOL CALL 1 Z S6000',
      '2 L X+0 Y+0 Z+5 R0 FMAX',
      '3 L Z-2 R0 F200',
      '4 APPR LT X+10 Y+10 LEN+5 RL F400',
      '5 L X+50 Y+10 F400',
      '6 CHF 5',
      '7 L X+50 Y+50 F400',
      '8 RND R8 F300',
      '9 L X+10 Y+50 F400',
      '10 CT X+10 Y+30 F400',
      '11 DEP LT LEN+5 F400',
      '12 END PGM CONTOUR_FEATURES MM',
    ].join('\n');

    const ast = parseHeidenhainToAst(src);
    expect(ast.warnings).toHaveLength(0);
    expect(ast.statements.some((s) => s.type === 'chamfer')).toBe(true);
    expect(ast.statements.some((s) => s.type === 'round_corner')).toBe(true);
    expect(ast.statements.some((s) => s.type === 'tangential_arc')).toBe(true);
    expect(ast.statements.some((s) => s.type === 'approach' && s.mode === 'LT')).toBe(true);
    expect(ast.statements.some((s) => s.type === 'depart' && s.mode === 'LT')).toBe(true);

    const res = parseHeidenhainToIgm(src);
    expect(res.warnings).toHaveLength(0);
    const segs = res.document.layers[0]!.segments;

    // Chamfer between (10,10)->(50,10) and (50,10)->(50,50) trims corner to (45,10)->(50,15)
    const chfSeg = segs.find(
      (s) =>
        s.type === 'line' &&
        Math.abs(s.start.x - 45) < 1e-3 &&
        Math.abs(s.start.y - 10) < 1e-3 &&
        Math.abs(s.end.x - 50) < 1e-3 &&
        Math.abs(s.end.y - 15) < 1e-3,
    );
    expect(chfSeg).toBeDefined();

    // Rounding R8 between (50,15)->(50,50) and (50,50)->(10,50) creates CCW arc (50,42)->(42,50) centered at (42,42)
    const arcs = segs.filter((s) => s.type === 'arc');
    expect(arcs.length).toBeGreaterThanOrEqual(2);
    const rndArc = arcs[0]!;
    if (rndArc.type === 'arc') {
      expect(rndArc.start.x).toBeCloseTo(50, 3);
      expect(rndArc.start.y).toBeCloseTo(42, 3);
      expect(rndArc.end.x).toBeCloseTo(42, 3);
      expect(rndArc.end.y).toBeCloseTo(50, 3);
      expect(rndArc.center.x).toBeCloseTo(42, 3);
      expect(rndArc.center.y).toBeCloseTo(42, 3);
      expect(rndArc.clockwise).toBe(false);
    }

    // CT tangential arc from (10,50) with incoming tangent (-1,0) to (10,30) => CCW semicircle centered at (10,40)
    const ctArc = arcs[1]!;
    if (ctArc.type === 'arc') {
      expect(ctArc.center.x).toBeCloseTo(10, 3);
      expect(ctArc.center.y).toBeCloseTo(40, 3);
      expect(ctArc.end.x).toBeCloseTo(10, 3);
      expect(ctArc.end.y).toBeCloseTo(30, 3);
      expect(ctArc.clockwise).toBe(false);
    }

    // DEP LT departs tangentially from CT end (10,30) along (+1,0) by LEN 5 => (15,30) with comp cleared
    const lastSeg = segs[segs.length - 1]!;
    expect(lastSeg.type).toBe('line');
    expect(lastSeg.end.x).toBeCloseTo(15, 3);
    expect(lastSeg.end.y).toBeCloseTo(30, 3);
    expect(lastSeg.comp).toBeUndefined();
  });

  it('resolves RND corner rounding between Arc->Line, Line->Arc, and Arc->Arc', () => {
    // 1. Arc -> RND -> Line (external CCW fillet, opposite sense to DR- arc)
    // Circle center (50,50) R=30, from (50,80) CW to (80,50), then RND R5, then L X+110 Y+50
    const arcToLineSrc = [
      '0 BEGIN PGM ARC_RND_LINE MM',
      '1 TOOL CALL 1 Z S1000',
      '2 L X+50 Y+80 Z+5 R0 FMAX',
      '3 L Z-2 R0 F200',
      '4 CC X+50 Y+50',
      '5 C X+80 Y+50 DR- R0 F500',
      '6 RND R5 F200',
      '7 L X+110 Y+50 R0 F500',
      '8 END PGM ARC_RND_LINE MM',
    ].join('\n');

    const res1 = parseHeidenhainToIgm(arcToLineSrc);
    const segs1 = res1.document.layers.flatMap((l) => l.segments);
    const arcs1 = segs1.filter((s) => s.type === 'arc');
    expect(arcs1).toHaveLength(2);

    const trimmedArc = arcs1[0]!;
    const filletArc = arcs1[1]!;
    if (trimmedArc.type === 'arc' && filletArc.type === 'arc') {
      const expectedCx = 50 + Math.sqrt(1200); // ~84.6410
      expect(filletArc.clockwise).toBe(false); // CCW fillet
      expect(filletArc.center.x).toBeCloseTo(expectedCx, 3);
      expect(filletArc.center.y).toBeCloseTo(55, 3);
      expect(filletArc.end.x).toBeCloseTo(expectedCx, 3);
      expect(filletArc.end.y).toBeCloseTo(50, 3);
      expect(filletArc.feedRate).toBe(200);
      // Trimmed original arc ends exactly where fillet starts, on R=30 circle
      expect(trimmedArc.end.x).toBeCloseTo(filletArc.start.x, 4);
      expect(trimmedArc.end.y).toBeCloseTo(filletArc.start.y, 4);
      expect(Math.hypot(trimmedArc.end.x - 50, trimmedArc.end.y - 50)).toBeCloseTo(30, 4);
      expect(Math.hypot(filletArc.start.x - filletArc.center.x, filletArc.start.y - filletArc.center.y)).toBeCloseTo(5, 4);
    }

    // 2. Arc -> RND -> Line (internal CW fillet, same sense as DR- arc)
    const arcToLineInternalSrc = [
      '0 BEGIN PGM ARC_RND_INT MM',
      '1 TOOL CALL 1 Z S1000',
      '2 L X+50 Y+80 Z-2 R0 F500',
      '3 CC X+50 Y+50',
      '4 C X+80 Y+50 DR- R0 F500',
      '5 RND R5 F200',
      '6 L X+50 Y+50 R0 F500',
      '7 END PGM ARC_RND_INT MM',
    ].join('\n');

    const res2 = parseHeidenhainToIgm(arcToLineInternalSrc);
    const arcs2 = res2.document.layers.flatMap((l) => l.segments).filter((s) => s.type === 'arc');
    expect(arcs2).toHaveLength(2);
    if (arcs2[1]!.type === 'arc') {
      const expectedCx = 50 + Math.sqrt(600); // ~74.4949
      expect(arcs2[1]!.clockwise).toBe(true); // CW fillet
      expect(arcs2[1]!.center.x).toBeCloseTo(expectedCx, 3);
      expect(arcs2[1]!.center.y).toBeCloseTo(55, 3);
    }

    // 3. Line -> RND -> Arc
    const lineToArcSrc = [
      '0 BEGIN PGM LINE_RND_ARC MM',
      '1 TOOL CALL 1 Z S1000',
      '2 L X+110 Y+50 Z-2 R0 F500',
      '3 L X+80 Y+50 R0 F500',
      '4 RND R5 F200',
      '5 CC X+50 Y+50',
      '6 C X+50 Y+80 DR+ R0 F500',
      '7 END PGM LINE_RND_ARC MM',
    ].join('\n');

    const res3 = parseHeidenhainToIgm(lineToArcSrc);
    const arcs3 = res3.document.layers.flatMap((l) => l.segments).filter((s) => s.type === 'arc');
    expect(arcs3).toHaveLength(2); // RND fillet + trimmed C arc
    if (arcs3[0]!.type === 'arc' && arcs3[1]!.type === 'arc') {
      expect(arcs3[0]!.clockwise).toBe(true);
      expect(arcs3[0]!.end.x).toBeCloseTo(arcs3[1]!.start.x, 4);
      expect(arcs3[0]!.end.y).toBeCloseTo(arcs3[1]!.start.y, 4);
      expect(Math.hypot(arcs3[1]!.start.x - 50, arcs3[1]!.start.y - 50)).toBeCloseTo(30, 4);
    }

    // 4. Already-tangent Arc -> RND -> Line produces no extra fillet arc
    const tangentSrc = [
      '0 BEGIN PGM TANGENT_RND MM',
      '1 TOOL CALL 1 Z S1000',
      '2 L X+50 Y+80 Z-2 R0 F500',
      '3 CC X+50 Y+50',
      '4 C X+80 Y+50 DR- R0 F500',
      '5 RND R5 F200',
      '6 L X+80 Y+10 R0 F500',
      '7 END PGM TANGENT_RND MM',
    ].join('\n');
    const res4 = parseHeidenhainToIgm(tangentSrc);
    const arcs4 = res4.document.layers.flatMap((l) => l.segments).filter((s) => s.type === 'arc');
    expect(arcs4).toHaveLength(1);
  });

  it('handles TNC 155 bare R/F/M placeholders, CALL LBL REP 5 / 5, IROT+60, and RND with CC in between', () => {
    const src = [
      '0 BEGIN PGM 99 MM',
      '1 TOOL DEF 1 L+0.000 R+3.000',
      '2 TOOL CALL 1 Z S 4.000',
      '3 L X+30.000 Y+0.000 Z+5.000 R0 F9999 M',
      '4 LBL 1',
      '5 L X+30.000 Y+0.000 R0 F M08',
      '6 L Z-6.000 R F200 M',
      '7 L X+40.298 Y-15.000 RL F M',
      '8 CC x+0.000 Y+0.000',
      '9 C X+41.821 Y-10.000 DR+ R F M',
      '10 RND R2.500',
      '11 L X+48.224 R F M',
      '12 CC X+0.000 Y+0.000',
      '13 C X+48.224 Y+10.000 DR+ R F M',
      '14 L X+41.821 R F M',
      '15 RND R2.500',
      '16 CC x+0.000 Y+0.000',
      '17 C X+40.298 Y+15.000 DR+ R F M',
      '18 L Z+2.000 R F9999 M',
      '19 L X+30.000 Y+0.000 R0 F M',
      '20 CYCL DEF 10.0 VRIDNING',
      '21 CYCL DEF 10.1 IROT+60.000',
      '22 LBL 0',
      '23 CALL LBL 1 REP 5 / 5',
      '24 L Z+5.000 R F2000 M05',
      '25 L Z+100.000 R0 F9999 M',
      '26 END PGM 99 MM',
    ].join('\n');

    const ast = parseHeidenhainToAst(src);
    expect(ast.warnings).toHaveLength(0);

    // Line 5 (`R0 F M08`) must NOT eat M08 as feed rate
    const line5 = ast.statements.find((s) => s.type === 'linear' && s.line === 6);
    expect(line5?.type).toBe('linear');
    if (line5?.type === 'linear') {
      expect(line5.mCodes).toContain(8);
      expect(line5.feedRate).toBeUndefined();
    }

    // Line 23 (`CALL LBL 1 REP 5 / 5`) must parse repeat = 5 (not 5 / 5 = 1)
    const callLbl = ast.statements.find((s) => s.type === 'call_label');
    expect(callLbl?.type).toBe('call_label');
    if (callLbl?.type === 'call_label') {
      expect(callLbl.repeat).toEqual({ type: 'number', value: 5 });
    }

    const res = parseHeidenhainToIgm(src);
    expect(res.warnings).toHaveLength(0);
    const segs = res.document.layers.flatMap((l) => l.segments);
    const arcs = segs.filter((s) => s.type === 'arc');
    // Each of the 6 rotated passes has 3 main arcs + 2 RND fillet arcs = 5 arcs => 30 arcs total
    expect(arcs).toHaveLength(30);
    // 6-fold symmetric around origin (0,0) with outer radius ~49.25 mm
    expect(res.document.bounds.min.x).toBeLessThan(-45);
    expect(res.document.bounds.max.x).toBeGreaterThan(45);
    expect(res.document.bounds.min.y).toBeLessThan(-45);
    expect(res.document.bounds.max.y).toBeGreaterThan(45);
  });

  it('parses, converts, evaluates, and round-trips CYCL DEF 207 (tap), 201 (bore), 253 (slot), 221 (hole_grid), 9 (dwell), 11 (scale), and M7/M8/M9 coolant', () => {
    expect(HEIDENHAIN_KLARTEXT_CAPABILITIES.cycles).toEqual(
      expect.arrayContaining(['tap', 'bore', 'slot', 'hole_grid']),
    );

    const src = [
      '0 BEGIN PGM NEW_CYCLES MM',
      '1 TOOL CALL 1 Z S1000',
      '2 M8',
      '3 CYCL DEF 11.0 SCALING',
      '4 CYCL DEF 11.1 SCL+1',
      '5 CYCL DEF 9.0 DWELL TIME',
      '6 CYCL DEF 9.1 DWELL 1.5',
      '7 CYCL CALL',
      '8 CYCL DEF 207 RIGID TAPPING',
      '  Q200=+2',
      '  Q201=-12',
      '  Q239=+1.25',
      '  Q203=+0',
      '  Q204=+10',
      '9 L X+20 Y+20 R0 FMAX M99',
      '10 CYCL DEF 201 REAMING',
      '  Q200=+2',
      '  Q201=-15',
      '  Q206=+150',
      '  Q211=+0.5',
      '  Q208=+300',
      '  Q203=+0',
      '  Q204=+10',
      '11 L X+40 Y+20 R0 FMAX M99',
      '12 CYCL DEF 253 SLOT MILLING',
      '  Q218=+30',
      '  Q219=+10',
      '  Q224=+0',
      '  Q200=+2',
      '  Q201=-6',
      '  Q202=+3',
      '  Q203=+0',
      '  Q206=+120',
      '  Q207=+400',
      '13 L X+60 Y+40 R0 FMAX M99',
      '14 CYCL DEF 200 DRILLING',
      '  Q200=+2',
      '  Q201=-8',
      '  Q202=+4',
      '  Q203=+0',
      '  Q206=+200',
      '15 CYCL DEF 221 CARTESIAN PATTERN',
      '  Q225=+10',
      '  Q226=+60',
      '  Q237=+15',
      '  Q238=+12',
      '  Q242=+3',
      '  Q243=+2',
      '  Q224=+0',
      '16 CYCL CALL',
      '17 M9',
      '18 END PGM NEW_CYCLES MM',
    ].join('\n');

    const ast = parseHeidenhainToAst(src);
    expect(ast.warnings).toHaveLength(0);

    const prog = heidenhainAstToProgram(ast);
    expect(prog.main.some((op) => op.type === 'coolant' && op.mode === 'flood')).toBe(true);
    expect(prog.main.some((op) => op.type === 'coolant' && op.mode === 'off')).toBe(true);
    expect(prog.main.some((op) => op.type === 'transform' && op.kind === 'scale')).toBe(true);
    expect(prog.main.some((op) => op.type === 'dwell')).toBe(true);

    const cycleKinds = prog.main
      .filter((op) => op.type === 'cycle')
      .map((op) => (op.type === 'cycle' ? op.cycle.kind : ''));
    expect(cycleKinds).toEqual(['tap', 'bore', 'slot', 'hole_grid']);

    // Evaluate cleanly to IGM segments
    const evaluated = parseHeidenhainToIgm(src);
    expect(evaluated.warnings).toHaveLength(0);
    expect(evaluated.document.layers[0]!.segments.length).toBeGreaterThan(10);

    // Round-trip back to Klartext and re-parse with zero warnings
    const emitted = emitHeidenhainFromProgram(prog);
    expect(emitted.warnings).toHaveLength(0);
    expect(emitted.code).toContain('M8');
    expect(emitted.code).toContain('M9');
    expect(emitted.code).toContain('CYCL DEF 11.0 SCALING');
    expect(emitted.code).toContain('CYCL DEF 9.0 DWELL TIME');
    expect(emitted.code).toContain('CYCL DEF 207 RIGID TAPPING');
    expect(emitted.code).toContain('CYCL DEF 201 REAMING');
    expect(emitted.code).toContain('CYCL DEF 253 SLOT MILLING');
    expect(emitted.code).toContain('CYCL DEF 221 CARTESIAN PATTERN');

    const reparsedAst = parseHeidenhainToAst(emitted.code);
    expect(reparsedAst.warnings).toHaveLength(0);
    const reparsedProg = heidenhainAstToProgram(reparsedAst);
    const reparsedCycleKinds = reparsedProg.main
      .filter((op) => op.type === 'cycle')
      .map((op) => (op.type === 'cycle' ? op.cycle.kind : ''));
    expect(reparsedCycleKinds).toEqual(['tap', 'bore', 'slot', 'hole_grid']);
  });

  it('parses and evaluates iTNC 530 inline Q-parameter formulas with trig and math functions', () => {
    const src = [
      '0 BEGIN PGM FORMULA_TEST MM',
      '1 Q2 = 20',
      '2 Q1 = Q2 * SIN(30) + 5',
      '3 Q3 = SQRT(ABS(-16)) + COS(60) * 10',
      '4 L X+Q1 Y+Q3 Z+0 R0 F500',
      '5 END PGM FORMULA_TEST MM',
    ].join('\n');

    const ast = parseHeidenhainToAst(src);
    expect(ast.warnings).toHaveLength(0);

    const prog = heidenhainAstToProgram(ast);
    const q1Assign = prog.main.find((op) => op.type === 'param_assign' && op.target === 1);
    expect(q1Assign).toBeDefined();
    expect(q1Assign?.type === 'param_assign' && q1Assign.expr.type).toBe('binary');

    const res = parseHeidenhainToIgm(src);
    expect(res.warnings).toHaveLength(0);
    // Q1 = 20 * 0.5 + 5 = 15; Q3 = sqrt(16) + 0.5 * 10 = 9
    expect(res.qParams[1]).toBeCloseTo(15, 6);
    expect(res.qParams[3]).toBeCloseTo(9, 6);
    expect(res.document.bounds.max.x).toBeCloseTo(15, 4);
    expect(res.document.bounds.max.y).toBeCloseTo(9, 4);

    // Round-trip formula back through Klartext emitter & parser
    const emitted = emitHeidenhainFromProgram(prog);
    expect(emitted.warnings).toHaveLength(0);
    expect(emitted.code).toContain('SIN(30)');
    const reparsed = parseHeidenhainToIgm(emitted.code);
    expect(reparsed.warnings).toHaveLength(0);
    expect(reparsed.qParams[1]).toBeCloseTo(15, 6);
    expect(reparsed.qParams[3]).toBeCloseTo(9, 6);
  });

  it('deduplicates modal radius_comp/M3/F and preserves arc mCodes and M30 ordering on a kylskap.h-style program', () => {
    const src = [
      '0 BEGIN PGM KYLSKAP MM',
      '1 TOOL CALL 1 Z S2500',
      '2 L X+0 Y+0 Z+10 R0 FMAX M3',
      '3 L Z-2 R0 F100',
      '4 L X+10 Y+0 RR F100',
      '5 L X+40 Y+0 RR F100',
      '6 CC X+40 Y+10',
      '7 C X+50 Y+10 DR+ RR F100 M3',
      '8 L X+50 Y+30 RR F100',
      '9 L X+0 Y+30 R0 F100',
      '10 L Z+50 R0 FMAX M30',
      '11 END PGM KYLSKAP MM',
    ].join('\n');

    const prog = heidenhainAstToProgram(parseHeidenhainToAst(src));

    // Only one radius_comp:'right' on entering RR, and one radius_comp:'none' on returning to R0
    const compOps = prog.main.filter((op) => op.type === 'radius_comp');
    expect(compOps.map((op) => (op.type === 'radius_comp' ? op.mode : ''))).toEqual([
      'right',
      'none',
    ]);

    // Non-cycle mCodes preserved on C arc op
    const arcOp = prog.main.find((op) => op.type === 'arc');
    expect(arcOp).toBeDefined();
    if (arcOp && arcOp.type === 'arc') {
      expect(arcOp.mCodes).toEqual([3]);
    }

    // Re-emitting Klartext suppresses redundant F100 and redundant M3 on the arc, keeps M30 on retract
    const emittedHh = emitHeidenhainFromProgram(prog);
    expect(emittedHh.warnings).toHaveLength(0);
    const hhM3Matches = emittedHh.code.match(/\bM3\b/g) ?? [];
    expect(hhM3Matches).toHaveLength(1);
    const hhF100Matches = emittedHh.code.match(/\bF100\b/g) ?? [];
    expect(hhF100Matches).toHaveLength(1);
    expect(emittedHh.code).toContain('L Z+50 R0 FMAX M30');

    // Compiling to RS274: G42 emitted only once, M3 not spammed on arc, M30 stays after G0 Z50
    const compiled = compileHeidenhainToRs274(src, 'structured');
    expect(compiled.usedMode).toBe('structured');
    const g42Matches = compiled.gcode.match(/\bG42\b/g) ?? [];
    expect(g42Matches).toHaveLength(1);
    const m3Matches = compiled.gcode.match(/\bM3\b/g) ?? [];
    expect(m3Matches).toHaveLength(1);

    const g0Z50Idx = compiled.gcode.indexOf('G0 Z50');
    const m30Idx = compiled.gcode.indexOf('M30');
    expect(g0Z50Idx).toBeGreaterThan(-1);
    expect(m30Idx).toBeGreaterThan(g0Z50Idx);
  });

  it('parses legacy TNC 155 CYCL DEF 3.0 SLOT MILLING (3.4 X, 3.5 Y, 3.6 F) and lowers cleanly to RS274', () => {
    const src = [
      '0 BEGIN PGM PROGRAM MM',
      '1 TOOL CALL 1 Z',
      '2 L X+72.5 Y+130 R0 FMAX',
      '3 CYCL DEF 3.0 SLOT MILLING',
      '4 CYCL DEF 3.1 SET UP -10',
      '5 CYCL DEF 3.2 DEPTH -4',
      '6 CYCL DEF 3.3 PLNGNG -2 F120',
      '7 CYCL DEF 3.4 X 45',
      '8 CYCL DEF 3.5 Y 10',
      '9 CYCL DEF 3.6 F600',
      '10 CYCL CALL',
      '11 END PGM PROGRAM MM',
    ].join('\n');

    const prog = heidenhainAstToProgram(parseHeidenhainToAst(src));
    const slotOp = prog.main.find((op) => op.type === 'cycle' && op.cycle.kind === 'slot');
    expect(slotOp).toBeDefined();
    if (slotOp && slotOp.type === 'cycle' && slotOp.cycle.kind === 'slot') {
      expect(slotOp.cycle.length).toEqual({ type: 'number', value: 45 });
      expect(slotOp.cycle.width).toEqual({ type: 'number', value: 10 });
      expect(slotOp.cycle.plungeFeed).toEqual({ type: 'number', value: 120 });
      expect(slotOp.cycle.feed).toEqual({ type: 'number', value: 600 });
    }

    const compiled = compileHeidenhainToRs274(src, 'structured');
    expect(compiled.gcode).toContain('G1 Z-2 F120');
    expect(compiled.gcode).toContain('G3 X90 Y132 I0 J2');
    expect(compiled.gcode).toContain('G3 X55 Y128 I0 J-2');
    expect(compiled.gcode).not.toContain('J297');
  });

  it('passes the shared PluginDialect contract suite (Heidenhain Klartext)', () => {
    const res = verifyDialectContract(
      heidenhainDialect,
      '0 BEGIN PGM TEST MM\n1 L X+0 Y+0 Z+5 R0 FMAX\n2 L Z-2 F120\n3 L X+20 Y+0 F400\n4 CC X+20 Y+10\n5 C X+30 Y+10 DR+ F400\n6 L Z+5 R0 FMAX\n7 END PGM TEST MM',
    );
    expect(res.failures).toEqual([]);
    expect(res.passed).toBe(true);
  });
});

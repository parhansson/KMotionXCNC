import { describe, expect, it } from 'vitest';
import { type IgmProgram, numExpr } from '@kmxcnc/igm';
import { generatePocketIgm } from '@kmxcnc/cam-engine';
import {
  PluginRegistry,
  compileBetweenDialects,
  createExternalPluginSdk,
  verifyDialectContract,
} from '@kmxcnc/plugin-sdk';
import { emitRs274FromProgram, parseGcodeToProgram, rs274Plugin } from '@kmxcnc/dialect-rs274';
import createPrototrakPlugin, {
  PrototrakPostProcessor,
  emitPrototrakFromProgram,
  evaluatePrototrakToIgm,
  parsePrototrakToAst,
  prototrakAstToProgram,
} from './index.js';

const testSdk = createExternalPluginSdk({
  editor: {
    createStreamLanguage: (tokenizer, theme) => ({ tokenizer, theme }),
  },
});
const prototrakPlugin = createPrototrakPlugin(testSdk);
const prototrakDialect = prototrakPlugin.dialects![0]!;

function compilePrototrakToRs274(source: string, mode: 'structured' | 'flattened' = 'structured') {
  const registry = new PluginRegistry();
  registry.register(rs274Plugin);
  registry.register(prototrakPlugin);
  const res = compileBetweenDialects({
    source,
    fromDialect: 'prototrak',
    toDialect: 'gcode',
    pluginRegistry: registry,
    mode,
  });
  return { ...res, gcode: res.code };
}

describe('ProtoTRAK MX3 parser', () => {
  it('parses PN header, units, G100 drill, G101 mill, G102/G103 arcs, and M02 footer', () => {
    const src = [
      'PN1042 G21;',
      '(DRILL AND MILL TEST)',
      'N1 G100 XA10.0 YA20.0 ZR2.0 ZE-15.0 ZC5.0 FZ120 T1;',
      'N2 G101 XB0.0 YB0.0 ZB-3.0 XE50.0 YE0.0 ZE-3.0 ZR5.0 TC1 F400 T2;',
      'N3 G102 XB50.0 YB0.0 XE50.0 YE20.0 XC50.0 YC10.0 ZE-3.0 TC1 F400 T2;',
      'N4 G103 XB50.0 YB20.0 XE30.0 YE20.0 XC40.0 YC20.0 ZE-3.0 TC0 F400 T2;',
      'N5 M02;',
      '%',
    ].join('\n');

    const ast = parsePrototrakToAst(src);
    expect(ast.name).toBe('1042');
    expect(ast.units).toBe('mm');
    expect(ast.warnings).toEqual([]);
    expect(ast.statements.map((s) => s.type)).toEqual([
      'header',
      'comment',
      'position_drill',
      'mill',
      'arc',
      'arc',
      'program_end',
    ]);

    const drill = ast.statements[2];
    expect(drill?.type).toBe('position_drill');
    if (drill?.type === 'position_drill') {
      expect(drill.eventNumber).toBe(1);
      expect(drill.x).toBe(10);
      expect(drill.y).toBe(20);
      expect(drill.zRapid).toBe(2);
      expect(drill.zEnd).toBe(-15);
      expect(drill.zPeck).toBe(5);
      expect(drill.feedZ).toBe(120);
      expect(drill.tool).toBe(1);
    }

    const cwArc = ast.statements[4];
    expect(cwArc?.type).toBe('arc');
    if (cwArc?.type === 'arc') {
      expect(cwArc.clockwise).toBe(true);
      expect(cwArc.xCenter).toBe(50);
      expect(cwArc.yCenter).toBe(10);
      expect(cwArc.comp).toBe('left');
    }

    const ccwArc = ast.statements[5];
    expect(ccwArc?.type).toBe('arc');
    if (ccwArc?.type === 'arc') {
      expect(ccwArc.clockwise).toBe(false);
      expect(ccwArc.comp).toBe('none');
    }
  });

  it('parses G104 bolt hole, G105 rect pocket, G106 circ pocket, G107 frame, G108 repeat, G109 mirror', () => {
    const src = [
      'PN200 G20;',
      'N1 G104 XC0 YA0 R1.5 A0 NH6 ZR0.1 ZE-0.5 FZ5 T1;',
      'N2 G105 XB0 YB0 XE2.0 YE1.0 ZR0.1 ZE-0.25 ZC0.125 CR0.1 F10 T2;',
      'N3 G106 XC3.0 YC1.0 R0.75 ZR0.1 ZE-0.25 F10 T2;',
      'N4 G107 XB0 YB0 XE4.0 YE2.0 ZR0.1 ZE-0.2 TC1 F12 T2;',
      'N5 G108 FE1 LE1 K2 XO2.0 YO0.0;',
      'N6 G109 FE4 LE4 MX XA0;',
      'N7 M02;',
      '%',
    ].join('\n');

    const ast = parsePrototrakToAst(src);
    expect(ast.units).toBe('in');
    expect(ast.warnings).toEqual([]);
    expect(ast.statements.map((s) => s.type)).toEqual([
      'header',
      'bolt_hole',
      'rect_pocket',
      'circ_pocket',
      'frame',
      'repeat',
      'mirror',
      'program_end',
    ]);
  });
});

describe('ProtoTRAK MX3 evaluator & IgmProgram bridge', () => {
  it('evaluates metric contour + drill to IGM with dialect sourceRef', () => {
    const src = [
      'PNPART1 G21;',
      'N1 G100 XA10 YA10 ZR2 ZE-10 FZ150 T1;',
      'N2 G101 XB0 YB0 ZB-2 XE40 YE0 ZE-2 ZR5 F500 T2;',
      'N3 G102 XB40 YB0 XE40 YE20 XC40 YC10 ZE-2 F500 T2;',
      'N4 M02;',
      '%',
    ].join('\n');

    const ast = parsePrototrakToAst(src);
    const { document, warnings } = evaluatePrototrakToIgm(ast, testSdk);
    expect(warnings).toEqual([]);
    const segs = document.layers.flatMap((l) => l.segments);
    expect(segs.length).toBeGreaterThan(4);

    // Check drill reached Z=-10
    const drillBottom = segs.find(
      (s) => s.type === 'line' && s.kind === 'cut' && Math.abs(s.end.z - -10) < 1e-3,
    );
    expect(drillBottom).toBeDefined();
    expect(drillBottom?.sourceRef).toMatchObject({
      source: 'prototrak',
      key: '2',
      line: 2,
    });

    // Check CW arc segment at Z=-2
    const arcSeg = segs.find((s) => s.type === 'arc');
    expect(arcSeg).toBeDefined();
    if (arcSeg?.type === 'arc') {
      expect(arcSeg.clockwise).toBe(true);
      expect(arcSeg.center.x).toBeCloseTo(40, 3);
      expect(arcSeg.center.y).toBeCloseTo(10, 3);
      expect(arcSeg.end.x).toBeCloseTo(40, 3);
      expect(arcSeg.end.y).toBeCloseTo(20, 3);
    }
  });

  it('converts G20 inch coordinates to canonical mm in IGM', () => {
    const src = [
      'PNINCH G20;',
      'N1 G101 XB0 YB0 ZB-0.1 XE1.0 YE0 ZE-0.1 ZR0.2 F10 T1;',
      'N2 M02;',
      '%',
    ].join('\n');

    const { document } = evaluatePrototrakToIgm(parsePrototrakToAst(src), testSdk);
    const cutSeg = document.layers
      .flatMap((l) => l.segments)
      .find((s) => s.type === 'line' && s.kind === 'cut' && Math.abs(s.end.x - 25.4) < 0.01);
    expect(cutSeg).toBeDefined();
    expect(cutSeg?.end.z).toBeCloseTo(-2.54, 2);
  });

  it('evaluates G104 bolt hole circle, G105/G106 pockets, G108 repeat, and G109 mirror', () => {
    const src = [
      'PNFEATURES G21;',
      'N1 G104 XC0 YC0 R20 A0 NH4 ZR2 ZE-8 FZ100 T1;',
      'N2 G108 FE1 LE1 K1 XO50 YO0;',
      'N3 G105 XB0 YB0 XE20 YE10 ZR2 ZE-4 ZC2 F300 T2;',
      'N4 G106 XC30 YC30 R8 ZR2 ZE-3 F300 T2;',
      'N5 G102 XB10 YB0 XE10 YE10 XC10 YC5 ZE-2 F300 T2;',
      'N6 G109 FE5 LE5 MX XA0;',
      'N7 M02;',
      '%',
    ].join('\n');

    const ast = parsePrototrakToAst(src);
    const prog = prototrakAstToProgram(ast);
    const cycles = prog.main.filter((op) => op.type === 'cycle');
    // N1 bolt_circle + N2 repeated bolt_circle + N3 rect_pocket + N4 circ_pocket
    expect(cycles.map((op) => (op.type === 'cycle' ? op.cycle.kind : ''))).toEqual([
      'bolt_circle',
      'bolt_circle',
      'rect_pocket',
      'circ_pocket',
    ]);

    // Check mirrored arc flipped CW -> CCW
    const arcs = prog.main.filter((op) => op.type === 'arc');
    const mirroredArc = arcs[arcs.length - 1];
    expect(mirroredArc?.type).toBe('arc');
    if (mirroredArc?.type === 'arc') {
      expect(mirroredArc.clockwise).toBe(false);
    }

    const { document, warnings } = evaluatePrototrakToIgm(ast, testSdk);
    expect(warnings).toEqual([]);
    expect(document.layers.flatMap((l) => l.segments).length).toBeGreaterThan(20);
  });

  it('produces semantic bolt_circle, rect_pocket, and circ_pocket cycles (with mirror transforms)', () => {
    const src = [
      'PNCYCLES G21;',
      'N1 G104 XC10 YC20 R15 A30 NH6 ZR2 ZE-10 ZC3 FZ120 T1;',
      'N2 G109 FE1 LE1 MX XA0;',
      'N3 G105 XB0 YB0 XE40 YE20 ZR2 ZE-6 ZC2 CR3 D2 F350 FZ100 T2;',
      'N4 G106 XC50 YC25 R12 ZR2 ZE-5 ZC2.5 D1 F400 FZ110 T2;',
      'N5 M02;',
      '%',
    ].join('\n');

    const prog = prototrakAstToProgram(parsePrototrakToAst(src));
    const cycles = prog.main
      .filter((op): op is Extract<typeof op, { type: 'cycle' }> => op.type === 'cycle')
      .map((op) => op.cycle);

    expect(cycles.map((c) => c.kind)).toEqual([
      'bolt_circle',
      'bolt_circle',
      'rect_pocket',
      'circ_pocket',
    ]);

    const bc = cycles[0]!;
    if (bc.kind === 'bolt_circle') {
      expect(bc.centerX).toEqual({ type: 'number', value: 10 });
      expect(bc.centerY).toEqual({ type: 'number', value: 20 });
      expect(bc.radius).toEqual({ type: 'number', value: 15 });
      expect(bc.startAngleDeg).toEqual({ type: 'number', value: 30 });
      expect(bc.holeCount).toEqual({ type: 'number', value: 6 });
      expect(bc.angleStepDeg).toBeUndefined();
      expect(bc.drill.kind).toBe('peck_drill');
      if (bc.drill.kind === 'peck_drill') {
        expect(bc.drill.peckDepth).toEqual({ type: 'number', value: 3 });
        expect(bc.drill.depth).toEqual({ type: 'number', value: -10 });
      }
    }

    // Mirrored across X=0: centerX becomes -10, startAngle = 180 - 30 = 150, angleStep = -60
    const bcMirrored = cycles[1]!;
    if (bcMirrored.kind === 'bolt_circle') {
      expect(bcMirrored.centerX).toEqual({ type: 'number', value: -10 });
      expect(bcMirrored.centerY).toEqual({ type: 'number', value: 20 });
      expect(bcMirrored.startAngleDeg).toEqual({ type: 'number', value: 150 });
      expect(bcMirrored.angleStepDeg).toEqual({ type: 'number', value: -60 });
    }

    const rp = cycles[2]!;
    if (rp.kind === 'rect_pocket') {
      expect(rp.centerX).toEqual({ type: 'number', value: 20 });
      expect(rp.centerY).toEqual({ type: 'number', value: 10 });
      expect(rp.lengthX).toEqual({ type: 'number', value: 40 });
      expect(rp.widthY).toEqual({ type: 'number', value: 20 });
      expect(rp.depth).toEqual({ type: 'number', value: -6 });
      expect(rp.stepDown).toEqual({ type: 'number', value: 2 });
      expect(rp.cornerRadius).toEqual({ type: 'number', value: 3 });
      expect(rp.clockwise).toBe(false);
    }

    const cp = cycles[3]!;
    if (cp.kind === 'circ_pocket') {
      expect(cp.centerX).toEqual({ type: 'number', value: 50 });
      expect(cp.centerY).toEqual({ type: 'number', value: 25 });
      expect(cp.radius).toEqual({ type: 'number', value: 12 });
      expect(cp.depth).toEqual({ type: 'number', value: -5 });
      expect(cp.stepDown).toEqual({ type: 'number', value: 2.5 });
      expect(cp.clockwise).toBe(true);
    }
  });

  it('round-trips bolt_circle, rect_pocket, and circ_pocket through emitPrototrakFromProgram', () => {
    const src = [
      'PNRT G21;',
      'N1 G104 XC10 YC20 R15 A45 NH6 ZR2 ZE-10 ZC3 FZ120 T1;',
      'N2 G105 XB0 YB0 XE40 YE20 ZR2 ZE-6 ZC2 CR3 D2 F350 FZ100 T2;',
      'N3 G106 XC50 YC25 R12 ZR2 ZE-5 ZC2.5 D1 F400 FZ110 T2;',
      'N4 M02;',
      '%',
    ].join('\n');

    const prog = prototrakAstToProgram(parsePrototrakToAst(src));
    const emitted = emitPrototrakFromProgram(prog, {}, testSdk);
    expect(emitted.warnings).toEqual([]);
    expect(emitted.code).toContain(
      'G104 XC10.000 YC20.000 R15.000 A45 H6 ZR2.000 ZE-10.000 ZC3.000 FZ120 T1;',
    );
    expect(emitted.code).toContain(
      'G105 XB0.000 YB0.000 XE40.000 YE20.000 ZR2.000 ZE-6.000 ZC2.000 CR3.000 D2 F350 FZ100 T2;',
    );
    expect(emitted.code).toContain(
      'G106 XC50.000 YC25.000 R12.000 ZR2.000 ZE-5.000 ZC2.500 D1 F400 FZ110 T2;',
    );

    // Re-parse emitted MX3 and verify identical semantic cycles
    const reparsed = prototrakAstToProgram(parsePrototrakToAst(emitted.code));
    expect(reparsed.warnings).toBeUndefined();
    const kinds = reparsed.main
      .filter((op) => op.type === 'cycle')
      .map((op) => (op.type === 'cycle' ? op.cycle.kind : ''));
    expect(kinds).toEqual(['bolt_circle', 'rect_pocket', 'circ_pocket']);
  });

  it('compiles G104 bolt_circle to G81/G83 and G105/G106 pockets to G1/G2/G3 in RS274', () => {
    const src = [
      'PNLOWER G21;',
      'N1 G104 XC0 YC0 R20 A0 NH4 ZR2 ZE-8 FZ100 T1;',
      'N2 G104 XC50 YC0 R15 A0 NH4 ZR2 ZE-12 ZC4 FZ100 T1;',
      'N3 G105 XB0 YB0 XE20 YE10 ZR2 ZE-4 ZC2 CR2 D1 F300 FZ100 T2;',
      'N4 G106 XC30 YC30 R10 ZR2 ZE-3 D2 F300 FZ100 T2;',
      'N5 M02;',
      '%',
    ].join('\n');

    const res = compilePrototrakToRs274(src, 'structured');
    expect(res.fellBack).toBe(false);
    expect(res.gcode).toContain('G81');
    expect(res.gcode).toContain('G83');
    expect(res.gcode).toContain('G1');
    expect(res.gcode).toContain('G2');
    expect(res.gcode).toContain('G3');
  });
});

describe('ProtoTRAK MX3 <-> RS274 transpilation & round-trip', () => {
  it('transpiles MX3 to structured RS274 preserving G83 peck drill, G2 arc, and lineMap', () => {
    const src = [
      'PN100 G21;',
      'N1 G100 XA15 YA25 ZR2 ZE-12 ZC4 FZ120 T1;',
      'N2 G101 XB0 YB0 ZB-2 XE30 YE0 ZE-2 ZR5 F400 T2;',
      'N3 G102 XB30 YB0 XE30 YE20 XC30 YC10 ZE-2 F400 T2;',
      'N4 M02;',
      '%',
    ].join('\n');

    const res = compilePrototrakToRs274(src, 'structured');
    expect(res.requestedMode).toBe('structured');
    expect(res.usedMode).toBe('structured');
    expect(res.fellBack).toBe(false);
    expect(res.warnings).toEqual([]);
    expect(res.gcode).toContain('G21');
    expect(res.gcode).toContain('G83');
    expect(res.gcode).toContain('G2');
    expect(Object.keys(res.lineMap).length).toBeGreaterThan(0);

    const flatRes = compilePrototrakToRs274(src, 'flattened');
    expect(flatRes.requestedMode).toBe('flattened');
    expect(flatRes.usedMode).toBe('flattened');
    expect(flatRes.fellBack).toBe(false);
    expect(flatRes.gcode).not.toContain('G83');
  });

  it('converts RS274 (with G83, G1, G2) to ProtoTRAK MX3 and back preserving peck drill', () => {
    const gcode = [
      'G21 G90 G17',
      'T1 M6',
      'G83 X10 Y20 Z-12 R2 Q4 F120',
      'G80',
      'T2 M6',
      'G0 X0 Y0 Z5',
      'G1 Z-2 F150',
      'G1 X40 Y0 F400',
      'G2 X40 Y20 I0 J10 F400',
      'M30',
    ].join('\n');

    const prog = parseGcodeToProgram(gcode, { programName: 'DEMO' });
    const mx3 = emitPrototrakFromProgram(prog, {}, testSdk);
    expect(mx3.code).toContain('PNDEMO G21;');
    expect(mx3.code).toContain('G100 XA10.000 YA20.000 ZR2.000 ZE-12.000 ZC4.000 FZ120 T1;');
    expect(mx3.code).toContain('G101 XB0.000 YB0.000 ZB-2.000 XE40.000 YE0.000 ZE-2.000');
    expect(mx3.code).toContain('G102 XB40.000 YB0.000 XE40.000 YE20.000 XC40.000 YC10.000');
    expect(mx3.code).toContain('M02;');
    expect(mx3.code.trimEnd().endsWith('%')).toBe(true);

    // Round-trip back to RS274 via IgmProgram
    const roundTripProg = prototrakDialect.parseToProgram!(mx3.code);
    const backToGcode = emitRs274FromProgram(roundTripProg);
    expect(backToGcode.code).toContain('G83');
    expect(backToGcode.code).toContain('G2');
  });

  it('lowers RS274 subroutines (O10/M98) cleanly into sequential ProtoTRAK MX3 events', () => {
    const gcode = [
      'G21 G90 G17',
      'T2 M6',
      'G0 X0 Y0 Z5',
      'G1 Z-2 F150',
      'M98 P10 L2',
      'M30',
      'O10',
      'G91',
      'G1 X20 F400',
      'G90',
      'M99',
    ].join('\n');

    const prog = parseGcodeToProgram(gcode, { programName: 'SUBDEMO' });
    const mx3 = emitPrototrakFromProgram(prog, {}, testSdk);
    expect(mx3.code).toContain('PNSUBDEMO G21;');
    expect(mx3.code).toContain('G101 XB0.000 YB0.000 ZB-2.000 XE20.000 YE0.000 ZE-2.000');
    expect(mx3.code).toContain('G101 XB20.000 YB0.000 ZB-2.000 XE40.000 YE0.000 ZE-2.000');
    expect(mx3.warnings.length).toBeGreaterThan(0);
  });

  it('preserves G20 inch units when emitting ProtoTRAK MX3 from an inch program', () => {
    const gcode = [
      'G20 G90',
      'G0 X0 Y0 Z0.2',
      'G1 Z-0.1 F5',
      'G1 X1.5 Y0 F15',
      'M2',
    ].join('\n');

    const prog = parseGcodeToProgram(gcode, { programName: 'INCHPART' });
    const mx3 = emitPrototrakFromProgram(prog, {}, testSdk);
    expect(mx3.code).toContain('PNINCHPART G20;');
    expect(mx3.code).toContain('XE1.5000');
  });
});

describe('ProtoTRAK MX3 plugin & postprocessor integration', () => {
  it('registers in PluginRegistry, detects .mx3 and .cam files, and postprocesses IGM', () => {
    const reg = new PluginRegistry();
    reg.register(prototrakPlugin);

    expect(reg.detectDialect('part.mx3')?.id).toBe('prototrak');
    expect(reg.detectDialect('BRACKET.MX3')?.id).toBe('prototrak');
    expect(reg.detectDialect('job.cam')?.id).toBe('prototrak');
    expect(reg.getPostProcessors().some((p) => p.id === 'prototrak')).toBe(true);

    // Editor language extension builds cleanly for both themes
    expect(prototrakDialect.editorLanguage?.('dark')).toBeTruthy();
    expect(prototrakDialect.editorLanguage?.('light')).toBeTruthy();

    // Postprocess an IGM document directly to MX3
    const { document } = prototrakDialect.parseToIgm(
      'PNBOX G21;\nN1 G101 XB0 YB0 ZB-1 XE10 YE0 ZE-1 ZR5 F500 T1;\nN2 M02;\n%',
    );
    const post = new PrototrakPostProcessor(testSdk);
    const out = post.generate(document, { unit: 'mm', feedRate: 500 });
    expect(out).toContain('G21;');
    expect(out).toContain('G101');
    expect(out).toContain('M02;');
  });
});

describe('ProtoTRAK MX3 Wave 2 semantic cycles, CR blending, spindle/coolant/dwell, and hole_grid', () => {
  it('round-trips G107 rectangular and circular frames as semantic cycles and lowers to RS274', () => {
    const src = [
      'PNFRAME G21;',
      'N1 G107 XB0 YB0 XE40 YE20 ZR2 ZE-6 ZC2 CR3 D1 TC1 F350 FZ100 T2;',
      'N2 G107 XC60 YC15 R12 ZR2 ZE-5 ZC2.5 D2 TC2 F400 FZ120 T2;',
      'N3 G109 FE1 LE1 MX XA0;',
      'N4 M02;',
      '%',
    ].join('\n');

    const prog = prototrakAstToProgram(parsePrototrakToAst(src));
    const cycles = prog.main
      .filter((op): op is Extract<typeof op, { type: 'cycle' }> => op.type === 'cycle')
      .map((op) => op.cycle);

    expect(cycles.map((c) => c.kind)).toEqual(['frame', 'frame', 'frame']);

    const rectFrame = cycles[0]!;
    if (rectFrame.kind === 'frame') {
      expect(rectFrame.shape).toBe('rect');
      expect(rectFrame.centerX).toEqual(numExpr(20));
      expect(rectFrame.centerY).toEqual(numExpr(10));
      expect(rectFrame.lengthX).toEqual(numExpr(40));
      expect(rectFrame.widthY).toEqual(numExpr(20));
      expect(rectFrame.cornerRadius).toEqual(numExpr(3));
      expect(rectFrame.depth).toEqual(numExpr(-6));
      expect(rectFrame.stepDown).toEqual(numExpr(2));
      expect(rectFrame.clockwise).toBe(true);
      expect(rectFrame.comp).toBe('left');
    }

    const circFrame = cycles[1]!;
    if (circFrame.kind === 'frame') {
      expect(circFrame.shape).toBe('circle');
      expect(circFrame.centerX).toEqual(numExpr(60));
      expect(circFrame.centerY).toEqual(numExpr(15));
      expect(circFrame.radius).toEqual(numExpr(12));
      expect(circFrame.depth).toEqual(numExpr(-5));
      expect(circFrame.stepDown).toEqual(numExpr(2.5));
      expect(circFrame.clockwise).toBe(false);
      expect(circFrame.comp).toBe('right');
    }

    // Mirrored rect frame across X=0 flips centerX, clockwise, and comp
    const mirroredRect = cycles[2]!;
    if (mirroredRect.kind === 'frame') {
      expect(mirroredRect.shape).toBe('rect');
      expect(mirroredRect.centerX).toEqual(numExpr(-20));
      expect(mirroredRect.centerY).toEqual(numExpr(10));
      expect(mirroredRect.clockwise).toBe(false);
      expect(mirroredRect.comp).toBe('right');
    }

    // Emit back to .mx3 and verify native G107 events
    const emitted = emitPrototrakFromProgram(prog, {}, testSdk);
    expect(emitted.warnings).toEqual([]);
    expect(emitted.code).toContain(
      'G107 XB0.000 YB0.000 XE40.000 YE20.000 ZR2.000 ZE-6.000 ZC2.000 CR3.000 D1 TC1 F350 FZ100 T2;',
    );
    expect(emitted.code).toContain(
      'G107 XC60.000 YC15.000 R12.000 ZR2.000 ZE-5.000 ZC2.500 D2 TC2 F400 FZ120 T2;',
    );

    // Re-parse emitted .mx3 and verify semantic frame cycles are preserved
    const reparsed = prototrakAstToProgram(parsePrototrakToAst(emitted.code));
    const reparsedKinds = reparsed.main
      .filter((op) => op.type === 'cycle')
      .map((op) => (op.type === 'cycle' ? op.cycle.kind : ''));
    expect(reparsedKinds).toEqual(['frame', 'frame', 'frame']);

    // Lower to RS274
    const rs274 = compilePrototrakToRs274(src, 'structured');
    expect(rs274.fellBack).toBe(false);
    expect(rs274.gcode).toContain('G1');
    expect(rs274.gcode).toContain('G2');
    expect(rs274.gcode).toContain('G3');
  });

  it('parses, maps, and round-trips finishAllowance on G105 and G106 pockets', () => {
    const src = [
      'PNFIN G21;',
      'N1 G105 XB0 YB0 XE40 YE20 ZR2 ZE-6 ZC2 CR3 FC0.5 D1 F350 FZ100 T2;',
      'N2 G106 XC50 YC25 R12 ZR2 ZE-5 ZC2.5 FIN0.25 D2 F400 FZ110 T2;',
      'N3 G106 XC90 YC25 R10 ZR2 ZE-4 FINISH0.4 D1 F400 FZ110 T2;',
      'N4 M02;',
      '%',
    ].join('\n');

    const ast = parsePrototrakToAst(src);
    expect(ast.warnings).toEqual([]);
    const prog = prototrakAstToProgram(ast);
    const cycles = prog.main
      .filter((op): op is Extract<typeof op, { type: 'cycle' }> => op.type === 'cycle')
      .map((op) => op.cycle);

    expect(cycles).toHaveLength(3);
    if (cycles[0]?.kind === 'rect_pocket') {
      expect(cycles[0].finishAllowance).toEqual(numExpr(0.5));
    }
    if (cycles[1]?.kind === 'circ_pocket') {
      expect(cycles[1].finishAllowance).toEqual(numExpr(0.25));
    }
    if (cycles[2]?.kind === 'circ_pocket') {
      expect(cycles[2].finishAllowance).toEqual(numExpr(0.4));
    }

    const emitted = emitPrototrakFromProgram(prog, {}, testSdk);
    expect(emitted.warnings).toEqual([]);
    expect(emitted.code).toContain('FC0.500');
    expect(emitted.code).toContain('FC0.250');
    expect(emitted.code).toContain('FC0.400');

    const reparsed = prototrakAstToProgram(parsePrototrakToAst(emitted.code));
    const reparsedCycles = reparsed.main
      .filter((op): op is Extract<typeof op, { type: 'cycle' }> => op.type === 'cycle')
      .map((op) => op.cycle);
    if (reparsedCycles[0]?.kind === 'rect_pocket') {
      expect(reparsedCycles[0].finishAllowance).toEqual(numExpr(0.5));
    }
    if (reparsedCycles[1]?.kind === 'circ_pocket') {
      expect(reparsedCycles[1].finishAllowance).toEqual(numExpr(0.25));
    }
  });

  it('inserts tangent corner rounding arcs for G101 CR / CONRAD contour chains', () => {
    const src = [
      'PNCR G21;',
      'N1 G101 XB0 YB0 ZB-2 XE50 YE0 ZE-2 ZR5 CR5 F400 T1;',
      'N2 G101 XB50 YB0 XE50 YE30 ZE-2 CONRAD4 F400 T1;',
      'N3 G101 XB50 YB30 XE20 YE30 ZE-2 F400 T1;',
      'N4 M02;',
      '%',
    ].join('\n');

    const ast = parsePrototrakToAst(src);
    expect(ast.warnings).toEqual([]);
    const prog = prototrakAstToProgram(ast);
    expect(prog.warnings).toBeUndefined();

    const motionOps = prog.main.filter((op) => op.type === 'linear' || op.type === 'arc');
    // Z plunge + line1 (trimmed) + arc1 + line2 (trimmed) + arc2 + line3
    const xyMotion = motionOps.filter(
      (op) => op.type === 'arc' || (op.type === 'linear' && (op.axes.x !== undefined || op.axes.y !== undefined)),
    );
    expect(xyMotion.map((op) => op.type)).toEqual(['linear', 'arc', 'linear', 'arc', 'linear']);

    const numVal = (expr: { type: string; value?: number } | undefined) =>
      expr?.type === 'number' ? expr.value : undefined;

    // First line trimmed from (50,0) to (45,0)
    const line1 = xyMotion[0]!;
    if (line1.type === 'linear') {
      expect(numVal(line1.axes.x?.value)).toBeCloseTo(45, 6);
      expect(numVal(line1.axes.y?.value)).toBeCloseTo(0, 6);
    }
    // First arc: CCW from (45,0) to (50,5), center (45,5)
    const arc1 = xyMotion[1]!;
    if (arc1.type === 'arc') {
      expect(arc1.clockwise).toBe(false);
      expect(numVal(arc1.axes.x?.value)).toBeCloseTo(50, 6);
      expect(numVal(arc1.axes.y?.value)).toBeCloseTo(5, 6);
      expect(numVal(arc1.center?.x)).toBeCloseTo(45, 6);
      expect(numVal(arc1.center?.y)).toBeCloseTo(5, 6);
    }
    // Second line trimmed from (50,30) to (50,26)
    const line2 = xyMotion[2]!;
    if (line2.type === 'linear') {
      expect(numVal(line2.axes.x?.value)).toBeCloseTo(50, 6);
      expect(numVal(line2.axes.y?.value)).toBeCloseTo(26, 6);
    }
    // Second arc: CCW from (50,26) to (46,30), center (46,26)
    const arc2 = xyMotion[3]!;
    if (arc2.type === 'arc') {
      expect(arc2.clockwise).toBe(false);
      expect(numVal(arc2.axes.x?.value)).toBeCloseTo(46, 6);
      expect(numVal(arc2.axes.y?.value)).toBeCloseTo(30, 6);
      expect(numVal(arc2.center?.x)).toBeCloseTo(46, 6);
      expect(numVal(arc2.center?.y)).toBeCloseTo(26, 6);
    }
    // Third line ends at (20,30)
    const line3 = xyMotion[4]!;
    if (line3.type === 'linear') {
      expect(numVal(line3.axes.x?.value)).toBeCloseTo(20, 6);
      expect(numVal(line3.axes.y?.value)).toBeCloseTo(30, 6);
    }

    // Verify IGM evaluation succeeds cleanly with 2 arc segments
    const { document, warnings } = evaluatePrototrakToIgm(ast, testSdk);
    expect(warnings).toEqual([]);
    const arcs = document.layers.flatMap((l) => l.segments).filter((s) => s.type === 'arc');
    expect(arcs).toHaveLength(2);
  });

  it('round-trips spindle (M03/M05), coolant (M08/M09), and dwell (G04)', () => {
    const src = [
      'PNMISC G21;',
      'N1 M03 S1800;',
      'N2 M08;',
      'N3 G04 P1.5;',
      'N4 G100 XA10 YA20 ZR2 ZE-10 FZ120 T1;',
      'N5 M09;',
      'N6 M05;',
      'N7 M02;',
      '%',
    ].join('\n');

    const ast = parsePrototrakToAst(src);
    expect(ast.warnings).toEqual([]);
    const prog = prototrakAstToProgram(ast);

    expect(prog.main.some((op) => op.type === 'spindle' && op.state === 'cw')).toBe(true);
    expect(prog.main.some((op) => op.type === 'spindle' && op.state === 'off')).toBe(true);
    expect(prog.main.some((op) => op.type === 'coolant' && op.mode === 'flood')).toBe(true);
    expect(prog.main.some((op) => op.type === 'coolant' && op.mode === 'off')).toBe(true);
    expect(prog.main.some((op) => op.type === 'dwell')).toBe(true);

    const emitted = emitPrototrakFromProgram(prog, {}, testSdk);
    expect(emitted.warnings).toEqual([]);
    expect(emitted.code).toContain('M03 S1800;');
    expect(emitted.code).toContain('M08;');
    expect(emitted.code).toContain('G04 P1.5;');
    expect(emitted.code).toContain('M09;');
    expect(emitted.code).toContain('M05;');

    const reparsed = prototrakAstToProgram(parsePrototrakToAst(emitted.code));
    expect(reparsed.warnings).toBeUndefined();
    expect(reparsed.main.some((op) => op.type === 'spindle' && op.state === 'cw')).toBe(true);
    expect(reparsed.main.some((op) => op.type === 'coolant' && op.mode === 'flood')).toBe(true);
    expect(reparsed.main.some((op) => op.type === 'coolant' && op.mode === 'off')).toBe(true);
    expect(reparsed.main.some((op) => op.type === 'spindle' && op.state === 'off')).toBe(true);
  });

  it('emits hole_grid cycles as sequential G100 drill events', () => {
    const prog: IgmProgram = {
      version: 1,
      name: 'GRID1',
      units: 'mm',
      main: [
        { type: 'units', unit: 'mm' },
        { type: 'tool_change', tool: 3 },
        {
          type: 'cycle',
          cycle: {
            kind: 'hole_grid',
            startX: numExpr(10),
            startY: numExpr(20),
            spacingX: numExpr(15),
            spacingY: numExpr(10),
            countX: numExpr(2),
            countY: numExpr(3),
            drill: {
              kind: 'peck_drill',
              surfaceZ: numExpr(0),
              depth: numExpr(-12),
              retractZ: numExpr(2),
              peckDepth: numExpr(4),
              feed: numExpr(150),
            },
          },
        },
        { type: 'm_code', code: 2 },
      ],
      subroutines: [],
    };

    const emitted = emitPrototrakFromProgram(prog, {}, testSdk);
    expect(emitted.warnings).toEqual([]);
    const g100Lines = emitted.code.split('\n').filter((l) => l.includes('G100'));
    expect(g100Lines).toHaveLength(6);
    expect(g100Lines[0]).toContain('G100 XA10.000 YA20.000 ZR2.000 ZE-12.000 ZC4.000 FZ150 T3;');
    expect(g100Lines[1]).toContain('G100 XA25.000 YA20.000 ZR2.000 ZE-12.000 ZC4.000 FZ150 T3;');
    expect(g100Lines[5]).toContain('G100 XA25.000 YA40.000 ZR2.000 ZE-12.000 ZC4.000 FZ150 T3;');

    // Verify emitted MX3 re-parses cleanly with 6 peck_drill cycles
    const reparsed = prototrakAstToProgram(parsePrototrakToAst(emitted.code));
    const drills = reparsed.main.filter(
      (op) => op.type === 'cycle' && op.cycle.kind === 'peck_drill',
    );
    expect(drills).toHaveLength(6);
  });

  it('emits native G105/G106 pocket events in PrototrakPostProcessor from IGM semanticCycle layers', () => {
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

    const pp = new PrototrakPostProcessor(testSdk);
    const res = pp.generateResult(combined, { custom: { toolNumber: 2 } });
    expect(res.code).toContain('G105 XB25.000 YB20.000 XE55.000 YE40.000 ZR5.000 ZE-6.000 ZC2.000 CR4.000 D2 F400 FZ120 T2;');
    expect(res.code).toContain('G106 XC80.000 YC30.000 R12.000 ZR5.000 ZE-4.000 ZC2.000 D2 F400 FZ120 T2;');
    expect(parsePrototrakToAst(res.code).warnings).toEqual([]);
  });

  it('passes the shared PluginDialect contract suite (ProtoTRAK)', () => {
    const res = verifyDialectContract(
      prototrakDialect,
      'PN100 G21;\nN1 G101 XB0 YB0 ZB-2 XE20 YE0 ZE-2 ZR5 TC0 F400 T1;\nN2 G103 XB20 YB0 XE30 YE10 XC20 YC10 ZE-2 ZR5 TC0 F400 T1;\nN3 M02;\n%',
    );
    expect(res.failures).toEqual([]);
    expect(res.passed).toBe(true);
  });

  it('emits ProtoTRAK controller warnings for missing feed rate and invalid arc center/radius', () => {
    const src = [
      'PN200 G21;',
      'N1 G101 XB0 YB0 ZB-2 XE20 YE0 ZE-2 ZR5 TC0 T1;', // missing F
      'N2 G102 XB20 YB0 XE30 YE10 ZE-2 ZR5 TC0 F400 T1;', // missing XC/YC and R
      'N3 M02;',
      '%',
    ].join('\n');

    const evalRes = prototrakDialect.parseToIgm(src);
    expect(evalRes.warnings.some((w) => w.includes('missing feed rate'))).toBe(true);
    expect(evalRes.warnings.some((w) => w.includes('missing center'))).toBe(true);
  });
});

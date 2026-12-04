import { describe, expect, it } from 'vitest';
import { PluginRegistry } from '@kmxcnc/plugin-sdk';
import { emitRs274FromProgram, parseGcodeToProgram } from '@kmxcnc/plugin-rs274';
import {
  PrototrakPostProcessor,
  emitPrototrakFromProgram,
  evaluatePrototrakToIgm,
  parsePrototrakToAst,
  prototrakAstToProgram,
  prototrakDialect,
  prototrakPlugin,
  transpilePrototrakToGcode,
} from './index.js';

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
    const { document, warnings } = evaluatePrototrakToIgm(ast);
    expect(warnings).toEqual([]);
    const segs = document.layers.flatMap((l) => l.segments);
    expect(segs.length).toBeGreaterThan(4);

    // Check drill reached Z=-10
    const drillBottom = segs.find(
      (s) => s.type === 'line' && s.kind === 'cut' && Math.abs(s.end.z - -10) < 1e-3,
    );
    expect(drillBottom).toBeDefined();
    expect(drillBottom?.sourceRef).toEqual({
      kind: 'dialect',
      dialect: 'prototrak',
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

    const { document } = evaluatePrototrakToIgm(parsePrototrakToAst(src));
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
    const drillCycles = prog.main.filter((op) => op.type === 'cycle');
    // 4 holes from N1 + 4 repeated holes from N2 = 8 holes
    expect(drillCycles.length).toBe(8);

    // Check mirrored arc flipped CW -> CCW
    const arcs = prog.main.filter((op) => op.type === 'arc');
    const mirroredArc = arcs[arcs.length - 1];
    expect(mirroredArc?.type).toBe('arc');
    if (mirroredArc?.type === 'arc') {
      expect(mirroredArc.clockwise).toBe(false);
    }

    const { document, warnings } = evaluatePrototrakToIgm(ast);
    expect(warnings).toEqual([]);
    expect(document.layers.flatMap((l) => l.segments).length).toBeGreaterThan(20);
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

    const res = transpilePrototrakToGcode(parsePrototrakToAst(src), { mode: 'structured' });
    expect(res.usedMode).toBe('structured');
    expect(res.warnings).toEqual([]);
    expect(res.gcode).toContain('G21');
    expect(res.gcode).toContain('G83');
    expect(res.gcode).toContain('G2');
    expect(Object.keys(res.lineMap).length).toBeGreaterThan(0);

    const flatRes = transpilePrototrakToGcode(parsePrototrakToAst(src), { mode: 'flattened' });
    expect(flatRes.usedMode).toBe('flattened');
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
    const mx3 = emitPrototrakFromProgram(prog);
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
    const mx3 = emitPrototrakFromProgram(prog);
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
    const mx3 = emitPrototrakFromProgram(prog);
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
    const post = new PrototrakPostProcessor();
    const out = post.generate(document, { unit: 'mm', feedRate: 500 });
    expect(out).toContain('G21;');
    expect(out).toContain('G101');
    expect(out).toContain('M02;');
  });
});

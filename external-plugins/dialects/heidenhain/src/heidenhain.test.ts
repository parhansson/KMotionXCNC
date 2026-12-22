import { describe, expect, it } from 'vitest';
import { type ArcSegment, type StockBounds, computeBounds } from '@kmxcnc/igm';
import { PluginRegistry, compileBetweenDialects, createExternalPluginSdk } from '@kmxcnc/plugin-sdk';
import { parseGcodeToIgm, rs274Plugin } from '@kmxcnc/dialect-rs274';
import { applyRadiusCompensation, extractCamFromIgm } from '@kmxcnc/cam-engine';
import createHeidenhainPlugin, {
  HEIDENHAIN_COMP_STRATEGY,
  evaluateHeidenhainToIgm as rawEvaluateHeidenhainToIgm,
  parseHeidenhainToAst,
  parseHeidenhainToIgm as rawParseHeidenhainToIgm,
} from './index';

const testSdk = createExternalPluginSdk();
const heidenhainPlugin = createHeidenhainPlugin(testSdk);
const evaluateHeidenhainToIgm = (
  ast: Parameters<typeof rawEvaluateHeidenhainToIgm>[0],
  opts?: Parameters<typeof rawEvaluateHeidenhainToIgm>[1],
) => rawEvaluateHeidenhainToIgm(ast, opts, testSdk);
const parseHeidenhainToIgm = (
  src: string,
  opts?: Parameters<typeof rawParseHeidenhainToIgm>[1],
) => rawParseHeidenhainToIgm(src, opts, testSdk);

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

describe('Heidenhain Klartext parser, evaluator & transpiler', () => {
  it('keeps partial TOOL DEF dimensions through structured NC and project import', () => {
    const source = ['BEGIN PGM PART MM', 'TOOL DEF 2 L+27', 'TOOL DEF 4 R+1.25',
      'TOOL CALL 6 Z', 'END PGM PART MM'].join('\n');
    const dialect = heidenhainPlugin.dialects![0]!;
    const program = dialect.parseToProgram!(source);
    const code = dialect.emitFromProgram!(program).code;
    const parsed = dialect.parseToProgram!(code);
    const doc = dialect.parseToIgm(code).document;
    expect(extractCamFromIgm(doc, { program: parsed }).document.pendingTools).toEqual([
      { number: 2, length: 27 }, { number: 4, diameter: 2.5 }, { number: 6 },
    ]);
  });

  it('parses BEGIN/END PGM, MM/INCH, BLK FORM stockBounds, L, CC/C, CR, LP/CP', () => {
    const src = `
0 BEGIN PGM DEMO_PART MM
1 BLK FORM 0.1 Z X+0 Y+0 Z-20
2 BLK FORM 0.2 X+100 Y+80 Z+0
3 TOOL CALL 1 Z S6000 F400
4 L Z+10 R0 FMAX M3
5 L X+10 Y+10 R0 FMAX
6 L Z-2 F200
7 L X+50 Y+10 RL F500 ; linear cut
8 CC X+50 Y+20
9 C X+60 Y+20 DR+ F500
10 CR X+50 Y+30 R+10 DR+ F500
11 CC X+50 Y+50
12 LP PR+20 PA+0 F500
13 CP IPA+90 DR+ F500
14 L Z+10 R0 FMAX M30
15 END PGM DEMO_PART MM
`;
    const ast = parseHeidenhainToAst(src);
    expect(ast.name).toBe('DEMO_PART');
    expect(ast.units).toBe('mm');
    expect(ast.warnings).toHaveLength(0);

    const res = evaluateHeidenhainToIgm(ast);
    expect(res.truncated).toBe(false);
    expect(res.stockBounds).toEqual({
      min: { x: 0, y: 0, z: -20 },
      max: { x: 100, y: 80, z: 0 },
    });
    expect(res.document.metadata?.stockBounds).toEqual(res.stockBounds);

    const segs = res.document.layers[0]!.segments;
    const arcs = segs.filter((s): s is ArcSegment => s.type === 'arc');
    expect(arcs).toHaveLength(3);
    // C arc: center (50, 20), DR+ -> CCW (clockwise: false), end (60, 20)
    expect(arcs[0]!.center.x).toBeCloseTo(50, 4);
    expect(arcs[0]!.center.y).toBeCloseTo(20, 4);
    expect(arcs[0]!.clockwise).toBe(false);
    // CR arc: start (60, 20) -> end (50, 30), R=10, DR+ -> center (50, 20)
    expect(arcs[1]!.center.x).toBeCloseTo(50, 4);
    expect(arcs[1]!.center.y).toBeCloseTo(20, 4);
    expect(arcs[1]!.end.x).toBeCloseTo(50, 4);
    expect(arcs[1]!.end.y).toBeCloseTo(30, 4);
    // CP arc: pole (50, 50), start (70, 50) -> IPA+90 DR+ -> end (50, 70)
    expect(arcs[2]!.end.x).toBeCloseTo(50, 4);
    expect(arcs[2]!.end.y).toBeCloseTo(70, 4);
  });

  it('converts INCH programs and BLK FORM to canonical mm', () => {
    const src = `
0 BEGIN PGM INCH_TEST INCH
1 BLK FORM 0.1 Z X+0 Y+0 Z-1
2 BLK FORM 0.2 X+4 Y+2 Z+0
3 L X+1 Y+2 Z+0 FMAX
4 L X+2 Y+2 F10
5 END PGM INCH_TEST INCH
`;
    const res = parseHeidenhainToIgm(src);
    const stock = res.stockBounds as StockBounds;
    expect(stock.max.x).toBeCloseTo(4 * 25.4, 4);
    expect(stock.max.y).toBeCloseTo(2 * 25.4, 4);
    expect(stock.min.z).toBeCloseTo(-25.4, 4);
    expect(res.document.bounds.max.x).toBeCloseTo(2 * 25.4, 4);
    expect(res.document.bounds.max.y).toBeCloseTo(2 * 25.4, 4);
    const cutSeg = res.document.layers[0]!.segments.find((s) => s.kind === 'cut');
    expect(cutSeg?.feedRate).toBeCloseTo(10 * 25.4, 4);
  });

  it('evaluates LBL / CALL LBL REP loops, nested calls, callStack, and infinite-loop guard', () => {
    const src = `
0 BEGIN PGM SUBS MM
1 L X+0 Y+0 Z+5 FMAX
2 CALL LBL 1 REP 2
3 M30
4 LBL 1
5 CALL LBL 2
6 L IX+10 F500
7 LBL 0
8 LBL 2
9 L IY+5 F500
10 L IY-5 F500
11 LBL 0
12 END PGM SUBS MM
`;
    const res = parseHeidenhainToIgm(src);
    expect(res.truncated).toBe(false);
    const segs = res.document.layers[0]!.segments;
    // REP 2 => 3 total executions of LBL 1; each executes LBL 2 (2 segs) + IX+10 (1 seg) = 3 segs/iter => 9 cut segs + 1 rapid
    const cuts = segs.filter((s) => s.kind === 'cut');
    expect(cuts).toHaveLength(9);
    // Final X should be 3 * 10 = 30
    expect(res.document.bounds.max.x).toBeCloseTo(30, 4);
    expect(res.document.bounds.max.y).toBeCloseTo(5, 4);
    // Nested callStack on LBL 2 segment should contain both CALL LBL 1 (line 3) and CALL LBL 2 (line 6)
    const nestedSeg = cuts[0]!;
    expect(nestedSeg.sourceRef?.source).toBe('heidenhain');
    expect(nestedSeg.sourceRef?.callStack).toHaveLength(2);

    // Infinite loop guard via FN 9 unconditional GOTO
    const infSrc = `
0 BEGIN PGM INF MM
1 Q1 = 1
2 LBL 1
3 L IX+1 F500
4 FN 9: IF +Q1 EQU +1 GOTO LBL 1
5 END PGM INF MM
`;
    const infRes = parseHeidenhainToIgm(infSrc, { maxIterations: 200 });
    expect(infRes.truncated).toBe(true);
    expect(infRes.warnings.some((w) => w.includes('maxIterations'))).toBe(true);
  });

  it('evaluates Q-parameters, FN 0..8 math, and FN 9..12 conditional GOTO', () => {
    const src = `
0 BEGIN PGM MATH_TEST MM
1 FN 0: Q1 = +3
2 FN 0: Q2 = +4
3 FN 1: Q3 = +Q1 + +Q2
4 FN 2: Q4 = +Q2 - +Q1
5 FN 3: Q5 = +Q1 * +Q2
6 FN 4: Q6 = +Q5 DIV +2
7 FN 5: Q7 = SQRT +16
8 FN 6: Q8 = SIN +30
9 FN 7: Q9 = COS +60
10 FN 8: Q10 = +Q1 LEN +Q2
11 Q11 = 0
12 LBL 1
13 Q11 = Q11 + 1
14 L X+Q11 Y+0 F500
15 FN 12: IF +Q11 LT +5 GOTO LBL 1
16 END PGM MATH_TEST MM
`;
    const res = parseHeidenhainToIgm(src);
    expect(res.truncated).toBe(false);
    expect(res.qParams[3]).toBeCloseTo(7, 6);
    expect(res.qParams[4]).toBeCloseTo(1, 6);
    expect(res.qParams[5]).toBeCloseTo(12, 6);
    expect(res.qParams[6]).toBeCloseTo(6, 6);
    expect(res.qParams[7]).toBeCloseTo(4, 6);
    expect(res.qParams[8]).toBeCloseTo(0.5, 6);
    expect(res.qParams[9]).toBeCloseTo(0.5, 6);
    expect(res.qParams[10]).toBeCloseTo(5, 6);
    expect(res.qParams[11]).toBe(5);
    expect(res.document.bounds.max.x).toBeCloseTo(5, 4);
  });

  it('evaluates CYCL DEF 200 drilling, CYCL DEF 7 datum shift, CYCL DEF 10 rotation, CYCL DEF 220 bolt circle, and CYCL DEF 251 pocket', () => {
    // 1. Drilling + Datum shift + Rotation
    const drillTransformSrc = `
0 BEGIN PGM CYCLES MM
1 CYCL DEF 7.0 DATUM SHIFT
2 CYCL DEF 7.1 X+100
3 CYCL DEF 7.2 Y+50
4 CYCL DEF 10.0 ROTATION
5 CYCL DEF 10.1 ROT+90
6 CYCL DEF 200 DRILLING
  Q200=+2 ;SET-UP CLEARANCE
  Q201=-12 ;DEPTH
  Q202=+4 ;PLUNGING DEPTH
  Q203=+0 ;SURFACE COORDINATE
  Q204=+20 ;2ND SET-UP CLEARANCE
  Q206=+150 ;FEED RATE FOR PLNGNG
7 L X+10 Y+0 R0 FMAX
8 CYCL CALL
9 END PGM CYCLES MM
`;
    const drillRes = parseHeidenhainToIgm(drillTransformSrc);
    expect(drillRes.truncated).toBe(false);
    // Local (10, 0) rotated +90° => (0, 10), shifted by (100, 50) => (100, 60)
    expect(drillRes.document.bounds.max.x).toBeCloseTo(100, 4);
    expect(drillRes.document.bounds.max.y).toBeCloseTo(60, 4);
    expect(drillRes.document.bounds.min.z).toBeCloseTo(-12, 4);
    // 12mm depth with 4mm peck => 3 plunge cut segments
    const cutSegs = drillRes.document.layers[0]!.segments.filter((s) => s.kind === 'cut');
    expect(cutSegs).toHaveLength(3);

    // 2. Bolt-hole circle CYCL DEF 220
    const boltSrc = `
0 BEGIN PGM BOLT MM
1 CYCL DEF 200 DRILLING
  Q200=+2
  Q201=-10
  Q202=+10
  Q203=+0
  Q204=+15
  Q206=+200
2 CYCL DEF 220 POLAR PATTERN
  Q216=+50
  Q217=+50
  Q222=+40
  Q224=+0
  Q225=+90
  Q241=+4
3 CYCL CALL
4 END PGM BOLT MM
`;
    const boltRes = parseHeidenhainToIgm(boltSrc);
    // 4 holes on radius 20 around (50, 50) => cut segments X in [30, 70], Y in [30, 70], Z down to -10
    const boltCuts = boltRes.document.layers[0]!.segments.filter((s) => s.kind === 'cut');
    expect(boltCuts).toHaveLength(4);
    const boltCutBounds = computeBounds(boltCuts);
    expect(boltCutBounds.min.x).toBeCloseTo(30, 4);
    expect(boltCutBounds.max.x).toBeCloseTo(70, 4);
    expect(boltCutBounds.min.y).toBeCloseTo(30, 4);
    expect(boltCutBounds.max.y).toBeCloseTo(70, 4);
    expect(boltCutBounds.min.z).toBeCloseTo(-10, 4);

    // 3. Rectangular pocket CYCL DEF 251
    const pocketSrc = `
0 BEGIN PGM POCKET MM
1 L X+40 Y+30 Z+10 FMAX
2 CYCL DEF 251 RECTANGULAR POCKET
  Q218=+30
  Q219=+20
  Q200=+2
  Q201=-6
  Q202=+3
  Q203=+0
  Q204=+10
  Q206=+150
  Q207=+500
  Q370=+0.5
3 CYCL CALL
4 END PGM POCKET MM
`;
    const pocketRes = parseHeidenhainToIgm(pocketSrc, { toolDiameter: 6 });
    const pocketCuts = pocketRes.document.layers[0]!.segments.filter((s) => s.kind === 'cut');
    const pocketBounds = computeBounds(pocketCuts);
    expect(pocketBounds.min.z).toBeCloseTo(-6, 4);
    // Pocket centered at (40, 30), side 30x20, tool R=3 => toolpath X in [28, 52], Y in [23, 37]
    expect(pocketBounds.min.x).toBeCloseTo(28, 4);
    expect(pocketBounds.max.x).toBeCloseTo(52, 4);
    expect(pocketBounds.min.y).toBeCloseTo(23, 4);
    expect(pocketBounds.max.y).toBeCloseTo(37, 4);

    // 4. Circular pocket CYCL DEF 252 + Mirroring CYCL DEF 8
    const circSrc = `
0 BEGIN PGM CIRC_POCKET MM
1 CYCL DEF 8.0 MIRRORING
2 CYCL DEF 8.1 X
3 L X+30 Y+20 Z+10 FMAX
4 CYCL DEF 252 CIRCULAR POCKET
  Q223=+20
  Q200=+2
  Q201=-4
  Q202=+4
  Q203=+0
  Q204=+10
  Q206=+150
  Q207=+500
5 CYCL CALL
6 END PGM CIRC_POCKET MM
`;
    const circRes = parseHeidenhainToIgm(circSrc, { toolDiameter: 6 });
    const circArcs = circRes.document.layers[0]!.segments.filter(
      (s): s is ArcSegment => s.type === 'arc',
    );
    expect(circArcs.length).toBeGreaterThan(0);
    // Mirrored across X => center at (-30, 20), and CCW arc flips to CW
    expect(circArcs[0]!.center.x).toBeCloseTo(-30, 4);
    expect(circArcs[0]!.center.y).toBeCloseTo(20, 4);
    expect(circArcs[0]!.clockwise).toBe(true);
  });

  it('transpiles structured RS274 (O/M98/M99/#/G81/G83) and auto-falls back to flattened for unsupported constructs', () => {
    const structuredSrc = `
0 BEGIN PGM STRUCT_OK MM
1 TOOL CALL 2 Z S8000
2 Q1 = 10
3 FN 1: Q2 = +Q1 + +5
4 CYCL DEF 200 DRILLING
  Q200=+2
  Q201=-15
  Q202=+5
  Q203=+0
  Q206=+250
5 L X+Q2 Y+20 Z+5 R0 FMAX
6 CYCL CALL
7 CALL LBL 10 REP 2
8 M30
9 LBL 10
10 L IX+10 F600
11 LBL 0
12 END PGM STRUCT_OK MM
`;
    const res = compileHeidenhainToRs274(structuredSrc, 'structured');
    expect(res.usedMode).toBe('structured');
    expect(res.fellBack).toBe(false);
    expect(res.gcode).toContain('G21');
    expect(res.gcode).toContain('T2 M6');
    expect(res.gcode).toContain('S8000 M3');
    expect(res.gcode).toContain('#1 = 10');
    expect(res.gcode).toContain('#2 = [#1 + 5]');
    expect(res.gcode).toContain('G83 Z-15 R2 Q5 F250');
    expect(res.gcode).toContain('G80');
    expect(res.gcode).toContain('M98 P10 L3');
    expect(res.gcode).toContain('O10');
    expect(res.gcode).toContain('M99');

    // Auto-fallback when FN 9..12 conditional GOTO is present
    const gotoSrc = `
0 BEGIN PGM FALLBACK_GOTO MM
1 Q1 = 0
2 LBL 1
3 Q1 = Q1 + 10
4 L X+Q1 Y+0 F500
5 FN 12: IF +Q1 LT +30 GOTO LBL 1
6 END PGM FALLBACK_GOTO MM
`;
    const fbGoto = compileHeidenhainToRs274(gotoSrc, 'structured');
    expect(fbGoto.requestedMode).toBe('structured');
    expect(fbGoto.usedMode).toBe('flattened');
    expect(fbGoto.fellBack).toBe(true);
    expect(fbGoto.warnings.some((w) => /IF\/GOTO/i.test(w))).toBe(true);
    expect(fbGoto.gcode).toContain('G1 X30 Y0 Z0');

    // Partial lowering when pocket cycle CYCL DEF 251 is present (preserves structured mode with warning)
    const pocketSrc = `
0 BEGIN PGM FALLBACK_POCKET MM
1 L X+20 Y+20 Z+5 FMAX
2 CYCL DEF 251 RECTANGULAR POCKET
  Q218=+20
  Q219=+10
  Q201=-4
  Q202=+4
3 CYCL CALL
4 END PGM FALLBACK_POCKET MM
`;
    const fbPocket = compileHeidenhainToRs274(pocketSrc, 'structured');
    expect(fbPocket.usedMode).toBe('structured');
    expect(fbPocket.fellBack).toBe(false);
    expect(fbPocket.warnings.some((w) => w.includes('rect_pocket'))).toBe(true);
    expect(fbPocket.gcode).toContain('G1 Z-4');
  });

  it('transpiles polar LP/CP moves (bultcirkel + helical IZ) natively in structured RS274 and round-trips through parseGcodeToIgm', () => {
    const src = `
0 BEGIN PGM BULTCIRKEL MM
1 Q0 = 20
2 L Z+0 FMAX
3 CC X+50 Y+50
4 LP PR+Q0 PA+0 FMAX
5 CALL LBL 1 REP 3
6 M30
7 LBL 1
8 CP IPA+360 IZ-2 DR+ F500
9 LBL 0
10 END PGM BULTCIRKEL MM
`;
    const ast = parseHeidenhainToAst(src);
    const directEval = evaluateHeidenhainToIgm(ast);
    const transpiled = compileHeidenhainToRs274(src, 'structured');

    expect(transpiled.usedMode).toBe('structured');
    expect(transpiled.fellBack).toBe(false);
    expect(transpiled.gcode).not.toMatch(/#0\b/);
    expect(transpiled.gcode).toContain('#4900 = 20');
    expect(transpiled.gcode).toContain('M98 P1 L4');
    expect(transpiled.gcode).toContain('G3 X#4906 Y#4907 Z#4910 I#4908 J#4909');

    const roundTrip = parseGcodeToIgm(transpiled.gcode);
    expect(roundTrip.bounds.min.x).toBeCloseTo(directEval.document.bounds.min.x, 2);
    expect(roundTrip.bounds.max.x).toBeCloseTo(directEval.document.bounds.max.x, 2);
    expect(roundTrip.bounds.min.y).toBeCloseTo(directEval.document.bounds.min.y, 2);
    expect(roundTrip.bounds.max.y).toBeCloseTo(directEval.document.bounds.max.y, 2);
    expect(roundTrip.bounds.min.z).toBeCloseTo(-8, 2);
    expect(roundTrip.bounds.min.z).toBeCloseTo(directEval.document.bounds.min.z, 2);
  });

  it('round-trips structured G-code with M98 back through parseGcodeToIgm with matching bounds and segment count', () => {
    const src = `
0 BEGIN PGM ROUNDTRIP MM
1 L X+0 Y+0 Z+5 R0 FMAX
2 L Z-2 F300
3 CALL LBL 5 REP 3
4 L Z+5 R0 FMAX
5 M30
6 LBL 5
7 L IX+10 F600
8 L IY+5 F600
9 L IY-5 F600
10 LBL 0
11 END PGM ROUNDTRIP MM
`;
    const ast = parseHeidenhainToAst(src);
    const evalRes = evaluateHeidenhainToIgm(ast);
    const transpiled = compileHeidenhainToRs274(src, 'structured');
    expect(transpiled.usedMode).toBe('structured');
    expect(transpiled.gcode).toContain('M98 P5 L4');

    const roundTripIgm = parseGcodeToIgm(transpiled.gcode);
    const origSegs = evalRes.document.layers[0]!.segments;
    const rtSegs = roundTripIgm.layers[0]!.segments;

    expect(rtSegs.length).toBe(origSegs.length);
    expect(roundTripIgm.bounds.min.x).toBeCloseTo(evalRes.document.bounds.min.x, 3);
    expect(roundTripIgm.bounds.max.x).toBeCloseTo(evalRes.document.bounds.max.x, 3);
    expect(roundTripIgm.bounds.min.y).toBeCloseTo(evalRes.document.bounds.min.y, 3);
    expect(roundTripIgm.bounds.max.y).toBeCloseTo(evalRes.document.bounds.max.y, 3);
    expect(roundTripIgm.bounds.min.z).toBeCloseTo(evalRes.document.bounds.min.z, 3);
    expect(roundTripIgm.bounds.max.z).toBeCloseTo(evalRes.document.bounds.max.z, 3);
  });

  it('populates document.stock from BLK FORM and document.pendingTools + segment.toolNumber from TOOL CALL', () => {
    const src = [
      '0 BEGIN PGM STOCK_TOOL MM',
      '1 BLK FORM 0.1 Z X+0 Y+0 Z-20',
      '2 BLK FORM 0.2 X+120 Y+80 Z+0',
      '3 TOOL CALL 1 Z S6000 F400',
      '4 L X+10 Y+10 Z+5 R0 FMAX',
      '5 L Z-2 F200',
      '6 CC X+20 Y+10',
      '7 C X+30 Y+10 DR+ F400',
      '8 TOOL CALL 3 Z S12000 F800',
      '9 L X+50 Y+10 F800',
      '10 END PGM STOCK_TOOL MM',
    ].join('\n');

    const res = parseHeidenhainToIgm(src, { toolDiameter: 8 });
    expect(res.document.stock).toEqual({
      type: 'box',
      min: { x: 0, y: 0, z: -20 },
      max: { x: 120, y: 80, z: 0 },
    });
    expect(res.document.metadata?.stockBounds).toEqual({
      min: { x: 0, y: 0, z: -20 },
      max: { x: 120, y: 80, z: 0 },
    });
    expect(res.document.pendingTools).toEqual([{ number: 1 }, { number: 3 }]);

    const segs = res.document.layers[0]!.segments;
    expect(segs.length).toBe(4);
    expect(segs[0]!.toolNumber).toBe(1); // rapid line
    expect(segs[1]!.toolNumber).toBe(1); // plunge line
    expect(segs[2]!.type).toBe('arc');
    expect(segs[2]!.toolNumber).toBe(1); // arc
    expect(segs[3]!.toolNumber).toBe(3); // line after TOOL CALL 3
  });

  it('produces exact 1-based lineMap in both structured (including O<n> subroutines) and flattened modes', () => {
    const srcLines = [
      '0 BEGIN PGM LINEMAP_TEST MM', // line 1
      '1 TOOL CALL 2 Z S8000', // line 2
      '2 L X+0 Y+0 Z+5 R0 FMAX', // line 3
      '3 CALL LBL 10 REP 1', // line 4
      '4 L Z+10 R0 FMAX', // line 5
      '5 M30', // line 6
      '6 LBL 10', // line 7
      '7 L IX+10 F500', // line 8
      '8 L IY+5 F500', // line 9
      '9 LBL 0', // line 10
      '10 END PGM LINEMAP_TEST MM', // line 11
    ];
    const src = srcLines.join('\n');

    // 1. Structured mode
    const structured = compileHeidenhainToRs274(src, 'structured');
    expect(structured.usedMode).toBe('structured');
    const sLines = structured.gcode.trimEnd().split('\n');
    const findLine = (lines: string[], needle: string): number => {
      const idx = lines.findIndex((l) => l.includes(needle));
      expect(idx).toBeGreaterThanOrEqual(0);
      return idx + 1;
    };

    expect(structured.lineMap[findLine(sLines, 'T2 M6')]).toBe(2);
    expect(structured.lineMap[findLine(sLines, 'S8000 M3')]).toBe(2);
    expect(structured.lineMap[findLine(sLines, 'G0 X0 Y0 Z5')]).toBe(3);
    expect(structured.lineMap[findLine(sLines, 'M98 P10 L2')]).toBe(4);
    expect(structured.lineMap[findLine(sLines, 'G0 Z10')]).toBe(5);
    expect(structured.lineMap[findLine(sLines, 'M30')]).toBe(6);
    // Subroutine lines after blank separator line
    expect(structured.lineMap[findLine(sLines, 'O10')]).toBe(7);
    expect(structured.lineMap[findLine(sLines, 'G1 X10 F500')]).toBe(8);
    expect(structured.lineMap[findLine(sLines, 'G1 Y5')]).toBe(9);
    expect(structured.lineMap[findLine(sLines, 'M99')]).toBe(10);

    // 2. Flattened mode
    const flattened = compileHeidenhainToRs274(src, 'flattened');
    expect(flattened.usedMode).toBe('flattened');
    const fLines = flattened.gcode.trimEnd().split('\n');

    // In flattened mode, T2 M6 is synthesized from the first segment using tool 2 (line 3)
    expect(flattened.lineMap[findLine(fLines, 'T2 M6')]).toBe(3);
    expect(flattened.lineMap[findLine(fLines, 'G0 X0 Y0 Z5')]).toBe(3);
    // First execution of LBL 10: IX+10 -> X10 Y0 Z5 (line 8), IY+5 -> X10 Y5 Z5 (line 9)
    expect(flattened.lineMap[findLine(fLines, 'G1 X10 Y0 Z5')]).toBe(8);
    expect(flattened.lineMap[findLine(fLines, 'G1 X10 Y5 Z5')]).toBe(9);
    // Second execution of LBL 10: IX+10 -> X20 Y5 Z5 (line 8), IY+5 -> X20 Y10 Z5 (line 9)
    expect(flattened.lineMap[findLine(fLines, 'G1 X20 Y5 Z5')]).toBe(8);
    expect(flattened.lineMap[findLine(fLines, 'G1 X20 Y10 Z5')]).toBe(9);
    expect(flattened.lineMap[findLine(fLines, 'G0 X20 Y10 Z10')]).toBe(5);
  });

  it('parses G-code T<n> tools, segment.toolNumber, and STOCK/BLOCK comments into IgmDocument', () => {
    const gcode = [
      '(STOCK/BLOCK, 100, 80, 20, 0, 0, 20)',
      'G21 G90 G17',
      'T1 M6',
      'G0 X10 Y10 Z5',
      'G1 Z-2 F200',
      'G2 X20 Y10 I5 J0 F400',
      'T4 M6',
      'G1 X30 Y10 F600',
      'M30',
    ].join('\n');

    const doc = parseGcodeToIgm(gcode);
    expect(doc.stock).toEqual({
      type: 'box',
      min: { x: 0, y: 0, z: -20 },
      max: { x: 100, y: 80, z: 0 },
    });
    expect(doc.pendingTools).toEqual([{ number: 1 }, { number: 4 }]);
    const segs = doc.layers[0]!.segments;
    expect(segs).toHaveLength(4);
    expect(segs[0]!.toolNumber).toBe(1);
    expect(segs[1]!.toolNumber).toBe(1);
    expect(segs[2]!.toolNumber).toBe(1);
    expect(segs[3]!.toolNumber).toBe(4);
  });

  it('warns with TNC 155 CIRCLE END POS. INCORRECT when arc start and end radii differ by > 0.01 mm', () => {
    const src = [
      '0 BEGIN PGM BRACKET MM',
      '1 TOOL DEF 1 L+0 R+2.5',
      '2 TOOL CALL 1 Z S2500',
      '3 L X+55 Y-23 Z-5 R0 F300',
      '4 CC X+59 Y-23',
      '5 C X+63 Y-19 DR+ F100',
      '6 END PGM BRACKET MM',
    ].join('\n');

    const res = evaluateHeidenhainToIgm(parseHeidenhainToAst(src));
    expect(res.warnings.some((w) => w.includes('CIRCLE END POS. INCORRECT'))).toBe(true);

    // Exact endpoint on the R=4 circle produces no circle endpoint warning
    const validSrc = src.replace('5 C X+63 Y-19 DR+ F100', '5 C X+63 Y-23 DR+ F100');
    const validRes = evaluateHeidenhainToIgm(parseHeidenhainToAst(validSrc));
    expect(validRes.warnings.some((w) => w.includes('CIRCLE END POS. INCORRECT'))).toBe(false);
  });

  it('resolves RND before polar arc (CC + CP IPA) without leaking pendingCorner or adding an extra turn', () => {
    const src = [
      'BEGIN PGM KYLSKAP MM',
      'TOOL DEF 1 L+0 R+2.5',
      'TOOL CALL 1 Z S2500',
      'FN0: Q1 = +2.6',
      'L X59 Y-15 Z-16 RR F300',
      'L X+55 Y-23',
      'RND R Q1',
      'CC X59 Y-23',
      'CP IPA+250 DR+ F100 M3',
      'L X+63 Y-15 R0',
      'END PGM KYLSKAP MM',
    ].join('\n');

    const res = evaluateHeidenhainToIgm(parseHeidenhainToAst(src));
    expect(res.warnings).toHaveLength(0);

    const segs = res.document.layers[0]!.segments;
    const arcs = segs.filter((s) => s.type === 'arc');
    // Exactly 2 arcs: the R2.6 RND fillet + the trimmed R4 polar arc
    expect(arcs).toHaveLength(2);
    const [filletArc, polarArc] = arcs;
    if (filletArc && polarArc && filletArc.type === 'arc' && polarArc.type === 'arc') {
      const rFillet = Math.hypot(filletArc.start.x - filletArc.center.x, filletArc.start.y - filletArc.center.y);
      expect(rFillet).toBeCloseTo(2.6, 3);
      // Fillet end connects seamlessly to trimmed polar arc start
      expect(filletArc.end.x).toBeCloseTo(polarArc.start.x, 3);
      expect(filletArc.end.y).toBeCloseTo(polarArc.start.y, 3);
      // Trimmed polar arc ends at exact 180 + 250 = 430 deg (= 70 deg) on R=4 around (59, -23)
      const expectedEndX = 59 + 4 * Math.cos((70 * Math.PI) / 180);
      const expectedEndY = -23 + 4 * Math.sin((70 * Math.PI) / 180);
      expect(polarArc.end.x).toBeCloseTo(expectedEndX, 3);
      expect(polarArc.end.y).toBeCloseTo(expectedEndY, 3);
      // Next line L X+63 Y-15 starts cleanly from polarArc.end
      const lastSeg = segs[segs.length - 1]!;
      expect(lastSeg.start.x).toBeCloseTo(expectedEndX, 3);
      expect(lastSeg.start.y).toBeCloseTo(expectedEndY, 3);
      expect(lastSeg.end).toMatchObject({ x: 63, y: -15 });
    }
  });

  it('compiles static top-level CC + CP IPA+180 to a clean G3 block without #4901-#4910 scratch registers', () => {
    const src = [
      'BEGIN PGM STATIC_CP MM',
      'TOOL DEF 1 L+0 R+2.5',
      'TOOL CALL 1 Z S2500',
      'L X20 Y-52 Z-16 RR F300',
      'CC X26 Y-52',
      'CP IPA+180 DR+ F100 M3',
      'L X+38 Y-15',
      'END PGM STATIC_CP MM',
    ].join('\n');

    const compiled = compileHeidenhainToRs274(src, 'structured');
    expect(compiled.gcode).toContain('G3 X32 Y-52 I6 J0 F100');
    expect(compiled.gcode).not.toContain('#4901');
    expect(compiled.gcode).not.toContain('COS[');
  });

  it('emits authentic TNC warnings for missing feed, C without CC, CYCL CALL without CYCL DEF, missing LBL, and uncancelled RL/RR', () => {
    const src = [
      '0 BEGIN PGM WARN_TEST MM',
      '1 L X+10 Y+0 RL', // missing feed + RL never cancelled
      '2 C X+20 Y+10 DR+', // C without CC
      '3 CYCL CALL', // CYCL CALL without CYCL DEF
      '4 CALL LBL 99', // missing label
      '5 END PGM WARN_TEST MM',
    ].join('\n');

    const res = evaluateHeidenhainToIgm(parseHeidenhainToAst(src));
    expect(res.warnings.some((w) => w.includes('FEED RATE MISSING'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('CIRCLE DATA INCORRECT'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('CYCL CALL without active CYCL DEF'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('LABEL NUMBER NOT FOUND'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('not cancelled with R0'))).toBe(true);
  });

  it('approaches C arc directly from R0->RL approach block without overshoot or backwards bridge (PGM 99)', () => {
    const src = [
      '0 BEGIN PGM 99 MM',
      '1 TOOL DEF 1 L+0.000 R+3.000',
      '2 TOOL CALL 1 Z S 4000',
      '3 L X+30.000 Y+0.000 Z+5.000 R0 F9999 M',
      '4 LBL 1',
      '5 L X+30.000 Y+0.000 R0 F M08',
      '6 L Z-6.000 R F200 M',
      '7 L X+40.298 Y-15.000 RL F M',
      '8 CC X+0.000 Y+0.000',
      '9 C X+41.821 Y-10.000 DR+ R F M',
      '10 RND R2.500',
      '11 L X+48.224 R F M',
      '12 CC X+0.000 Y+0.000',
      '13 C X+48.224 Y+10.000 DR+ R F M',
      '14 L X+41.821 R F M',
      '15 RND R2.500',
      '16 CC X+0.000 Y+0.000',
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

    const ev = evaluateHeidenhainToIgm(parseHeidenhainToAst(src));
    expect(ev.warnings).toHaveLength(0);

    const comp = applyRadiusCompensation(ev.document, { strategy: HEIDENHAIN_COMP_STRATEGY });
    expect(comp.compensated).toBe(true);
    expect(comp.warnings).toHaveLength(0);

    const segs = comp.document.layers[0]!.segments;
    // Block 7 (first RL approach) goes straight from (30, 0) to the R=40 offset arc start (37.486, -13.953)
    const firstArcIdx = segs.findIndex((s) => s.type === 'arc');
    expect(firstArcIdx).toBeGreaterThan(0);
    const approach = segs[firstArcIdx - 1]!;
    const firstArc = segs[firstArcIdx]!;
    expect(approach.type).toBe('line');
    expect(approach.comp).toBe('left');
    expect(approach.start.x).toBeCloseTo(30, 3);
    expect(approach.start.y).toBeCloseTo(0, 3);
    expect(approach.end.x).toBeCloseTo(firstArc.start.x, 3);
    expect(approach.end.y).toBeCloseTo(firstArc.start.y, 3);
    expect(Math.hypot(firstArc.start.x, firstArc.start.y)).toBeCloseTo(40, 2);
  });

  it('lowers static CC + CP IPA after a drilling cycle to clean G2/G3 without SQRT/ATAN scratch registers', () => {
    const src = [
      '0 BEGIN PGM POLAR_AFTER_CYCLE MM',
      '1 TOOL DEF 1 L+0 R+2.5',
      '2 TOOL CALL 1 Z S2500',
      '3 CYCL DEF 1.0 PECKING',
      '4 CYCL DEF 1.1 SET UP 2',
      '5 CYCL DEF 1.2 DEPTH -16',
      '6 CYCL DEF 1.3 PECKG 4',
      '7 CYCL DEF 1.4 DWELL 0',
      '8 CYCL DEF 1.5 F200',
      '9 L X+26 Y-52 R0 FMAX M99',
      '10 L X+35 Y+85 Z+20 R0 FMAX',
      '11 L Z-12 R0 F200',
      '12 CC X+42.5 Y+90',
      '13 CP IPA-50 DR- R0 F300',
      '14 L Z+20 R0 FMAX M30',
      '15 END PGM POLAR_AFTER_CYCLE MM',
    ].join('\n');

    const res = compileHeidenhainToRs274(src, 'structured');
    expect(res.gcode).not.toContain('SQRT[');
    expect(res.gcode).not.toContain('ATAN[');
    expect(res.gcode).not.toContain('#4901');
    expect(res.gcode).toMatch(/G2\s+X33\.849\s+Y92\.531\s+I7\.5\s+J5/);
  });
});

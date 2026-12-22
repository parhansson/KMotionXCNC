import { describe, expect, it } from 'vitest';
import {
  FLAT_ONLY_CAPABILITIES,
  type ArcSegment,
  type IgmProgram,
  type PostCapabilities,
  computeBounds,
  numExpr,
} from '@kmxcnc/igm';
import {
  evaluateIgmProgram,
  extractCamFromIgm,
  lowerIgmProgram,
} from '@kmxcnc/cam-engine';
import { verifyDialectContract } from '@kmxcnc/plugin-sdk';
import {
  GRBL_CAPABILITIES,
  MillPostProcessor,
  RS274_KMOTIONX_CAPABILITIES,
  compileProgramToRs274,
  createRs274Dialect,
  emitRs274FromProgram,
  parseGcodeToProgram,
  rs274Dialect,
} from './index';

describe('@kmxcnc/cam-engine IgmProgram (structured IR, evaluator, lowering, RS274)', () => {
  it('round-trips selection without activating it or inventing tool geometry', () => {
    const program = parseGcodeToProgram('T4 M6\nT7\nG1 X5 F100\nM30');
    const original = structuredClone(program);
    const doc = evaluateIgmProgram(program).document;
    expect(doc.layers[0]?.segments[0]?.toolNumber).toBe(4);
    const project = extractCamFromIgm(doc, { program });
    expect(project.document.pendingTools).toEqual([{ number: 4 }, { number: 7 }]);
    expect(program).toEqual(original);
    const roundTrip = parseGcodeToProgram(emitRs274FromProgram(program).code);
    expect(roundTrip.main.filter(op => op.type.startsWith('tool_'))).toMatchObject([
      { type: 'tool_change', tool: 4 }, { type: 'tool_select', tool: 7 },
    ]);
  });

  it('parses RS274 subroutines, #-parameters, and G83 peck drill cycles into IgmProgram and evaluates to IGM', () => {
    const gcode = [
      '(STOCK/BLOCK, 100, 80, 20, 0, 0, 20)',
      'G21 G90 G17',
      'T2 M6',
      'S4000 M3',
      '#1 = 10',
      '#2 = [#1 + 15]',
      'G0 X#1 Y#2 Z5',
      'M98 P100 L3',
      'G83 X50 Y40 Z-15 R2 Q5 F200',
      'G80',
      'M30',
      'O100',
      'G91',
      'G1 X10 F500',
      'G90',
      'M99',
    ].join('\n');

    const prog = parseGcodeToProgram(gcode, { programName: 'SUB_TEST' });
    expect(prog.units).toBe('mm');
    expect(prog.stock?.type).toBe('box');
    expect(prog.subroutines).toHaveLength(1);
    expect(prog.subroutines[0]?.id).toBe(100);
    expect(prog.main.some((op) => op.type === 'param_assign' && op.target === 1)).toBe(true);
    expect(prog.main.some((op) => op.type === 'sub_call' && op.target === 100)).toBe(true);
    expect(prog.main.some((op) => op.type === 'cycle' && op.cycle.kind === 'peck_drill')).toBe(true);

    // Evaluate to flat IGM
    const evalRes = evaluateIgmProgram(prog);
    expect(evalRes.warnings).toHaveLength(0);
    const segs = evalRes.document.layers[0]?.segments ?? [];
    // Rapid to (10,25), 3x incremental X+10 -> X=40, then rapid to (50,40) and 3 pecks to Z=-15
    expect(evalRes.document.bounds.max.x).toBeCloseTo(50, 3);
    expect(evalRes.document.bounds.min.z).toBeCloseTo(-15, 3);
    // Subroutine segments carry callStack back to the M98 line
    const subSegs = segs.filter(
      (s) => s.sourceRef?.source === 'gcode' && (s.sourceRef.callStack?.length ?? 0) > 0,
    );
    expect(subSegs).toHaveLength(3);

    // Structured RS274 round-trip preserves O100, M98 P100 L3, #1, and G83
    const mill = new MillPostProcessor();
    const emitted = mill.generateFromProgram(prog);
    expect(emitted.warnings).toHaveLength(0);
    expect(emitted.code).toContain('#1 = 10');
    expect(emitted.code).toContain('#2 = [#1 + 15]');
    expect(emitted.code).toContain('M98 P100 L3');
    expect(emitted.code).toContain('O100');
    expect(emitted.code).toContain('M99');
    expect(emitted.code).toContain('G83 X50 Y40 Z-15 R2 Q5 F200');
  });

  it('partially lowers unsupported cycles while preserving subroutines and params', () => {
    const gcode = [
      'G21 G90',
      'M98 P10 L2',
      'G83 X30 Y20 Z-10 R2 Q5 F150',
      'G80',
      'M30',
      'O10',
      'G91',
      'G1 X5 F400',
      'G90',
      'M99',
    ].join('\n');

    const prog = parseGcodeToProgram(gcode);
    const noPeckCaps: PostCapabilities = {
      ...RS274_KMOTIONX_CAPABILITIES,
      cycles: ['drill'], // peck_drill unsupported, but subroutines ARE supported!
    };

    const lowered = lowerIgmProgram(prog, noPeckCaps);
    expect(lowered.lowered).toBe(true);
    expect(lowered.fullyFlattened).toBe(false);
    // Subroutines preserved!
    expect(lowered.program.subroutines).toHaveLength(1);
    expect(lowered.program.main.some((op) => op.type === 'sub_call')).toBe(true);
    // peck_drill lowered to linear moves
    expect(lowered.program.main.some((op) => op.type === 'cycle')).toBe(false);
    expect(lowered.warnings.some((w) => w.includes('peck_drill'))).toBe(true);
  });

  it('fully lowers programs with subroutines when targeting flat-only capabilities', () => {
    const gcode = [
      'G21 G90',
      'G0 X0 Y0 Z5',
      'M98 P10 L3',
      'M30',
      'O10',
      'G91',
      'G1 X10 F300',
      'G90',
      'M99',
    ].join('\n');

    const prog = parseGcodeToProgram(gcode);
    const lowered = lowerIgmProgram(prog, FLAT_ONLY_CAPABILITIES);
    expect(lowered.lowered).toBe(true);
    expect(lowered.fullyFlattened).toBe(true);
    expect(lowered.program.subroutines).toHaveLength(0);
    const linearMoves = lowered.program.main.filter((op) => op.type === 'linear');
    expect(linearMoves).toHaveLength(3);
  });

  it('compileProgramToRs274 supports structured, flattened, and automatic fallback modes', () => {
    const gcode = [
      'G21 G90',
      'G0 X0 Y0 Z5',
      'G83 X10 Y20 Z-10 R2 Q5 F150',
      'G80',
      'M30',
    ].join('\n');
    const prog = parseGcodeToProgram(gcode);

    const structured = compileProgramToRs274(prog, { mode: 'structured' });
    expect(structured.requestedMode).toBe('structured');
    expect(structured.usedMode).toBe('structured');
    expect(structured.fellBack).toBe(false);
    expect(structured.warnings).toEqual([]);
    expect(structured.gcode).toContain('G83');

    const flattened = compileProgramToRs274(prog, { mode: 'flattened' });
    expect(flattened.requestedMode).toBe('flattened');
    expect(flattened.usedMode).toBe('flattened');
    expect(flattened.fellBack).toBe(false);
    expect(flattened.warnings).toEqual([]);
    expect(flattened.gcode).not.toContain('G83');

    // Program with an unsupported conditional forces fallback from structured -> flattened
    const conditionalProg = {
      ...prog,
      main: [
        ...prog.main,
        {
          type: 'if_goto' as const,
          left: { type: 'number' as const, value: 1 },
          op: '==' as const,
          right: { type: 'number' as const, value: 2 },
          targetLabel: 'END',
        },
      ],
    };
    const fallback = compileProgramToRs274(conditionalProg, { mode: 'structured' });
    expect(fallback.requestedMode).toBe('structured');
    expect(fallback.usedMode).toBe('flattened');
    expect(fallback.fellBack).toBe(true);
    expect(fallback.warnings.length).toBeGreaterThan(0);
    expect(fallback.gcode).not.toContain('G83');
  });

  it('evaluates bolt_circle, rect_pocket, and circ_pocket semantic cycles to IGM segments', () => {
    // 1. Bolt circle: 4 holes on R=20 around (50, 50), startAngle=0
    const boltProg: IgmProgram = {
      version: 1,
      name: 'BOLT_TEST',
      units: 'mm',
      main: [
        {
          type: 'cycle',
          cycle: {
            kind: 'bolt_circle',
            centerX: numExpr(50),
            centerY: numExpr(50),
            radius: numExpr(20),
            startAngleDeg: numExpr(0),
            holeCount: numExpr(4),
            drill: {
              kind: 'drill',
              surfaceZ: numExpr(0),
              depth: numExpr(-12),
              retractZ: numExpr(5),
              feed: numExpr(180),
            },
          },
        },
      ],
      subroutines: [],
    };
    const boltEval = evaluateIgmProgram(boltProg);
    expect(boltEval.warnings).toHaveLength(0);
    const boltCuts = boltEval.document.layers[0]!.segments.filter((s) => s.kind === 'cut');
    expect(boltCuts).toHaveLength(4);
    const boltBounds = computeBounds(boltCuts);
    expect(boltBounds.min.x).toBeCloseTo(30, 3);
    expect(boltBounds.max.x).toBeCloseTo(70, 3);
    expect(boltBounds.min.y).toBeCloseTo(30, 3);
    expect(boltBounds.max.y).toBeCloseTo(70, 3);
    expect(boltBounds.min.z).toBeCloseTo(-12, 3);

    // 2. Rectangular pocket with cornerRadius and stepDown
    const rectProg: IgmProgram = {
      version: 1,
      name: 'RECT_POCKET',
      units: 'mm',
      main: [
        {
          type: 'cycle',
          cycle: {
            kind: 'rect_pocket',
            centerX: numExpr(40),
            centerY: numExpr(30),
            lengthX: numExpr(30),
            widthY: numExpr(20),
            surfaceZ: numExpr(0),
            depth: numExpr(-6),
            retractZ: numExpr(5),
            stepDown: numExpr(3),
            cornerRadius: numExpr(5),
            clockwise: false,
            feed: numExpr(500),
            plungeFeed: numExpr(150),
            toolDiameter: numExpr(6),
          },
        },
      ],
      subroutines: [],
    };
    const rectEval = evaluateIgmProgram(rectProg);
    expect(rectEval.warnings).toHaveLength(0);
    const rectSegs = rectEval.document.layers[0]!.segments;
    const rectCuts = rectSegs.filter((s) => s.kind === 'cut');
    const rectArcs = rectSegs.filter((s): s is ArcSegment => s.type === 'arc');
    // 2 Z passes x 4 corner arcs on outer ring = 8 arcs
    expect(rectArcs).toHaveLength(8);
    expect(rectArcs.every((a) => a.clockwise === false)).toBe(true);
    const rectBounds = computeBounds(rectCuts);
    // 30x20 pocket centered at (40,30) with toolDia=6 (toolR=3) => X in [28, 52], Y in [23, 37]
    expect(rectBounds.min.x).toBeCloseTo(28, 3);
    expect(rectBounds.max.x).toBeCloseTo(52, 3);
    expect(rectBounds.min.y).toBeCloseTo(23, 3);
    expect(rectBounds.max.y).toBeCloseTo(37, 3);
    expect(rectBounds.min.z).toBeCloseTo(-6, 3);

    // 3. Circular pocket with 2 Z passes and default toolDiameter option
    const circProg: IgmProgram = {
      version: 1,
      name: 'CIRC_POCKET',
      units: 'mm',
      main: [
        {
          type: 'cycle',
          cycle: {
            kind: 'circ_pocket',
            centerX: numExpr(20),
            centerY: numExpr(25),
            radius: numExpr(15),
            surfaceZ: numExpr(0),
            depth: numExpr(-8),
            retractZ: numExpr(5),
            stepDown: numExpr(4),
            clockwise: true,
            feed: numExpr(450),
          },
        },
      ],
      subroutines: [],
    };
    const circEval = evaluateIgmProgram(circProg, { toolDiameter: 6 });
    expect(circEval.warnings).toHaveLength(0);
    const circSegs = circEval.document.layers[0]!.segments;
    const circArcs = circSegs.filter((s): s is ArcSegment => s.type === 'arc');
    // maxR = 15 - 3 = 12, stepOver = 3 => 4 rings x 2 180-deg arcs x 2 Z passes = 16 arcs
    expect(circArcs).toHaveLength(16);
    expect(circArcs.every((a) => a.clockwise === true)).toBe(true);
    expect(circArcs[0]!.center.x).toBeCloseTo(20, 3);
    expect(circArcs[0]!.center.y).toBeCloseTo(25, 3);
    const circBounds = computeBounds(circSegs.filter((s) => s.kind === 'cut'));
    expect(circBounds.min.z).toBeCloseTo(-8, 3);
  });

  it('lowers bolt_circle to RS274 G81/G83 and rect_pocket/circ_pocket to RS274 G1/G2/G3 moves', () => {
    // bolt_circle with drill -> G81 holes
    const boltDrillProg: IgmProgram = {
      version: 1,
      name: 'BOLT_G81',
      units: 'mm',
      main: [
        {
          type: 'cycle',
          cycle: {
            kind: 'bolt_circle',
            centerX: numExpr(0),
            centerY: numExpr(0),
            radius: numExpr(25),
            startAngleDeg: numExpr(0),
            holeCount: numExpr(4),
            drill: {
              kind: 'drill',
              surfaceZ: numExpr(0),
              depth: numExpr(-10),
              retractZ: numExpr(2),
              feed: numExpr(150),
            },
          },
        },
      ],
      subroutines: [],
    };
    const boltDrillLowered = lowerIgmProgram(boltDrillProg, RS274_KMOTIONX_CAPABILITIES);
    expect(boltDrillLowered.lowered).toBe(true);
    expect(boltDrillLowered.fullyFlattened).toBe(false);
    expect(boltDrillLowered.program.main).toHaveLength(4);
    expect(boltDrillLowered.program.main.every((op) => op.type === 'cycle' && op.cycle.kind === 'drill')).toBe(true);

    const boltG81 = compileProgramToRs274(boltDrillProg, { mode: 'structured' });
    expect(boltG81.usedMode).toBe('structured');
    expect(boltG81.gcode.match(/G81 /g)).toHaveLength(4);

    // bolt_circle with peck_drill -> G83 holes
    const boltPeckProg: IgmProgram = {
      version: 1,
      name: 'BOLT_G83',
      units: 'mm',
      main: [
        {
          type: 'cycle',
          cycle: {
            kind: 'bolt_circle',
            centerX: numExpr(10),
            centerY: numExpr(10),
            radius: numExpr(15),
            startAngleDeg: numExpr(0),
            holeCount: numExpr(3),
            drill: {
              kind: 'peck_drill',
              surfaceZ: numExpr(0),
              depth: numExpr(-15),
              retractZ: numExpr(3),
              peckDepth: numExpr(5),
              feed: numExpr(120),
            },
          },
        },
      ],
      subroutines: [],
    };
    const boltG83 = compileProgramToRs274(boltPeckProg, { mode: 'structured' });
    expect(boltG83.usedMode).toBe('structured');
    expect(boltG83.gcode.match(/G83 /g)).toHaveLength(3);
    expect(boltG83.gcode).toContain('Q5');

    // rect_pocket with cornerRadius -> G1 and G3 (CCW) moves
    const rectProg: IgmProgram = {
      version: 1,
      name: 'RECT_RS274',
      units: 'mm',
      main: [
        {
          type: 'cycle',
          cycle: {
            kind: 'rect_pocket',
            centerX: numExpr(0),
            centerY: numExpr(0),
            lengthX: numExpr(30),
            widthY: numExpr(20),
            surfaceZ: numExpr(0),
            depth: numExpr(-5),
            retractZ: numExpr(5),
            cornerRadius: numExpr(5),
            clockwise: false,
            feed: numExpr(400),
            toolDiameter: numExpr(6),
          },
        },
      ],
      subroutines: [],
    };
    const rectLowered = lowerIgmProgram(rectProg, RS274_KMOTIONX_CAPABILITIES);
    expect(rectLowered.lowered).toBe(true);
    expect(rectLowered.fullyFlattened).toBe(false);
    expect(rectLowered.program.main.some((op) => op.type === 'linear')).toBe(true);
    expect(rectLowered.program.main.some((op) => op.type === 'arc')).toBe(true);

    const rectRs274 = compileProgramToRs274(rectProg, { mode: 'structured' });
    expect(rectRs274.usedMode).toBe('structured');
    expect(rectRs274.gcode).toContain('G1 ');
    expect(rectRs274.gcode).toContain('G3 ');

    // circ_pocket (CW) -> G1 and G2 moves
    const circProg: IgmProgram = {
      version: 1,
      name: 'CIRC_RS274',
      units: 'mm',
      main: [
        {
          type: 'cycle',
          cycle: {
            kind: 'circ_pocket',
            centerX: numExpr(10),
            centerY: numExpr(20),
            radius: numExpr(12),
            surfaceZ: numExpr(0),
            depth: numExpr(-4),
            retractZ: numExpr(5),
            clockwise: true,
            feed: numExpr(350),
            toolDiameter: numExpr(6),
          },
        },
      ],
      subroutines: [],
    };
    const circRs274 = compileProgramToRs274(circProg, { mode: 'structured' });
    expect(circRs274.usedMode).toBe('structured');
    expect(circRs274.gcode).toContain('G1 ');
    expect(circRs274.gcode).toContain('G2 ');

    // Parameterized unsupported cycle triggers full flattening cleanly
    const paramBoltProg: IgmProgram = {
      version: 1,
      name: 'PARAM_BOLT',
      units: 'mm',
      main: [
        { type: 'param_assign', target: 1, expr: numExpr(20) },
        {
          type: 'cycle',
          cycle: {
            kind: 'bolt_circle',
            centerX: numExpr(0),
            centerY: numExpr(0),
            radius: { type: 'param', id: 1 },
            startAngleDeg: numExpr(0),
            holeCount: numExpr(4),
            drill: {
              kind: 'drill',
              surfaceZ: numExpr(0),
              depth: numExpr(-8),
              retractZ: numExpr(2),
              feed: numExpr(150),
            },
          },
        },
      ],
      subroutines: [],
    };
    const paramLowered = lowerIgmProgram(paramBoltProg, RS274_KMOTIONX_CAPABILITIES);
    expect(paramLowered.fullyFlattened).toBe(true);
    expect(paramLowered.warnings.some((w) => w.includes('bolt_circle'))).toBe(true);
  });

  it('evaluates if_goto + label loops and falls back to flattened RS274', () => {
    // Loop #1 from 1 to 4, stepping X by +10 each iteration
    const prog: IgmProgram = {
      version: 1,
      name: 'IF_GOTO_LOOP',
      units: 'mm',
      main: [
        { type: 'param_assign', target: 1, expr: numExpr(0) },
        { type: 'label', id: 'LOOP' },
        {
          type: 'param_assign',
          target: 1,
          expr: { type: 'binary', op: '+', left: { type: 'param', id: 1 }, right: numExpr(1) },
        },
        {
          type: 'linear',
          axes: { x: { value: numExpr(10), incremental: true } },
          feed: numExpr(300),
        },
        {
          type: 'if_goto',
          left: { type: 'param', id: 1 },
          op: '<',
          right: numExpr(4),
          targetLabel: 'LOOP',
        },
      ],
      subroutines: [],
    };

    const evalRes = evaluateIgmProgram(prog);
    expect(evalRes.warnings).toHaveLength(0);
    const segs = evalRes.document.layers[0]!.segments;
    expect(segs).toHaveLength(4);
    expect(segs[3]!.end.x).toBeCloseTo(40, 3);

    const compiled = compileProgramToRs274(prog, { mode: 'structured' });
    expect(compiled.usedMode).toBe('flattened');
    expect(compiled.fellBack).toBe(true);
    expect(compiled.gcode).toContain('X40');
  });

  it('evaluates sectionRepeat backward loops and falls back to flattened RS274', () => {
    // LBL 1 ... G1 IX5 ... CALL LBL 1 REP (total 3 executions)
    const prog: IgmProgram = {
      version: 1,
      name: 'SECTION_REPEAT',
      units: 'mm',
      main: [
        { type: 'label', id: 1 },
        {
          type: 'linear',
          axes: {
            x: { value: numExpr(5), incremental: true },
            z: { value: numExpr(-2), incremental: true },
          },
          feed: numExpr(250),
        },
        {
          type: 'sub_call',
          target: 1,
          repeat: numExpr(3),
          sectionRepeat: true,
        },
      ],
      subroutines: [],
    };

    const evalRes = evaluateIgmProgram(prog);
    expect(evalRes.warnings).toHaveLength(0);
    const segs = evalRes.document.layers[0]!.segments;
    expect(segs).toHaveLength(3);
    expect(segs[2]!.end.x).toBeCloseTo(15, 3);
    expect(segs[2]!.end.z).toBeCloseTo(-6, 3);

    const compiled = compileProgramToRs274(prog, { mode: 'structured' });
    expect(compiled.usedMode).toBe('flattened');
    expect(compiled.fellBack).toBe(true);
    expect(compiled.gcode).toContain('X15');
    expect(compiled.gcode).toContain('Z-6');
  });

  it.each([-810, 810])('preserves %s degrees and proportional rise through RS274 helix blocks', angle => {
    const axis = (n: number) => ({ value: numExpr(n) });
    const sourceRef = { source: 'cam', key: 'helix', line: 42 };
    const program: IgmProgram = { version: 1, units: 'mm', subroutines: [], main: [
      { type: 'rapid', axes: { x: axis(15), y: axis(10), z: axis(2) } },
      { type: 'pole', x: axis(10), y: axis(10) },
      { type: 'polar_arc', angle: { ...axis(angle), incremental: true }, clockwise: angle < 0,
        z: { ...axis(-4.5), incremental: true }, feed: numExpr(250), sourceRef },
    ] };
    for (const fullCircle of [true, false]) {
      const capabilities = { ...RS274_KMOTIONX_CAPABILITIES, arcs: { ...RS274_KMOTIONX_CAPABILITIES.arcs!, fullCircle } };
      const expected = fullCircle ? [0, -2, -2.5] : [1, 0, -1, -2, -2.5];
      const { code } = emitRs274FromProgram(program, {}, { capabilities });
      const arcs = evaluateIgmProgram(parseGcodeToProgram(code)).document.layers.flatMap(l =>
        l.segments.filter(s => s.type === 'arc'));
      expect(arcs.map(s => s.end.z)).toEqual(expected);
      expect(arcs.at(-1)?.end.y).toBeCloseTo(angle < 0 ? 5 : 15);
      expect(arcs.every(s => s.clockwise === (angle < 0))).toBe(true);
      const blocks = lowerIgmProgram(program, capabilities).program.main.slice(2);
      expect(blocks.every(op => op.sourceRef?.line === 42)).toBe(true);
      expect(() => emitRs274FromProgram(program, {}, { capabilities: {
        ...capabilities, arcs: { ...capabilities.arcs, helical: false },
      } })).toThrow(/helix support/);
    }
  });

  it('evaluates pole, polar_linear, and polar_arc and emits structured RS274 #4901-#4910', () => {
    const prog: IgmProgram = {
      version: 1,
      name: 'POLAR_TEST',
      units: 'mm',
      main: [
        {
          type: 'rapid',
          axes: {
            x: { value: numExpr(0), incremental: false },
            y: { value: numExpr(0), incremental: false },
            z: { value: numExpr(5), incremental: false },
          },
        },
        {
          type: 'pole',
          x: { value: numExpr(50), incremental: false },
          y: { value: numExpr(40), incremental: false },
        },
        {
          type: 'polar_linear',
          rapid: true,
          radius: { value: numExpr(20), incremental: false },
          angle: { value: numExpr(0), incremental: false },
        },
        {
          type: 'polar_arc',
          angle: { value: numExpr(90), incremental: false },
          clockwise: false,
          z: { value: numExpr(-2), incremental: true },
          feed: numExpr(400),
        },
      ],
      subroutines: [],
    };

    // 1. Direct evaluation
    const evalRes = evaluateIgmProgram(prog);
    expect(evalRes.warnings).toHaveLength(0);
    const segs = evalRes.document.layers[0]!.segments;
    expect(segs).toHaveLength(3);
    // Polar linear rapid to (50 + 20*cos(0), 40 + 20*sin(0)) = (70, 40, 5)
    expect(segs[1]!.type).toBe('line');
    expect(segs[1]!.kind).toBe('rapid');
    expect(segs[1]!.end.x).toBeCloseTo(70, 3);
    expect(segs[1]!.end.y).toBeCloseTo(40, 3);
    expect(segs[1]!.end.z).toBeCloseTo(5, 3);
    // Polar arc CCW to angle 90 deg -> (50, 60, 3) with center (50, 40)
    const arc = segs[2] as ArcSegment;
    expect(arc.type).toBe('arc');
    expect(arc.clockwise).toBe(false);
    expect(arc.center.x).toBeCloseTo(50, 3);
    expect(arc.center.y).toBeCloseTo(40, 3);
    expect(arc.end.x).toBeCloseTo(50, 3);
    expect(arc.end.y).toBeCloseTo(60, 3);
    expect(arc.end.z).toBeCloseTo(3, 3);

    // 2. Structured RS274 emission uses #4901-#4910 without falling back
    const compiled = compileProgramToRs274(prog, { mode: 'structured' });
    expect(compiled.usedMode).toBe('structured');
    expect(compiled.fellBack).toBe(false);
    expect(compiled.gcode).toContain('#4901 = 0');
    expect(compiled.gcode).toContain('#4910 = 0');
    expect(compiled.gcode).toContain('#4901 = 50');
    expect(compiled.gcode).toContain('#4902 = 40');
    expect(compiled.gcode).toContain('G0 X#4906 Y#4907');
    expect(compiled.gcode).toContain('G3 X#4906 Y#4907 Z#4910 I#4908 J#4909 F400');

    // 3. Re-parsing & evaluating the emitted RS274 matches the direct evaluation
    const reparsed = parseGcodeToProgram(compiled.gcode);
    const reEval = evaluateIgmProgram(reparsed);
    expect(reEval.warnings).toHaveLength(0);
    const reArc = reEval.document.layers[0]!.segments.find(
      (s): s is ArcSegment => s.type === 'arc',
    );
    expect(reArc).toBeDefined();
    expect(reArc!.end.x).toBeCloseTo(50, 2);
    expect(reArc!.end.y).toBeCloseTo(60, 2);
    expect(reArc!.end.z).toBeCloseTo(3, 2);
    expect(reArc!.center.x).toBeCloseTo(50, 2);
    expect(reArc!.center.y).toBeCloseTo(40, 2);
  });

  it('evaluates datum_shift, mirror, and rotation transforms and falls back to flattened RS274', () => {
    const prog: IgmProgram = {
      version: 1,
      name: 'TRANSFORM_TEST',
      units: 'mm',
      main: [
        { type: 'transform', kind: 'datum_shift', x: numExpr(100), y: numExpr(50), z: numExpr(10) },
        { type: 'transform', kind: 'mirror', axes: ['x'] },
        { type: 'transform', kind: 'rotation', angleDeg: numExpr(90) },
        { type: 'radius_comp', mode: 'left' },
        {
          type: 'linear',
          axes: {
            x: { value: numExpr(10), incremental: false },
            y: { value: numExpr(0), incremental: false },
            z: { value: numExpr(-2), incremental: false },
          },
          feed: numExpr(300),
        },
        {
          type: 'arc',
          axes: {
            x: { value: numExpr(0), incremental: false },
            y: { value: numExpr(10), incremental: false },
          },
          centerMode: 'absolute',
          center: { x: numExpr(0), y: numExpr(0) },
          clockwise: false,
          plane: 'XY',
          feed: numExpr(300),
        },
      ],
      subroutines: [],
    };

    const evalRes = evaluateIgmProgram(prog);
    expect(evalRes.warnings).toHaveLength(0);
    const segs = evalRes.document.layers[0]!.segments;
    expect(segs).toHaveLength(2);

    // Local (10, 0, -2) -> mirrorX (-10, 0) -> rot90 (0, -10) -> datum (+100, +50, +10) => (100, 40, 8)
    expect(segs[0]!.end.x).toBeCloseTo(100, 3);
    expect(segs[0]!.end.y).toBeCloseTo(40, 3);
    expect(segs[0]!.end.z).toBeCloseTo(8, 3);
    // Odd mirror flips radius comp left -> right
    expect(segs[0]!.comp).toBe('right');

    // Local (0, 10) -> mirrorX (0, 10) -> rot90 (-10, 0) -> datum (90, 50); center (0,0) -> (100, 50)
    // Odd mirror flips CCW (clockwise: false) -> CW (clockwise: true)
    const arc = segs[1] as ArcSegment;
    expect(arc.type).toBe('arc');
    expect(arc.clockwise).toBe(true);
    expect(arc.comp).toBe('right');
    expect(arc.end.x).toBeCloseTo(90, 3);
    expect(arc.end.y).toBeCloseTo(50, 3);
    expect(arc.center.x).toBeCloseTo(100, 3);
    expect(arc.center.y).toBeCloseTo(50, 3);

    // RS274 has transforms: false -> falls back to flattened
    const compiled = compileProgramToRs274(prog, { mode: 'structured' });
    expect(compiled.usedMode).toBe('flattened');
    expect(compiled.fellBack).toBe(true);
    expect(compiled.gcode).toContain('G2 ');
  });

  it('falls back to flattened RS274 when an arc uses incremental endpoint axes', () => {
    const prog: IgmProgram = {
      version: 1,
      name: 'INC_ARC_TEST',
      units: 'mm',
      main: [
        {
          type: 'rapid',
          axes: {
            x: { value: numExpr(10), incremental: false },
            y: { value: numExpr(0), incremental: false },
          },
        },
        {
          type: 'arc',
          axes: {
            x: { value: numExpr(-10), incremental: true },
            y: { value: numExpr(10), incremental: true },
          },
          centerMode: 'absolute',
          center: { x: numExpr(0), y: numExpr(0) },
          clockwise: false,
          plane: 'XY',
          feed: numExpr(300),
        },
      ],
      subroutines: [],
    };

    const compiled = compileProgramToRs274(prog, { mode: 'structured' });
    expect(compiled.usedMode).toBe('flattened');
    expect(compiled.fellBack).toBe(true);
    expect(compiled.warnings.some((w) => w.includes('incremental arc'))).toBe(true);
    expect(compiled.gcode).toContain('G3 X0 Y10');
  });

  it('allocates collision-free scratch parameters for polar moves and Q0 when #4900/#4901 are used', () => {
    const prog: IgmProgram = {
      version: 1,
      name: 'POLAR_COLLISION_TEST',
      units: 'mm',
      main: [
        { type: 'param_assign', target: 4900, expr: numExpr(25) },
        { type: 'param_assign', target: 4901, expr: numExpr(15) },
        { type: 'param_assign', target: 0, expr: numExpr(10) },
        {
          type: 'rapid',
          axes: {
            x: { value: { type: 'param', id: 4900 }, incremental: false },
            y: { value: { type: 'param', id: 4901 }, incremental: false },
            z: { value: { type: 'param', id: 0 }, incremental: false },
          },
        },
        {
          type: 'pole',
          x: { value: numExpr(50), incremental: false },
          y: { value: numExpr(40), incremental: false },
        },
        {
          type: 'polar_linear',
          rapid: true,
          radius: { value: numExpr(20), incremental: false },
          angle: { value: numExpr(0), incremental: false },
        },
        {
          type: 'polar_arc',
          angle: { value: numExpr(90), incremental: false },
          clockwise: false,
          feed: numExpr(400),
        },
      ],
      subroutines: [],
    };

    const compiled = compileProgramToRs274(prog, { mode: 'structured' });
    expect(compiled.usedMode).toBe('structured');
    expect(compiled.fellBack).toBe(false);

    // User parameters #4900 and #4901 are preserved untouched (not overwritten with 0 for polar init)
    expect(compiled.gcode).toContain('#4900 = 25');
    expect(compiled.gcode).toContain('#4901 = 15');
    expect(compiled.gcode).not.toContain('#4901 = 0');

    // Q0 mapped to the shifted base (#4889) and polar regs to #4890..#4899 (all <= 5050, no collision with 4900/4901)
    expect(compiled.gcode).toContain('#4889 = 10');
    expect(compiled.gcode).toContain('Z#4889');
    expect(compiled.gcode).toContain('#4890 = 0');
    expect(compiled.gcode).toContain('#4899 = 0');
    expect(compiled.gcode).toContain('#4890 = 50');
    expect(compiled.gcode).toContain('#4891 = 40');

    // Re-parsing and evaluating the emitted RS274 matches the direct evaluation
    const directEval = evaluateIgmProgram(prog);
    const reparsed = parseGcodeToProgram(compiled.gcode);
    const reEval = evaluateIgmProgram(reparsed);
    expect(reEval.warnings).toHaveLength(0);
    const directArc = directEval.document.layers[0]!.segments.find(
      (s): s is ArcSegment => s.type === 'arc',
    );
    const reArc = reEval.document.layers[0]!.segments.find(
      (s): s is ArcSegment => s.type === 'arc',
    );
    expect(reArc).toBeDefined();
    expect(reArc!.end.x).toBeCloseTo(directArc!.end.x, 2);
    expect(reArc!.end.y).toBeCloseTo(directArc!.end.y, 2);
    expect(reArc!.end.z).toBeCloseTo(directArc!.end.z, 2);
    expect(reArc!.center.x).toBeCloseTo(directArc!.center.x, 2);
    expect(reArc!.center.y).toBeCloseTo(directArc!.center.y, 2);
  });

  it('round-trips G84, G85-G89, and G98/G99 through parseGcodeToProgram and emitRs274FromProgram', () => {
    const gcode = [
      'G21 G90 G17',
      'G0 X0 Y0 Z10',
      'G98 G84 X10 Y10 Z-12 R2 P1.5 F300',
      'G80',
      'G99 G85 X20 Y10 Z-15 R2 F200',
      'G80',
      'G86 X30 Y10 Z-15 R2 F200',
      'G80',
      'G87 X40 Y10 Z-15 R2 F200',
      'G80',
      'G98 G88 X50 Y10 Z-15 R2 P0.5 F200',
      'G80',
      'G89 X60 Y10 Z-15 R2 P0.75 F200',
      'G80',
      'M30',
    ].join('\n');

    const prog = parseGcodeToProgram(gcode);
    const cycles = prog.main.filter((op) => op.type === 'cycle');
    expect(cycles).toHaveLength(6);

    // G84 tap with pitch P1.5 and G98
    const c84 = cycles[0]!;
    expect(c84.type === 'cycle' && c84.cycle.kind).toBe('tap');
    if (c84.type === 'cycle' && c84.cycle.kind === 'tap') {
      expect(c84.cycle.retractMode).toBe('initial');
      expect(c84.cycle.pitch).toEqual(numExpr(1.5));
    }

    // G85 bore (feed retract) with G99
    const c85 = cycles[1]!;
    if (c85.type === 'cycle' && c85.cycle.kind === 'bore') {
      expect(c85.cycle.retractMode).toBe('r_plane');
      expect(c85.cycle.retractFeed).toEqual(numExpr(200));
      expect(c85.cycle.stopSpindleAtBottom).toBeUndefined();
      expect(c85.cycle.dwellSec).toBeUndefined();
    } else {
      throw new Error('Expected G85 bore cycle');
    }

    // G86 bore (stopSpindleAtBottom)
    const c86 = cycles[2]!;
    if (c86.type === 'cycle' && c86.cycle.kind === 'bore') {
      expect(c86.cycle.retractMode).toBe('r_plane');
      expect(c86.cycle.stopSpindleAtBottom).toBe(true);
      expect(c86.cycle.retractFeed).toBeUndefined();
      expect(c86.cycle.dwellSec).toBeUndefined();
    } else {
      throw new Error('Expected G86 bore cycle');
    }

    // G87 bore (plain back-bore)
    const c87 = cycles[3]!;
    if (c87.type === 'cycle' && c87.cycle.kind === 'bore') {
      expect(c87.cycle.stopSpindleAtBottom).toBeUndefined();
      expect(c87.cycle.retractFeed).toBeUndefined();
      expect(c87.cycle.dwellSec).toBeUndefined();
    } else {
      throw new Error('Expected G87 bore cycle');
    }

    // G88 bore (stopSpindleAtBottom + dwell P0.5) with G98
    const c88 = cycles[4]!;
    if (c88.type === 'cycle' && c88.cycle.kind === 'bore') {
      expect(c88.cycle.retractMode).toBe('initial');
      expect(c88.cycle.stopSpindleAtBottom).toBe(true);
      expect(c88.cycle.dwellSec).toEqual(numExpr(0.5));
    } else {
      throw new Error('Expected G88 bore cycle');
    }

    // G89 bore (retractFeed + dwell P0.75)
    const c89 = cycles[5]!;
    if (c89.type === 'cycle' && c89.cycle.kind === 'bore') {
      expect(c89.cycle.retractFeed).toEqual(numExpr(200));
      expect(c89.cycle.dwellSec).toEqual(numExpr(0.75));
    } else {
      throw new Error('Expected G89 bore cycle');
    }

    // Emit back to RS274 and verify lossless round-trip
    const emitted = emitRs274FromProgram(prog);
    expect(emitted.warnings).toHaveLength(0);
    expect(emitted.code).toContain('G98 G84 X10 Y10 Z-12 R2 P1.5 F300');
    expect(emitted.code).toContain('G99 G85 X20 Y10 Z-15 R2 F200');
    expect(emitted.code).toContain('G86 X30 Y10 Z-15 R2 F200');
    expect(emitted.code).toContain('G87 X40 Y10 Z-15 R2 F200');
    expect(emitted.code).toContain('G98 G88 X50 Y10 Z-15 R2 P0.5 F200');
    expect(emitted.code).toContain('G89 X60 Y10 Z-15 R2 P0.75 F200');
  });

  it('round-trips G54-G59.3, G53, G43/G49, G28/G30, G04, M7/M8/M9 and parses G52/G92/G92.1', () => {
    const gcode = [
      'G21 G90 G17',
      'G54',
      'G55',
      'G59.1',
      'G59.2',
      'G59.3',
      'G53 G0 Z0',
      'T1 M6',
      'G43 H1',
      'M7',
      'M8',
      'G04 P1.25',
      'G1 X10 Y20 F400',
      'M9',
      'G49',
      'G91 G28 Z0',
      'G90',
      'G30',
      'M30',
    ].join('\n');

    const prog = parseGcodeToProgram(gcode);
    const workOffsets = prog.main.filter((op) => op.type === 'work_offset');
    expect(workOffsets.map((op) => (op.type === 'work_offset' ? op.system : ''))).toEqual([
      'G54',
      'G55',
      'G59.1',
      'G59.2',
      'G59.3',
      'G53',
    ]);

    const tlcOps = prog.main.filter((op) => op.type === 'tool_length_comp');
    expect(tlcOps).toHaveLength(2);
    expect(tlcOps[0]).toMatchObject({ type: 'tool_length_comp', active: true, offsetIndex: 1 });
    expect(tlcOps[1]).toMatchObject({ type: 'tool_length_comp', active: false });

    const coolantOps = prog.main.filter((op) => op.type === 'coolant');
    expect(coolantOps.map((op) => (op.type === 'coolant' ? op.mode : ''))).toEqual([
      'mist',
      'flood',
      'off',
    ]);

    const dwellOps = prog.main.filter((op) => op.type === 'dwell');
    expect(dwellOps).toHaveLength(1);
    expect(dwellOps[0]).toMatchObject({ type: 'dwell', seconds: numExpr(1.25) });

    const homeOps = prog.main.filter((op) => op.type === 'home');
    expect(homeOps).toHaveLength(2);
    expect(homeOps[0]).toMatchObject({
      type: 'home',
      reference: 28,
      axes: { z: { value: numExpr(0), incremental: true } },
    });
    expect(homeOps[1]).toMatchObject({ type: 'home', reference: 30 });

    // Emit back to RS274 and verify round-trip
    const emitted = emitRs274FromProgram(prog);
    expect(emitted.warnings).toHaveLength(0);
    expect(emitted.code).toContain('G54');
    expect(emitted.code).toContain('G55');
    expect(emitted.code).toContain('G59.1');
    expect(emitted.code).toContain('G59.2');
    expect(emitted.code).toContain('G59.3');
    expect(emitted.code).toContain('G53');
    expect(emitted.code).toContain('G43 H1');
    expect(emitted.code).toContain('G49');
    expect(emitted.code).toContain('M7');
    expect(emitted.code).toContain('M8');
    expect(emitted.code).toContain('M9');
    expect(emitted.code).toContain('G4 P1.25');
    expect(emitted.code).toContain('G28 Z0');
    expect(emitted.code).toContain('G30');

    // G52 / G92 / G92.1 parse into transform datum_shift ops without emitting spurious moves
    const datumProg = parseGcodeToProgram(
      ['G21 G90', 'G52 X10 Y20', 'G1 X5 Y5 F300', 'G92 X0 Y0', 'G92.1', 'M30'].join('\n'),
    );
    const transforms = datumProg.main.filter((op) => op.type === 'transform');
    expect(transforms).toHaveLength(3);
    expect(transforms[0]).toMatchObject({
      type: 'transform',
      kind: 'datum_shift',
      x: numExpr(10),
      y: numExpr(20),
    });
    expect(transforms[1]).toMatchObject({
      type: 'transform',
      kind: 'datum_shift',
      x: numExpr(0),
      y: numExpr(0),
    });
    expect(transforms[2]).toMatchObject({
      type: 'transform',
      kind: 'datum_shift',
      reset: true,
    });
    // Only the single G1 X5 Y5 move should exist (G52/G92 must not emit extra motion ops)
    expect(datumProg.main.filter((op) => op.type === 'rapid' || op.type === 'linear')).toHaveLength(1);
  });

  it('suppresses redundant modal words (G42/G41/G40, G21/G17/G90, F, M3/M8) and resets modals at subroutine boundaries', () => {
    const prog: IgmProgram = {
      version: 1,
      name: 'MODAL_DEDUP_TEST',
      units: 'mm',
      main: [
        { type: 'units', unit: 'mm' },
        { type: 'plane', plane: 'XY' },
        { type: 'distance_mode', mode: 'absolute' },
        { type: 'tool_change', tool: 1, spindleSpeed: numExpr(2500), feed: numExpr(300) },
        { type: 'spindle', state: 'cw', speed: numExpr(2500) },
        { type: 'coolant', mode: 'flood' },
        { type: 'coolant', mode: 'flood' },
        { type: 'radius_comp', mode: 'right' },
        {
          type: 'linear',
          axes: { x: { value: numExpr(10), incremental: false } },
          feed: numExpr(300),
          mCodes: [3, 8],
        },
        { type: 'radius_comp', mode: 'right' },
        {
          type: 'linear',
          axes: { x: { value: numExpr(20), incremental: false } },
          feed: numExpr(300),
          mCodes: [3],
        },
        { type: 'radius_comp', mode: 'left' },
        { type: 'radius_comp', mode: 'left' },
        {
          type: 'linear',
          axes: { y: { value: numExpr(15), incremental: false } },
          feed: numExpr(450),
        },
        { type: 'radius_comp', mode: 'none' },
        { type: 'radius_comp', mode: 'none' },
        { type: 'sub_call', target: 200 },
        { type: 'm_code', code: 30 },
      ],
      subroutines: [
        {
          id: 200,
          body: [
            { type: 'radius_comp', mode: 'right' },
            {
              type: 'linear',
              axes: { x: { value: numExpr(5), incremental: false } },
              feed: numExpr(450),
              mCodes: [3],
            },
            { type: 'radius_comp', mode: 'none' },
          ],
        },
      ],
    };

    const emitted = emitRs274FromProgram(prog);
    expect(emitted.warnings).toHaveLength(0);

    const [mainPart, subPart] = emitted.code.split('O200');
    expect(mainPart).toBeDefined();
    expect(subPart).toBeDefined();

    // Header emits G21, G90, G17 once; redundant ops in main are suppressed
    expect(mainPart!.match(/\bG21\b/g)).toHaveLength(1);
    expect(mainPart!.match(/\bG17\b/g)).toHaveLength(1);
    expect(mainPart!.match(/\bG90\b/g)).toHaveLength(1);

    // G42, G41, G40 each emitted once in main (no redundant repeats)
    expect(mainPart!.match(/\bG42\b/g)).toHaveLength(1);
    expect(mainPart!.match(/\bG41\b/g)).toHaveLength(1);
    expect(mainPart!.match(/\bG40\b/g)).toHaveLength(1);

    // M3 emitted only once (from tool_change S2500 M3), not repeated on spindle/linear ops
    expect(mainPart!.match(/\bM3\b/g)).toHaveLength(1);
    // M8 emitted only once
    expect(mainPart!.match(/\bM8\b/g)).toHaveLength(1);
    // F300 emitted once (from tool_change), not repeated on linear moves; F450 emitted once on change
    expect(mainPart!.match(/\bF300\b/g)).toHaveLength(1);
    expect(mainPart!.match(/\bF450\b/g)).toHaveLength(1);

    // Subroutine resets volatile modals so O200 is self-contained (re-emits G42, M3, F450, G40)
    expect(subPart!.match(/\bG42\b/g)).toHaveLength(1);
    expect(subPart!.match(/\bM3\b/g)).toHaveLength(1);
    expect(subPart!.match(/\bF450\b/g)).toHaveLength(1);
    expect(subPart!.match(/\bG40\b/g)).toHaveLength(1);
  });

  it('preserves arc.mCodes in parseGcodeToProgram and orders before/during/after M-codes in RS274 output', () => {
    const gcode = [
      'G21 G90 G17',
      'G0 X10 Y0 Z5',
      'G1 Z-2 F150 M3',
      'G2 X0 Y10 I-10 J0 F200 M8 M62',
      'G3 X-10 Y0 I0 J-10 F200 M3 M5',
      'G0 Z50 M9 M30',
    ].join('\n');

    const prog = parseGcodeToProgram(gcode);
    const arcs = prog.main.filter((op) => op.type === 'arc');
    expect(arcs).toHaveLength(2);
    expect(arcs[0]!.type === 'arc' && arcs[0]!.mCodes).toEqual([8, 62]);
    expect(arcs[1]!.type === 'arc' && arcs[1]!.mCodes).toEqual([3, 5]);

    const rapids = prog.main.filter((op) => op.type === 'rapid');
    expect(rapids).toHaveLength(2);
    expect(rapids[1]!.type === 'rapid' && rapids[1]!.mCodes).toEqual([9, 30]);

    const emitted = emitRs274FromProgram(prog);
    expect(emitted.warnings).toHaveLength(0);

    const lines = emitted.code.split('\n').map((l) => l.trim()).filter(Boolean);

    // M3 ('before') appears before the G1 plunge, and is NOT repeated before G3 (already CW)
    const idxM3 = lines.indexOf('M3');
    const idxPlunge = lines.findIndex((l) => l.startsWith('G1 Z-2'));
    expect(idxM3).toBeGreaterThan(-1);
    expect(idxPlunge).toBeGreaterThan(idxM3);
    expect(emitted.code.match(/\bM3\b/g)).toHaveLength(1);

    // M8 ('before') appears before G2 arc; M62 ('during') stays on the G2 arc block
    const idxM8 = lines.indexOf('M8');
    const idxG2 = lines.findIndex((l) => l.startsWith('G2 X0 Y10'));
    expect(idxM8).toBeGreaterThan(idxPlunge);
    expect(idxG2).toBeGreaterThan(idxM8);
    expect(lines[idxG2]).toContain('M62');

    // M5 ('after') appears after G3 arc; redundant F200 on G3 is suppressed
    const idxG3 = lines.findIndex((l) => l.startsWith('G3 X-10 Y0'));
    const idxM5 = lines.indexOf('M5');
    expect(idxG3).toBeGreaterThan(idxG2);
    expect(lines[idxG3]).not.toContain('F200');
    expect(idxM5).toBeGreaterThan(idxG3);

    // Retract G0 Z50 executes before M9 and M30 ('after')
    const idxRetract = lines.findIndex((l) => l === 'G0 Z50');
    const idxEnd = lines.findIndex((l) => l.includes('M30'));
    expect(idxRetract).toBeGreaterThan(idxM5);
    expect(idxEnd).toBeGreaterThan(idxRetract);
    expect(lines[idxEnd]).toContain('M9');
    expect(lines[idxEnd]).toContain('M30');
  });

  it('derives a GRBL dialect via createRs274Dialect that automatically lowers G83 peck drill without code duplication', () => {
    const grbl = createRs274Dialect({
      id: 'grbl',
      name: 'GRBL / FluidNC',
      capabilities: GRBL_CAPABILITIES,
      hooks: {
        emitHeader: () => ['%'],
        emitFooter: () => ['%'],
      },
    });

    const prog: IgmProgram = {
      version: 1,
      name: 'GRBL_TEST',
      units: 'mm',
      main: [
        { type: 'rapid', axes: { x: { value: numExpr(10) }, y: { value: numExpr(10) }, z: { value: numExpr(5) } } },
        {
          type: 'cycle',
          cycle: {
            kind: 'peck_drill',
            surfaceZ: numExpr(0),
            depth: numExpr(-6),
            retractZ: numExpr(2),
            peckDepth: numExpr(2),
            feed: numExpr(120),
          },
        },
      ],
      subroutines: [],
    };

    const emitted = grbl.emitFromProgram!(prog);
    const lines = emitted.code.split('\n');
    expect(lines[0]).toBe('%');
    expect(lines[lines.length - 1]).toBe('%');
    expect(emitted.code).not.toContain('G83');
    expect(emitted.code).toContain('G1');
    expect(emitted.code).toContain('Z-6');
  });

  it('passes the shared PluginDialect contract suite (RS274)', () => {
    const res = verifyDialectContract(
      rs274Dialect,
      'G21 G90 G17\nG0 X0 Y0 Z5\nG1 Z-2 F120\nG1 X20 Y0 F400\nG3 X30 Y10 I0 J10\nG0 Z5\nM30',
    );
    expect(res.failures).toEqual([]);
    expect(res.passed).toBe(true);
  });
});

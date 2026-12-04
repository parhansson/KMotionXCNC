import { describe, expect, it } from 'vitest';
import {
  FLAT_ONLY_CAPABILITIES,
  type PostCapabilities,
} from '@kmxcnc/igm';
import {
  evaluateIgmProgram,
  lowerIgmProgram,
} from '@kmxcnc/cam-engine';
import {
  MillPostProcessor,
  RS274_KMOTIONX_CAPABILITIES,
  parseGcodeToProgram,
} from './index';

describe('@kmxcnc/cam-engine IgmProgram (structured IR, evaluator, lowering, RS274)', () => {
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
      (s) => s.sourceRef?.kind === 'gcode' && (s.sourceRef.callStack?.length ?? 0) > 0,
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
});

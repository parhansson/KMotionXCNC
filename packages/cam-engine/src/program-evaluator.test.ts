import { describe, expect, it } from 'vitest';
import {
  FLAT_ONLY_CAPABILITIES,
  type IgmProgram,
  type PostCapabilities,
  numExpr,
} from '@kmxcnc/igm';
import { evaluateIgmProgram, lowerIgmProgram } from './program-evaluator';

const FULL_CAPS_NO_CYCLES: PostCapabilities = {
  subroutines: true,
  namedSubroutines: true,
  params: true,
  conditionals: true,
  mixedAbsIncPerBlock: true,
  polar: true,
  transforms: true,
  incrementalArcs: true,
  cycles: [],
};

describe('@kmxcnc/cam-engine program-evaluator Wave 1 cycles & ops', () => {
  it('evaluates and lowers tap cycle with retractMode initial vs r_plane', () => {
    const prog: IgmProgram = {
      version: 1,
      units: 'mm',
      main: [
        { type: 'rapid', axes: { x: { value: numExpr(10) }, y: { value: numExpr(20) }, z: { value: numExpr(25) } } },
        {
          type: 'cycle',
          cycle: {
            kind: 'tap',
            surfaceZ: numExpr(0),
            depth: numExpr(-12),
            retractZ: numExpr(2),
            feed: numExpr(300),
            pitch: numExpr(1.5),
            retractMode: 'initial',
          },
        },
        {
          type: 'cycle',
          cycle: {
            kind: 'tap',
            surfaceZ: numExpr(0),
            depth: numExpr(-10),
            retractZ: numExpr(2),
            feed: numExpr(300),
            retractMode: 'r_plane',
          },
          at: { x: { value: numExpr(30) }, y: { value: numExpr(20) } },
        },
      ],
      subroutines: [],
    };

    const res = evaluateIgmProgram(prog);
    expect(res.warnings).toHaveLength(0);
    const segs = res.document.layers[0]!.segments;
    // First tap: rapid to (10,20,25), rapid to Z=2, cut to Z=-12, cut back to Z=2, rapid to Z=25
    expect(segs[1]?.kind).toBe('rapid');
    expect(segs[1]?.end.z).toBeCloseTo(2, 5);
    expect(segs[2]?.kind).toBe('cut');
    expect(segs[2]?.end.z).toBeCloseTo(-12, 5);
    expect(segs[3]?.kind).toBe('cut');
    expect(segs[3]?.end.z).toBeCloseTo(2, 5);
    expect(segs[4]?.kind).toBe('rapid');
    expect(segs[4]?.end.z).toBeCloseTo(25, 5);

    // Second tap has retractMode='r_plane' so ends at Z=2
    expect(segs[segs.length - 1]?.kind).toBe('cut');
    expect(segs[segs.length - 1]?.end.z).toBeCloseTo(2, 5);

    const lowered = lowerIgmProgram(prog, FULL_CAPS_NO_CYCLES);
    expect(lowered.lowered).toBe(true);
    expect(lowered.fullyFlattened).toBe(false);
    expect(lowered.program.main.some((op) => op.type === 'cycle')).toBe(false);
    expect(lowered.program.main.filter((op) => op.type === 'linear').length).toBe(4);
  });

  it('evaluates and lowers bore cycle with rapid or feed retract', () => {
    const prog: IgmProgram = {
      version: 1,
      units: 'mm',
      main: [
        { type: 'rapid', axes: { x: { value: numExpr(0) }, y: { value: numExpr(0) }, z: { value: numExpr(20) } } },
        {
          type: 'cycle',
          cycle: {
            kind: 'bore',
            surfaceZ: numExpr(0),
            depth: numExpr(-15),
            retractZ: numExpr(3),
            feed: numExpr(120),
            retractFeed: numExpr(240),
            dwellSec: numExpr(0.5),
            retractMode: 'initial',
          },
        },
        {
          type: 'cycle',
          cycle: {
            kind: 'bore',
            surfaceZ: numExpr(0),
            depth: numExpr(-15),
            retractZ: numExpr(3),
            feed: numExpr(120),
            retractMode: 'r_plane',
          },
          at: { x: { value: numExpr(25) }, y: { value: numExpr(0) } },
        },
      ],
      subroutines: [],
    };

    const res = evaluateIgmProgram(prog);
    expect(res.warnings).toHaveLength(0);
    const segs = res.document.layers[0]!.segments;
    // First bore: rapid Z=3, cut Z=-15 (F120), cut Z=3 (F240), rapid Z=20
    expect(segs[2]?.kind).toBe('cut');
    expect(segs[2]?.feedRate).toBeCloseTo(120, 5);
    expect(segs[3]?.kind).toBe('cut');
    expect(segs[3]?.feedRate).toBeCloseTo(240, 5);
    expect(segs[3]?.end.z).toBeCloseTo(3, 5);
    expect(segs[4]?.kind).toBe('rapid');
    expect(segs[4]?.end.z).toBeCloseTo(20, 5);

    // Second bore: rapid retract to Z=3
    expect(segs[segs.length - 1]?.kind).toBe('rapid');
    expect(segs[segs.length - 1]?.end.z).toBeCloseTo(3, 5);

    const lowered = lowerIgmProgram(prog, FULL_CAPS_NO_CYCLES);
    expect(lowered.lowered).toBe(true);
    expect(lowered.fullyFlattened).toBe(false);
    expect(lowered.program.main.some((op) => op.type === 'dwell')).toBe(true);
  });

  it('evaluates and lowers oblong stadium slot and narrow centerline slot', () => {
    const prog: IgmProgram = {
      version: 1,
      units: 'mm',
      main: [
        {
          type: 'cycle',
          cycle: {
            kind: 'slot',
            centerX: numExpr(50),
            centerY: numExpr(20),
            length: numExpr(30),
            width: numExpr(12),
            angleDeg: numExpr(45),
            surfaceZ: numExpr(0),
            depth: numExpr(-6),
            retractZ: numExpr(5),
            stepDown: numExpr(3),
            feed: numExpr(400),
            plungeFeed: numExpr(150),
          },
        },
        {
          type: 'cycle',
          cycle: {
            kind: 'slot',
            centerX: numExpr(0),
            centerY: numExpr(0),
            length: numExpr(20),
            width: numExpr(6),
            surfaceZ: numExpr(0),
            depth: numExpr(-4),
            retractZ: numExpr(5),
            feed: numExpr(400),
          },
        },
      ],
      subroutines: [],
    };

    const res = evaluateIgmProgram(prog, { toolDiameter: 6 });
    expect(res.warnings).toHaveLength(0);
    const segs = res.document.layers[0]!.segments;
    // Wide slot has 2 Z passes * 2 arcs = 4 arcs
    const arcs = segs.filter((s) => s.type === 'arc');
    expect(arcs).toHaveLength(4);
    expect(res.document.bounds.min.z).toBeCloseTo(-6, 5);

    const lowered = lowerIgmProgram(prog, FULL_CAPS_NO_CYCLES, { toolDiameter: 6 });
    expect(lowered.lowered).toBe(true);
    expect(lowered.fullyFlattened).toBe(false);
    expect(lowered.program.main.filter((op) => op.type === 'arc')).toHaveLength(4);
  });

  it('evaluates and partially lowers hole_grid cycle', () => {
    const prog: IgmProgram = {
      version: 1,
      units: 'mm',
      main: [
        {
          type: 'cycle',
          cycle: {
            kind: 'hole_grid',
            startX: numExpr(10),
            startY: numExpr(10),
            spacingX: numExpr(20),
            spacingY: numExpr(10),
            countX: numExpr(3),
            countY: numExpr(2),
            angleDeg: numExpr(90),
            drill: {
              kind: 'drill',
              surfaceZ: numExpr(0),
              depth: numExpr(-8),
              retractZ: numExpr(2),
              feed: numExpr(200),
            },
          },
        },
      ],
      subroutines: [],
    };

    const res = evaluateIgmProgram(prog);
    expect(res.warnings).toHaveLength(0);
    const cutSegs = res.document.layers[0]!.segments.filter((s) => s.kind === 'cut');
    expect(cutSegs).toHaveLength(6);
    // At 90 deg: (ix=2, iy=1) -> dx=40, dy=10 -> hx = 10 - 10 = 0, hy = 10 + 40 = 50
    expect(cutSegs[5]?.end.x).toBeCloseTo(0, 5);
    expect(cutSegs[5]?.end.y).toBeCloseTo(50, 5);
    expect(cutSegs[5]?.end.z).toBeCloseTo(-8, 5);

    // Partial lowering when drill IS supported emits 6 drill cycle ops
    const drillOnlyCaps: PostCapabilities = { ...FULL_CAPS_NO_CYCLES, cycles: ['drill'] };
    const loweredToDrills = lowerIgmProgram(prog, drillOnlyCaps);
    expect(loweredToDrills.lowered).toBe(true);
    expect(loweredToDrills.fullyFlattened).toBe(false);
    expect(loweredToDrills.program.main).toHaveLength(6);
    expect(loweredToDrills.program.main.every((op) => op.type === 'cycle' && op.cycle.kind === 'drill')).toBe(true);

    // Partial lowering when drill is NOT supported emits linear/rapid moves
    const loweredToMoves = lowerIgmProgram(prog, FULL_CAPS_NO_CYCLES);
    expect(loweredToMoves.lowered).toBe(true);
    expect(loweredToMoves.fullyFlattened).toBe(false);
    expect(loweredToMoves.program.main.some((op) => op.type === 'cycle')).toBe(false);
  });

  it('evaluates and lowers rectangular and circular frame cycles', () => {
    const prog: IgmProgram = {
      version: 1,
      units: 'mm',
      main: [
        {
          type: 'cycle',
          cycle: {
            kind: 'frame',
            shape: 'rect',
            centerX: numExpr(0),
            centerY: numExpr(0),
            lengthX: numExpr(40),
            widthY: numExpr(20),
            cornerRadius: numExpr(3),
            surfaceZ: numExpr(0),
            depth: numExpr(-4),
            retractZ: numExpr(5),
            stepDown: numExpr(2),
            comp: 'left',
            feed: numExpr(500),
          },
        },
        {
          type: 'cycle',
          cycle: {
            kind: 'frame',
            shape: 'circle',
            centerX: numExpr(60),
            centerY: numExpr(0),
            radius: numExpr(15),
            surfaceZ: numExpr(0),
            depth: numExpr(-3),
            retractZ: numExpr(5),
            feed: numExpr(500),
          },
        },
      ],
      subroutines: [],
    };

    const res = evaluateIgmProgram(prog);
    expect(res.warnings).toHaveLength(0);
    const segs = res.document.layers[0]!.segments;
    // Rect frame: 2 Z passes * 4 corner arcs = 8 arcs; Circle frame: 1 Z pass * 2 arcs = 2 arcs
    expect(segs.filter((s) => s.type === 'arc')).toHaveLength(10);
    expect(res.document.bounds.min.x).toBeCloseTo(-20, 5);
    expect(res.document.bounds.max.x).toBeCloseTo(75, 5);

    const lowered = lowerIgmProgram(prog, FULL_CAPS_NO_CYCLES);
    expect(lowered.lowered).toBe(true);
    expect(lowered.fullyFlattened).toBe(false);
    expect(lowered.program.main.filter((op) => op.type === 'arc')).toHaveLength(10);
  });

  it('handles transform.scale and new non-motion ops cleanly', () => {
    const prog: IgmProgram = {
      version: 1,
      units: 'mm',
      main: [
        { type: 'work_offset', system: 'G54' },
        { type: 'tool_length_comp', active: true, offsetIndex: 1 },
        { type: 'coolant', mode: 'flood' },
        { type: 'dwell', seconds: numExpr(1.5) },
        { type: 'transform', kind: 'scale', factor: numExpr(2), z: numExpr(0.5) },
        { type: 'linear', axes: { x: { value: numExpr(10) }, y: { value: numExpr(5) }, z: { value: numExpr(-4) } }, feed: numExpr(300) },
        { type: 'transform', kind: 'scale', factor: numExpr(1) },
        { type: 'home', reference: 28, axes: { z: { value: numExpr(50) } } },
        { type: 'home', reference: 30 },
        { type: 'coolant', mode: 'off' },
      ],
      subroutines: [],
    };

    const res = evaluateIgmProgram(prog);
    expect(res.warnings).toHaveLength(0);
    const segs = res.document.layers[0]!.segments;
    expect(segs).toHaveLength(2);
    expect(segs[0]?.end.x).toBeCloseTo(20, 5);
    expect(segs[0]?.end.y).toBeCloseTo(10, 5);
    expect(segs[0]?.end.z).toBeCloseTo(-2, 5);
    expect(segs[1]?.kind).toBe('rapid');
    expect(segs[1]?.end.z).toBeCloseTo(50, 5);
  });

  it('detects parameter usage in new ops and cycles during lowering', () => {
    const prog: IgmProgram = {
      version: 1,
      units: 'mm',
      main: [
        { type: 'param_assign', target: 1, expr: numExpr(2) },
        { type: 'dwell', seconds: { type: 'param', id: 1 } },
      ],
      subroutines: [],
    };

    const lowered = lowerIgmProgram(prog, FLAT_ONLY_CAPABILITIES);
    expect(lowered.fullyFlattened).toBe(true);
  });
});

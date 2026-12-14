import { describe, expect, it } from 'vitest';
import {
  type ArcSegment,
  type IgmDocument,
  type IgmStock,
  type IgmTool,
  type LineSegment,
  type StockBounds,
  analyzePreflight,
  computeBounds,
  computeSegmentLength,
  createEmptyDocument,
  createEmptyProgram,
  FLAT_ONLY_CAPABILITIES,
  numExpr,
  validateIgmProgram,
} from './index';

describe('@kmxcnc/igm bounds', () => {
  it('computes 8-axis bounds across linear and rotary axes', () => {
    const seg1: LineSegment = {
      type: 'line',
      kind: 'cut',
      start: { x: 0, y: 0, z: 0, a: 0, b: -15, u: 10 },
      end: { x: 50, y: -20, z: -5, a: 180, b: 45, c: 90, u: 25, v: -3 },
      feedRate: 600,
      layer: 'main',
    };

    const bounds = computeBounds([seg1]);
    expect(bounds.empty).toBe(false);
    expect(bounds.min).toEqual({
      x: 0,
      y: -20,
      z: -5,
      a: 0,
      b: -15,
      c: 90,
      u: 10,
      v: -3,
    });
    expect(bounds.max).toEqual({
      x: 50,
      y: 0,
      z: 0,
      a: 180,
      b: 45,
      c: 90,
      u: 25,
      v: -3,
    });
  });

  it('computes accurate arc cardinal extrema for G17, G18, G19 and full circles', () => {
    // Semicircle in G17 from (10, 0) to (-10, 0) CCW around (0, 0) -> top extremum at y = +10
    const semiCcw: ArcSegment = {
      type: 'arc',
      kind: 'cut',
      start: { x: 10, y: 0, z: 0 },
      end: { x: -10, y: 0, z: 0 },
      center: { x: 0, y: 0, z: 0 },
      clockwise: false,
      plane: 'XY',
      layer: 'l1',
    };
    const b1 = computeBounds([semiCcw]);
    expect(b1.min.x).toBeCloseTo(-10, 6);
    expect(b1.max.x).toBeCloseTo(10, 6);
    expect(b1.min.y).toBeCloseTo(0, 6);
    expect(b1.max.y).toBeCloseTo(10, 6);

    // Same endpoints CW -> bottom extremum at y = -10
    const semiCw: ArcSegment = { ...semiCcw, clockwise: true };
    const b2 = computeBounds([semiCw]);
    expect(b2.min.y).toBeCloseTo(-10, 6);
    expect(b2.max.y).toBeCloseTo(0, 6);

    // Full circle around (5, 5) radius 4 -> [1, 9] x [1, 9]
    const fullCircle: ArcSegment = {
      type: 'arc',
      kind: 'geometry',
      start: { x: 9, y: 5, z: 0 },
      end: { x: 9, y: 5, z: 0 },
      center: { x: 5, y: 5, z: 0 },
      clockwise: false,
      plane: 'XY',
      layer: 'l1',
    };
    const b3 = computeBounds([fullCircle]);
    expect(b3.min.x).toBeCloseTo(1, 6);
    expect(b3.max.x).toBeCloseTo(9, 6);
    expect(b3.min.y).toBeCloseTo(1, 6);
    expect(b3.max.y).toBeCloseTo(9, 6);

    // Helical arc length: 1 full turn radius 10 + dz = 6 -> sqrt((20*pi)^2 + 6^2)
    const helix: ArcSegment = {
      type: 'arc',
      kind: 'cut',
      start: { x: 10, y: 0, z: 0 },
      end: { x: 10, y: 0, z: -6 },
      center: { x: 0, y: 0, z: 0 },
      clockwise: false,
      plane: 'XY',
      layer: 'l1',
    };
    expect(computeSegmentLength(helix)).toBeCloseTo(Math.hypot(20 * Math.PI, 6), 6);
  });
});

describe('@kmxcnc/igm preflight', () => {
  it('checks soft limits (including rotary A), envelope, distances, and estimated time', () => {
    const doc: IgmDocument = {
      version: 1,
      units: 'mm',
      executable: true,
      layers: [
        {
          id: 'gcode',
          name: 'G-Code',
          visible: true,
          segments: [
            {
              type: 'line',
              kind: 'rapid',
              start: { x: 0, y: 0, z: 5, a: 0 },
              end: { x: 30, y: 40, z: 5, a: 0 }, // 50 mm rapid
              layer: 'gcode',
            },
            {
              type: 'line',
              kind: 'cut',
              start: { x: 30, y: 40, z: 5, a: 0 },
              end: { x: 130, y: 40, z: 5, a: 400 }, // 100 mm cut at 600 mm/min = 10s
              feedRate: 600,
              layer: 'gcode',
            },
          ],
        },
      ],
      bounds: { min: { x: 0, y: 0, z: 5 }, max: { x: 130, y: 40, z: 5 }, empty: false },
    };

    // Passes when within limits
    const okRes = analyzePreflight(doc, {
      dimX: 200,
      dimY: 200,
      dimZ: 100,
      softLimitNeg: { x: 0, y: 0, z: -50, a: -360 },
      softLimitPos: { x: 200, y: 200, z: 50, a: 720 },
      rapidFeedRateMmPerMin: 3000, // 50mm / 3000 * 60 = 1s
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.errors).toHaveLength(0);
    expect(okRes.rapidDistanceMm).toBeCloseTo(50, 6);
    expect(okRes.cutDistanceMm).toBeCloseTo(100, 6);
    expect(okRes.estimatedTimeSec).toBeCloseTo(11, 6);
    expect(okRes.segmentCount).toBe(2);

    // Fails when exceeding X soft limit and rotary A soft limit
    const failRes = analyzePreflight(doc, {
      dimX: 100,
      softLimitPos: { x: 120, a: 360 },
    });
    expect(failRes.ok).toBe(false);
    const codes = failRes.errors.map((e) => `${e.code}:${e.axis}`);
    expect(codes).toContain('SOFT_LIMIT_MAX_EXCEEDED:x');
    expect(codes).toContain('SOFT_LIMIT_MAX_EXCEEDED:a');
    expect(codes).toContain('ENVELOPE_EXCEEDED:x');
  });

  it('warns on empty document', () => {
    const empty = createEmptyDocument(true);
    const res = analyzePreflight(empty, { dimX: 100, dimY: 100 });
    expect(res.ok).toBe(true);
    expect(res.warnings.some((w) => w.code === 'EMPTY_DOCUMENT')).toBe(true);
  });

  it('warns when rapid or cut moves intersect a reference/fixture layer below its elevationZ', () => {
    const doc = createEmptyDocument(true);
    doc.layers.push(
      {
        id: 'clamps',
        name: 'Clamps',
        visible: true,
        role: 'reference',
        elevationZ: 15,
        segments: [
          { type: 'line', kind: 'geometry', start: { x: 40, y: 10, z: 15 }, end: { x: 60, y: 10, z: 15 }, layer: 'clamps' },
          { type: 'line', kind: 'geometry', start: { x: 60, y: 10, z: 15 }, end: { x: 60, y: 30, z: 15 }, layer: 'clamps' },
          { type: 'line', kind: 'geometry', start: { x: 60, y: 30, z: 15 }, end: { x: 40, y: 30, z: 15 }, layer: 'clamps' },
          { type: 'line', kind: 'geometry', start: { x: 40, y: 30, z: 15 }, end: { x: 40, y: 10, z: 15 }, layer: 'clamps' },
        ],
      },
      {
        id: 'op-1',
        name: 'Toolpath',
        visible: true,
        segments: [
          // Rapid at Z=5 passes straight through the clamp box at [40..60, 10..30]
          { type: 'line', kind: 'rapid', start: { x: 0, y: 20, z: 5 }, end: { x: 100, y: 20, z: 5 }, layer: 'op-1' },
        ],
      },
    );

    const lowRes = analyzePreflight(doc, { dimX: 200, dimY: 200, dimZ: 100 });
    expect(lowRes.warnings.some((w) => w.code === 'FIXTURE_COLLISION')).toBe(true);

    // Raising the rapid to Z=20 clears the Z+15 clamp
    doc.layers[1]!.segments[0]!.start.z = 20;
    doc.layers[1]!.segments[0]!.end.z = 20;
    const clearRes = analyzePreflight(doc, { dimX: 200, dimY: 200, dimZ: 100 });
    expect(clearRes.warnings.some((w) => w.code === 'FIXTURE_COLLISION')).toBe(false);
  });
});

describe('@kmxcnc/igm stock and tools', () => {
  it('supports IgmStock variants, IgmTool definitions, segment toolNumber, and backwards-compat StockBounds', () => {
    const boxStock: IgmStock = {
      type: 'box',
      min: { x: 0, y: 0, z: -20 },
      max: { x: 100, y: 80, z: 0 },
    };
    const cylStock: IgmStock = {
      type: 'cylinder',
      center: { x: 0, y: 0, z: -25 },
      radius: 30,
      height: 50,
      axis: 'Z',
    };
    const meshStock: IgmStock = {
      type: 'mesh',
      sourceFile: 'models/blank.stl',
      format: 'stl',
      offset: { x: 0, y: 0, z: -10 },
    };
    const legacyBounds: StockBounds = {
      min: { x: 0, y: 0, z: -20 },
      max: { x: 100, y: 80, z: 0 },
    };

    const tools: IgmTool[] = [
      { number: 1, type: 'flat', diameter: 6, length: 50, name: '6mm Flat Endmill' },
      { number: 2, type: 'ball', diameter: 4, length: 45, cornerRadius: 2, shapeFile: 'ball4.wrl' },
      { number: 3, type: 'vbit', diameter: 12, length: 40, tipAngleDeg: 90 },
    ];

    const lineSeg: LineSegment = {
      type: 'line',
      kind: 'cut',
      start: { x: 0, y: 0, z: -2 },
      end: { x: 40, y: 0, z: -2 },
      feedRate: 800,
      toolNumber: 1,
      layer: 'contour',
      sourceRef: { source: 'heidenhain', key: '5', line: 5 },
    };
    const arcSeg: ArcSegment = {
      type: 'arc',
      kind: 'cut',
      start: { x: 40, y: 0, z: -2 },
      end: { x: 40, y: 20, z: -2 },
      center: { x: 40, y: 10, z: -2 },
      clockwise: false,
      plane: 'XY',
      toolNumber: 2,
      layer: 'contour',
      sourceRef: { source: 'heidenhain', key: '6', line: 6 },
    };

    const doc: IgmDocument = {
      version: 1,
      units: 'mm',
      executable: true,
      stock: boxStock,
      tools,
      layers: [{ id: 'contour', name: 'Contour', visible: true, segments: [lineSeg, arcSeg] }],
      bounds: computeBounds([lineSeg, arcSeg]),
    };

    expect(doc.stock?.type).toBe('box');
    expect(cylStock.type).toBe('cylinder');
    expect(meshStock.format).toBe('stl');
    expect(legacyBounds.max.x).toBe(100);
    expect(doc.tools).toHaveLength(3);
    expect(doc.layers[0]?.segments[0]?.toolNumber).toBe(1);
    expect(doc.layers[0]?.segments[1]?.toolNumber).toBe(2);
  });
});

describe('@kmxcnc/igm validateIgmProgram', () => {
  it('detects invalid numbers, circle endpoint errors, missing subroutines, comp on rapid, and target capability mismatches', () => {
    const prog = createEmptyProgram('mm');
    prog.main.push(
      {
        type: 'rapid',
        axes: { x: { value: numExpr(55) }, y: { value: numExpr(-23) } },
        comp: 'right',
        sourceRef: { source: 'heidenhain', key: '10', line: 10 },
      },
      {
        type: 'arc',
        axes: { x: { value: numExpr(63) }, y: { value: numExpr(-19) }, z: { value: numExpr(-5) } },
        centerMode: 'absolute',
        center: { x: numExpr(59), y: numExpr(-23) },
        clockwise: false,
        plane: 'XY',
        sourceRef: { source: 'heidenhain', key: '17', line: 17 },
      },
      {
        type: 'sub_call',
        target: 99,
        repeat: numExpr(1),
        sourceRef: { source: 'heidenhain', key: '20', line: 20 },
      },
      {
        type: 'linear',
        axes: { x: { value: numExpr(Number.NaN) } },
        sourceRef: { source: 'heidenhain', key: '22', line: 22 },
      },
    );

    const res = validateIgmProgram(prog, {
      ...FLAT_ONLY_CAPABILITIES,
      arcs: {
        planes: ['XY'],
        fullCircle: true,
        radiusFormat: false,
        helical: false,
        endpointToleranceMm: 0.01,
      },
    });

    expect(res.ok).toBe(false);
    const codes = res.diagnostics.map((d) => d.code);
    expect(codes).toContain('COMP_ON_RAPID');
    expect(codes).toContain('CIRCLE_END_POS_INCORRECT');
    expect(codes).toContain('UNSUPPORTED_HELICAL_ARC');
    expect(codes).toContain('UNKNOWN_SUBROUTINE');
    expect(codes).toContain('UNSUPPORTED_FEATURE_LOWERED');
    expect(codes).toContain('INVALID_NUMBER');
    expect(res.diagnostics.find((d) => d.code === 'CIRCLE_END_POS_INCORRECT')?.line).toBe(17);
  });
});

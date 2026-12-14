import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { IgmTool } from '@kmxcnc/igm';
import { parseGcodeToIgm, RS274_EMC_COMP_STRATEGY } from '@kmxcnc/dialect-rs274';
import {
  PROGRAMMED_CONTOUR_LAYER_ID,
  applyRadiusCompensation,
  hasRadiusCompensation,
} from './index';

describe('2D Cutter Radius Compensation (G41/G42/G40)', () => {
  it('offsets G41/G42 G-code square contour with outside rolling arcs and preserves original contour layer', () => {
    // Clockwise square (0,0)->(40,0)->(40,-40)->(0,-40)->(0,0) with G41 (left = outside)
    const gcode = [
      'G21 G90',
      'T1 M6',
      'G0 X0 Y0 Z5',
      'G1 Z-2 F300',
      'G41 G1 X40 Y0 F500',
      'G1 X40 Y-40',
      'G1 X0 Y-40',
      'G1 X0 Y0',
      'G40 G1 X-10 Y10',
      'M30',
    ].join('\n');

    const raw = parseGcodeToIgm(gcode);
    expect(hasRadiusCompensation(raw)).toBe(true);

    const tools: IgmTool[] = [{ number: 1, type: 'flat', diameter: 10, length: 40 }]; // radius = 5mm
    const res = applyRadiusCompensation(raw, { tools });

    expect(res.compensated).toBe(true);
    expect(res.warnings).toHaveLength(0);

    // Original contour layer preserved as 'geometry'
    const contourLayer = res.document.layers.find((l) => l.id === PROGRAMMED_CONTOUR_LAYER_ID);
    expect(contourLayer).toBeDefined();
    expect(contourLayer!.segments.length).toBe(4);
    expect(contourLayer!.segments.every((s) => s.kind === 'geometry')).toBe(true);

    // Compensated bounds should expand outward by tool radius (5mm): Y up to +5, X up to +45, Y down to -45, X down to -5
    const cutLayer = res.document.layers[0]!;
    const cutArcs = cutLayer.segments.filter((s) => s.type === 'arc');
    // 3 outside 90-degree corners rolled with G17 arcs
    expect(cutArcs.length).toBe(3);
    expect(res.document.bounds.max.x).toBeCloseTo(45, 2);
    expect(res.document.bounds.min.y).toBeCloseTo(-45, 2);
  });

  it('trims inside line-line corners to their exact offset intersection', () => {
    // CCW L-shape (inside corner at (20,0)) with G41 (left = inside)
    const gcode = [
      'G21 G90',
      'T1 M6',
      'G0 X0 Y0',
      'G41 G1 X20 Y0 F500',
      'G1 X20 Y20',
      'G40 G1 X10 Y20',
      'M30',
    ].join('\n');

    const raw = parseGcodeToIgm(gcode);
    const res = applyRadiusCompensation(raw, {
      tools: [{ number: 1, type: 'flat', diameter: 8, length: 30 }], // r = 4mm
    });
    expect(res.compensated).toBe(true);

    const cutSegs = res.document.layers[0]!.segments;
    // The trimmed corner intersection of y=+4 and x=16 is (16, 4)
    const hasCornerIntersection = cutSegs.some(
      (s) => Math.abs(s.end.x - 16) < 1e-3 && Math.abs(s.end.y - 4) < 1e-3,
    );
    expect(hasCornerIntersection).toBe(true);
  });

  it('collapses tight concave G1 fillets under G42 instead of emitting inverted bowtie arcs', () => {
    // Straight +X from (0,0) to (10,0), tight CW 90° fillet R=1.1mm around (10,-1.1),
    // then straight -Y down to (11.1,-15). With G42 and r=3mm (> 1.1mm), the offset
    // lines must trim cleanly to (8.1, -3) with zero backwards/inverted segments.
    const filletSteps = 6;
    const filletLines: string[] = [];
    for (let k = 1; k <= filletSteps; k++) {
      const a = Math.PI / 2 - (k / filletSteps) * (Math.PI / 2);
      const x = 10 + 1.1 * Math.cos(a);
      const y = -1.1 + 1.1 * Math.sin(a);
      filletLines.push(`G1 X${x.toFixed(4)} Y${y.toFixed(4)}`);
    }
    const gcode = [
      'G21 G90',
      'T1 M6',
      'G0 X0 Y0',
      'G42 G1 X10 Y0 F500',
      ...filletLines,
      'G1 X11.1 Y-15',
      'G40 G1 X15 Y-15',
      'M30',
    ].join('\n');

    const raw = parseGcodeToIgm(gcode);
    const res = applyRadiusCompensation(raw, {
      tools: [{ number: 1, type: 'flat', diameter: 6, length: 30 }], // r = 3mm
    });

    expect(res.compensated).toBe(true);
    expect(res.warnings.length).toBeGreaterThan(0);

    const cutSegs = res.document.layers[0]!.segments;
    // Exact inside corner intersection of y=-3 and x=8.1
    const hasExactCorner = cutSegs.some(
      (s) => Math.abs(s.end.x - 8.1) < 1e-3 && Math.abs(s.end.y - -3) < 1e-3,
    );
    expect(hasExactCorner).toBe(true);

    // No segment in the fillet region may move backwards (-X or +Y)
    const compChain = cutSegs.filter((s) => s.kind === 'cut' && s.comp === 'right');
    for (const seg of compChain) {
      const dx = seg.end.x - seg.start.x;
      const dy = seg.end.y - seg.start.y;
      expect(dx).toBeGreaterThanOrEqual(-1e-6);
      expect(dy).toBeLessThanOrEqual(1e-6);
    }
  });

  it('produces zero inverted compensated segments on DynoMotion.ngc with G42', () => {
    const ngcPath = path.resolve(__dirname, '../../../gcode/DynoMotion.ngc');
    const rawText = fs.readFileSync(ngcPath, 'utf8');
    // Inject G42 right after G90 G21
    const g42Text = rawText.replace('G90 G21', 'G90 G21 G42');

    const rawDoc = parseGcodeToIgm(g42Text);
    const res = applyRadiusCompensation(rawDoc, {
      tools: [{ number: 1, type: 'flat', diameter: 2, length: 30 }], // r = 1mm
    });
    expect(res.compensated).toBe(true);

    // Build lookup of original programmed cut line tangents by source line
    const origByLine = new Map<number, { dx: number; dy: number }>();
    for (const seg of rawDoc.layers[0]!.segments) {
      if (seg.type === 'line' && seg.sourceRef?.source === 'gcode' && seg.sourceRef.line !== undefined) {
        const dx = seg.end.x - seg.start.x;
        const dy = seg.end.y - seg.start.y;
        const len = Math.hypot(dx, dy);
        if (len > 1e-5) {
          origByLine.set(seg.sourceRef.line, { dx: dx / len, dy: dy / len });
        }
      }
    }

    // Every emitted compensated offset line must preserve its programmed forward direction
    const outSegs = res.document.layers[0]!.segments;
    let invertedCount = 0;
    for (const seg of outSegs) {
      if (seg.type !== 'line' || seg.comp !== 'right' || seg.sourceRef?.source !== 'gcode' || seg.sourceRef.line === undefined) continue;
      const origT = origByLine.get(seg.sourceRef.line);
      if (!origT) continue;
      const dx = seg.end.x - seg.start.x;
      const dy = seg.end.y - seg.start.y;
      const len = Math.hypot(dx, dy);
      if (len < 1e-5) continue;
      const dot = (dx / len) * origT.dx + (dy / len) * origT.dy;
      if (dot < -1e-3) {
        invertedCount++;
      }
    }
    expect(invertedCount).toBe(0);

    // Ensure lines 84-101 (right arm & stem of 'y') still receive compensated inner path segments
    const lines84to101Segs = outSegs.filter(
      (s) =>
        s.kind === 'cut' &&
        s.sourceRef?.source === 'gcode' &&
        s.sourceRef.line !== undefined &&
        s.sourceRef.line >= 84 &&
        s.sourceRef.line <= 101,
    );
    expect(lines84to101Segs.length).toBeGreaterThan(0);
    // Specifically line 98 and line 99 (long straight walls after the rounded tip) must be preserved
    expect(
      lines84to101Segs.some((s) => s.sourceRef?.source === 'gcode' && s.sourceRef.line === 98),
    ).toBe(true);
    expect(
      lines84to101Segs.some((s) => s.sourceRef?.source === 'gcode' && s.sourceRef.line === 99),
    ).toBe(true);
  });

  it('keeps mismatched-radius arc endpoints on the compensated side and emits a warning', () => {
    const gcode = [
      'G21 G90 G17',
      'G0 X20 Y-10 Z-16',
      'G42 G1 X20 Y-52 F300',
      'G3 X38 Y-52 I6 J0 F100',
      'G1 X38 Y-15',
      'G40',
    ].join('\n');

    const raw = parseGcodeToIgm(gcode);
    const res = applyRadiusCompensation(raw, { defaultToolDiameterMm: 5 });
    expect(res.compensated).toBe(true);
    expect(res.warnings.some((w) => w.includes('Arc start radius') && w.includes('Line 4'))).toBe(
      true,
    );

    const compArc = res.document.layers[0]!.segments.find((s) => s.type === 'arc');
    expect(compArc).toBeDefined();
    if (compArc && compArc.type === 'arc') {
      // Start stays outward at X = 20 - 2.5 = 17.5, end stays outward at X = 38 + 2.5 = 40.5
      expect(compArc.start.x).toBeCloseTo(17.5, 4);
      expect(compArc.end.x).toBeCloseTo(40.5, 4);
    }
  });

  it('trims inside Line->Arc and Arc->Line corners to exact offset circle intersection without bridges', () => {
    // Matches lines 11-14 of TNC 155 program:
    // Horizontal line to (48.224, -10) -> CCW arc around (0,0) to (48.224, +10) -> horizontal line back to (41.821, +10)
    // With RL (G41) and R=3mm (D=6mm): offset lines are Y=-7 and Y=+7, offset circle R = hypot(48.224, 10) - 3 = 46.250 mm
    const gcode = [
      'G21 G90 G17',
      'G0 X41.821 Y-10 Z-6',
      'G41 G1 X48.224 Y-10 F200',
      'G3 X48.224 Y10 I-48.224 J10',
      'G1 X41.821 Y10',
      'G40',
    ].join('\n');

    const raw = parseGcodeToIgm(gcode);
    const res = applyRadiusCompensation(raw, { defaultToolDiameterMm: 6 });
    expect(res.compensated).toBe(true);
    expect(res.warnings).toHaveLength(0);

    const cutSegs = res.document.layers[0]!.segments.filter((s) => s.kind === 'cut');
    // Diagonal lead-in line 1 + arc + line 2 + lead-out connector = 4 segments (NO 90° lead-in step or corner bridges!)
    expect(cutSegs).toHaveLength(4);

    const line1 = cutSegs[0]!;
    const arc = cutSegs[1]!;
    const line2 = cutSegs[2]!;
    expect(line1.type).toBe('line');
    expect(arc.type).toBe('arc');
    expect(line2.type).toBe('line');

    const rOff = Math.hypot(48.224, 10) - 3;
    const expectedX = Math.sqrt(rOff * rOff - 7 * 7); // ~45.717

    // Line 1 ramps diagonally from uncompensated start to exact intersection with offset circle
    expect(line1.start.x).toBeCloseTo(41.821, 3);
    expect(line1.start.y).toBeCloseTo(-10, 3);
    expect(line1.end.x).toBeCloseTo(expectedX, 3);
    expect(line1.end.y).toBeCloseTo(-7, 3);
    // Arc starts & ends at exact intersections (no gap, no bridge)
    expect(arc.start.x).toBeCloseTo(expectedX, 3);
    expect(arc.start.y).toBeCloseTo(-7, 3);
    expect(arc.end.x).toBeCloseTo(expectedX, 3);
    expect(arc.end.y).toBeCloseTo(7, 3);
    // Line 2 starts at exact intersection with offset circle
    expect(line2.start.x).toBeCloseTo(expectedX, 3);
    expect(line2.start.y).toBeCloseTo(7, 3);
  });

  it('ramps diagonally on G42/RR lead-in (no 90-degree lateral step) when distance > R', () => {
    const gcode = [
      'G21 G90 G17',
      'G0 X20 Y-6.875 Z2',
      'G42 G1 X20 Y-10 F300',
      'G1 Z-16 F200',
      'G1 X20 Y-52 F300',
      'G40 G1 X20 Y-60',
    ].join('\n');

    const raw = parseGcodeToIgm(gcode);
    const res = applyRadiusCompensation(raw, { defaultToolDiameterMm: 5 }); // R = 2.5mm, lead-in = 3.125mm > 2.5mm
    expect(res.compensated).toBe(true);
    expect(res.warnings).toHaveLength(0);

    const cutSegs = res.document.layers[0]!.segments.filter((s) => s.kind === 'cut');
    // First cut segment is a single diagonal ramp from (20, -6.875) directly to (17.5, -10)
    expect(cutSegs[0]!.start.x).toBeCloseTo(20, 4);
    expect(cutSegs[0]!.start.y).toBeCloseTo(-6.875, 4);
    expect(cutSegs[0]!.end.x).toBeCloseTo(17.5, 4);
    expect(cutSegs[0]!.end.y).toBeCloseTo(-10, 4);
  });

  it('emits controller-specific warnings and entry geometry via pluggable RadiusCompStrategy', () => {
    const shortLeadIn = [
      'G21 G90 G17',
      'G0 X20 Y-7.5 Z2',
      'G42 G1 X20 Y-10 F300',
      'G1 X20 Y-52 F300',
      'G40 G1 X20 Y-60',
    ].join('\n');

    const rawShort = parseGcodeToIgm(shortLeadIn);
    // RS274 / EMC / KFLOP strategy: distance == R (2.5mm) -> "Cutter gouging with cutter radius comp"
    const emcEqual = applyRadiusCompensation(rawShort, {
      defaultToolDiameterMm: 5,
      strategy: RS274_EMC_COMP_STRATEGY,
    });
    expect(
      emcEqual.warnings.some((w) => w.includes('Cutter gouging with cutter radius comp')),
    ).toBe(true);

    // Custom TNC-like strategy emits TNC-specific warning text instead of RS274 text
    const tncStrategy = {
      id: 'tnc-test',
      entryStyle: 'diagonal' as const,
      formatWarning: (kind: string) => (kind === 'lead-in-too-short' ? 'TOOL RADIUS TOO LARGE' : null),
    };
    const tncRes = applyRadiusCompensation(rawShort, {
      defaultToolDiameterMm: 6,
      strategy: tncStrategy,
    });
    expect(tncRes.warnings).toEqual(['TOOL RADIUS TOO LARGE']);

    // RS274 EMC tangent entry (`convert_straight_comp1`): straight move to tangent point on R-circle around (20, -10)
    const validLeadIn = [
      'G21 G90 G17',
      'G0 X20 Y-6.875 Z2',
      'G42 G1 X20 Y-10 F300',
      'G1 Z-16 F200',
      'G1 X20 Y-52 F300',
      'G40 G1 X20 Y-60',
    ].join('\n');
    const emcValid = applyRadiusCompensation(parseGcodeToIgm(validLeadIn), {
      defaultToolDiameterMm: 5, // R = 2.5, distance = 3.125
      strategy: RS274_EMC_COMP_STRATEGY,
    });
    expect(emcValid.warnings).toHaveLength(0);
    const firstCut = emcValid.document.layers[0]!.segments.find((s) => s.kind === 'cut')!;
    const distToTarget = Math.hypot(firstCut.end.x - 20, firstCut.end.y - -10);
    expect(distToTarget).toBeCloseTo(2.5, 4);
    // Tangent point lies slightly above Y=-10 (not perpendicular at Y=-10 like diagonal/TNC)
    expect(firstCut.end.y).toBeGreaterThan(-10);
    expect(firstCut.end.x).toBeLessThan(20);
  });
});

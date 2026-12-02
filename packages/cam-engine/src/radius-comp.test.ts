import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { IgmTool } from '@kmxcnc/igm';
import {
  PROGRAMMED_CONTOUR_LAYER_ID,
  applyRadiusCompensation,
  hasRadiusCompensation,
  parseGcodeToIgm,
  parseHeidenhainToIgm,
} from './index';

describe('2D Cutter Radius Compensation (G41/G42/G40 & Heidenhain RL/RR/R0)', () => {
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

  it('offsets Heidenhain Klartext RL/RR arcs and warns on inner-arc gouge', () => {
    const klartext = [
      '0 BEGIN PGM CIRCLE MM',
      '1 TOOL CALL 1 Z S6000',
      '2 CC X0 Y0',
      '3 L X20 Y0 RL F400',
      '4 C X20 Y0 DR+ RL', // CCW circle R=20, RL = inward -> offset R = 20 - 5 = 15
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

    // Now test with a huge 50mm tool (radius 25 > arc radius 20) -> gouge warning
    const gougeRes = applyRadiusCompensation(raw, {
      tools: [{ number: 1, type: 'flat', diameter: 50, length: 40 }],
    });
    expect(gougeRes.warnings.length).toBeGreaterThan(0);
    expect(gougeRes.warnings[0]).toMatch(/exceeds inner arc radius/i);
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
      if (seg.type === 'line' && seg.sourceRef?.kind === 'gcode') {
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
      if (seg.type !== 'line' || seg.comp !== 'right' || seg.sourceRef?.kind !== 'gcode') continue;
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
        s.sourceRef?.kind === 'gcode' &&
        s.sourceRef.line >= 84 &&
        s.sourceRef.line <= 101,
    );
    expect(lines84to101Segs.length).toBeGreaterThan(0);
    // Specifically line 98 and line 99 (long straight walls after the rounded tip) must be preserved
    expect(
      lines84to101Segs.some((s) => s.sourceRef?.kind === 'gcode' && s.sourceRef.line === 98),
    ).toBe(true);
    expect(
      lines84to101Segs.some((s) => s.sourceRef?.kind === 'gcode' && s.sourceRef.line === 99),
    ).toBe(true);
  });
});

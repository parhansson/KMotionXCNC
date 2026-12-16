import { describe, expect, it } from 'vitest';
import { evaluateBezierPoint, flattenCurves, igmToSvg, type BezierSegment } from '@kmxcnc/igm';
import { buildCycloidProfilePath, generateCycloidalDrive } from './cycloidal-drive.js';

type Point = { x: number; y: number };
const TAU = 2 * Math.PI;
// SVG coordinates are rounded to 0.001 mm by the public renderer.
const POINT_TOLERANCE = 0.0008;

function pathPoints(d: string): Point[] {
  if (d.includes('C')) {
    // Parse M x0 y0 followed by C c1x c1y c2x c2y ex ey ... Z
    // Return the on-curve anchor knots (excluding the closing duplicate of start).
    const commands = d.match(/[MLC][^MLCZ]*/g) ?? [];
    const pts: Point[] = [];
    for (const cmd of commands) {
      const nums = cmd.slice(1).match(/[-+]?(?:\d*\.?\d+)(?:e[-+]?\d+)?/gi)?.map(Number) ?? [];
      if (cmd[0] === 'M' || cmd[0] === 'L') {
        for (let i = 0; i < nums.length; i += 2) {
          pts.push({ x: nums[i]!, y: -nums[i + 1]! });
        }
      } else if (cmd[0] === 'C') {
        for (let i = 0; i < nums.length; i += 6) {
          pts.push({ x: nums[i + 4]!, y: -nums[i + 5]! });
        }
      }
    }
    // Remove closing duplicate if closed back to start
    if (pts.length > 1 && distance(pts[0]!, pts[pts.length - 1]!) < 1e-3) {
      pts.pop();
    }
    return pts;
  }

  const numbers = d.match(/[-+]?(?:\d*\.?\d+)(?:e[-+]?\d+)?/gi)?.map(Number) ?? [];
  expect(numbers.length % 2).toBe(0);
  return Array.from({ length: numbers.length / 2 }, (_, i) => ({
    x: numbers[2 * i]!,
    y: -numbers[2 * i + 1]!,
  }));
}

function element(svg: string, id: string): string {
  const tag = svg.match(new RegExp(`<[^>]+\\bid="${id}"[^>]*>`))?.[0];
  expect(tag, `SVG element ${id}`).toBeDefined();
  return tag!;
}

function attribute(tag: string, name: string): string {
  const value = tag.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1];
  expect(value, `attribute ${name}`).toBeDefined();
  return value!;
}

function circle(svg: string, id: string): Point & { r: number } {
  const tag = element(svg, id);
  return {
    x: Number(attribute(tag, 'cx')),
    y: -Number(attribute(tag, 'cy')),
    r: Number(attribute(tag, 'r')),
  };
}

function profile(svg: string, id = 'cycloid-rotor-1'): Point[] {
  return pathPoints(attribute(element(svg, `${id}-profile`), 'd'));
}

// Independent oracle: differentiate the unoffset base curve, then take its
// right-hand unit normal. Do not reproduce the implementation's psi formula.
function baseGeometry(t: number, N: number, R: number, E: number) {
  const Np = N + 1;
  const q = {
    x: R * Math.cos(t) - E * Math.cos(Np * t),
    y: R * Math.sin(t) - E * Math.sin(Np * t),
  };
  const tangent = {
    x: -R * Math.sin(t) + E * Np * Math.sin(Np * t),
    y: R * Math.cos(t) - E * Np * Math.cos(Np * t),
  };
  const speed = Math.hypot(tangent.x, tangent.y);
  return {
    q,
    tangent,
    normal: { x: tangent.y / speed, y: -tangent.x / speed },
  };
}

function expectedPoint(t: number, N: number, R: number, E: number, r: number): Point {
  const { q, normal } = baseGeometry(t, N, R, E);
  return { x: q.x - r * normal.x, y: q.y - r * normal.y };
}

function distance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function rotate(p: Point, angle: number): Point {
  return {
    x: p.x * Math.cos(angle) - p.y * Math.sin(angle),
    y: p.x * Math.sin(angle) + p.y * Math.cos(angle),
  };
}

function segmentDistance(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const u = Math.max(0, Math.min(1,
    ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy),
  ));
  return distance(p, { x: a.x + u * dx, y: a.y + u * dy });
}

function pinDistances(points: Point[], N: number, R: number): number[] {
  return Array.from({ length: N + 1 }, (_, k) => {
    const pin = { x: R * Math.cos(TAU * k / (N + 1)), y: R * Math.sin(TAU * k / (N + 1)) };
    return Math.min(...points.map((a, i) => segmentDistance(pin, a, points[(i + 1) % points.length]!)));
  });
}

function cross(a: Point, b: Point, c: Point): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

function selfIntersections(points: Point[]): number {
  let count = 0;
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 2; j < points.length; j++) {
      if (i === 0 && j === points.length - 1) continue;
      const a = points[i]!;
      const b = points[(i + 1) % points.length]!;
      const c = points[j]!;
      const d = points[(j + 1) % points.length]!;
      if (cross(a, b, c) * cross(a, b, d) < 0
        && cross(c, d, a) * cross(c, d, b) < 0) count++;
    }
  }
  return count;
}

function offsetWarnings(warnings: string[] | undefined): string[] {
  return (warnings ?? []).filter((warning) => /roller offset/i.test(warning));
}

describe('cycloidal roller compensation', () => {
  it.each([9, 10])('matches a tangent-derived inward offset at every vertex (N=%i)', (N) => {
    const points = pathPoints(buildCycloidProfilePath(0, 0, N, 40, 3.1, 1.5, 32));
    expect(points).toHaveLength(N * 32);
    const errors = points.map((p, i) =>
      distance(p, expectedPoint(TAU * i / points.length, N, 40, 1.5, 3.1)));
    expect(Math.max(...errors)).toBeLessThan(POINT_TOLERANCE);
  });

  it('offsets orthogonally to the base tangent at the default theta = pi/20', () => {
    const points = pathPoints(buildCycloidProfilePath(0, 0, 10, 40, 3.1, 1.5, 32));
    const { q, tangent, normal } = baseGeometry(Math.PI / 20, 10, 40, 1.5);
    const offset = { x: q.x - points[8]!.x, y: q.y - points[8]!.y };
    const tangentialOffset = (offset.x * tangent.x + offset.y * tangent.y)
      / Math.hypot(tangent.x, tangent.y);
    expect(Math.abs(tangentialOffset)).toBeLessThan(POINT_TOLERANCE);
    expect(Math.abs(Math.hypot(offset.x, offset.y) - 3.1)).toBeLessThan(POINT_TOLERANCE);
    expect(offset.x * normal.x + offset.y * normal.y).toBeGreaterThan(0);
  });

  it('keeps the default generated cubic Bezier rotor accurate at midpoints and free of crossings', () => {
    const res = generateCycloidalDrive();
    const rotorLayer = res.igm!.layers.find((l) => l.id === 'cycloid-rotor-1')!;
    const beziers = rotorLayer.segments.filter((s): s is BezierSegment => s.type === 'bezier');
    // Default 10 lobes * 16 Hermite Beziers per lobe = 160 smooth cubic Bezier segments
    expect(beziers).toHaveLength(160);
    expect(igmToSvg(res.igm)).toContain('C');

    // Verify ~1-micron (< 0.002 mm) accuracy even at the midpoints (t = 0.5) of every Bezier segment
    const dt = TAU / beziers.length;
    const midErrors = beziers.map((b, i) => {
      const mid = evaluateBezierPoint(b.start, b.cp1, b.cp2, b.end, 0.5);
      const exp = expectedPoint((i + 0.5) * dt, 10, 40, 1.5, 3.1);
      // Rotor 1 is shifted by +E = +1.5 in assembly mode
      return distance({ x: mid.x - 1.5, y: mid.y }, exp);
    });
    expect(Math.max(...midErrors)).toBeLessThan(0.002);

    // Flattened polygon has zero nonadjacent self-intersections
    const flat = flattenCurves(res.igm!, { toleranceMm: 0.01 });
    const flatProfile = flat.layers
      .find((l) => l.id === 'cycloid-rotor-1')!
      .segments.filter((s) => s.type === 'line')
      .map((s) => ({ x: s.start.x, y: s.start.y }));
    expect(flatProfile.length).toBeGreaterThan(80);
    expect(selfIntersections(flatProfile)).toBe(0);
  });

  for (const N of [9, 10]) {
    for (const clearance of [0, 0.1]) {
      for (const segments of [32, 120]) {
        it(`meshes throughout input rotation (N=${N}, clearance=${clearance}, segments=${segments})`, () => {
          const points = pathPoints(buildCycloidProfilePath(0, 0, N, 40, 3 + clearance, 1.5, segments));
          const tolerance = segments === 32 ? 0.02 : 0.002;
          for (const phi of [0, 0.17, Math.PI / 3, Math.PI, 5.7]) {
            const center = { x: 1.5 * Math.cos(phi), y: 1.5 * Math.sin(phi) };
            const transformed = points.map((p) => {
              const rotated = rotate(p, -phi / N);
              return { x: rotated.x + center.x, y: rotated.y + center.y };
            });
            const distances = pinDistances(transformed, N, 40);
            // Every pin must clear the polygon; at least one must remain in contact
            // (or at the requested clearance). Not every pin contacts simultaneously.
            expect(Math.min(...distances), `minimum pin distance at phi=${phi}`)
              .toBeGreaterThanOrEqual(3 + clearance - tolerance);
            expect(Math.abs(Math.min(...distances) - (3 + clearance)),
              `contact distance at phi=${phi}`).toBeLessThan(tolerance);
          }
        });
      }
    }
  }

  it.each([9, 10])('meshes the generated opposed secondary rotor without reindexing holes (N=%i)', (N) => {
    const res = generateCycloidalDrive({
      reductionRatio: N,
      dualDisk: true,
      segmentsPerLobe: 16,
    });
    const svg = igmToSvg(res.igm);
    const ringCenter = circle(svg, 'ring-housing-shaft-bore');
    const primaryCenter = circle(svg, 'cycloid-rotor-1-center-bore');
    const secondaryCenter = circle(svg, 'cycloid-rotor-2-center-bore');
    expect(primaryCenter.x - ringCenter.x).toBeCloseTo(1.5, 3);
    expect(secondaryCenter.x - ringCenter.x).toBeCloseTo(-1.5, 3);
    expect(secondaryCenter.y).toBe(ringCenter.y);
    const points = profile(svg, 'cycloid-rotor-2');
    const errors = points.map((p, i) => {
      // +pi/N in SVG is -pi/N in mathematical coordinates.
      const local = rotate(expectedPoint(TAU * i / points.length, N, 40, 1.5, 3.1), -Math.PI / N);
      return distance(p, { x: local.x + secondaryCenter.x, y: local.y + secondaryCenter.y });
    });
    expect(Math.max(...errors)).toBeLessThan(POINT_TOLERANCE);
    const flatRotor2 = flattenCurves(res.igm!, { toleranceMm: 0.001 })
      .layers.find((l) => l.id === 'cycloid-rotor-2')!
      .segments.filter((s) => s.type === 'line')
      .map((s) => ({ x: s.start.x, y: s.start.y }));
    const distances = pinDistances(flatRotor2, N, 40);
    expect(Math.min(...distances)).toBeGreaterThanOrEqual(3.1 - 0.002);
    expect(Math.abs(Math.min(...distances) - 3.1)).toBeLessThan(0.002);
    for (let j = 0; j < 6; j++) {
      const angle = TAU * j / 6;
      for (const [id, center] of [
        ['cycloid-rotor-1', primaryCenter],
        ['cycloid-rotor-2', secondaryCenter],
      ] as const) {
        const hole = circle(svg, `${id}-output-hole-${j}`);
        expect(distance(hole, {
          x: center.x + 22 * Math.cos(angle),
          y: center.y + 22 * Math.sin(angle),
        })).toBeLessThan(POINT_TOLERANCE);
        expect(hole.r).toBe(4.55);
      }
    }
  });

  it.each([9, 10])('preserves unrotated output hole indexing on both disks (N=%i)', (N) => {
    // Kept separate from meshing assertions so a profile failure cannot hide an
    // unrelated change to the output mechanism's indexing.
    const svg = igmToSvg(generateCycloidalDrive({ reductionRatio: N, dualDisk: true }).igm);
    for (const id of ['cycloid-rotor-1', 'cycloid-rotor-2']) {
      const center = circle(svg, `${id}-center-bore`);
      for (let j = 0; j < 6; j++) {
        const hole = circle(svg, `${id}-output-hole-${j}`);
        expect(distance(hole, {
          x: center.x + 22 * Math.cos(TAU * j / 6),
          y: center.y + 22 * Math.sin(TAU * j / 6),
        })).toBeLessThan(POINT_TOLERANCE);
        expect(hole.r).toBe(4.55);
      }
    }
  });
});

describe('cycloidal offset undercut warnings', () => {
  it('has no warnings for default parameters', () => {
    expect(generateCycloidalDrive().warnings ?? []).toEqual([]);
  });

  it('warns for an invalid roller offset even below the eccentricity warning threshold', () => {
    const N = 10;
    const R = 40;
    const E = 2.724;
    expect(E).toBeLessThan(0.75 * R / (N + 1));
    const result = generateCycloidalDrive({
      reductionRatio: N, ringPitchRadius: R, eccentricity: E,
      pinDiameter: 21, clearance: 0.1,
    });
    const warnings = offsetWarnings(result.warnings);
    expect(warnings.length).toBeGreaterThan(0);
    expect(warnings.every((warning) => /undercut/i.test(warning))).toBe(true);
    expect((result.warnings ?? []).some((warning) => /cusp limit/i.test(warning))).toBe(false);
  });

  it('does not silently shrink invalid rollers or clamp the requested eccentricity', () => {
    const svg = igmToSvg(
      generateCycloidalDrive({
        eccentricity: 2.724, pinDiameter: 21, clearance: 0.1,
      }).igm,
    );
    expect(circle(svg, 'ring-pin-0').r).toBe(10.5);
    const center = circle(svg, 'cycloid-rotor-1-center-bore');
    const ringCenter = circle(svg, 'ring-housing-shaft-bore');
    expect(center.x - ringCenter.x).toBeCloseTo(2.724, 3);
    // At t=0 the normal is exactly +X, independent of any psi convention.
    expect(profile(svg)[0]!.x - center.x).toBeCloseTo(40 - 2.724 - 10.6, 3);
  });

  it('does not warn about a nearby safe roller offset', () => {
    const result = generateCycloidalDrive({
      eccentricity: 2.724, pinDiameter: 20, clearance: 0.1,
    });
    expect(offsetWarnings(result.warnings)).toEqual([]);
  });

  it('warns at equality with the minimum positive base curvature radius', () => {
    const N = 10;
    const R = 40;
    const E = 1.5;
    // For these defaults the minimum positive radius occurs at cos(N*t)=-1.
    // q' and q'' there give rho = |q'|^3 / cross(q', q'').
    const criticalRadius = (R + E * (N + 1)) ** 2 / (R + E * (N + 1) ** 2);
    const result = generateCycloidalDrive({
      pinDiameter: 2 * criticalRadius, clearance: 0,
    });
    const warnings = offsetWarnings(result.warnings);
    expect(warnings.length).toBeGreaterThan(0);
    expect(warnings.every((warning) => /undercut/i.test(warning))).toBe(true);
    // Pin-overlap and wall warnings are independent and intentionally ignored.
  });
});

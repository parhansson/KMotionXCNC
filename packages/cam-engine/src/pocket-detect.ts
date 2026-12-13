import {
  getArcGeometry,
  type ArcSegment,
  type IgmCycleSpec,
  type IgmSegment,
  type LineSegment,
} from '@kmxcnc/igm';
import { pocketSpecToCycle } from './pocket';
import type { ContourPocketOptions } from './pocket-2d';

const SHAPE_DETECT_TOL = 1e-2;

/**
 * Attempts to recognize a simple axis-aligned rectangle (sharp or rounded), stadium/slot,
 * or full circle from a single-loop, island-free 2D contour layer so native CNC pocket cycles
 * (Heidenhain CYCL DEF 4/5/251/252, ProtoTRAK G105/G106) can be emitted automatically.
 */
export function detectSemanticPocketCycle(
  segments: readonly IgmSegment[],
  opts: ContourPocketOptions,
): IgmCycleSpec | undefined {
  if (segments.length === 0) return undefined;

  const toolD = Math.max(0.1, opts.toolDiameter);
  const depth = Math.max(0.05, Math.abs(opts.depth));
  const surfaceZ = opts.surfaceZ ?? 0;
  const rawClearance = opts.clearanceZ ?? Math.max(surfaceZ + 5, 5);
  const defaultRetract =
    rawClearance > surfaceZ + 0.5 ? Math.min(rawClearance, surfaceZ + 2) : surfaceZ + 2;
  const retractZ = opts.retractZ ?? defaultRetract;
  const stepDown = Math.max(0.05, opts.stepDown ?? depth);
  const stepOverPct = Math.min(95, Math.max(10, opts.stepOverPct ?? 50));
  const feed = Math.max(1, opts.feed ?? 400);
  const plungeFeed = Math.max(1, opts.plungeFeed ?? 120);
  const clockwise = opts.clockwise ?? false;
  const finish = Math.max(0, opts.finishAllowance ?? 0);

  const base = {
    toolDiameter: toolD,
    ...(opts.toolNumber !== undefined ? { toolNumber: opts.toolNumber } : {}),
    surfaceZ,
    depth,
    retractZ,
    stepDown,
    stepOverPct,
    feed,
    plungeFeed,
    clockwise,
    ...(finish > 0 ? { finishAllowance: finish } : {}),
  };

  // 1. Single full-circle arc -> circ_pocket
  if (segments.length === 1 && segments[0]!.type === 'arc') {
    const arc = segments[0]!;
    if (arc.plane !== 'XY') return undefined;
    const isFull = Math.hypot(arc.start.x - arc.end.x, arc.start.y - arc.end.y) <= SHAPE_DETECT_TOL;
    if (!isFull) return undefined;
    const r = Math.hypot(arc.start.x - arc.center.x, arc.start.y - arc.center.y);
    const dia = r * 2;
    if (dia < toolD + finish * 2 - SHAPE_DETECT_TOL) return undefined;
    return pocketSpecToCycle({
      ...base,
      kind: 'circ_pocket',
      centerX: arc.center.x,
      centerY: arc.center.y,
      diameter: dia,
    });
  }

  // 2. Stadium / Slot (2 parallel lines + 2 equal-radius semicircles)
  const lines: LineSegment[] = [];
  const arcs: ArcSegment[] = [];
  for (const s of segments) {
    if (s.type === 'line') lines.push(s);
    else if (s.type === 'arc') arcs.push(s);
  }

  if (lines.length === 2 && arcs.length === 2) {
    const [a0, a1] = [arcs[0]!, arcs[1]!];
    if (a0.plane === 'XY' && a1.plane === 'XY') {
      const g0 = getArcGeometry(a0);
      const g1 = getArcGeometry(a1);
      const r0 = g0.radius;
      const r1 = g1.radius;
      const semiTol = 0.02; // rad (~1.1 deg)
      if (
        r0 > SHAPE_DETECT_TOL &&
        Math.abs(r0 - r1) <= SHAPE_DETECT_TOL &&
        Math.abs(Math.abs(g0.sweep) - Math.PI) <= semiTol &&
        Math.abs(Math.abs(g1.sweep) - Math.PI) <= semiTol
      ) {
        const dxC = a1.center.x - a0.center.x;
        const dyC = a1.center.y - a0.center.y;
        const centerDist = Math.hypot(dxC, dyC);
        if (centerDist > SHAPE_DETECT_TOL) {
          const ux = dxC / centerDist;
          const uy = dyC / centerDist;
          const nx = -uy;
          const ny = ux;
          const r = (r0 + r1) / 2;
          const midX = (a0.center.x + a1.center.x) / 2;
          const midY = (a0.center.y + a1.center.y) / 2;

          let linesValid = true;
          const signedOffsets: number[] = [];
          for (const l of lines) {
            const ldx = l.end.x - l.start.x;
            const ldy = l.end.y - l.start.y;
            const lLen = Math.hypot(ldx, ldy);
            if (Math.abs(lLen - centerDist) > SHAPE_DETECT_TOL) {
              linesValid = false;
              break;
            }
            const cross = Math.abs((ldx * uy - ldy * ux) / lLen);
            if (cross > 0.01) {
              linesValid = false;
              break;
            }
            const offStart = (l.start.x - midX) * nx + (l.start.y - midY) * ny;
            const offEnd = (l.end.x - midX) * nx + (l.end.y - midY) * ny;
            if (
              Math.abs(Math.abs(offStart) - r) > SHAPE_DETECT_TOL ||
              Math.abs(offStart - offEnd) > SHAPE_DETECT_TOL
            ) {
              linesValid = false;
              break;
            }
            signedOffsets.push(offStart);
          }

          if (
            linesValid &&
            signedOffsets.length === 2 &&
            signedOffsets[0]! * signedOffsets[1]! < 0
          ) {
            const width = r * 2;
            const length = centerDist + width;
            if (width >= toolD + finish * 2 - SHAPE_DETECT_TOL) {
              let angleDeg = (Math.atan2(dyC, dxC) * 180) / Math.PI;
              if (angleDeg <= -90) angleDeg += 180;
              else if (angleDeg > 90) angleDeg -= 180;
              if (Math.abs(angleDeg) < 1e-6) angleDeg = 0;
              return pocketSpecToCycle({
                ...base,
                kind: 'slot',
                centerX: midX,
                centerY: midY,
                length,
                width,
                angleDeg,
              });
            }
          }
        }
      }
    }
    return undefined;
  }

  // 3. Axis-aligned sharp rectangle (4 lines) or rounded rectangle (4 lines + 4 quarter arcs)
  if (lines.length !== 4 || (arcs.length !== 0 && arcs.length !== 4)) {
    return undefined;
  }

  const horizontals: LineSegment[] = [];
  const verticals: LineSegment[] = [];
  for (const l of lines) {
    const dx = Math.abs(l.end.x - l.start.x);
    const dy = Math.abs(l.end.y - l.start.y);
    if (dy <= SHAPE_DETECT_TOL && dx > SHAPE_DETECT_TOL) {
      horizontals.push(l);
    } else if (dx <= SHAPE_DETECT_TOL && dy > SHAPE_DETECT_TOL) {
      verticals.push(l);
    } else {
      return undefined;
    }
  }
  if (horizontals.length !== 2 || verticals.length !== 2) return undefined;

  const xs = verticals.map((v) => (v.start.x + v.end.x) / 2);
  const ys = horizontals.map((h) => (h.start.y + h.end.y) / 2);
  const minX = Math.min(xs[0]!, xs[1]!);
  const maxX = Math.max(xs[0]!, xs[1]!);
  const minY = Math.min(ys[0]!, ys[1]!);
  const maxY = Math.max(ys[0]!, ys[1]!);
  const lengthX = maxX - minX;
  const widthY = maxY - minY;
  if (lengthX < toolD + finish * 2 - SHAPE_DETECT_TOL || widthY < toolD + finish * 2 - SHAPE_DETECT_TOL) {
    return undefined;
  }

  let cornerRadius = 0;
  if (arcs.length === 4) {
    const radii: number[] = [];
    for (const a of arcs) {
      if (a.plane !== 'XY') return undefined;
      const rStart = Math.hypot(a.start.x - a.center.x, a.start.y - a.center.y);
      const rEnd = Math.hypot(a.end.x - a.center.x, a.end.y - a.center.y);
      if (Math.abs(rStart - rEnd) > SHAPE_DETECT_TOL || rStart <= SHAPE_DETECT_TOL) {
        return undefined;
      }
      radii.push(rStart);
    }
    cornerRadius = radii.reduce((acc, r) => acc + r, 0) / 4;
    if (radii.some((r) => Math.abs(r - cornerRadius) > SHAPE_DETECT_TOL)) return undefined;
    if (cornerRadius > Math.min(lengthX, widthY) / 2 + SHAPE_DETECT_TOL) return undefined;

    const expectedCenters = [
      { x: minX + cornerRadius, y: minY + cornerRadius },
      { x: maxX - cornerRadius, y: minY + cornerRadius },
      { x: maxX - cornerRadius, y: maxY - cornerRadius },
      { x: minX + cornerRadius, y: maxY - cornerRadius },
    ];
    const used = new Set<number>();
    for (const ec of expectedCenters) {
      const idx = arcs.findIndex(
        (a, i) => !used.has(i) && Math.hypot(a.center.x - ec.x, a.center.y - ec.y) <= SHAPE_DETECT_TOL,
      );
      if (idx < 0) return undefined;
      used.add(idx);
    }
  }

  // Verify line spans match the rectangle sides (inset by cornerRadius)
  for (const h of horizontals) {
    const x0 = Math.min(h.start.x, h.end.x);
    const x1 = Math.max(h.start.x, h.end.x);
    if (
      Math.abs(x0 - (minX + cornerRadius)) > SHAPE_DETECT_TOL ||
      Math.abs(x1 - (maxX - cornerRadius)) > SHAPE_DETECT_TOL
    ) {
      return undefined;
    }
  }
  for (const v of verticals) {
    const y0 = Math.min(v.start.y, v.end.y);
    const y1 = Math.max(v.start.y, v.end.y);
    if (
      Math.abs(y0 - (minY + cornerRadius)) > SHAPE_DETECT_TOL ||
      Math.abs(y1 - (maxY - cornerRadius)) > SHAPE_DETECT_TOL
    ) {
      return undefined;
    }
  }

  return pocketSpecToCycle({
    ...base,
    kind: 'rect_pocket',
    centerX: (minX + maxX) / 2,
    centerY: (minY + maxY) / 2,
    lengthX,
    widthY,
    cornerRadius,
  });
}

import {
  type ArcSegment,
  type IgmDocument,
  type IgmLayer,
  type IgmSegment,
  type IgmTool,
  type LineSegment,
  type RadiusCompMode,
  type Vec8,
  cloneVec8,
  computeBounds,
  flattenCurves,
} from '@kmxcnc/igm';

export type RadiusCompEntryStyle = 'diagonal' | 'emc-tangent';

export type RadiusCompWarningKind =
  | 'lead-in-too-short'
  | 'lead-in-on-arc'
  | 'comp-not-cancelled'
  | 'concave-gouge'
  | 'arc-radius-too-small'
  | 'arc-endpoint-mismatch';

export interface RadiusCompWarningInfo {
  line?: number;
  toolRadiusMm: number;
  moveLengthMm?: number;
  arcStartRadiusMm?: number;
  arcEndRadiusMm?: number;
  innerArcRadiusMm?: number;
}

export interface RadiusCompStrategy {
  readonly id: string;
  /** How the first compensated linear move enters the offset path ('diagonal' = TNC/Fanuc, 'emc-tangent' = RS274NGC/KFLOP). */
  readonly entryStyle: RadiusCompEntryStyle;
  /** Optional controller-specific warning formatter; return null to suppress a warning kind. */
  formatWarning?: (kind: RadiusCompWarningKind, info: RadiusCompWarningInfo) => string | null;
}

function defaultFormatRadiusCompWarning(
  kind: RadiusCompWarningKind,
  info: RadiusCompWarningInfo,
): string {
  const prefix = info.line !== undefined ? `Line ${info.line}: ` : '';
  switch (kind) {
    case 'lead-in-too-short':
      return `${prefix}Cutter radius comp lead-in move (${(info.moveLengthMm ?? 0).toFixed(3)} mm) <= tool radius (${info.toolRadiusMm.toFixed(3)} mm).`;
    case 'lead-in-on-arc':
      return `${prefix}Cutter radius comp should start on a linear move, not an arc.`;
    case 'comp-not-cancelled':
      return `${prefix}Cutter radius compensation still active at end of program.`;
    case 'arc-endpoint-mismatch':
      return `${prefix}Arc start radius (${(info.arcStartRadiusMm ?? 0).toFixed(3)} mm) differs from end radius (${(info.arcEndRadiusMm ?? 0).toFixed(3)} mm) — check arc center.`;
    case 'arc-radius-too-small':
      return `${prefix}Tool radius (${info.toolRadiusMm.toFixed(2)} mm) exceeds inner arc radius (${(info.innerArcRadiusMm ?? 0).toFixed(2)} mm) — clamped to prevent gouge.`;
    case 'concave-gouge':
      return `${prefix}Cutter radius (${info.toolRadiusMm.toFixed(2)} mm) exceeds tight inside corner curvature — collapsed inverted segments to prevent gouge.`;
  }
}

export const DEFAULT_RADIUS_COMP_STRATEGY: RadiusCompStrategy = {
  id: 'default',
  entryStyle: 'diagonal',
  formatWarning: defaultFormatRadiusCompWarning,
};

function emitStrategyWarning(
  strategy: RadiusCompStrategy,
  warnings: string[],
  kind: RadiusCompWarningKind,
  info: RadiusCompWarningInfo,
): void {
  const formatter = strategy.formatWarning ?? defaultFormatRadiusCompWarning;
  const msg = formatter(kind, info);
  if (msg) warnings.push(msg);
}

export interface RadiusCompOptions {
  /** Tool table used to resolve tool diameter (`D/2`) for each segment. */
  tools?: readonly IgmTool[];
  /** Fallback tool diameter in mm when no matching tool is found (default: 6). */
  defaultToolDiameterMm?: number;
  /**
   * When true (default), appends a separate `programmed-contour` layer (`kind: 'geometry'`)
   * containing the uncompensated programmed contour so the 3D viewer can overlay both paths.
   */
  includeProgrammedContourLayer?: boolean;
  /**
   * When true (default), inserts a G41/G42 lead-in ramp from the uncompensated start point
   * to the first offset segment. Set false for pure CAM geometry offsetting.
   */
  includeLeadInOut?: boolean;
  /** Optional controller-specific radius compensation strategy (entry geometry & warning formatting). */
  strategy?: RadiusCompStrategy;
}

export interface RadiusCompResult {
  document: IgmDocument;
  /** True if at least one segment had active `left`/`right` cutter radius compensation applied. */
  compensated: boolean;
  warnings: string[];
}

export const PROGRAMMED_CONTOUR_LAYER_ID = 'programmed-contour';

interface Vec2 {
  x: number;
  y: number;
}

interface OffsetEntry {
  original: IgmSegment;
  offset: IgmSegment;
  /** Immutable untrimmed offset endpoints used for exact line-line intersection math. */
  rawStart: Vec8;
  rawEnd: Vec8;
  comp: 'left' | 'right';
  radius: number;
  /** Outgoing tangent unit vector at `original.start`. */
  tStart: Vec2;
  /** Outgoing tangent unit vector at `original.end`. */
  tEnd: Vec2;
  /** True for pure-Z vertical moves inside a compensated chain. */
  isVerticalOnly: boolean;
}

const EPS = 1e-6;

function resolveToolRadius(
  seg: IgmSegment,
  toolMap: Map<number, number>,
  defaultDiameterMm: number,
): number {
  const toolNum = seg.compToolNumber ?? seg.toolNumber;
  const diameter = toolNum !== undefined ? toolMap.get(toolNum) : undefined;
  const dia = diameter && diameter > 0 ? diameter : defaultDiameterMm;
  return Math.max(0, dia / 2);
}

function intersectLines2D(
  a0: Vec2,
  a1: Vec2,
  b0: Vec2,
  b1: Vec2,
): Vec2 | null {
  const dax = a1.x - a0.x;
  const day = a1.y - a0.y;
  const dbx = b1.x - b0.x;
  const dby = b1.y - b0.y;
  const denom = dax * dby - day * dbx;
  if (Math.abs(denom) < 1e-9) return null;
  const t = ((b0.x - a0.x) * dby - (b0.y - a0.y) * dbx) / denom;
  return {
    x: a0.x + t * dax,
    y: a0.y + t * day,
  };
}

function intersectLineCircle2D(
  a0: Vec2,
  a1: Vec2,
  center: Vec2,
  radius: number,
): Vec2[] {
  const dx = a1.x - a0.x;
  const dy = a1.y - a0.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-9 || radius < 1e-9) return [];
  const ux = dx / len;
  const uy = dy / len;
  const fx = a0.x - center.x;
  const fy = a0.y - center.y;
  const b = fx * ux + fy * uy;
  const c = fx * fx + fy * fy - radius * radius;
  let disc = b * b - c;
  if (disc < -1e-6) return [];
  if (disc < 0) disc = 0;
  const s = Math.sqrt(disc);
  const t1 = -b - s;
  const t2 = -b + s;
  if (Math.abs(t2 - t1) < 1e-9) {
    return [{ x: a0.x + t1 * ux, y: a0.y + t1 * uy }];
  }
  return [
    { x: a0.x + t1 * ux, y: a0.y + t1 * uy },
    { x: a0.x + t2 * ux, y: a0.y + t2 * uy },
  ];
}

function intersectCircles2D(
  c1: Vec2,
  r1: number,
  c2: Vec2,
  r2: number,
): Vec2[] {
  if (r1 < 1e-9 || r2 < 1e-9) return [];
  const dx = c2.x - c1.x;
  const dy = c2.y - c1.y;
  const d = Math.hypot(dx, dy);
  if (d < 1e-9 || d > r1 + r2 + 1e-6 || d < Math.abs(r1 - r2) - 1e-6) return [];
  const a = (r1 * r1 - r2 * r2 + d * d) / (2 * d);
  const h = Math.sqrt(Math.max(0, r1 * r1 - a * a));
  const mx = c1.x + (a * dx) / d;
  const my = c1.y + (a * dy) / d;
  const rx = (-dy * h) / d;
  const ry = (dx * h) / d;
  if (h < 1e-9) return [{ x: mx, y: my }];
  return [
    { x: mx + rx, y: my + ry },
    { x: mx - rx, y: my - ry },
  ];
}

const TWO_PI = Math.PI * 2;
function mod2Pi(a: number): number {
  let out = a % TWO_PI;
  if (out < 0) out += TWO_PI;
  return out;
}

/**
 * Returns the angular progress of `pt` along `arc` (0 at start, `sweep` at end),
 * or `null` if the arc is degenerate.
 */
function arcAngularProgress(
  arc: ArcSegment,
  start: Vec2,
  end: Vec2,
  pt: Vec2,
): { delta: number; sweep: number } | null {
  const cx = arc.center.x;
  const cy = arc.center.y;
  const r = Math.hypot(start.x - cx, start.y - cy);
  if (r < 1e-9) return null;
  const aStart = Math.atan2(start.y - cy, start.x - cx);
  const aEnd = Math.atan2(end.y - cy, end.x - cx);
  const aPt = Math.atan2(pt.y - cy, pt.x - cx);
  const isFull = Math.hypot(end.x - start.x, end.y - start.y) < 1e-6;
  if (arc.clockwise) {
    const sweep = isFull ? TWO_PI : mod2Pi(aStart - aEnd);
    const delta = mod2Pi(aStart - aPt);
    return { delta, sweep };
  }
  const sweep = isFull ? TWO_PI : mod2Pi(aEnd - aStart);
  const delta = mod2Pi(aPt - aStart);
  return { delta, sweep };
}

function buildOffsetEntry(
  seg: IgmSegment,
  comp: 'left' | 'right',
  r: number,
  lastOffsetXY: Vec2,
  warnings: string[],
  strategy: RadiusCompStrategy,
): OffsetEntry {
  const side = comp === 'left' ? 1 : -1;

  if (seg.type === 'line') {
    const dx = seg.end.x - seg.start.x;
    const dy = seg.end.y - seg.start.y;
    const len = Math.hypot(dx, dy);

    if (len < EPS) {
      // Pure Z move while comp is active: keep current compensated XY
      const offStart: Vec8 = { ...cloneVec8(seg.start), x: lastOffsetXY.x, y: lastOffsetXY.y };
      const offEnd: Vec8 = { ...cloneVec8(seg.end), x: lastOffsetXY.x, y: lastOffsetXY.y };
      return {
        original: seg,
        offset: { ...seg, start: offStart, end: offEnd },
        rawStart: cloneVec8(offStart),
        rawEnd: cloneVec8(offEnd),
        comp,
        radius: r,
        tStart: { x: 0, y: 0 },
        tEnd: { x: 0, y: 0 },
        isVerticalOnly: true,
      };
    }

    const tx = dx / len;
    const ty = dy / len;
    // Left normal = (-ty, tx)
    const ox = -ty * side * r;
    const oy = tx * side * r;

    const offStart: Vec8 = {
      ...cloneVec8(seg.start),
      x: seg.start.x + ox,
      y: seg.start.y + oy,
    };
    const offEnd: Vec8 = {
      ...cloneVec8(seg.end),
      x: seg.end.x + ox,
      y: seg.end.y + oy,
    };

    const { cornerFeature: _dropLineCorner, ...segWithoutCorner } = seg;
    return {
      original: seg,
      offset: { ...segWithoutCorner, start: offStart, end: offEnd },
      rawStart: cloneVec8(offStart),
      rawEnd: cloneVec8(offEnd),
      comp,
      radius: r,
      tStart: { x: tx, y: ty },
      tEnd: { x: tx, y: ty },
      isVerticalOnly: false,
    };
  }

  // Arc segment (G17 XY plane)
  if (seg.type !== 'arc' || seg.plane !== 'XY') {
    const s = cloneVec8(seg.start);
    const e = cloneVec8(seg.end);
    return {
      original: seg,
      offset: { ...seg, start: s, end: e },
      rawStart: cloneVec8(s),
      rawEnd: cloneVec8(e),
      comp,
      radius: r,
      tStart: { x: 1, y: 0 },
      tEnd: { x: 1, y: 0 },
      isVerticalOnly: false,
    };
  }

  const cx = seg.center.x;
  const cy = seg.center.y;
  const rsx = seg.start.x - cx;
  const rsy = seg.start.y - cy;
  const rex = seg.end.x - cx;
  const rey = seg.end.y - cy;
  const R = Math.hypot(rsx, rsy);

  if (R < EPS) {
    const s = cloneVec8(seg.start);
    const e = cloneVec8(seg.end);
    return {
      original: seg,
      offset: { ...seg, start: s, end: e },
      rawStart: cloneVec8(s),
      rawEnd: cloneVec8(e),
      comp,
      radius: r,
      tStart: { x: 1, y: 0 },
      tEnd: { x: 1, y: 0 },
      isVerticalOnly: false,
    };
  }

  const usx = rsx / R;
  const usy = rsy / R;
  const Rend = Math.hypot(rex, rey);
  const effectiveRend = Rend > EPS ? Rend : R;
  const uex = Rend > EPS ? rex / Rend : usx;
  const uey = Rend > EPS ? rey / Rend : usy;

  const sourceLine =
    seg.sourceRef && 'line' in seg.sourceRef ? seg.sourceRef.line : undefined;

  if (Rend > EPS && Math.abs(R - Rend) > 0.01) {
    emitStrategyWarning(strategy, warnings, 'arc-endpoint-mismatch', {
      line: sourceLine,
      toolRadiusMm: r,
      arcStartRadiusMm: R,
      arcEndRadiusMm: Rend,
    });
  }

  // CCW arc: left (+1) is inward (-r), right (-1) is outward (+r)
  // CW arc:  left (+1) is outward (+r), right (-1) is inward (-r)
  const radialSign = (seg.clockwise ? 1 : -1) * side;
  let rOffStart = R + radialSign * r;
  let rOffEnd = effectiveRend + radialSign * r;
  if (rOffStart <= 1e-6 || rOffEnd <= 1e-6 || rOffStart < 0.05 || rOffEnd < 0.05) {
    const minR = Math.min(R, effectiveRend);
    emitStrategyWarning(strategy, warnings, 'arc-radius-too-small', {
      line: sourceLine,
      toolRadiusMm: r,
      innerArcRadiusMm: minR,
    });
    rOffStart = Math.max(0.05, rOffStart);
    rOffEnd = Math.max(0.05, rOffEnd);
  }

  const offStart: Vec8 = {
    ...cloneVec8(seg.start),
    x: cx + usx * rOffStart,
    y: cy + usy * rOffStart,
  };
  const offEnd: Vec8 = {
    ...cloneVec8(seg.end),
    x: cx + uex * rOffEnd,
    y: cy + uey * rOffEnd,
  };

  // Tangent unit vectors along the arc at start and end
  const tStart: Vec2 = seg.clockwise ? { x: usy, y: -usx } : { x: -usy, y: usx };
  const tEnd: Vec2 = seg.clockwise ? { x: uey, y: -uex } : { x: -uey, y: uex };

  const { cornerFeature: _dropArcCorner, ...arcWithoutCorner } = seg;
  return {
    original: seg,
    offset: {
      ...arcWithoutCorner,
      start: offStart,
      end: offEnd,
      center: { ...seg.center },
    },
    rawStart: cloneVec8(offStart),
    rawEnd: cloneVec8(offEnd),
    comp,
    radius: r,
    tStart,
    tEnd,
    isVerticalOnly: false,
  };
}

function makeConnectorLine(
  from: Vec8,
  to: Vec8,
  template: IgmSegment,
): LineSegment {
  return {
    type: 'line',
    kind: template.kind === 'rapid' ? 'rapid' : 'cut',
    start: cloneVec8(from),
    end: cloneVec8(to),
    layer: template.layer,
    ...(template.feedRate !== undefined ? { feedRate: template.feedRate } : {}),
    ...(template.toolNumber !== undefined ? { toolNumber: template.toolNumber } : {}),
    ...(template.sourceRef ? { sourceRef: template.sourceRef } : {}),
  };
}

function makeCornerArc(
  from: Vec8,
  to: Vec8,
  corner: Vec8,
  clockwise: boolean,
  template: IgmSegment,
): ArcSegment {
  return {
    type: 'arc',
    kind: 'cut',
    start: cloneVec8(from),
    end: cloneVec8(to),
    center: { x: corner.x, y: corner.y },
    clockwise,
    plane: 'XY',
    layer: template.layer,
    ...(template.feedRate !== undefined ? { feedRate: template.feedRate } : {}),
    ...(template.toolNumber !== undefined ? { toolNumber: template.toolNumber } : {}),
    ...(template.sourceRef ? { sourceRef: template.sourceRef } : {}),
  };
}

/**
 * Checks whether any segment in an IGM document has active cutter radius compensation.
 */
export function hasRadiusCompensation(doc: IgmDocument | null): boolean {
  if (!doc) return false;
  const effectiveDoc = flattenCurves(doc, { toleranceMm: 0.02 });
  for (const layer of effectiveDoc.layers) {
    for (const seg of layer.segments) {
      if (seg.comp === 'left' || seg.comp === 'right') {
        return true;
      }
    }
  }
  return false;
}

/**
 * Applies 2D G17 cutter radius compensation (`G41`/`G42`/`G40` & Heidenhain `RL`/`RR`/`R0`)
 * to an IGM document, returning a new IGM document whose cut segments represent the
 * actual compensated cutter-center toolpath.
 *
 * Optionally appends a `programmed-contour` (`kind: 'geometry'`) layer with the original
 * uncompensated contour so the 3D viewer can show both simultaneously.
 */
export function applyRadiusCompensation(
  doc: IgmDocument,
  options: RadiusCompOptions = {},
): RadiusCompResult {
  const warnings: string[] = [];
  if (!hasRadiusCompensation(doc)) {
    return { document: doc, compensated: false, warnings };
  }

  const includeContour = options.includeProgrammedContourLayer ?? true;
  const defaultDiameterMm = options.defaultToolDiameterMm ?? 6;
  const strategy = options.strategy ?? DEFAULT_RADIUS_COMP_STRATEGY;
  const toolMap = new Map<number, number>();
  for (const t of doc.pendingTools ?? []) {
    if (t.diameter) toolMap.set(t.number, t.diameter);
  }
  if (doc.tools) {
    for (const t of doc.tools) toolMap.set(t.number, t.diameter);
  }
  if (options.tools) {
    for (const t of options.tools) toolMap.set(t.number, t.diameter);
  }

  const newLayers: IgmLayer[] = [];
  const programmedContourSegments: IgmSegment[] = [];
  let anyCompensated = false;

  const effectiveDoc = flattenCurves(doc, { toleranceMm: 0.02 });
  for (const layer of effectiveDoc.layers) {
    const outSegments: IgmSegment[] = [];
    const segs = layer.segments;
    let i = 0;

    while (i < segs.length) {
      const seg = segs[i]!;
      const comp: RadiusCompMode = seg.comp ?? 'none';

      if (comp !== 'left' && comp !== 'right') {
        outSegments.push(seg);
        i++;
        continue;
      }

      // Collect contiguous compensated chain (also split on XY discontinuity when offsetting pure CAM geometry)
      const chainStartIdx = i;
      i++;
      while (
        i < segs.length &&
        (segs[i]!.comp === 'left' || segs[i]!.comp === 'right')
      ) {
        if (options.includeLeadInOut === false) {
          const prevSeg = segs[i - 1]!;
          const nextSeg = segs[i]!;
          const isPrevFullCircle =
            prevSeg.type === 'arc' &&
            Math.hypot(prevSeg.start.x - prevSeg.end.x, prevSeg.start.y - prevSeg.end.y) <= 1e-3;
          const isNextFullCircle =
            nextSeg.type === 'arc' &&
            Math.hypot(nextSeg.start.x - nextSeg.end.x, nextSeg.start.y - nextSeg.end.y) <= 1e-3;
          const disconnected =
            Math.hypot(nextSeg.start.x - prevSeg.end.x, nextSeg.start.y - prevSeg.end.y) > 0.05;
          if (isPrevFullCircle || isNextFullCircle || disconnected) {
            break;
          }
        }
        i++;
      }
      const chain = segs.slice(chainStartIdx, i);

      // Record original programmed contour segments for the optional overlay layer
      if (includeContour) {
        for (const orig of chain) {
          programmedContourSegments.push({
            ...orig,
            kind: 'geometry',
            layer: PROGRAMMED_CONTOUR_LAYER_ID,
            start: cloneVec8(orig.start),
            end: cloneVec8(orig.end),
            ...(orig.type === 'arc' ? { center: { ...orig.center } } : {}),
          });
        }
      }

      // Build offset entries for each segment in the chain
      const entries: OffsetEntry[] = [];
      let lastOffXY: Vec2 = { x: chain[0]!.start.x, y: chain[0]!.start.y };

      for (const cSeg of chain) {
        const cComp = cSeg.comp as 'left' | 'right';
        const r = resolveToolRadius(cSeg, toolMap, defaultDiameterMm);
        const entry = buildOffsetEntry(cSeg, cComp, r, lastOffXY, warnings, strategy);
        entries.push(entry);
        lastOffXY = { x: entry.offset.end.x, y: entry.offset.end.y };
      }

      if (entries.length === 0) continue;
      anyCompensated = true;

      // Lead-in: apply the controller's entry strategy ('diagonal' for TNC/Fanuc,
      // 'emc-tangent' matching RS274NGC/KFLOP convert_straight_comp1).
      if (options.includeLeadInOut !== false) {
        const leadInEntry = entries.find((e) => !e.isVerticalOnly) ?? entries[0]!;
        const moveDist = Math.hypot(
          leadInEntry.original.end.x - leadInEntry.original.start.x,
          leadInEntry.original.end.y - leadInEntry.original.start.y,
        );
        if (!leadInEntry.isVerticalOnly && leadInEntry.radius > EPS && moveDist <= leadInEntry.radius + 1e-6) {
          emitStrategyWarning(strategy, warnings, 'lead-in-too-short', {
            line:
              leadInEntry.original.sourceRef && 'line' in leadInEntry.original.sourceRef
                ? leadInEntry.original.sourceRef.line
                : undefined,
            toolRadiusMm: leadInEntry.radius,
            moveLengthMm: moveDist,
          });
        }

        const firstEntry = entries[0]!;
        if (firstEntry.offset.type === 'arc') {
          emitStrategyWarning(strategy, warnings, 'lead-in-on-arc', {
            line:
              firstEntry.original.sourceRef && 'line' in firstEntry.original.sourceRef
                ? firstEntry.original.sourceRef.line
                : undefined,
            toolRadiusMm: firstEntry.radius,
          });
        }
        if (firstEntry.offset.type === 'line' && !firstEntry.isVerticalOnly) {
          firstEntry.offset.start = cloneVec8(firstEntry.original.start);
          if (
            strategy.entryStyle === 'emc-tangent' &&
            firstEntry.radius > EPS &&
            moveDist > firstEntry.radius + 1e-6
          ) {
            // RS274NGC / EMC / KFLOP convert_straight_comp1:
            // Straight move from current point to tangent point on circle of radius R around destination.
            const cx = firstEntry.original.start.x;
            const cy = firstEntry.original.start.y;
            const px = firstEntry.original.end.x;
            const py = firstEntry.original.end.y;
            const theta = Math.acos(firstEntry.radius / moveDist);
            const baseAngle = Math.atan2(cy - py, cx - px);
            const alpha = firstEntry.comp === 'left' ? baseAngle - theta : baseAngle + theta;
            firstEntry.offset.end = {
              ...firstEntry.offset.end,
              x: px + firstEntry.radius * Math.cos(alpha),
              y: py + firstEntry.radius * Math.sin(alpha),
            };
          }
        } else {
          const leadInDist = Math.hypot(
            firstEntry.offset.start.x - firstEntry.original.start.x,
            firstEntry.offset.start.y - firstEntry.original.start.y,
          );
          if (leadInDist > EPS) {
            outSegments.push(
              makeConnectorLine(
                firstEntry.original.start,
                firstEntry.offset.start,
                firstEntry.original,
              ),
            );
          }
        }
      }

      // Stitch consecutive entries using a stack-based trimmer so tight inside corners
      // (e.g. G41/G42 on concave polyline fillets where R_fillet < tool_radius) never invert
      // segments into backwards bowtie/inverted arcs.
      type StitchedItem =
        | { kind: 'entry'; entry: OffsetEntry; origIndex: number }
        | { kind: 'bridge'; seg: IgmSegment };

      const stack: StitchedItem[] = [];
      let gougeCollapsedWarned = false;

      // Only pop the top entry if it belongs to the current concave run (never pop past a bridge/outside corner/vertical move)
      const canPopTopEntry = (): boolean => {
        if (stack.length < 2) return false;
        const prev = stack[stack.length - 2]!;
        return prev.kind === 'entry' && !prev.entry.isVerticalOnly && prev.entry.original.kind !== 'rapid';
      };

      const popTopEntry = () => {
        if (stack.length > 0 && stack[stack.length - 1]!.kind === 'entry') {
          stack.pop();
        }
      };

      for (let eIdx = 0; eIdx < entries.length; eIdx++) {
        const next = entries[eIdx]!;

        if (stack.length === 0) {
          stack.push({ kind: 'entry', entry: next, origIndex: eIdx });
          continue;
        }

        let placed = false;
        while (stack.length > 0) {
          const topItem = stack[stack.length - 1]!;
          if (topItem.kind !== 'entry') {
            stack.pop();
            continue;
          }
          const curr = topItem.entry;

          // Pure vertical move or rapid move: break planar corner trimming cleanly
          if (
            curr.isVerticalOnly ||
            next.isVerticalOnly ||
            curr.original.kind === 'rapid' ||
            next.original.kind === 'rapid'
          ) {
            if (next.isVerticalOnly && !curr.isVerticalOnly) {
              next.offset.start = {
                ...next.offset.start,
                x: curr.offset.end.x,
                y: curr.offset.end.y,
              };
              next.offset.end = {
                ...next.offset.end,
                x: curr.offset.end.x,
                y: curr.offset.end.y,
              };
            } else {
              const gap = Math.hypot(
                next.offset.start.x - curr.offset.end.x,
                next.offset.start.y - curr.offset.end.y,
              );
              if (gap > EPS) {
                stack.push({
                  kind: 'bridge',
                  seg: makeConnectorLine(curr.offset.end, next.offset.start, next.original),
                });
              }
            }
            stack.push({ kind: 'entry', entry: next, origIndex: eIdx });
            placed = true;
            break;
          }

          const side = curr.comp === 'left' ? 1 : -1;
          const cross = curr.tEnd.x * next.tStart.y - curr.tEnd.y * next.tStart.x;
          const isAdjacent = topItem.origIndex === eIdx - 1;
          const gap = Math.hypot(
            next.offset.start.x - curr.offset.end.x,
            next.offset.start.y - curr.offset.end.y,
          );

          if (isAdjacent && gap < 1e-4) {
            stack.push({ kind: 'entry', entry: next, origIndex: eIdx });
            placed = true;
            break;
          }

          const dot = curr.tEnd.x * next.tStart.x + curr.tEnd.y * next.tStart.y;

          if (
            side * cross > 1e-4 &&
            dot > -0.98 &&
            curr.offset.type === 'line' &&
            next.offset.type === 'line'
          ) {
            // Inside line-line corner: intersect immutable untrimmed offset lines
            const ix = intersectLines2D(
              curr.rawStart,
              curr.rawEnd,
              next.rawStart,
              next.rawEnd,
            );
            if (ix) {
              const currRawLen = Math.hypot(
                curr.rawEnd.x - curr.rawStart.x,
                curr.rawEnd.y - curr.rawStart.y,
              );
              const nextRawLen = Math.hypot(
                next.rawEnd.x - next.rawStart.x,
                next.rawEnd.y - next.rawStart.y,
              );
              const currFromRawStart =
                (ix.x - curr.rawStart.x) * curr.tStart.x +
                (ix.y - curr.rawStart.y) * curr.tStart.y;
              const nextFromRawStart =
                (ix.x - next.rawStart.x) * next.tStart.x +
                (ix.y - next.rawStart.y) * next.tStart.y;
              const miterTol = Math.max(curr.radius, next.radius) * 2;

              // On a genuine inside-corner trim, ix must lie at/before curr.rawEnd and
              // at/after next.rawStart, and remain local to the corner (never a far-away near-parallel spike).
              const isLocalInsideTrim =
                currFromRawStart <= currRawLen + 1e-3 &&
                nextFromRawStart >= -1e-3 &&
                currFromRawStart >= -miterTol &&
                nextFromRawStart <= nextRawLen + miterTol;

              if (isLocalInsideTrim) {
                const currLen =
                  (ix.x - curr.offset.start.x) * curr.tStart.x +
                  (ix.y - curr.offset.start.y) * curr.tStart.y;
                const nextLen =
                  (next.rawEnd.x - ix.x) * next.tStart.x +
                  (next.rawEnd.y - ix.y) * next.tStart.y;

                if (currLen <= EPS) {
                  // Trimming curr to ix would invert curr -> pop curr if within the same concave run
                  if (canPopTopEntry()) {
                    if (!gougeCollapsedWarned) {
                      gougeCollapsedWarned = true;
                      emitStrategyWarning(strategy, warnings, 'concave-gouge', {
                        line:
                          curr.original.sourceRef && 'line' in curr.original.sourceRef
                            ? curr.original.sourceRef.line
                            : undefined,
                        toolRadiusMm: curr.radius,
                      });
                    }
                    popTopEntry();
                    continue;
                  }
                  // Cannot pop further back (boundary of concave run): fall through to clean connector
                } else if (nextLen <= EPS) {
                  // next is completely swallowed behind ix (would invert) -> skip next, keep curr
                  if (!gougeCollapsedWarned) {
                    gougeCollapsedWarned = true;
                    emitStrategyWarning(strategy, warnings, 'concave-gouge', {
                      line:
                        next.original.sourceRef && 'line' in next.original.sourceRef
                          ? next.original.sourceRef.line
                          : undefined,
                      toolRadiusMm: next.radius,
                    });
                  }
                  placed = true;
                  break;
                } else {
                  curr.offset.end = { ...curr.offset.end, x: ix.x, y: ix.y };
                  next.offset.start = { ...next.offset.start, x: ix.x, y: ix.y };
                  stack.push({ kind: 'entry', entry: next, origIndex: eIdx });
                  placed = true;
                  break;
                }
              }
            }
          }

          if (
            side * cross > 1e-4 &&
            dot > -0.98 &&
            (curr.offset.type === 'arc' || next.offset.type === 'arc')
          ) {
            // Inside corner involving at least one G17 arc (Line->Arc, Arc->Line, or Arc->Arc):
            // intersect the untrimmed offset primitives and trim both to the exact intersection.
            const cornerPt = curr.original.end;
            let candidates: Vec2[] = [];

            if (curr.offset.type === 'line' && next.offset.type === 'arc' && next.offset.plane === 'XY') {
              const rNext = Math.hypot(
                next.rawStart.x - next.offset.center.x,
                next.rawStart.y - next.offset.center.y,
              );
              candidates = intersectLineCircle2D(
                curr.rawStart,
                curr.rawEnd,
                next.offset.center,
                rNext,
              );
            } else if (curr.offset.type === 'arc' && curr.offset.plane === 'XY' && next.offset.type === 'line') {
              const rCurr = Math.hypot(
                curr.rawStart.x - curr.offset.center.x,
                curr.rawStart.y - curr.offset.center.y,
              );
              candidates = intersectLineCircle2D(
                next.rawStart,
                next.rawEnd,
                curr.offset.center,
                rCurr,
              );
            } else if (
              curr.offset.type === 'arc' &&
              next.offset.type === 'arc' &&
              curr.offset.plane === 'XY' &&
              next.offset.plane === 'XY'
            ) {
              const rCurr = Math.hypot(
                curr.rawStart.x - curr.offset.center.x,
                curr.rawStart.y - curr.offset.center.y,
              );
              const rNext = Math.hypot(
                next.rawStart.x - next.offset.center.x,
                next.rawStart.y - next.offset.center.y,
              );
              candidates = intersectCircles2D(
                curr.offset.center,
                rCurr,
                next.offset.center,
                rNext,
              );
            }

            let bestIx: Vec2 | null = null;
            let bestDist = Infinity;
            const maxCornerDist = Math.max(curr.radius, next.radius) * 4 + gap;

            for (const cand of candidates) {
              const distToCorner = Math.hypot(cand.x - cornerPt.x, cand.y - cornerPt.y);
              if (distToCorner > maxCornerDist) continue;

              // Validate against curr (must not invert curr past its current trimmed start)
              if (curr.offset.type === 'line') {
                const currLen =
                  (cand.x - curr.offset.start.x) * curr.tStart.x +
                  (cand.y - curr.offset.start.y) * curr.tStart.y;
                const currRawLen = Math.hypot(
                  curr.rawEnd.x - curr.rawStart.x,
                  curr.rawEnd.y - curr.rawStart.y,
                );
                const currFromRaw =
                  (cand.x - curr.rawStart.x) * curr.tStart.x +
                  (cand.y - curr.rawStart.y) * curr.tStart.y;
                if (currLen <= EPS || currFromRaw > currRawLen + 1e-2) continue;
              } else if (curr.offset.type === 'arc') {
                const prog = arcAngularProgress(curr.offset, curr.offset.start, curr.rawEnd, cand);
                if (!prog || prog.delta <= 1e-5 || prog.delta > prog.sweep + 1e-3) continue;
              }

              // Validate against next (must lie before next's end)
              if (next.offset.type === 'line') {
                const nextLen =
                  (next.rawEnd.x - cand.x) * next.tStart.x +
                  (next.rawEnd.y - cand.y) * next.tStart.y;
                const nextFromRaw =
                  (cand.x - next.rawStart.x) * next.tStart.x +
                  (cand.y - next.rawStart.y) * next.tStart.y;
                if (nextLen <= EPS || nextFromRaw < -1e-2) continue;
              } else if (next.offset.type === 'arc') {
                const prog = arcAngularProgress(next.offset, next.rawStart, next.rawEnd, cand);
                if (!prog || prog.delta < -1e-3 || prog.delta >= prog.sweep - 1e-5) continue;
              }

              if (distToCorner < bestDist) {
                bestDist = distToCorner;
                bestIx = cand;
              }
            }

            if (bestIx) {
              curr.offset.end = { ...curr.offset.end, x: bestIx.x, y: bestIx.y };
              next.offset.start = { ...next.offset.start, x: bestIx.x, y: bestIx.y };
              stack.push({ kind: 'entry', entry: next, origIndex: eIdx });
              placed = true;
              break;
            }
          }

          if (side * cross < -1e-4) {
            // Outside corner: roll smoothly around programmed corner with a G17 arc of radius r
            // ONLY when the two original segments actually share the corner vertex!
            const origConnected =
              Math.hypot(
                next.original.start.x - curr.original.end.x,
                next.original.start.y - curr.original.end.y,
              ) <= 0.05;
            if (gap >= 1e-4) {
              stack.push({
                kind: 'bridge',
                seg:
                  isAdjacent && origConnected
                    ? makeCornerArc(
                        curr.offset.end,
                        next.offset.start,
                        curr.original.end,
                        side > 0, // Left comp turning right rolls CW; right comp turning left rolls CCW
                        next.original,
                      )
                    : makeConnectorLine(curr.offset.end, next.offset.start, next.original),
              });
            }
            stack.push({ kind: 'entry', entry: next, origIndex: eIdx });
            placed = true;
            break;
          }

          // Lead-in / approach block (`origIndex === 0`) whose own offset did not intersect
          // the next contour element (e.g. TNC `L ... RL` approaching a contour arc from inside
          // the pocket): ramp straight to `next.offset.start` instead of overshooting and adding
          // a backwards bridge line.
          if (
            options.includeLeadInOut !== false &&
            topItem.origIndex === 0 &&
            curr.offset.type === 'line' &&
            !curr.isVerticalOnly &&
            gap >= 1e-4
          ) {
            curr.offset.end = {
              ...curr.offset.end,
              x: next.offset.start.x,
              y: next.offset.start.y,
            };
            stack.push({ kind: 'entry', entry: next, origIndex: eIdx });
            placed = true;
            break;
          }

          // Tangent / inside arc-line / anti-parallel / miter-clamped: connect cleanly
          if (gap >= 1e-4) {
            stack.push({
              kind: 'bridge',
              seg: makeConnectorLine(curr.offset.end, next.offset.start, next.original),
            });
          }
          stack.push({ kind: 'entry', entry: next, origIndex: eIdx });
          placed = true;
          break;
        }

        if (!placed) {
          stack.push({ kind: 'entry', entry: next, origIndex: eIdx });
        }
      }

      // When offsetting pure CAM geometry (includeLeadInOut === false), close the wrap-around
      // corner of a closed 2D loop so the resulting offset contour stays a complete closed loop
      // (with all outside rolling arcs or exact trimmed inside corners).
      if (options.includeLeadInOut === false && chain.length >= 2) {
        const isClosedInput =
          Math.hypot(
            chain[0]!.start.x - chain[chain.length - 1]!.end.x,
            chain[0]!.start.y - chain[chain.length - 1]!.end.y,
          ) <= 0.05;
        if (isClosedInput) {
          const firstItem = stack.find(
            (it): it is { kind: 'entry'; entry: OffsetEntry; origIndex: number } =>
              it.kind === 'entry',
          );
          let lastItem: { kind: 'entry'; entry: OffsetEntry; origIndex: number } | undefined;
          for (let k = stack.length - 1; k >= 0; k--) {
            const it = stack[k]!;
            if (it.kind === 'entry') {
              lastItem = it;
              break;
            }
          }
          if (
            firstItem &&
            lastItem &&
            firstItem !== lastItem &&
            !firstItem.entry.isVerticalOnly &&
            !lastItem.entry.isVerticalOnly &&
            firstItem.entry.original.kind !== 'rapid' &&
            lastItem.entry.original.kind !== 'rapid'
          ) {
            const curr = lastItem.entry;
            const next = firstItem.entry;
            const gap = Math.hypot(
              next.offset.start.x - curr.offset.end.x,
              next.offset.start.y - curr.offset.end.y,
            );
            if (gap >= 1e-4) {
              const side = curr.comp === 'left' ? 1 : -1;
              const cross = curr.tEnd.x * next.tStart.y - curr.tEnd.y * next.tStart.x;
              const dot = curr.tEnd.x * next.tStart.x + curr.tEnd.y * next.tStart.y;
              let closedCleanly = false;

              if (
                side * cross > 1e-4 &&
                dot > -0.98 &&
                curr.offset.type === 'line' &&
                next.offset.type === 'line'
              ) {
                const ix = intersectLines2D(
                  curr.rawStart,
                  curr.rawEnd,
                  next.rawStart,
                  next.rawEnd,
                );
                if (ix) {
                  const currLen =
                    (ix.x - curr.offset.start.x) * curr.tStart.x +
                    (ix.y - curr.offset.start.y) * curr.tStart.y;
                  const nextLen =
                    (next.offset.end.x - ix.x) * next.tStart.x +
                    (next.offset.end.y - ix.y) * next.tStart.y;
                  if (currLen > EPS && nextLen > EPS) {
                    curr.offset.end = { ...curr.offset.end, x: ix.x, y: ix.y };
                    next.offset.start = { ...next.offset.start, x: ix.x, y: ix.y };
                    closedCleanly = true;
                  }
                }
              } else if (side * cross < -1e-4) {
                stack.push({
                  kind: 'bridge',
                  seg: makeCornerArc(
                    curr.offset.end,
                    next.offset.start,
                    curr.original.end,
                    side > 0,
                    next.original,
                  ),
                });
                closedCleanly = true;
              }

              if (!closedCleanly) {
                stack.push({
                  kind: 'bridge',
                  seg: makeConnectorLine(curr.offset.end, next.offset.start, next.original),
                });
              }
            }
          }
        }
      }

      // Emit stitched segments from stack
      let lastEmittedEntry: OffsetEntry | null = null;
      for (const item of stack) {
        if (item.kind === 'entry') {
          outSegments.push(item.entry.offset);
          lastEmittedEntry = item.entry;
        } else {
          outSegments.push(item.seg);
        }
      }

      // Lead-out: if next segment is uncompensated, update its start to the last offset end
      // (or emit a smooth ramp line if the chain ends the program).
      // Skipped when `includeLeadInOut === false` (pure CAM geometry offsetting).
      if (options.includeLeadInOut !== false) {
        const lastEntry = lastEmittedEntry ?? entries[entries.length - 1]!;
        const afterSeg = i < segs.length ? segs[i]! : null;
        if (afterSeg) {
          const afterGap = Math.hypot(
            afterSeg.start.x - lastEntry.offset.end.x,
            afterSeg.start.y - lastEntry.offset.end.y,
          );
          if (afterGap > EPS) {
            if (afterSeg.type === 'line') {
              // Smooth G40 / R0 departure move from last compensated point to uncompensated target
              outSegments.push({
                ...afterSeg,
                start: cloneVec8(lastEntry.offset.end),
                end: cloneVec8(afterSeg.end),
              });
              i++;
            } else {
              outSegments.push(
                makeConnectorLine(lastEntry.offset.end, afterSeg.start, lastEntry.original),
              );
            }
          }
        } else {
          const endGap = Math.hypot(
            lastEntry.original.end.x - lastEntry.offset.end.x,
            lastEntry.original.end.y - lastEntry.offset.end.y,
          );
          if (endGap > EPS) {
            outSegments.push(
              makeConnectorLine(lastEntry.offset.end, lastEntry.original.end, lastEntry.original),
            );
          }
        }
      }
    }

    newLayers.push({
      ...layer,
      segments: outSegments,
    });
  }

  if (includeContour && programmedContourSegments.length > 0) {
    newLayers.push({
      id: PROGRAMMED_CONTOUR_LAYER_ID,
      name: 'Programmed Contour',
      visible: true,
      segments: programmedContourSegments,
    });
  }

  const compensatedDoc: IgmDocument = {
    ...doc,
    layers: newLayers,
    bounds: computeBounds(newLayers),
  };

  return {
    document: compensatedDoc,
    compensated: anyCompensated,
    warnings,
  };
}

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
} from '@kmxcnc/igm';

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
  toolMap: Map<number, IgmTool>,
  defaultDiameterMm: number,
): number {
  const toolNum = seg.compToolNumber ?? seg.toolNumber;
  const tool = toolNum !== undefined ? toolMap.get(toolNum) : undefined;
  const dia = tool && tool.diameter > 0 ? tool.diameter : defaultDiameterMm;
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

function buildOffsetEntry(
  seg: IgmSegment,
  comp: 'left' | 'right',
  r: number,
  lastOffsetXY: Vec2,
  warnings: string[],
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

    return {
      original: seg,
      offset: { ...seg, start: offStart, end: offEnd },
      comp,
      radius: r,
      tStart: { x: tx, y: ty },
      tEnd: { x: tx, y: ty },
      isVerticalOnly: false,
    };
  }

  // Arc segment (G17 XY plane)
  if (seg.plane !== 'G17') {
    return {
      original: seg,
      offset: { ...seg, start: cloneVec8(seg.start), end: cloneVec8(seg.end) },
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
    return {
      original: seg,
      offset: { ...seg, start: cloneVec8(seg.start), end: cloneVec8(seg.end) },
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
  const uex = Rend > EPS ? rex / Rend : usx;
  const uey = Rend > EPS ? rey / Rend : usy;

  // CCW arc: left (+1) is inward (-r), right (-1) is outward (+r)
  // CW arc:  left (+1) is outward (+r), right (-1) is inward (-r)
  const radialSign = (seg.clockwise ? 1 : -1) * side;
  let rOff = R + radialSign * r;
  if (rOff < 0.05) {
    const lineInfo =
      seg.sourceRef && 'line' in seg.sourceRef ? `Line ${seg.sourceRef.line}: ` : '';
    warnings.push(
      `${lineInfo}Cutter radius (${r.toFixed(2)} mm) exceeds inner arc radius (${R.toFixed(2)} mm) — clamped to prevent gouge.`,
    );
    rOff = 0.05;
  }

  const offStart: Vec8 = {
    ...cloneVec8(seg.start),
    x: cx + usx * rOff,
    y: cy + usy * rOff,
  };
  const offEnd: Vec8 = {
    ...cloneVec8(seg.end),
    x: cx + uex * rOff,
    y: cy + uey * rOff,
  };

  // Tangent unit vectors along the arc at start and end
  const tStart: Vec2 = seg.clockwise ? { x: usy, y: -usx } : { x: -usy, y: usx };
  const tEnd: Vec2 = seg.clockwise ? { x: uey, y: -uex } : { x: -uey, y: uex };

  return {
    original: seg,
    offset: {
      ...seg,
      start: offStart,
      end: offEnd,
      center: { ...seg.center },
    },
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
    plane: 'G17',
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
  for (const layer of doc.layers) {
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
  const toolMap = new Map<number, IgmTool>();
  if (doc.tools) {
    for (const t of doc.tools) toolMap.set(t.number, t);
  }
  if (options.tools) {
    for (const t of options.tools) toolMap.set(t.number, t);
  }

  const newLayers: IgmLayer[] = [];
  const programmedContourSegments: IgmSegment[] = [];
  let anyCompensated = false;

  for (const layer of doc.layers) {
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

      // Collect contiguous compensated chain
      const chainStartIdx = i;
      while (
        i < segs.length &&
        (segs[i]!.comp === 'left' || segs[i]!.comp === 'right')
      ) {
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
        const entry = buildOffsetEntry(cSeg, cComp, r, lastOffXY, warnings);
        entries.push(entry);
        lastOffXY = { x: entry.offset.end.x, y: entry.offset.end.y };
      }

      if (entries.length === 0) continue;
      anyCompensated = true;

      // Lead-in: connect uncompensated start of chain to first offset segment's start
      const firstEntry = entries[0]!;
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

      // Stitch consecutive entries with inside-corner intersection or outside-corner arc
      for (let eIdx = 0; eIdx < entries.length; eIdx++) {
        const curr = entries[eIdx]!;
        const next = eIdx + 1 < entries.length ? entries[eIdx + 1]! : null;

        if (!next) {
          outSegments.push(curr.offset);
          continue;
        }

        // Pure vertical move: connect directly to next start
        if (curr.isVerticalOnly || next.isVerticalOnly) {
          outSegments.push(curr.offset);
          const gap = Math.hypot(
            next.offset.start.x - curr.offset.end.x,
            next.offset.start.y - curr.offset.end.y,
          );
          if (gap > EPS) {
            outSegments.push(makeConnectorLine(curr.offset.end, next.offset.start, next.original));
          }
          continue;
        }

        const gap = Math.hypot(
          next.offset.start.x - curr.offset.end.x,
          next.offset.start.y - curr.offset.end.y,
        );

        if (gap < 1e-4) {
          outSegments.push(curr.offset);
          continue;
        }

        const side = curr.comp === 'left' ? 1 : -1;
        const cross = curr.tEnd.x * next.tStart.y - curr.tEnd.y * next.tStart.x;

        if (side * cross < -1e-4) {
          // Outside corner: roll smoothly around programmed corner with a G17 arc of radius r
          outSegments.push(curr.offset);
          outSegments.push(
            makeCornerArc(
              curr.offset.end,
              next.offset.start,
              curr.original.end,
              side > 0, // Left comp turning right rolls CW; right comp turning left rolls CCW
              next.original,
            ),
          );
        } else if (
          side * cross > 1e-4 &&
          curr.offset.type === 'line' &&
          next.offset.type === 'line'
        ) {
          // Inside line-line corner: trim both offset lines to their exact intersection
          const ix = intersectLines2D(
            curr.offset.start,
            curr.offset.end,
            next.offset.start,
            next.offset.end,
          );
          const corner = curr.original.end;
          const miterLimit = Math.max(curr.radius, next.radius) * 4;
          if (ix && Math.hypot(ix.x - corner.x, ix.y - corner.y) <= miterLimit) {
            curr.offset.end = { ...curr.offset.end, x: ix.x, y: ix.y };
            next.offset.start = { ...next.offset.start, x: ix.x, y: ix.y };
            outSegments.push(curr.offset);
          } else {
            outSegments.push(curr.offset);
            outSegments.push(makeConnectorLine(curr.offset.end, next.offset.start, next.original));
          }
        } else {
          // Tangent / inside arc-line / radius change: connect cleanly
          outSegments.push(curr.offset);
          outSegments.push(makeConnectorLine(curr.offset.end, next.offset.start, next.original));
        }
      }

      // Lead-out: if next segment is uncompensated, update its start to the last offset end
      // (or emit a smooth ramp line if the chain ends the program)
      const lastEntry = entries[entries.length - 1]!;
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

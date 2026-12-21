import {
  PlineVertex,
  Polyline,
  segArcRadiusAndCenter,
} from 'cavalier-contours-js';
import {
  computeBounds,
  createSegmentId,
  getArcGeometry,
  sampleBezier,
  sampleSpline,
  type ArcSegment,
  type IgmDocument,
  type IgmSegment,
  type LineSegment,
} from '@kmxcnc/igm';

export interface OffsetSegmentsOptions {
  /**
   * Parallel offset distance in mm:
   * - Positive (`+d`): Outward on closed loops, Left of travel on open chains.
   * - Negative (`-d`): Inward on closed loops, Right of travel on open chains.
   */
  distanceMm: number;
  /** Keep original selected segments (default `true`). */
  keepOriginal?: boolean;
  /** Endpoint chaining tolerance in mm (default `0.05`). */
  closeToleranceMm?: number;
}

export interface OffsetSegmentsResult {
  doc: IgmDocument;
  createdIds: string[];
  error?: string;
}

function reverseSeg2D(seg: IgmSegment): IgmSegment {
  if (seg.type === 'line') {
    return { ...seg, start: { ...seg.end }, end: { ...seg.start } };
  }
  if (seg.type === 'arc') {
    return {
      ...seg,
      start: { ...seg.end },
      end: { ...seg.start },
      clockwise: !seg.clockwise,
    };
  }
  if (seg.type === 'bezier') {
    return {
      ...seg,
      start: { ...seg.end },
      end: { ...seg.start },
      cp1: { ...seg.cp2 },
      cp2: { ...seg.cp1 },
    };
  }
  if (seg.type === 'spline') {
    return {
      ...seg,
      start: { ...seg.end },
      end: { ...seg.start },
      controlPoints: [...seg.controlPoints].reverse(),
      ...(seg.weights ? { weights: [...seg.weights].reverse() } : {}),
    };
  }
  return seg;
}

function isFullCircle(seg: IgmSegment): seg is ArcSegment {
  return (
    seg.type === 'arc' &&
    (!seg.plane || seg.plane === 'XY') &&
    Math.hypot(seg.start.x - seg.end.x, seg.start.y - seg.end.y) <= 1e-3
  );
}

function chainSelectedSegments(
  segments: readonly IgmSegment[],
  tol = 0.05,
): Array<{ segments: IgmSegment[]; closed: boolean }> {
  const chains: Array<{ segments: IgmSegment[]; closed: boolean }> = [];
  const used = new Array<boolean>(segments.length).fill(false);
  const dist = (a: { x: number; y: number }, b: { x: number; y: number }) =>
    Math.hypot(a.x - b.x, a.y - b.y);

  for (let i = 0; i < segments.length; i++) {
    if (used[i]) continue;
    const first = segments[i]!;
    if (first.type === 'point') continue;
    used[i] = true;

    if (isFullCircle(first)) {
      chains.push({ segments: [first], closed: true });
      continue;
    }

    const chain: IgmSegment[] = [first];
    let grew = true;
    while (grew) {
      grew = false;
      const head = chain[0]!.start;
      const tail = chain[chain.length - 1]!.end;
      if (chain.length >= 2 && dist(head, tail) <= tol) break;

      for (let j = 0; j < segments.length; j++) {
        if (used[j]) continue;
        const cand = segments[j]!;
        if (cand.type === 'point' || isFullCircle(cand)) continue;
        if (dist(tail, cand.start) <= tol) {
          used[j] = true;
          chain.push(cand);
          grew = true;
          break;
        }
        if (dist(tail, cand.end) <= tol) {
          used[j] = true;
          chain.push(reverseSeg2D(cand));
          grew = true;
          break;
        }
        if (dist(head, cand.end) <= tol) {
          used[j] = true;
          chain.unshift(cand);
          grew = true;
          break;
        }
        if (dist(head, cand.start) <= tol) {
          used[j] = true;
          chain.unshift(reverseSeg2D(cand));
          grew = true;
          break;
        }
      }
    }

    const closed =
      chain.length >= 2 &&
      dist(chain[0]!.start, chain[chain.length - 1]!.end) <= tol;
    chains.push({ segments: chain, closed });
  }

  return chains;
}

function buildCavalierPolyline(segments: readonly IgmSegment[], isClosed: boolean): Polyline {
  const pl = new Polyline({ isClosed });
  const push = (x: number, y: number, bulge: number) => {
    if (pl.vertexCount > 0) {
      const prev = pl.at(pl.vertexCount - 1);
      if (Math.hypot(x - prev.x, y - prev.y) < 1e-6) {
        pl.setVertex(pl.vertexCount - 1, new PlineVertex(prev.x, prev.y, bulge));
        return;
      }
    }
    pl.add(x, y, bulge);
  };

  for (const seg of segments) {
    if (seg.type === 'line') {
      if (Math.hypot(seg.end.x - seg.start.x, seg.end.y - seg.start.y) < 1e-6) continue;
      push(seg.start.x, seg.start.y, 0);
    } else if (seg.type === 'arc') {
      const g = getArcGeometry(seg);
      if (g.radius < 1e-5) continue;
      if (Math.abs(g.sweep) > Math.PI * 1.5) {
        const midA = g.startAngle + g.sweep * 0.5;
        const halfB = Math.tan(g.sweep / 8);
        push(seg.start.x, seg.start.y, halfB);
        push(g.cu + Math.cos(midA) * g.radius, g.cv + Math.sin(midA) * g.radius, halfB);
      } else {
        push(seg.start.x, seg.start.y, Math.tan(g.sweep / 4));
      }
    } else if (seg.type === 'bezier') {
      const pts = sampleBezier(seg, 0.05);
      for (let i = 0; i < pts.length - 1; i++) push(pts[i]!.x, pts[i]!.y, 0);
    } else if (seg.type === 'spline') {
      const pts = sampleSpline(seg, 0.05);
      for (let i = 0; i < pts.length - 1; i++) push(pts[i]!.x, pts[i]!.y, 0);
    }
  }

  if (!isClosed && segments.length > 0) {
    const end = segments[segments.length - 1]!.end;
    push(end.x, end.y, 0);
  } else if (isClosed && pl.vertexCount > 1) {
    const first = pl.at(0);
    const last = pl.at(pl.vertexCount - 1);
    if (Math.hypot(first.x - last.x, first.y - last.y) < 1e-6) {
      pl.removeLast();
    }
  }
  return pl;
}

function polylineToCadSegments(
  pl: Polyline,
  layerId: string,
  z: number,
  shapeId?: string,
): IgmSegment[] {
  const n = pl.vertexCount;
  if (n < 2) return [];
  const segCount = pl.isClosed ? n : n - 1;
  const out: IgmSegment[] = [];

  for (let i = 0; i < segCount; i++) {
    const v1 = pl.at(i);
    const v2 = pl.at((i + 1) % n);
    if (Math.hypot(v2.x - v1.x, v2.y - v1.y) < 1e-5) continue;

    if (Math.abs(v1.bulge) > 1e-6) {
      const [radius, center] = segArcRadiusAndCenter(v1, v2);
      if (Number.isFinite(radius) && radius > 1e-4 && radius < 1e6) {
        const arc: ArcSegment = {
          id: createSegmentId(),
          type: 'arc',
          kind: 'geometry',
          layer: layerId,
          plane: 'XY',
          start: { x: v1.x, y: v1.y, z },
          end: { x: v2.x, y: v2.y, z },
          center: { x: center.x, y: center.y, z },
          clockwise: v1.bulge < 0,
          ...(shapeId ? { shapeId } : {}),
        };
        out.push(arc);
        continue;
      }
    }

    const line: LineSegment = {
      id: createSegmentId(),
      type: 'line',
      kind: 'geometry',
      layer: layerId,
      start: { x: v1.x, y: v1.y, z },
      end: { x: v2.x, y: v2.y, z },
      ...(shapeId ? { shapeId } : {}),
    };
    out.push(line);
  }
  return out;
}

/**
 * Parallel-offsets the selected 2D CAD segments (lines, arcs, closed loops, or open chains)
 * using exact arc-preserving Cavalier Contours offsetting.
 */
export function offsetSegments(
  doc: IgmDocument,
  selectedIds: ReadonlySet<string>,
  options: OffsetSegmentsOptions,
): OffsetSegmentsResult {
  const dist = options.distanceMm;
  if (!Number.isFinite(dist) || Math.abs(dist) < 1e-5) {
    return { doc, createdIds: [], error: 'Offset distance must be non-zero.' };
  }
  if (selectedIds.size === 0) {
    return { doc, createdIds: [], error: 'Select one or more segments to offset.' };
  }

  const keepOriginal = options.keepOriginal ?? true;
  const closeTol = options.closeToleranceMm ?? 0.05;
  const createdIds: string[] = [];

  const nextLayers = doc.layers.map((layer) => {
    const selectedInLayer = layer.segments.filter((s) => s.id && selectedIds.has(s.id));
    if (selectedInLayer.length === 0) return layer;

    const chains = chainSelectedSegments(selectedInLayer, closeTol);
    const addedSegments: IgmSegment[] = [];
    const baseZ = selectedInLayer[0]?.start.z ?? 0;

    for (const ch of chains) {
      if (ch.closed && ch.segments.length === 1 && isFullCircle(ch.segments[0]!)) {
        const cSeg = ch.segments[0]!;
        const r0 = Math.hypot(cSeg.start.x - cSeg.center.x, cSeg.start.y - cSeg.center.y);
        const r1 = r0 + dist;
        if (r1 <= 1e-3) continue;
        const id = createSegmentId();
        addedSegments.push({
          ...cSeg,
          id,
          start: { x: cSeg.center.x + r1, y: cSeg.center.y, z: baseZ },
          end: { x: cSeg.center.x + r1, y: cSeg.center.y, z: baseZ },
          shapeId: undefined,
        });
        createdIds.push(id);
        continue;
      }

      const pl = buildCavalierPolyline(ch.segments, ch.closed);
      if (pl.vertexCount < 2) continue;

      let cavDist: number;
      if (ch.closed) {
        // Normalize closed loop to CCW so +dist = outward (-dist in Cavalier) and -dist = inward (+dist in Cavalier)
        if (pl.area() < 0) pl.invertDirectionMut();
        cavDist = -dist;
      } else {
        // Open chain: +dist = left of travel (+dist in Cavalier), -dist = right (-dist in Cavalier)
        cavDist = dist;
      }

      const results = pl.parallelOffset(cavDist);
      for (const resPl of results) {
        const groupId = resPl.vertexCount >= 2 && resPl.isClosed ? `offset_${createSegmentId()}` : undefined;
        const segs = polylineToCadSegments(resPl, layer.id, baseZ, groupId);
        for (const s of segs) {
          addedSegments.push(s);
          if (s.id) createdIds.push(s.id);
        }
      }
    }

    if (addedSegments.length === 0) return layer;

    const keptSegments = keepOriginal
      ? layer.segments
      : layer.segments.filter((s) => !(s.id && selectedIds.has(s.id)));

    const affectedShapeIds = new Set<string>();
    if (!keepOriginal) {
      for (const s of selectedInLayer) {
        if (s.shapeId) affectedShapeIds.add(s.shapeId);
      }
    }

    return {
      ...layer,
      segments: [...keptSegments, ...addedSegments],
      ...(layer.shapes && affectedShapeIds.size > 0
        ? { shapes: layer.shapes.filter((sh) => !affectedShapeIds.has(sh.id)) }
        : {}),
    };
  });

  if (createdIds.length === 0) {
    return {
      doc,
      createdIds: [],
      error: 'Offset distance is too large for the selected contour.',
    };
  }

  return {
    doc: {
      ...doc,
      layers: nextLayers,
      bounds: computeBounds(nextLayers),
    },
    createdIds,
  };
}

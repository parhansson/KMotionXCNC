import {
  computeBounds,
  createSegmentId,
  ensureSegmentIds,
  type ArcSegment,
  type Bounds8,
  type IgmDocument,
  type IgmLayer,
  type IgmParametricShape,
  type IgmSegment,
  type IgmShapeObject,
  type LineSegment,
} from '@kmxcnc/igm';
import type { LineLengthAnchor, Point2D } from './types';

const DEG_TO_RAD = Math.PI / 180;
const EPS = 1e-9;

function rebuildDoc(doc: IgmDocument, layers: IgmLayer[]): IgmDocument {
  return {
    ...doc,
    layers,
    bounds: computeBounds(layers),
  };
}

function mapSegments(
  doc: IgmDocument,
  fn: (seg: IgmSegment, layer: IgmLayer) => IgmSegment | null,
): IgmDocument {
  const layers = doc.layers.map((layer) => {
    const nextSegs: IgmSegment[] = [];
    for (const seg of layer.segments) {
      const res = fn(seg, layer);
      if (res) nextSegs.push(res);
    }
    return { ...layer, segments: nextSegs };
  });
  return rebuildDoc(doc, layers);
}

export function findSegmentById(
  doc: IgmDocument,
  segmentId: string,
): { layer: IgmLayer; segment: IgmSegment } | null {
  for (const layer of doc.layers) {
    for (const seg of layer.segments) {
      if (seg.id === segmentId) {
        return { layer, segment: seg };
      }
    }
  }
  return null;
}

export function getSelectedSegments(
  doc: IgmDocument,
  selectedIds: ReadonlySet<string>,
): IgmSegment[] {
  const out: IgmSegment[] = [];
  for (const layer of doc.layers) {
    for (const seg of layer.segments) {
      if (seg.id && selectedIds.has(seg.id)) {
        out.push(seg);
      }
    }
  }
  return out;
}

export function getSelectionBounds(
  doc: IgmDocument,
  selectedIds: ReadonlySet<string>,
): Bounds8 {
  return computeBounds(getSelectedSegments(doc, selectedIds));
}

// --- Layer operations ---

export function ensureLayer(
  doc: IgmDocument,
  layerId: string,
  layerName?: string,
): IgmDocument {
  if (doc.layers.some((l) => l.id === layerId)) return doc;
  const newLayer: IgmLayer = {
    id: layerId,
    name: layerName ?? layerId,
    visible: true,
    segments: [],
  };
  return rebuildDoc(doc, [...doc.layers, newLayer]);
}

export function createLayer(
  doc: IgmDocument,
  name: string,
  color?: string,
): { doc: IgmDocument; layerId: string } {
  const baseId =
    name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'layer';
  let id = baseId;
  let suffix = 2;
  while (doc.layers.some((l) => l.id === id)) {
    id = `${baseId}-${suffix++}`;
  }
  const newLayer: IgmLayer = {
    id,
    name: name.trim() || id,
    visible: true,
    ...(color ? { color } : {}),
    segments: [],
  };
  return {
    doc: rebuildDoc(doc, [...doc.layers, newLayer]),
    layerId: id,
  };
}

export function renameLayer(doc: IgmDocument, layerId: string, newName: string): IgmDocument {
  const trimmed = newName.trim();
  if (!trimmed) return doc;
  const layers = doc.layers.map((l) => (l.id === layerId ? { ...l, name: trimmed } : l));
  return rebuildDoc(doc, layers);
}

export function deleteLayer(doc: IgmDocument, layerId: string): IgmDocument {
  const layers = doc.layers.filter((l) => l.id !== layerId);
  return rebuildDoc(doc, layers);
}

export function toggleLayerVisibility(doc: IgmDocument, layerId: string): IgmDocument {
  const layers = doc.layers.map((l) => (l.id === layerId ? { ...l, visible: !l.visible } : l));
  return { ...doc, layers };
}

// --- Segment add / delete / layer move ---

export function addSegmentsToLayer(
  doc: IgmDocument,
  layerId: string,
  segments: readonly IgmSegment[],
  layerName?: string,
): IgmDocument {
  if (segments.length === 0) return doc;
  const withLayer = ensureLayer(doc, layerId, layerName);
  const normalized = segments.map((s) => {
    const id = s.id && s.id.trim().length > 0 ? s.id : createSegmentId();
    return { ...s, id, layer: layerId };
  });
  const layers = withLayer.layers.map((l) =>
    l.id === layerId ? { ...l, segments: [...l.segments, ...normalized] } : l,
  );
  return rebuildDoc(withLayer, layers);
}

export function deleteSegments(
  doc: IgmDocument,
  segmentIds: ReadonlySet<string>,
): IgmDocument {
  if (segmentIds.size === 0) return doc;
  const layers = doc.layers.map((layer) => {
    const remaining = layer.segments.filter((seg) => !(seg.id && segmentIds.has(seg.id)));
    if (remaining.length === layer.segments.length) return layer;
    if (!layer.shapes || layer.shapes.length === 0) {
      return { ...layer, segments: remaining };
    }
    const remainingShapeIds = new Set(remaining.map((s) => s.shapeId).filter(Boolean));
    const nextShapes = layer.shapes.filter((sh) => remainingShapeIds.has(sh.id));
    const { shapes: _old, ...rest } = layer;
    return {
      ...rest,
      ...(nextShapes.length > 0 ? { shapes: nextShapes } : {}),
      segments: remaining,
    };
  });
  return rebuildDoc(doc, layers);
}

export function moveSegmentsToLayer(
  doc: IgmDocument,
  segmentIds: ReadonlySet<string>,
  targetLayerId: string,
): IgmDocument {
  if (segmentIds.size === 0) return doc;
  const moved: IgmSegment[] = [];
  const stripped = doc.layers.map((l) => {
    const kept: IgmSegment[] = [];
    for (const seg of l.segments) {
      if (seg.id && segmentIds.has(seg.id)) {
        moved.push({ ...seg, layer: targetLayerId });
      } else {
        kept.push(seg);
      }
    }
    return { ...l, segments: kept };
  });
  const ensured = ensureLayer(rebuildDoc(doc, stripped), targetLayerId);
  const layers = ensured.layers.map((l) =>
    l.id === targetLayerId ? { ...l, segments: [...l.segments, ...moved] } : l,
  );
  return rebuildDoc(ensured, layers);
}

// --- Parametric Line & Arc editing (set length, angle, radius, endpoints) ---

export function setLineLength(
  doc: IgmDocument,
  segmentId: string,
  newLengthMm: number,
  anchor: LineLengthAnchor = 'start',
): IgmDocument {
  if (!Number.isFinite(newLengthMm) || newLengthMm <= 0) return doc;

  return mapSegments(doc, (seg) => {
    if (seg.id !== segmentId || seg.type !== 'line') return seg;
    const dx = seg.end.x - seg.start.x;
    const dy = seg.end.y - seg.start.y;
    const curLen = Math.hypot(dx, dy);
    const ux = curLen > EPS ? dx / curLen : 1;
    const uy = curLen > EPS ? dy / curLen : 0;

    let nextStart = { ...seg.start };
    let nextEnd = { ...seg.end };

    if (anchor === 'start') {
      nextEnd = {
        ...seg.end,
        x: seg.start.x + ux * newLengthMm,
        y: seg.start.y + uy * newLengthMm,
      };
    } else if (anchor === 'end') {
      nextStart = {
        ...seg.start,
        x: seg.end.x - ux * newLengthMm,
        y: seg.end.y - uy * newLengthMm,
      };
    } else {
      const mx = (seg.start.x + seg.end.x) / 2;
      const my = (seg.start.y + seg.end.y) / 2;
      const half = newLengthMm / 2;
      nextStart = { ...seg.start, x: mx - ux * half, y: my - uy * half };
      nextEnd = { ...seg.end, x: mx + ux * half, y: my + uy * half };
    }

    const updated: LineSegment = { ...seg, start: nextStart, end: nextEnd };
    return updated;
  });
}

export function setLineAngle(
  doc: IgmDocument,
  segmentId: string,
  newAngleDeg: number,
  anchor: LineLengthAnchor = 'start',
): IgmDocument {
  if (!Number.isFinite(newAngleDeg)) return doc;
  const rad = newAngleDeg * DEG_TO_RAD;
  const ux = Math.cos(rad);
  const uy = Math.sin(rad);

  return mapSegments(doc, (seg) => {
    if (seg.id !== segmentId || seg.type !== 'line') return seg;
    const len = Math.hypot(seg.end.x - seg.start.x, seg.end.y - seg.start.y);
    if (len <= EPS) return seg;

    if (anchor === 'start') {
      return {
        ...seg,
        end: { ...seg.end, x: seg.start.x + ux * len, y: seg.start.y + uy * len },
      };
    }
    if (anchor === 'end') {
      return {
        ...seg,
        start: { ...seg.start, x: seg.end.x - ux * len, y: seg.end.y - uy * len },
      };
    }
    const mx = (seg.start.x + seg.end.x) / 2;
    const my = (seg.start.y + seg.end.y) / 2;
    const half = len / 2;
    return {
      ...seg,
      start: { ...seg.start, x: mx - ux * half, y: my - uy * half },
      end: { ...seg.end, x: mx + ux * half, y: my + uy * half },
    };
  });
}

export function setLineEndpoints(
  doc: IgmDocument,
  segmentId: string,
  start: Partial<Point2D>,
  end: Partial<Point2D>,
): IgmDocument {
  return mapSegments(doc, (seg) => {
    if (seg.id !== segmentId || seg.type !== 'line') return seg;
    return {
      ...seg,
      start: {
        ...seg.start,
        x: start.x !== undefined && Number.isFinite(start.x) ? start.x : seg.start.x,
        y: start.y !== undefined && Number.isFinite(start.y) ? start.y : seg.start.y,
      },
      end: {
        ...seg.end,
        x: end.x !== undefined && Number.isFinite(end.x) ? end.x : seg.end.x,
        y: end.y !== undefined && Number.isFinite(end.y) ? end.y : seg.end.y,
      },
    };
  });
}

export function setArcRadius(
  doc: IgmDocument,
  segmentId: string,
  newRadiusMm: number,
): IgmDocument {
  if (!Number.isFinite(newRadiusMm) || newRadiusMm <= 0) return doc;

  return mapSegments(doc, (seg) => {
    if (seg.id !== segmentId || seg.type !== 'arc') return seg;
    const cx = seg.center.x;
    const cy = seg.center.y;
    const startAngle = Math.atan2(seg.start.y - cy, seg.start.x - cx);
    const endAngle = Math.atan2(seg.end.y - cy, seg.end.x - cx);
    const isFull =
      Math.hypot(seg.end.x - seg.start.x, seg.end.y - seg.start.y) <= 1e-6;

    const nextStart = {
      ...seg.start,
      x: cx + newRadiusMm * Math.cos(startAngle),
      y: cy + newRadiusMm * Math.sin(startAngle),
    };
    const nextEnd = isFull
      ? { ...seg.end, x: nextStart.x, y: nextStart.y }
      : {
          ...seg.end,
          x: cx + newRadiusMm * Math.cos(endAngle),
          y: cy + newRadiusMm * Math.sin(endAngle),
        };

    const updated: ArcSegment = { ...seg, start: nextStart, end: nextEnd };
    return updated;
  });
}

export function setArcCenter(
  doc: IgmDocument,
  segmentId: string,
  cx: number,
  cy: number,
): IgmDocument {
  if (!Number.isFinite(cx) || !Number.isFinite(cy)) return doc;
  return mapSegments(doc, (seg) => {
    if (seg.id !== segmentId || seg.type !== 'arc') return seg;
    const dx = cx - seg.center.x;
    const dy = cy - seg.center.y;
    return {
      ...seg,
      center: { ...seg.center, x: cx, y: cy },
      start: { ...seg.start, x: seg.start.x + dx, y: seg.start.y + dy },
      end: { ...seg.end, x: seg.end.x + dx, y: seg.end.y + dy },
    };
  });
}

export function toggleArcDirection(doc: IgmDocument, segmentId: string): IgmDocument {
  return mapSegments(doc, (seg) => {
    if (seg.id !== segmentId || seg.type !== 'arc') return seg;
    return { ...seg, clockwise: !seg.clockwise };
  });
}

export type BezierHandleKey = 'start' | 'cp1' | 'cp2' | 'end';

export function setBezierPoint(
  doc: IgmDocument,
  segmentId: string,
  handle: BezierHandleKey,
  point: Point2D,
): IgmDocument {
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return doc;
  return mapSegments(doc, (seg) => {
    if (seg.id !== segmentId || seg.type !== 'bezier') return seg;
    if (handle === 'start') {
      return { ...seg, start: { ...seg.start, x: point.x, y: point.y } };
    }
    if (handle === 'cp1') {
      return { ...seg, cp1: { ...seg.cp1, x: point.x, y: point.y } };
    }
    if (handle === 'cp2') {
      return { ...seg, cp2: { ...seg.cp2, x: point.x, y: point.y } };
    }
    return { ...seg, end: { ...seg.end, x: point.x, y: point.y } };
  });
}

export function setSplineControlPoint(
  doc: IgmDocument,
  segmentId: string,
  index: number,
  point: Point2D,
): IgmDocument {
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return doc;
  return mapSegments(doc, (seg) => {
    if (seg.id !== segmentId || seg.type !== 'spline') return seg;
    if (index < 0 || index >= seg.controlPoints.length) return seg;
    const nextCtrl = seg.controlPoints.map((cp, i) =>
      i === index ? { ...cp, x: point.x, y: point.y } : cp,
    );
    const first = nextCtrl[0]!;
    const last = nextCtrl[nextCtrl.length - 1]!;
    return {
      ...seg,
      controlPoints: nextCtrl,
      start: { ...seg.start, x: first.x, y: first.y },
      end: seg.closed
        ? { ...seg.end, x: first.x, y: first.y }
        : { ...seg.end, x: last.x, y: last.y },
    };
  });
}

export function toggleSplineClosed(doc: IgmDocument, segmentId: string): IgmDocument {
  return mapSegments(doc, (seg) => {
    if (seg.id !== segmentId || seg.type !== 'spline') return seg;
    const nextClosed = !seg.closed;
    const first = seg.controlPoints[0] ?? seg.start;
    const last = seg.controlPoints[seg.controlPoints.length - 1] ?? seg.end;
    return {
      ...seg,
      closed: nextClosed,
      end: nextClosed
        ? { ...seg.end, x: first.x, y: first.y }
        : { ...seg.end, x: last.x, y: last.y },
    };
  });
}

// --- Selection Transforms (Move, Rotate, Scale, Duplicate) ---

export function moveSegments(
  doc: IgmDocument,
  segmentIds: ReadonlySet<string>,
  dx: number,
  dy: number,
  dz = 0,
): IgmDocument {
  if (segmentIds.size === 0 || (dx === 0 && dy === 0 && dz === 0)) return doc;
  const layers = doc.layers.map((layer) => {
    let movedCount = 0;
    const segments = layer.segments.map((seg) => {
      if (!seg.id || !segmentIds.has(seg.id)) return seg;
      movedCount++;
      if (seg.type === 'line') {
        return {
          ...seg,
          start: { ...seg.start, x: seg.start.x + dx, y: seg.start.y + dy, z: seg.start.z + dz },
          end: { ...seg.end, x: seg.end.x + dx, y: seg.end.y + dy, z: seg.end.z + dz },
        };
      }
      if (seg.type === 'bezier') {
        return {
          ...seg,
          start: { ...seg.start, x: seg.start.x + dx, y: seg.start.y + dy, z: seg.start.z + dz },
          cp1: { x: seg.cp1.x + dx, y: seg.cp1.y + dy, z: seg.cp1.z + dz },
          cp2: { x: seg.cp2.x + dx, y: seg.cp2.y + dy, z: seg.cp2.z + dz },
          end: { ...seg.end, x: seg.end.x + dx, y: seg.end.y + dy, z: seg.end.z + dz },
        };
      }
      if (seg.type === 'spline') {
        return {
          ...seg,
          start: { ...seg.start, x: seg.start.x + dx, y: seg.start.y + dy, z: seg.start.z + dz },
          end: { ...seg.end, x: seg.end.x + dx, y: seg.end.y + dy, z: seg.end.z + dz },
          controlPoints: seg.controlPoints.map((cp) => ({
            x: cp.x + dx,
            y: cp.y + dy,
            z: cp.z + dz,
          })),
        };
      }
      return {
        ...seg,
        start: { ...seg.start, x: seg.start.x + dx, y: seg.start.y + dy, z: seg.start.z + dz },
        end: { ...seg.end, x: seg.end.x + dx, y: seg.end.y + dy, z: seg.end.z + dz },
        center: {
          ...seg.center,
          x: seg.center.x + dx,
          y: seg.center.y + dy,
          ...(seg.center.z !== undefined ? { z: seg.center.z + dz } : {}),
        },
      };
    });

    if (movedCount === 0) return layer;
    let nextCycle = layer.semanticCycle;
    if (nextCycle) {
      if (
        movedCount === layer.segments.length &&
        (nextCycle.kind === 'rect_pocket' ||
          nextCycle.kind === 'circ_pocket' ||
          nextCycle.kind === 'slot')
      ) {
        nextCycle = {
          ...nextCycle,
          centerX:
            nextCycle.centerX.type === 'number'
              ? { type: 'number', value: nextCycle.centerX.value + dx }
              : nextCycle.centerX,
          centerY:
            nextCycle.centerY.type === 'number'
              ? { type: 'number', value: nextCycle.centerY.value + dy }
              : nextCycle.centerY,
        };
      } else {
        // Partial move breaks semantic cycle correspondence
        nextCycle = undefined;
      }
    }
    let nextShapes = layer.shapes;
    let finalSegments = segments;
    if (nextShapes && nextShapes.length > 0) {
      const detachedIds = new Set<string>();
      const updatedShapes: IgmShapeObject[] = [];
      for (const sh of nextShapes) {
        let total = 0;
        let moved = 0;
        for (const seg of layer.segments) {
          if (seg.shapeId !== sh.id) continue;
          total++;
          if (seg.id && segmentIds.has(seg.id)) moved++;
        }
        if (moved === 0) {
          updatedShapes.push(sh);
        } else if (moved === total) {
          updatedShapes.push({
            ...sh,
            shape: {
              ...sh.shape,
              centerX: sh.shape.centerX + dx,
              centerY: sh.shape.centerY + dy,
            },
          });
        } else {
          // Partial move breaks parametric shape correspondence; detach shape
          detachedIds.add(sh.id);
        }
      }
      nextShapes = updatedShapes.length > 0 ? updatedShapes : undefined;
      if (detachedIds.size > 0) {
        finalSegments = segments.map((s) => {
          if (!s.shapeId || !detachedIds.has(s.shapeId)) return s;
          const { shapeId: _drop, ...segRest } = s;
          return segRest;
        });
      }
    }
    const { semanticCycle: _old, shapes: _oldShapes, ...rest } = layer;
    return {
      ...rest,
      ...(nextCycle ? { semanticCycle: nextCycle } : {}),
      ...(nextShapes ? { shapes: nextShapes } : {}),
      segments: finalSegments,
    };
  });
  return rebuildDoc(doc, layers);
}

function rotatePoint(p: Point2D, pivot: Point2D, cos: number, sin: number): Point2D {
  const rx = p.x - pivot.x;
  const ry = p.y - pivot.y;
  return {
    x: pivot.x + rx * cos - ry * sin,
    y: pivot.y + rx * sin + ry * cos,
  };
}

export function rotateSegments(
  doc: IgmDocument,
  segmentIds: ReadonlySet<string>,
  angleDeg: number,
  pivot?: Point2D,
): IgmDocument {
  if (segmentIds.size === 0 || !Number.isFinite(angleDeg) || angleDeg === 0) return doc;
  const bounds = getSelectionBounds(doc, segmentIds);
  if (bounds.empty) return doc;

  const p = pivot ?? {
    x: (bounds.min.x + bounds.max.x) / 2,
    y: (bounds.min.y + bounds.max.y) / 2,
  };
  const rad = angleDeg * DEG_TO_RAD;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  return mapSegments(doc, (seg) => {
    if (!seg.id || !segmentIds.has(seg.id)) return seg;
    const s = rotatePoint(seg.start, p, cos, sin);
    const e = rotatePoint(seg.end, p, cos, sin);
    if (seg.type === 'line') {
      return {
        ...seg,
        start: { ...seg.start, x: s.x, y: s.y },
        end: { ...seg.end, x: e.x, y: e.y },
      };
    }
    if (seg.type === 'bezier') {
      const c1 = rotatePoint(seg.cp1, p, cos, sin);
      const c2 = rotatePoint(seg.cp2, p, cos, sin);
      return {
        ...seg,
        start: { ...seg.start, x: s.x, y: s.y },
        cp1: { ...seg.cp1, x: c1.x, y: c1.y },
        cp2: { ...seg.cp2, x: c2.x, y: c2.y },
        end: { ...seg.end, x: e.x, y: e.y },
      };
    }
    if (seg.type === 'spline') {
      return {
        ...seg,
        start: { ...seg.start, x: s.x, y: s.y },
        end: { ...seg.end, x: e.x, y: e.y },
        controlPoints: seg.controlPoints.map((cp) => {
          const r = rotatePoint(cp, p, cos, sin);
          return { ...cp, x: r.x, y: r.y };
        }),
      };
    }
    const c = rotatePoint(seg.center, p, cos, sin);
    return {
      ...seg,
      start: { ...seg.start, x: s.x, y: s.y },
      end: { ...seg.end, x: e.x, y: e.y },
      center: { ...seg.center, x: c.x, y: c.y },
    };
  });
}

export function scaleSegments(
  doc: IgmDocument,
  segmentIds: ReadonlySet<string>,
  sx: number,
  sy: number,
  pivot?: Point2D,
): IgmDocument {
  if (segmentIds.size === 0 || !Number.isFinite(sx) || !Number.isFinite(sy) || sx === 0 || sy === 0) {
    return doc;
  }
  const bounds = getSelectionBounds(doc, segmentIds);
  if (bounds.empty) return doc;

  const p = pivot ?? { x: bounds.min.x, y: bounds.min.y };
  const flipHandedness = sx * sy < 0;

  return mapSegments(doc, (seg) => {
    if (!seg.id || !segmentIds.has(seg.id)) return seg;
    const sxPt = (x: number) => p.x + (x - p.x) * sx;
    const syPt = (y: number) => p.y + (y - p.y) * sy;

    if (seg.type === 'line') {
      return {
        ...seg,
        start: { ...seg.start, x: sxPt(seg.start.x), y: syPt(seg.start.y) },
        end: { ...seg.end, x: sxPt(seg.end.x), y: syPt(seg.end.y) },
      };
    }
    if (seg.type === 'bezier') {
      return {
        ...seg,
        start: { ...seg.start, x: sxPt(seg.start.x), y: syPt(seg.start.y) },
        cp1: { ...seg.cp1, x: sxPt(seg.cp1.x), y: syPt(seg.cp1.y) },
        cp2: { ...seg.cp2, x: sxPt(seg.cp2.x), y: syPt(seg.cp2.y) },
        end: { ...seg.end, x: sxPt(seg.end.x), y: syPt(seg.end.y) },
      };
    }
    if (seg.type === 'spline') {
      return {
        ...seg,
        start: { ...seg.start, x: sxPt(seg.start.x), y: syPt(seg.start.y) },
        end: { ...seg.end, x: sxPt(seg.end.x), y: syPt(seg.end.y) },
        controlPoints: seg.controlPoints.map((cp) => ({
          ...cp,
          x: sxPt(cp.x),
          y: syPt(cp.y),
        })),
      };
    }
    // For circular arcs under uniform scaling, scale center + start + end.
    return {
      ...seg,
      start: { ...seg.start, x: sxPt(seg.start.x), y: syPt(seg.start.y) },
      end: { ...seg.end, x: sxPt(seg.end.x), y: syPt(seg.end.y) },
      center: { ...seg.center, x: sxPt(seg.center.x), y: syPt(seg.center.y) },
      clockwise: flipHandedness ? !seg.clockwise : seg.clockwise,
    };
  });
}

export function scaleSelectionToSize(
  doc: IgmDocument,
  segmentIds: ReadonlySet<string>,
  targetWidthMm?: number,
  targetHeightMm?: number,
  uniform = true,
): IgmDocument {
  const bounds = getSelectionBounds(doc, segmentIds);
  if (bounds.empty) return doc;
  const curW = bounds.max.x - bounds.min.x;
  const curH = bounds.max.y - bounds.min.y;

  let sx = 1;
  let sy = 1;

  if (targetWidthMm !== undefined && targetWidthMm > 0 && curW > EPS) {
    sx = targetWidthMm / curW;
    if (uniform && targetHeightMm === undefined) sy = sx;
  }
  if (targetHeightMm !== undefined && targetHeightMm > 0 && curH > EPS) {
    sy = targetHeightMm / curH;
    if (uniform && targetWidthMm === undefined) sx = sy;
  }

  return scaleSegments(doc, segmentIds, sx, sy, { x: bounds.min.x, y: bounds.min.y });
}

export function duplicateSegments(
  doc: IgmDocument,
  segmentIds: ReadonlySet<string>,
  offsetX = 10,
  offsetY = 10,
): { doc: IgmDocument; newIds: string[] } {
  if (segmentIds.size === 0) return { doc, newIds: [] };
  const newIds: string[] = [];

  const layers = doc.layers.map((layer) => {
    const clones: IgmSegment[] = [];
    for (const seg of layer.segments) {
      if (!seg.id || !segmentIds.has(seg.id)) continue;
      const id = createSegmentId('copy');
      newIds.push(id);
      if (seg.type === 'line') {
        clones.push({
          ...seg,
          id,
          sourceRef: { kind: 'cad', id },
          start: { ...seg.start, x: seg.start.x + offsetX, y: seg.start.y + offsetY },
          end: { ...seg.end, x: seg.end.x + offsetX, y: seg.end.y + offsetY },
        });
      } else if (seg.type === 'bezier') {
        clones.push({
          ...seg,
          id,
          sourceRef: { kind: 'cad', id },
          start: { ...seg.start, x: seg.start.x + offsetX, y: seg.start.y + offsetY },
          cp1: { ...seg.cp1, x: seg.cp1.x + offsetX, y: seg.cp1.y + offsetY },
          cp2: { ...seg.cp2, x: seg.cp2.x + offsetX, y: seg.cp2.y + offsetY },
          end: { ...seg.end, x: seg.end.x + offsetX, y: seg.end.y + offsetY },
        });
      } else if (seg.type === 'spline') {
        clones.push({
          ...seg,
          id,
          sourceRef: { kind: 'cad', id },
          start: { ...seg.start, x: seg.start.x + offsetX, y: seg.start.y + offsetY },
          end: { ...seg.end, x: seg.end.x + offsetX, y: seg.end.y + offsetY },
          controlPoints: seg.controlPoints.map((cp) => ({
            ...cp,
            x: cp.x + offsetX,
            y: cp.y + offsetY,
          })),
          ...(seg.knots ? { knots: [...seg.knots] } : {}),
          ...(seg.weights ? { weights: [...seg.weights] } : {}),
        });
      } else {
        clones.push({
          ...seg,
          id,
          sourceRef: { kind: 'cad', id },
          start: { ...seg.start, x: seg.start.x + offsetX, y: seg.start.y + offsetY },
          end: { ...seg.end, x: seg.end.x + offsetX, y: seg.end.y + offsetY },
          center: { ...seg.center, x: seg.center.x + offsetX, y: seg.center.y + offsetY },
        });
      }
    }
    return clones.length > 0 ? { ...layer, segments: [...layer.segments, ...clones] } : layer;
  });

  return { doc: rebuildDoc(doc, layers), newIds };
}

export interface MergeDocumentOptions {
  /** Prefix added to imported layer names (e.g. "MitreBox" or filename). */
  layerNamePrefix?: string;
  /** Optional XY translation applied to incoming geometry. */
  offset?: Point2D;
}

/**
 * Appends all layers from `incoming` into `target` with fresh unique layer & segment IDs.
 */
export function mergeDocumentInto(
  target: IgmDocument,
  incoming: IgmDocument,
  options?: MergeDocumentOptions,
): { doc: IgmDocument; addedSegmentIds: string[]; addedLayerIds: string[] } {
  const dx = options?.offset?.x ?? 0;
  const dy = options?.offset?.y ?? 0;
  const prefix = options?.layerNamePrefix?.trim();
  const existingLayerIds = new Set(target.layers.map((l) => l.id));
  const addedSegmentIds: string[] = [];
  const addedLayerIds: string[] = [];

  const newLayers: IgmLayer[] = incoming.layers
    .filter((l) => l.segments.length > 0)
    .map((layer) => {
      let layerId = prefix ? `${prefix.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${layer.id}` : layer.id;
      let suffix = 2;
      while (existingLayerIds.has(layerId)) {
        layerId = `${layer.id}-${suffix++}`;
      }
      existingLayerIds.add(layerId);
      addedLayerIds.push(layerId);

      const segments: IgmSegment[] = layer.segments.map((seg) => {
        const id = createSegmentId('imp');
        addedSegmentIds.push(id);
        if (seg.type === 'line') {
          return {
            ...seg,
            id,
            layer: layerId,
            start: { ...seg.start, x: seg.start.x + dx, y: seg.start.y + dy },
            end: { ...seg.end, x: seg.end.x + dx, y: seg.end.y + dy },
          };
        }
        if (seg.type === 'bezier') {
          return {
            ...seg,
            id,
            layer: layerId,
            start: { ...seg.start, x: seg.start.x + dx, y: seg.start.y + dy },
            cp1: { ...seg.cp1, x: seg.cp1.x + dx, y: seg.cp1.y + dy },
            cp2: { ...seg.cp2, x: seg.cp2.x + dx, y: seg.cp2.y + dy },
            end: { ...seg.end, x: seg.end.x + dx, y: seg.end.y + dy },
          };
        }
        if (seg.type === 'spline') {
          return {
            ...seg,
            id,
            layer: layerId,
            start: { ...seg.start, x: seg.start.x + dx, y: seg.start.y + dy },
            end: { ...seg.end, x: seg.end.x + dx, y: seg.end.y + dy },
            controlPoints: seg.controlPoints.map((cp) => ({
              ...cp,
              x: cp.x + dx,
              y: cp.y + dy,
            })),
            ...(seg.knots ? { knots: [...seg.knots] } : {}),
            ...(seg.weights ? { weights: [...seg.weights] } : {}),
          };
        }
        return {
          ...seg,
          id,
          layer: layerId,
          start: { ...seg.start, x: seg.start.x + dx, y: seg.start.y + dy },
          end: { ...seg.end, x: seg.end.x + dx, y: seg.end.y + dy },
          center: { ...seg.center, x: seg.center.x + dx, y: seg.center.y + dy },
        };
      });

      const baseName = layer.name || layer.id;
      let nextCycle = layer.semanticCycle;
      if (
        nextCycle &&
        (dx !== 0 || dy !== 0) &&
        (nextCycle.kind === 'rect_pocket' ||
          nextCycle.kind === 'circ_pocket' ||
          nextCycle.kind === 'slot')
      ) {
        nextCycle = {
          ...nextCycle,
          centerX:
            nextCycle.centerX.type === 'number'
              ? { type: 'number', value: nextCycle.centerX.value + dx }
              : nextCycle.centerX,
          centerY:
            nextCycle.centerY.type === 'number'
              ? { type: 'number', value: nextCycle.centerY.value + dy }
              : nextCycle.centerY,
        };
      }
      const nextShapes = layer.shapes?.map((sh) => ({
        ...sh,
        shape:
          dx !== 0 || dy !== 0
            ? {
                ...sh.shape,
                centerX: sh.shape.centerX + dx,
                centerY: sh.shape.centerY + dy,
              }
            : { ...sh.shape },
      }));
      return {
        ...layer,
        ...(nextCycle ? { semanticCycle: nextCycle } : {}),
        ...(nextShapes && nextShapes.length > 0 ? { shapes: nextShapes } : {}),
        id: layerId,
        name: prefix ? `${prefix} · ${baseName}` : baseName,
        segments,
      };
    });

  const merged = ensureSegmentIds(rebuildDoc(target, [...target.layers, ...newLayers]));
  return { doc: merged, addedSegmentIds, addedLayerIds };
}

/**
 * Adds a named editable parametric shape object (`IgmShapeObject`) and its
 * `shapeId`-tagged contour segments to `layerId` (creating the layer if needed).
 */
export function addShapeToLayer(
  doc: IgmDocument,
  layerId: string,
  shapeObj: IgmShapeObject,
  segments: readonly IgmSegment[],
  layerName?: string,
): { doc: IgmDocument; shapeId: string; segmentIds: string[] } {
  const withLayer = ensureLayer(doc, layerId, layerName);
  const existingShapeIds = new Set(
    withLayer.layers.flatMap((l) => (l.shapes ?? []).map((s) => s.id)),
  );
  let shapeId = shapeObj.id;
  let suffix = 2;
  while (existingShapeIds.has(shapeId)) {
    shapeId = `${shapeObj.id}-${suffix++}`;
  }

  const segmentIds: string[] = [];
  const stamped = segments.map((seg) => {
    const id = createSegmentId('shp');
    segmentIds.push(id);
    return { ...seg, id, layer: layerId, shapeId };
  });

  const nextObj: IgmShapeObject = {
    id: shapeId,
    name: shapeObj.name,
    shape: { ...shapeObj.shape },
  };

  const layers = withLayer.layers.map((layer) => {
    if (layer.id !== layerId) return layer;
    return {
      ...layer,
      shapes: [...(layer.shapes ?? []), nextObj],
      segments: [...layer.segments, ...stamped],
    };
  });

  return {
    doc: ensureSegmentIds(rebuildDoc(withLayer, layers)),
    shapeId,
    segmentIds,
  };
}

/**
 * Updates an existing `IgmShapeObject` in-place by `shapeId`, regenerating only
 * the segments owned by that shape while leaving all other geometry on the layer untouched.
 */
export function updateShapeObject(
  doc: IgmDocument,
  shapeId: string,
  shape: IgmParametricShape,
  segments: readonly IgmSegment[],
  nextName?: string,
): { doc: IgmDocument; segmentIds: string[] } {
  const segmentIds: string[] = [];
  const layers = doc.layers.map((layer) => {
    if (!layer.shapes?.some((s) => s.id === shapeId)) return layer;
    const keptSegments = layer.segments.filter((seg) => seg.shapeId !== shapeId);
    const stamped = segments.map((seg) => {
      const id = createSegmentId('shp');
      segmentIds.push(id);
      return { ...seg, id, layer: layer.id, shapeId };
    });
    const nextShapes = layer.shapes.map((sh) =>
      sh.id === shapeId
        ? { ...sh, ...(nextName ? { name: nextName } : {}), shape: { ...shape } }
        : sh,
    );
    return {
      ...layer,
      shapes: nextShapes,
      segments: [...keptSegments, ...stamped],
    };
  });
  return { doc: ensureSegmentIds(rebuildDoc(doc, layers)), segmentIds };
}

/**
 * Detaches an `IgmShapeObject` so its segments remain as free 2D geometry
 * without parametric regeneration.
 */
export function detachShapeObject(doc: IgmDocument, shapeId: string): IgmDocument {
  const layers = doc.layers.map((layer) => {
    if (!layer.shapes?.some((s) => s.id === shapeId)) return layer;
    const nextShapes = layer.shapes.filter((s) => s.id !== shapeId);
    const nextSegments = layer.segments.map((seg) => {
      if (seg.shapeId !== shapeId) return seg;
      const { shapeId: _drop, ...restSeg } = seg;
      return restSeg;
    });
    const { shapes: _old, ...rest } = layer;
    return {
      ...rest,
      ...(nextShapes.length > 0 ? { shapes: nextShapes } : {}),
      segments: nextSegments,
    };
  });
  return rebuildDoc(doc, layers);
}

/**
 * Deletes an `IgmShapeObject` and all segments owned by it.
 */
export function deleteShapeObject(doc: IgmDocument, shapeId: string): IgmDocument {
  const layers = doc.layers.map((layer) => {
    if (!layer.shapes?.some((s) => s.id === shapeId)) return layer;
    const nextShapes = layer.shapes.filter((s) => s.id !== shapeId);
    const nextSegments = layer.segments.filter((seg) => seg.shapeId !== shapeId);
    const { shapes: _old, ...rest } = layer;
    return {
      ...rest,
      ...(nextShapes.length > 0 ? { shapes: nextShapes } : {}),
      segments: nextSegments,
    };
  });
  return rebuildDoc(doc, layers);
}

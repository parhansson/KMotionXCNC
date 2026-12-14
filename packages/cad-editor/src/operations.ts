import { sanitizeParametricShape } from './selection';
import {
  computeBounds,
  createSegmentId,
  ensureSegmentIds,
  solveCornerChamfer,
  solveCornerFillet,
  type ArcSegment,
  type Bounds8,
  type ContourElement2D,
  type IgmDocument,
  type IgmGroupObject,
  type IgmLayer,
  type IgmParametricShape,
  type IgmSegment,
  type IgmShapeObject,
  type LineElement2D,
  type LineSegment,
} from '@kmxcnc/igm';
import {
  arcProgressForPoint,
  intersectRaySegment2D,
  intersectSegments2D,
} from './intersections';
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

export function setLayerElevation(
  doc: IgmDocument,
  layerId: string,
  elevationZ: number | undefined,
): IgmDocument {
  const layers = doc.layers.map((l) => {
    if (l.id !== layerId) return l;
    const next = { ...l };
    if (elevationZ !== undefined && Number.isFinite(elevationZ)) {
      next.elevationZ = elevationZ;
    } else {
      delete next.elevationZ;
    }
    return next;
  });
  return { ...doc, layers };
}

export function setLayerRole(
  doc: IgmDocument,
  layerId: string,
  role: 'geometry' | 'reference',
): IgmDocument {
  const layers = doc.layers.map((l) => {
    if (l.id !== layerId) return l;
    if (role === 'geometry') {
      const next = { ...l };
      delete next.role;
      return next;
    }
    return { ...l, role };
  });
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

/**
 * Removes parametric `IgmShapeObject` recipes from a layer when any of their
 * owned segments are individually edited, while keeping `shapeId` on segments
 * so they remain a coherent CAD group.
 */
function dropParametricShapes(layer: IgmLayer, touchedShapeIds: ReadonlySet<string>): IgmLayer {
  if (touchedShapeIds.size === 0 || !layer.shapes || layer.shapes.length === 0) return layer;
  const nextShapes = layer.shapes.filter((sh) => !touchedShapeIds.has(sh.id));
  if (nextShapes.length === layer.shapes.length) return layer;
  const { shapes: _old, ...rest } = layer;
  return {
    ...rest,
    ...(nextShapes.length > 0 ? { shapes: nextShapes } : {}),
  };
}

/**
 * Walks up `parentGroupId` to find the outermost `IgmGroupObject` containing `groupId`.
 */
export function getOutermostGroupId(layer: IgmLayer, groupId: string): string {
  const byId = new Map((layer.groups ?? []).map((g) => [g.id, g]));
  let cur = groupId;
  const visited = new Set<string>([cur]);
  while (true) {
    const g = byId.get(cur);
    if (!g?.parentGroupId || visited.has(g.parentGroupId) || !byId.has(g.parentGroupId)) {
      return cur;
    }
    cur = g.parentGroupId;
    visited.add(cur);
  }
}

/**
 * Returns the direct `groupId` of a segment (either `seg.groupId` or via its owning `IgmShapeObject.groupId`).
 */
export function getSegmentDirectGroupId(layer: IgmLayer, seg: IgmSegment): string | undefined {
  if (seg.groupId) return seg.groupId;
  if (seg.shapeId) {
    const sh = layer.shapes?.find((s) => s.id === seg.shapeId);
    if (sh?.groupId) return sh.groupId;
  }
  return undefined;
}

/**
 * Collects all segment IDs belonging to `groupId` and all its nested descendant groups on `layer`.
 */
export function getGroupSegmentIds(layer: IgmLayer, groupId: string): string[] {
  const groups = layer.groups ?? [];
  const matched = new Set<string>([groupId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const g of groups) {
      if (g.parentGroupId && matched.has(g.parentGroupId) && !matched.has(g.id)) {
        matched.add(g.id);
        grew = true;
      }
    }
  }
  const matchedShapes = new Set<string>();
  for (const sh of layer.shapes ?? []) {
    if (sh.groupId && matched.has(sh.groupId)) matchedShapes.add(sh.id);
  }
  const ids: string[] = [];
  for (const seg of layer.segments) {
    if (!seg.id) continue;
    if (
      (seg.groupId && matched.has(seg.groupId)) ||
      (seg.shapeId && matchedShapes.has(seg.shapeId))
    ) {
      ids.push(seg.id);
    }
  }
  return ids;
}

function pruneEmptyGroups(layer: IgmLayer): IgmLayer {
  if (!layer.groups || layer.groups.length === 0) return layer;
  let groups = [...layer.groups];
  while (true) {
    const usedIds = new Set<string>();
    for (const seg of layer.segments) {
      if (seg.groupId) usedIds.add(seg.groupId);
    }
    for (const sh of layer.shapes ?? []) {
      if (sh.groupId) usedIds.add(sh.groupId);
    }
    for (const g of groups) {
      if (g.parentGroupId) usedIds.add(g.parentGroupId);
    }
    const next = groups.filter((g) => usedIds.has(g.id));
    if (next.length === groups.length) break;
    groups = next;
  }
  const { groups: _old, ...rest } = layer;
  return {
    ...rest,
    ...(groups.length > 0 ? { groups } : {}),
  };
}

export function deleteSegments(
  doc: IgmDocument,
  segmentIds: ReadonlySet<string>,
): IgmDocument {
  if (segmentIds.size === 0) return doc;
  const layers = doc.layers.map((layer) => {
    const deletedShapeIds = new Set<string>();
    const remaining: IgmSegment[] = [];
    for (const seg of layer.segments) {
      if (seg.id && segmentIds.has(seg.id)) {
        if (seg.shapeId) deletedShapeIds.add(seg.shapeId);
      } else {
        remaining.push(seg);
      }
    }
    if (remaining.length === layer.segments.length) return layer;
    if (!layer.shapes || layer.shapes.length === 0) {
      return pruneEmptyGroups({ ...layer, segments: remaining });
    }
    const remainingShapeIds = new Set(remaining.map((s) => s.shapeId).filter(Boolean));
    const nextShapes = layer.shapes.filter(
      (sh) => remainingShapeIds.has(sh.id) && !deletedShapeIds.has(sh.id),
    );
    const { shapes: _old, ...rest } = layer;
    return pruneEmptyGroups({
      ...rest,
      ...(nextShapes.length > 0 ? { shapes: nextShapes } : {}),
      segments: remaining,
    });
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
  const movedShapes: IgmShapeObject[] = [];
  const movedGroups: IgmGroupObject[] = [];

  const stripped = doc.layers.map((l) => {
    if (l.id === targetLayerId) {
      return l;
    }

    const kept: IgmSegment[] = [];
    const layerMoved: IgmSegment[] = [];
    const remainingShapeIds = new Set<string>();
    const movedShapeIds = new Set<string>();

    for (const seg of l.segments) {
      if (seg.id && segmentIds.has(seg.id)) {
        layerMoved.push(seg);
        if (seg.shapeId) movedShapeIds.add(seg.shapeId);
      } else {
        kept.push(seg);
        if (seg.shapeId) remainingShapeIds.add(seg.shapeId);
      }
    }

    // Shapes whose every segment was moved travel with their segments to the target layer.
    // Partially moved segments are detached (`shapeId` cleared) so they don't dangle.
    const fullyMovedShapeIds = new Set<string>();
    for (const sid of movedShapeIds) {
      if (!remainingShapeIds.has(sid)) {
        fullyMovedShapeIds.add(sid);
      }
    }

    // Groups whose every descendant segment was moved travel intact to the target layer.
    const fullyMovedGroupIds = new Set<string>();
    for (const g of l.groups ?? []) {
      const gSegIds = getGroupSegmentIds(l, g.id);
      if (gSegIds.length > 0 && gSegIds.every((id) => segmentIds.has(id))) {
        fullyMovedGroupIds.add(g.id);
      }
    }

    for (const seg of layerMoved) {
      let nextSeg: IgmSegment = { ...seg, layer: targetLayerId };
      if (nextSeg.shapeId && !fullyMovedShapeIds.has(nextSeg.shapeId)) {
        const { shapeId: _drop, ...detached } = nextSeg;
        nextSeg = detached as IgmSegment;
      }
      if (nextSeg.groupId && !fullyMovedGroupIds.has(nextSeg.groupId)) {
        const { groupId: _dropG, ...detached } = nextSeg;
        nextSeg = detached as IgmSegment;
      }
      moved.push(nextSeg);
    }

    const keptShapes: IgmShapeObject[] = [];
    for (const sh of l.shapes ?? []) {
      if (fullyMovedShapeIds.has(sh.id)) {
        if (sh.groupId && !fullyMovedGroupIds.has(sh.groupId)) {
          const { groupId: _dropG, ...detachedSh } = sh;
          movedShapes.push(detachedSh);
        } else {
          movedShapes.push(sh);
        }
      } else if (remainingShapeIds.has(sh.id) || !movedShapeIds.has(sh.id)) {
        keptShapes.push(sh);
      }
    }

    const keptGroups: IgmGroupObject[] = [];
    for (const g of l.groups ?? []) {
      if (fullyMovedGroupIds.has(g.id)) {
        if (g.parentGroupId && !fullyMovedGroupIds.has(g.parentGroupId)) {
          const { parentGroupId: _dropP, ...rootG } = g;
          movedGroups.push(rootG);
        } else {
          movedGroups.push(g);
        }
      } else {
        keptGroups.push(g);
      }
    }

    const { shapes: _prevShapes, groups: _prevGroups, ...rest } = l;
    return pruneEmptyGroups({
      ...rest,
      ...(keptShapes.length > 0 ? { shapes: keptShapes } : {}),
      ...(keptGroups.length > 0 ? { groups: keptGroups } : {}),
      segments: kept,
    });
  });

  if (moved.length === 0) return doc;

  const ensured = ensureLayer(rebuildDoc(doc, stripped), targetLayerId);
  const layers = ensured.layers.map((l) => {
    if (l.id !== targetLayerId) return l;
    const existingShapeIds = new Set((l.shapes ?? []).map((s) => s.id));
    const mergedShapes = [
      ...(l.shapes ?? []),
      ...movedShapes.filter((s) => !existingShapeIds.has(s.id)),
    ];
    const existingGroupIds = new Set((l.groups ?? []).map((g) => g.id));
    const mergedGroups = [
      ...(l.groups ?? []),
      ...movedGroups.filter((g) => !existingGroupIds.has(g.id)),
    ];
    return {
      ...l,
      ...(mergedShapes.length > 0 ? { shapes: mergedShapes } : {}),
      ...(mergedGroups.length > 0 ? { groups: mergedGroups } : {}),
      segments: [...l.segments, ...moved],
    };
  });
  return rebuildDoc(ensured, layers);
}

// --- Parametric Point, Line & Arc editing ---

export function setPointPosition(
  doc: IgmDocument,
  segmentId: string,
  x: number,
  y: number,
  z?: number,
): IgmDocument {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return doc;
  return mapSegments(doc, (seg) => {
    if (seg.id !== segmentId || seg.type !== 'point') return seg;
    const nextZ = z !== undefined && Number.isFinite(z) ? z : seg.start.z;
    return {
      ...seg,
      start: { ...seg.start, x, y, z: nextZ },
      end: { ...seg.end, x, y, z: nextZ },
    };
  });
}

export function setPointMetadata(
  doc: IgmDocument,
  segmentId: string,
  patch: { diameter?: number | null; label?: string | null },
): IgmDocument {
  return mapSegments(doc, (seg) => {
    if (seg.id !== segmentId || seg.type !== 'point') return seg;
    const next = { ...seg };
    if (patch.diameter !== undefined) {
      if (patch.diameter === null || !Number.isFinite(patch.diameter) || patch.diameter <= 0) {
        delete next.diameter;
      } else {
        next.diameter = patch.diameter;
      }
    }
    if (patch.label !== undefined) {
      const trimmed = patch.label?.trim();
      if (!trimmed) {
        delete next.label;
      } else {
        next.label = trimmed;
      }
    }
    return next;
  });
}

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

/**
 * Sets an arc's sweep angle in degrees (0 < sweepDeg <= 360) by rotating its endpoint around
 * `center` in the arc's current `clockwise` direction, and stamps `polarHint` (`incremental`)
 * so Heidenhain can emit native `CP IPA±<sweepDeg>`.
 */
export function setArcSweepAngle(
  doc: IgmDocument,
  segmentId: string,
  sweepDeg: number,
): IgmDocument {
  if (!Number.isFinite(sweepDeg) || sweepDeg <= 0) return doc;
  const clampedSweep = Math.min(360, Math.max(0.01, sweepDeg));

  return mapSegments(doc, (seg) => {
    if (seg.id !== segmentId || seg.type !== 'arc') return seg;
    const cx = seg.center.x;
    const cy = seg.center.y;
    const r = Math.hypot(seg.start.x - cx, seg.start.y - cy);
    if (r <= EPS) return seg;

    const startAngle = Math.atan2(seg.start.y - cy, seg.start.x - cx);
    const isFull = Math.abs(clampedSweep - 360) < 1e-4;
    const sweepRad = (clampedSweep * Math.PI) / 180;
    const endAngle = seg.clockwise ? startAngle - sweepRad : startAngle + sweepRad;

    const nextEnd = isFull
      ? { ...seg.end, x: seg.start.x, y: seg.start.y }
      : {
          ...seg.end,
          x: cx + r * Math.cos(endAngle),
          y: cy + r * Math.sin(endAngle),
        };

    return {
      ...seg,
      end: nextEnd,
      polarHint: {
        mode: 'incremental',
        angleDeg: Math.round(clampedSweep * 1000) / 1000,
      },
    };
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

// --- First-class Fillet & Chamfer Corner Operations ---

export interface CornerOperationResult {
  doc: IgmDocument;
  /** ID of the newly inserted or updated fillet/chamfer segment, or null if no valid corner was found. */
  cornerSegmentId: string | null;
}

const CORNER_TOL = 0.05;

function ptsNear2D(a: { x: number; y: number }, b: { x: number; y: number }, tol = CORNER_TOL): boolean {
  return Math.hypot(a.x - b.x, a.y - b.y) <= tol;
}

function toContourElement2D(
  seg: LineSegment | ArcSegment,
  reversed: boolean,
): ContourElement2D {
  const s = reversed ? seg.end : seg.start;
  const e = reversed ? seg.start : seg.end;
  if (seg.type === 'line') {
    return { kind: 'line', startX: s.x, startY: s.y, endX: e.x, endY: e.y };
  }
  return {
    kind: 'arc',
    startX: s.x,
    startY: s.y,
    endX: e.x,
    endY: e.y,
    centerX: seg.center.x,
    centerY: seg.center.y,
    clockwise: reversed ? !seg.clockwise : seg.clockwise,
  };
}

function trimSegmentEndpoint(
  seg: LineSegment | ArcSegment,
  which: 'start' | 'end',
  x: number,
  y: number,
): LineSegment | ArcSegment {
  if (which === 'start') {
    return { ...seg, start: { ...seg.start, x, y } };
  }
  return { ...seg, end: { ...seg.end, x, y } };
}

interface SharedCornerMatch {
  segAEnd: 'start' | 'end';
  segBEnd: 'start' | 'end';
  cornerX: number;
  cornerY: number;
}

function findSharedCorner(
  segA: LineSegment | ArcSegment,
  segB: LineSegment | ArcSegment,
): SharedCornerMatch | null {
  // Prefer canonical A.end -> B.start first
  if (ptsNear2D(segA.end, segB.start)) {
    return {
      segAEnd: 'end',
      segBEnd: 'start',
      cornerX: (segA.end.x + segB.start.x) * 0.5,
      cornerY: (segA.end.y + segB.start.y) * 0.5,
    };
  }
  if (ptsNear2D(segA.start, segB.end)) {
    return {
      segAEnd: 'start',
      segBEnd: 'end',
      cornerX: (segA.start.x + segB.end.x) * 0.5,
      cornerY: (segA.start.y + segB.end.y) * 0.5,
    };
  }
  if (ptsNear2D(segA.end, segB.end)) {
    return {
      segAEnd: 'end',
      segBEnd: 'end',
      cornerX: (segA.end.x + segB.end.x) * 0.5,
      cornerY: (segA.end.y + segB.end.y) * 0.5,
    };
  }
  if (ptsNear2D(segA.start, segB.start)) {
    return {
      segAEnd: 'start',
      segBEnd: 'start',
      cornerX: (segA.start.x + segB.start.x) * 0.5,
      cornerY: (segA.start.y + segB.start.y) * 0.5,
    };
  }
  return null;
}

/**
 * Applies a first-class tangential fillet (corner rounding arc) of `radius` mm
 * between two meeting segments (Line↔Line, Arc↔Line, Line↔Arc, or Arc↔Arc) on the same layer.
 */
export function filletCorner(
  doc: IgmDocument,
  segIdA: string,
  segIdB: string,
  radius: number,
): CornerOperationResult {
  if (!Number.isFinite(radius) || radius <= 0 || segIdA === segIdB) {
    return { doc, cornerSegmentId: null };
  }

  for (let lIdx = 0; lIdx < doc.layers.length; lIdx++) {
    const layer = doc.layers[lIdx]!;
    const idxA = layer.segments.findIndex((s) => s.id === segIdA);
    const idxB = layer.segments.findIndex((s) => s.id === segIdB);
    if (idxA === -1 || idxB === -1) continue;

    const rawA = layer.segments[idxA]!;
    const rawB = layer.segments[idxB]!;
    if (
      (rawA.type !== 'line' && rawA.type !== 'arc') ||
      (rawB.type !== 'line' && rawB.type !== 'arc')
    ) {
      return { doc, cornerSegmentId: null };
    }

    const match = findSharedCorner(rawA, rawB);
    if (!match) return { doc, cornerSegmentId: null };

    // Orient el1 so el1.end == corner, el2 so el2.start == corner
    const el1 = toContourElement2D(rawA, match.segAEnd === 'start');
    const el2 = toContourElement2D(rawB, match.segBEnd === 'end');
    const sol = solveCornerFillet(el1, el2, radius);
    if (!sol) return { doc, cornerSegmentId: null };

    const trimmedA = trimSegmentEndpoint(rawA, match.segAEnd, sol.trimEndX, sol.trimEndY);
    const trimmedB = trimSegmentEndpoint(rawB, match.segBEnd, sol.trimStartX, sol.trimStartY);

    const inheritedShapeId =
      rawA.shapeId && rawA.shapeId === rawB.shapeId ? rawA.shapeId : undefined;
    const inheritedGroupId =
      rawA.groupId && rawA.groupId === rawB.groupId ? rawA.groupId : undefined;
    const touchedShapeIds = new Set<string>();
    if (rawA.shapeId) touchedShapeIds.add(rawA.shapeId);
    if (rawB.shapeId) touchedShapeIds.add(rawB.shapeId);

    const z = rawA.end.z;
    const filletId = createSegmentId('fillet');
    const filletArc: ArcSegment = {
      id: filletId,
      type: 'arc',
      kind: 'geometry',
      start: { x: sol.trimEndX, y: sol.trimEndY, z },
      end: { x: sol.trimStartX, y: sol.trimStartY, z },
      center: { x: sol.centerX, y: sol.centerY, z },
      clockwise: sol.clockwise,
      plane: 'XY',
      layer: layer.id,
      ...(inheritedShapeId ? { shapeId: inheritedShapeId } : {}),
      ...(inheritedGroupId ? { groupId: inheritedGroupId } : {}),
      cornerFeature: {
        kind: 'fillet',
        radius: sol.radius,
        cornerX: match.cornerX,
        cornerY: match.cornerY,
      },
      sourceRef: { source: 'cad', key: filletId, label: `CAD #${filletId}` },
    };

    const nextSegs = layer.segments.map((s, idx) =>
      idx === idxA ? trimmedA : idx === idxB ? trimmedB : s,
    );
    // Insert right after A when B follows A, otherwise at end of layer
    if (idxB === idxA + 1) {
      nextSegs.splice(idxA + 1, 0, filletArc);
    } else if (idxA === idxB + 1) {
      // Flip arc orientation so it flows B -> A if B precedes A in the array
      nextSegs.splice(idxB + 1, 0, {
        ...filletArc,
        start: { ...filletArc.end },
        end: { ...filletArc.start },
        clockwise: !filletArc.clockwise,
      });
    } else {
      nextSegs.push(filletArc);
    }

    const nextLayers = doc.layers.map((l, i) =>
      i === lIdx ? dropParametricShapes({ ...l, segments: nextSegs }, touchedShapeIds) : l,
    );
    return { doc: rebuildDoc(doc, nextLayers), cornerSegmentId: filletId };
  }

  return { doc, cornerSegmentId: null };
}

/**
 * Applies a first-class symmetric corner chamfer of setback distance `size` mm
 * between two meeting LineSegments on the same layer.
 */
export function chamferCorner(
  doc: IgmDocument,
  segIdA: string,
  segIdB: string,
  size: number,
): CornerOperationResult {
  if (!Number.isFinite(size) || size <= 0 || segIdA === segIdB) {
    return { doc, cornerSegmentId: null };
  }

  for (let lIdx = 0; lIdx < doc.layers.length; lIdx++) {
    const layer = doc.layers[lIdx]!;
    const idxA = layer.segments.findIndex((s) => s.id === segIdA);
    const idxB = layer.segments.findIndex((s) => s.id === segIdB);
    if (idxA === -1 || idxB === -1) continue;

    const rawA = layer.segments[idxA]!;
    const rawB = layer.segments[idxB]!;
    if (rawA.type !== 'line' || rawB.type !== 'line') {
      return { doc, cornerSegmentId: null };
    }

    const match = findSharedCorner(rawA, rawB);
    if (!match) return { doc, cornerSegmentId: null };

    const el1 = toContourElement2D(rawA, match.segAEnd === 'start') as LineElement2D;
    const el2 = toContourElement2D(rawB, match.segBEnd === 'end') as LineElement2D;
    const sol = solveCornerChamfer(el1, el2, size);
    if (!sol) return { doc, cornerSegmentId: null };

    const trimmedA = trimSegmentEndpoint(rawA, match.segAEnd, sol.trimEndX, sol.trimEndY);
    const trimmedB = trimSegmentEndpoint(rawB, match.segBEnd, sol.trimStartX, sol.trimStartY);

    const inheritedShapeId =
      rawA.shapeId && rawA.shapeId === rawB.shapeId ? rawA.shapeId : undefined;
    const inheritedGroupId =
      rawA.groupId && rawA.groupId === rawB.groupId ? rawA.groupId : undefined;
    const touchedShapeIds = new Set<string>();
    if (rawA.shapeId) touchedShapeIds.add(rawA.shapeId);
    if (rawB.shapeId) touchedShapeIds.add(rawB.shapeId);

    const z = rawA.end.z;
    const chamferId = createSegmentId('chamfer');
    const chamferLine: LineSegment = {
      id: chamferId,
      type: 'line',
      kind: 'geometry',
      start: { x: sol.trimEndX, y: sol.trimEndY, z },
      end: { x: sol.trimStartX, y: sol.trimStartY, z },
      layer: layer.id,
      ...(inheritedShapeId ? { shapeId: inheritedShapeId } : {}),
      ...(inheritedGroupId ? { groupId: inheritedGroupId } : {}),
      cornerFeature: {
        kind: 'chamfer',
        size: sol.size,
        cornerX: match.cornerX,
        cornerY: match.cornerY,
      },
      sourceRef: { source: 'cad', key: chamferId, label: `CAD #${chamferId}` },
    };

    const nextSegs = layer.segments.map((s, idx) =>
      idx === idxA ? trimmedA : idx === idxB ? trimmedB : s,
    );
    if (idxB === idxA + 1) {
      nextSegs.splice(idxA + 1, 0, chamferLine);
    } else if (idxA === idxB + 1) {
      nextSegs.splice(idxB + 1, 0, {
        ...chamferLine,
        start: { ...chamferLine.end },
        end: { ...chamferLine.start },
      });
    } else {
      nextSegs.push(chamferLine);
    }

    const nextLayers = doc.layers.map((l, i) =>
      i === lIdx ? dropParametricShapes({ ...l, segments: nextSegs }, touchedShapeIds) : l,
    );
    return { doc: rebuildDoc(doc, nextLayers), cornerSegmentId: chamferId };
  }

  return { doc, cornerSegmentId: null };
}

/**
 * Parametrically updates the radius (fillet) or setback size (chamfer) of an existing
 * first-class corner segment by restoring its two adjacent segments to `(cornerX, cornerY)`
 * and re-solving with `newValue`.
 */
export function updateCornerFeature(
  doc: IgmDocument,
  cornerSegmentId: string,
  newValue: number,
): IgmDocument {
  if (!Number.isFinite(newValue) || newValue <= 0) return doc;

  for (let lIdx = 0; lIdx < doc.layers.length; lIdx++) {
    const layer = doc.layers[lIdx]!;
    const cIdx = layer.segments.findIndex((s) => s.id === cornerSegmentId);
    if (cIdx === -1) continue;
    const cornerSeg = layer.segments[cIdx]!;
    if (
      (cornerSeg.type !== 'line' && cornerSeg.type !== 'arc') ||
      !cornerSeg.cornerFeature
    ) {
      return doc;
    }

    const cf = cornerSeg.cornerFeature;

    // Locate the two neighbor segments meeting cornerSeg.start and cornerSeg.end
    let idxA = -1;
    let endA: 'start' | 'end' = 'end';
    let idxB = -1;
    let endB: 'start' | 'end' = 'start';

    for (let i = 0; i < layer.segments.length; i++) {
      if (i === cIdx) continue;
      const cand = layer.segments[i]!;
      if (cand.type !== 'line' && cand.type !== 'arc') continue;
      if (idxA === -1 && ptsNear2D(cand.end, cornerSeg.start)) {
        idxA = i;
        endA = 'end';
      } else if (idxA === -1 && ptsNear2D(cand.start, cornerSeg.start)) {
        idxA = i;
        endA = 'start';
      } else if (idxB === -1 && ptsNear2D(cand.start, cornerSeg.end)) {
        idxB = i;
        endB = 'start';
      } else if (idxB === -1 && ptsNear2D(cand.end, cornerSeg.end)) {
        idxB = i;
        endB = 'end';
      }
    }

    if (idxA === -1 || idxB === -1) return doc;

    const rawA = layer.segments[idxA] as LineSegment | ArcSegment;
    const rawB = layer.segments[idxB] as LineSegment | ArcSegment;

    // Restore both neighbors to the stored sharp corner vertex
    const restoredA = trimSegmentEndpoint(rawA, endA, cf.cornerX, cf.cornerY);
    const restoredB = trimSegmentEndpoint(rawB, endB, cf.cornerX, cf.cornerY);

    if (cf.kind === 'fillet' && cornerSeg.type === 'arc') {
      const el1 = toContourElement2D(restoredA, endA === 'start');
      const el2 = toContourElement2D(restoredB, endB === 'end');
      const sol = solveCornerFillet(el1, el2, newValue);
      if (!sol) return doc;

      const nextA = trimSegmentEndpoint(restoredA, endA, sol.trimEndX, sol.trimEndY);
      const nextB = trimSegmentEndpoint(restoredB, endB, sol.trimStartX, sol.trimStartY);
      const nextCorner: ArcSegment = {
        ...cornerSeg,
        start: { ...cornerSeg.start, x: sol.trimEndX, y: sol.trimEndY },
        end: { ...cornerSeg.end, x: sol.trimStartX, y: sol.trimStartY },
        center: { ...cornerSeg.center, x: sol.centerX, y: sol.centerY },
        clockwise: sol.clockwise,
        cornerFeature: { ...cf, radius: sol.radius },
      };

      const nextSegs = layer.segments.map((s, i) =>
        i === idxA ? nextA : i === idxB ? nextB : i === cIdx ? nextCorner : s,
      );
      const nextLayers = doc.layers.map((l, i) =>
        i === lIdx ? { ...l, segments: nextSegs } : l,
      );
      return rebuildDoc(doc, nextLayers);
    }

    if (
      cf.kind === 'chamfer' &&
      cornerSeg.type === 'line' &&
      restoredA.type === 'line' &&
      restoredB.type === 'line'
    ) {
      const el1 = toContourElement2D(restoredA, endA === 'start') as LineElement2D;
      const el2 = toContourElement2D(restoredB, endB === 'end') as LineElement2D;
      const sol = solveCornerChamfer(el1, el2, newValue);
      if (!sol) return doc;

      const nextA = trimSegmentEndpoint(restoredA, endA, sol.trimEndX, sol.trimEndY);
      const nextB = trimSegmentEndpoint(restoredB, endB, sol.trimStartX, sol.trimStartY);
      const nextCorner: LineSegment = {
        ...cornerSeg,
        start: { ...cornerSeg.start, x: sol.trimEndX, y: sol.trimEndY },
        end: { ...cornerSeg.end, x: sol.trimStartX, y: sol.trimStartY },
        cornerFeature: { ...cf, size: sol.size },
      };

      const nextSegs = layer.segments.map((s, i) =>
        i === idxA ? nextA : i === idxB ? nextB : i === cIdx ? nextCorner : s,
      );
      const nextLayers = doc.layers.map((l, i) =>
        i === lIdx ? { ...l, segments: nextSegs } : l,
      );
      return rebuildDoc(doc, nextLayers);
    }
  }

  return doc;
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
          ...(seg.cornerFeature
            ? {
                cornerFeature: {
                  ...seg.cornerFeature,
                  cornerX: seg.cornerFeature.cornerX + dx,
                  cornerY: seg.cornerFeature.cornerY + dy,
                },
              }
            : {}),
        };
      }
      if (seg.type === 'point') {
        const pt = { ...seg.start, x: seg.start.x + dx, y: seg.start.y + dy, z: seg.start.z + dz };
        return { ...seg, start: pt, end: { ...pt } };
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
        ...(seg.cornerFeature
          ? {
              cornerFeature: {
                ...seg.cornerFeature,
                cornerX: seg.cornerFeature.cornerX + dx,
                cornerY: seg.cornerFeature.cornerY + dy,
              },
            }
          : {}),
      };
    });

    if (movedCount === 0) return layer;
    let nextShapes = layer.shapes;
    if (nextShapes && nextShapes.length > 0) {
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
        }
        // Partial move: drop parametric recipe while keeping shapeId on segments as a CAD group
      }
      nextShapes = updatedShapes.length > 0 ? updatedShapes : undefined;
    }
    const { shapes: _oldShapes, ...rest } = layer;
    return {
      ...rest,
      ...(nextShapes ? { shapes: nextShapes } : {}),
      segments,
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

  const normMod180 = ((angleDeg % 180) + 180) % 180;
  const isMultipleOf180 = normMod180 < 1e-4 || Math.abs(normMod180 - 180) < 1e-4;
  const isOddMultipleOf90 = Math.abs(normMod180 - 90) < 1e-4;

  const layers = doc.layers.map((layer) => {
    let rotatedCount = 0;
    const segments = layer.segments.map((seg) => {
      if (!seg.id || !segmentIds.has(seg.id)) return seg;
      rotatedCount++;
      const s = rotatePoint(seg.start, p, cos, sin);
      const e = rotatePoint(seg.end, p, cos, sin);
      if (seg.type === 'line') {
        const cf = seg.cornerFeature
          ? (() => {
              const rc = rotatePoint(
                { x: seg.cornerFeature.cornerX, y: seg.cornerFeature.cornerY },
                p,
                cos,
                sin,
              );
              return { ...seg.cornerFeature, cornerX: rc.x, cornerY: rc.y };
            })()
          : undefined;
        return {
          ...seg,
          start: { ...seg.start, x: s.x, y: s.y },
          end: { ...seg.end, x: e.x, y: e.y },
          ...(cf ? { cornerFeature: cf } : {}),
        };
      }
      if (seg.type === 'point') {
        return {
          ...seg,
          start: { ...seg.start, x: s.x, y: s.y },
          end: { ...seg.end, x: s.x, y: s.y },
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
      const cf = seg.cornerFeature
        ? (() => {
            const rc = rotatePoint(
              { x: seg.cornerFeature.cornerX, y: seg.cornerFeature.cornerY },
              p,
              cos,
              sin,
            );
            return { ...seg.cornerFeature, cornerX: rc.x, cornerY: rc.y };
          })()
        : undefined;
      const nextPolarHint = seg.polarHint
        ? seg.polarHint.mode === 'absolute'
          ? { mode: 'absolute' as const, angleDeg: seg.polarHint.angleDeg + angleDeg }
          : { ...seg.polarHint }
        : undefined;
      return {
        ...seg,
        start: { ...seg.start, x: s.x, y: s.y },
        end: { ...seg.end, x: e.x, y: e.y },
        center: { ...seg.center, x: c.x, y: c.y },
        ...(cf ? { cornerFeature: cf } : {}),
        ...(nextPolarHint ? { polarHint: nextPolarHint } : {}),
      };
    });

    if (rotatedCount === 0) return layer;

    let nextShapes = layer.shapes;
    if (nextShapes && nextShapes.length > 0) {
      const updatedShapes: IgmShapeObject[] = [];
      for (const sh of nextShapes) {
        let total = 0;
        let rotated = 0;
        for (const seg of layer.segments) {
          if (seg.shapeId !== sh.id) continue;
          total++;
          if (seg.id && segmentIds.has(seg.id)) rotated++;
        }
        if (rotated === 0) {
          updatedShapes.push(sh);
        } else if (rotated === total) {
          const rc = rotatePoint({ x: sh.shape.centerX, y: sh.shape.centerY }, p, cos, sin);
          if (sh.shape.kind === 'circle') {
            updatedShapes.push({
              ...sh,
              shape: { ...sh.shape, centerX: rc.x, centerY: rc.y },
            });
          } else if (sh.shape.kind === 'slot' || sh.shape.kind === 'polygon') {
            updatedShapes.push({
              ...sh,
              shape: {
                ...sh.shape,
                centerX: rc.x,
                centerY: rc.y,
                angleDeg: sh.shape.angleDeg + angleDeg,
              },
            });
          } else if (sh.shape.kind === 'rect' && (isMultipleOf180 || isOddMultipleOf90)) {
            updatedShapes.push({
              ...sh,
              shape: {
                ...sh.shape,
                centerX: rc.x,
                centerY: rc.y,
                ...(isOddMultipleOf90
                  ? { lengthX: sh.shape.widthY, widthY: sh.shape.lengthX }
                  : {}),
              },
            });
          }
          // Non-axis-aligned rotation of rect: auto-detach to shapeId group
        }
      }
      nextShapes = updatedShapes.length > 0 ? updatedShapes : undefined;
    }

    const { shapes: _oldShapes, ...rest } = layer;
    return {
      ...rest,
      ...(nextShapes ? { shapes: nextShapes } : {}),
      segments,
    };
  });
  return rebuildDoc(doc, layers);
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
  const absSx = Math.abs(sx);
  const absSy = Math.abs(sy);
  const isUniform = Math.abs(absSx - absSy) < 1e-6;
  const sxPt = (x: number) => p.x + (x - p.x) * sx;
  const syPt = (y: number) => p.y + (y - p.y) * sy;

  const layers = doc.layers.map((layer) => {
    let scaledCount = 0;
    const segments = layer.segments.map((seg) => {
      if (!seg.id || !segmentIds.has(seg.id)) return seg;
      scaledCount++;

      if (seg.type === 'point') {
        const pt = { ...seg.start, x: sxPt(seg.start.x), y: syPt(seg.start.y) };
        return { ...seg, start: pt, end: { ...pt } };
      }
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

    if (scaledCount === 0) return layer;

    let nextShapes = layer.shapes;
    if (nextShapes && nextShapes.length > 0) {
      const updatedShapes: IgmShapeObject[] = [];
      for (const sh of nextShapes) {
        let total = 0;
        let scaled = 0;
        for (const seg of layer.segments) {
          if (seg.shapeId !== sh.id) continue;
          total++;
          if (seg.id && segmentIds.has(seg.id)) scaled++;
        }
        if (scaled === 0) {
          updatedShapes.push(sh);
        } else if (scaled === total) {
          const cx = sxPt(sh.shape.centerX);
          const cy = syPt(sh.shape.centerY);
          if (sh.shape.kind === 'circle' && isUniform) {
            updatedShapes.push({
              ...sh,
              shape: { ...sh.shape, centerX: cx, centerY: cy, diameter: sh.shape.diameter * absSx },
            });
          } else if (sh.shape.kind === 'rect' && (isUniform || sh.shape.cornerRadius <= 1e-4)) {
            updatedShapes.push({
              ...sh,
              shape: {
                ...sh.shape,
                centerX: cx,
                centerY: cy,
                lengthX: sh.shape.lengthX * absSx,
                widthY: sh.shape.widthY * absSy,
                cornerRadius: isUniform ? sh.shape.cornerRadius * absSx : 0,
              },
            });
          } else if (sh.shape.kind === 'slot' && isUniform && sx > 0 && sy > 0) {
            updatedShapes.push({
              ...sh,
              shape: {
                ...sh.shape,
                centerX: cx,
                centerY: cy,
                length: sh.shape.length * absSx,
                width: sh.shape.width * absSx,
              },
            });
          } else if (sh.shape.kind === 'polygon' && isUniform && sx > 0 && sy > 0) {
            updatedShapes.push({
              ...sh,
              shape: {
                ...sh.shape,
                centerX: cx,
                centerY: cy,
                radius: sh.shape.radius * absSx,
                cornerRadius: sh.shape.cornerRadius * absSx,
              },
            });
          }
          // Non-preserving scale: auto-detach to shapeId group
        }
      }
      nextShapes = updatedShapes.length > 0 ? updatedShapes : undefined;
    }

    const { shapes: _oldShapes, ...rest } = layer;
    return {
      ...rest,
      ...(nextShapes ? { shapes: nextShapes } : {}),
      segments,
    };
  });
  return rebuildDoc(doc, layers);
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

export type MirrorAxis = 'x' | 'y' | { p1: Point2D; p2: Point2D };

export interface MirrorSegmentsOptions {
  /** Axis to reflect across: 'x' (vertical line x = pivot.x), 'y' (horizontal line y = pivot.y), or an arbitrary line { p1, p2 }. */
  axis: MirrorAxis;
  /** Pivot for 'x' or 'y' reflection (defaults to selection bounding-box center). */
  pivot?: Point2D;
  /** When true, keeps original segments and appends mirrored copies with fresh IDs (default: false). */
  keepOriginal?: boolean;
}

/**
 * CAD geometry mirroring of selected segments across X, Y, or an arbitrary 2D line.
 * Reverses arc handedness (`clockwise`), reflects Bezier/Spline control points and
 * `cornerFeature` vertices, and optionally keeps the originals as a symmetry copy.
 */
export function mirrorSegments(
  doc: IgmDocument,
  segmentIds: ReadonlySet<string>,
  options: MirrorSegmentsOptions,
): { doc: IgmDocument; mirroredIds: string[] } {
  if (segmentIds.size === 0) return { doc, mirroredIds: [] };
  const bounds = getSelectionBounds(doc, segmentIds);
  if (bounds.empty) return { doc, mirroredIds: [] };

  const pivot = options.pivot ?? {
    x: (bounds.min.x + bounds.max.x) / 2,
    y: (bounds.min.y + bounds.max.y) / 2,
  };
  const keepOriginal = Boolean(options.keepOriginal);

  let reflect2D: (x: number, y: number) => Point2D;
  if (options.axis === 'x') {
    reflect2D = (x, y) => ({ x: 2 * pivot.x - x, y });
  } else if (options.axis === 'y') {
    reflect2D = (x, y) => ({ x, y: 2 * pivot.y - y });
  } else {
    const { p1, p2 } = options.axis;
    const dx = p2.x - p1.x;
    const dy = p2.y - p1.y;
    const len = Math.hypot(dx, dy);
    if (len < EPS) return { doc, mirroredIds: [] };
    const ux = dx / len;
    const uy = dy / len;
    reflect2D = (x, y) => {
      const rx = x - p1.x;
      const ry = y - p1.y;
      const proj = rx * ux + ry * uy;
      return {
        x: p1.x + 2 * proj * ux - rx,
        y: p1.y + 2 * proj * uy - ry,
      };
    };
  }

  const mirrorSegment = (seg: IgmSegment, newId?: string): IgmSegment => {
    const s = reflect2D(seg.start.x, seg.start.y);
    const e = reflect2D(seg.end.x, seg.end.y);
    const idPatch = newId ? { id: newId, sourceRef: { source: 'cad', key: newId, label: `CAD #${newId}` } } : {};

    if (seg.type === 'line') {
      const cf = seg.cornerFeature
        ? (() => {
            const c = reflect2D(seg.cornerFeature.cornerX, seg.cornerFeature.cornerY);
            return { ...seg.cornerFeature, cornerX: c.x, cornerY: c.y };
          })()
        : undefined;
      return {
        ...seg,
        ...idPatch,
        start: { ...seg.start, x: s.x, y: s.y },
        end: { ...seg.end, x: e.x, y: e.y },
        ...(cf ? { cornerFeature: cf } : {}),
      };
    }

    if (seg.type === 'point') {
      return {
        ...seg,
        ...idPatch,
        start: { ...seg.start, x: s.x, y: s.y },
        end: { ...seg.end, x: s.x, y: s.y },
      };
    }

    if (seg.type === 'bezier') {
      const c1 = reflect2D(seg.cp1.x, seg.cp1.y);
      const c2 = reflect2D(seg.cp2.x, seg.cp2.y);
      return {
        ...seg,
        ...idPatch,
        start: { ...seg.start, x: s.x, y: s.y },
        cp1: { ...seg.cp1, x: c1.x, y: c1.y },
        cp2: { ...seg.cp2, x: c2.x, y: c2.y },
        end: { ...seg.end, x: e.x, y: e.y },
      };
    }

    if (seg.type === 'spline') {
      return {
        ...seg,
        ...idPatch,
        start: { ...seg.start, x: s.x, y: s.y },
        end: { ...seg.end, x: e.x, y: e.y },
        controlPoints: seg.controlPoints.map((cp) => {
          const r = reflect2D(cp.x, cp.y);
          return { ...cp, x: r.x, y: r.y };
        }),
        ...(seg.knots ? { knots: [...seg.knots] } : {}),
        ...(seg.weights ? { weights: [...seg.weights] } : {}),
      };
    }

    const c = reflect2D(seg.center.x, seg.center.y);
    const cf = seg.cornerFeature
      ? (() => {
          const rc = reflect2D(seg.cornerFeature.cornerX, seg.cornerFeature.cornerY);
          return { ...seg.cornerFeature, cornerX: rc.x, cornerY: rc.y };
        })()
      : undefined;
    return {
      ...seg,
      ...idPatch,
      start: { ...seg.start, x: s.x, y: s.y },
      end: { ...seg.end, x: e.x, y: e.y },
      center: { ...seg.center, x: c.x, y: c.y },
      clockwise: !seg.clockwise,
      ...(cf ? { cornerFeature: cf } : {}),
    };
  };

  const mirroredIds: string[] = [];
  const layers = doc.layers.map((layer) => {
    if (keepOriginal) {
      const copies: IgmSegment[] = [];
      const copyShapeIdMap = new Map<string, string>();
      for (const seg of layer.segments) {
        if (!seg.id || !segmentIds.has(seg.id)) continue;
        const id = createSegmentId('mir');
        mirroredIds.push(id);
        const mirrored = mirrorSegment(seg, id);
        if (seg.shapeId) {
          let nextGroupId = copyShapeIdMap.get(seg.shapeId);
          if (!nextGroupId) {
            nextGroupId = createSegmentId('group');
            copyShapeIdMap.set(seg.shapeId, nextGroupId);
          }
          copies.push({ ...mirrored, shapeId: nextGroupId });
        } else {
          copies.push(mirrored);
        }
      }
      return copies.length > 0 ? { ...layer, segments: [...layer.segments, ...copies] } : layer;
    }

    let changed = false;
    const segments = layer.segments.map((seg) => {
      if (!seg.id || !segmentIds.has(seg.id)) return seg;
      changed = true;
      mirroredIds.push(seg.id);
      return mirrorSegment(seg);
    });
    if (!changed) return layer;

    let nextShapes = layer.shapes;
    if (nextShapes && nextShapes.length > 0) {
      const updatedShapes: IgmShapeObject[] = [];
      for (const sh of nextShapes) {
        let total = 0;
        let mirrored = 0;
        for (const seg of layer.segments) {
          if (seg.shapeId !== sh.id) continue;
          total++;
          if (seg.id && segmentIds.has(seg.id)) mirrored++;
        }
        if (mirrored === 0) {
          updatedShapes.push(sh);
        } else if (mirrored === total) {
          const mc = reflect2D(sh.shape.centerX, sh.shape.centerY);
          if (sh.shape.kind === 'circle') {
            updatedShapes.push({
              ...sh,
              shape: { ...sh.shape, centerX: mc.x, centerY: mc.y },
            });
          } else if (sh.shape.kind === 'rect' && (options.axis === 'x' || options.axis === 'y')) {
            updatedShapes.push({
              ...sh,
              shape: { ...sh.shape, centerX: mc.x, centerY: mc.y },
            });
          } else if (
            (sh.shape.kind === 'slot' || sh.shape.kind === 'polygon') &&
            (options.axis === 'x' || options.axis === 'y')
          ) {
            updatedShapes.push({
              ...sh,
              shape: {
                ...sh.shape,
                centerX: mc.x,
                centerY: mc.y,
                angleDeg: options.axis === 'x' ? 180 - sh.shape.angleDeg : -sh.shape.angleDeg,
              },
            });
          }
          // Mirror across arbitrary diagonal line for rect/slot: auto-detach to shapeId group
        }
      }
      nextShapes = updatedShapes.length > 0 ? updatedShapes : undefined;
    }

    const { shapes: _oldShapes, ...rest } = layer;
    return {
      ...rest,
      ...(nextShapes ? { shapes: nextShapes } : {}),
      segments,
    };
  });

  return { doc: rebuildDoc(doc, layers), mirroredIds };
}

// --- Grouping (`shapeId`), Collinear Join, Trim & Extend ---

/**
 * Creates a hierarchical `IgmGroupObject` containing the selected segments, parametric shapes,
 * and/or existing groups (supporting arbitrary nesting without ever overwriting parametric `shapeId`s).
 */
export function groupSegments(
  doc: IgmDocument,
  segmentIds: ReadonlySet<string>,
  name?: string,
): { doc: IgmDocument; shapeId: string | null; groupId: string | null } {
  if (segmentIds.size < 2) return { doc, shapeId: null, groupId: null };
  const newGroupId = createSegmentId('group');
  let totalGroupedSegs = 0;

  const layers = doc.layers.map((layer) => {
    const selectedSegs = layer.segments.filter((s) => s.id && segmentIds.has(s.id));
    if (selectedSegs.length === 0) return layer;

    const existingGroups = layer.groups ?? [];
    const groupById = new Map(existingGroups.map((g) => [g.id, g]));
    const shapeById = new Map((layer.shapes ?? []).map((sh) => [sh.id, sh]));

    // 1. Only nest groups whose ENTIRE contents are selected (never pull in unselected siblings!)
    const fullGroupsToNest = new Set<string>(getSelectedGroupIds(layer, segmentIds));
    const coveredByNestedGroup = new Set<string>();
    for (const gId of fullGroupsToNest) {
      for (const sId of getGroupSegmentIds(layer, gId)) {
        coveredByNestedGroup.add(sId);
      }
    }

    // 2. Remaining selected segments: assign their parametric shape or loose segment directly
    const shapesToAssign = new Set<string>();
    const looseSegIdsToAssign = new Set<string>();

    for (const seg of selectedSegs) {
      totalGroupedSegs++;
      if (seg.id && coveredByNestedGroup.has(seg.id)) continue;
      if (seg.shapeId && shapeById.has(seg.shapeId)) {
        shapesToAssign.add(seg.shapeId);
      } else if (seg.id) {
        looseSegIdsToAssign.add(seg.id);
      }
    }

    // 3. Determine common parent group: if all selected top-level items share the same
    //    parent group (e.g. grouping 2 of 3 items inside Group A), place the new group
    //    inside that parent group so the 3rd item stays as a sibling!
    const parentCandidates = new Set<string | undefined>();
    for (const gId of fullGroupsToNest) {
      parentCandidates.add(groupById.get(gId)?.parentGroupId);
    }
    for (const shId of shapesToAssign) {
      parentCandidates.add(shapeById.get(shId)?.groupId);
    }
    for (const seg of selectedSegs) {
      if (seg.id && looseSegIdsToAssign.has(seg.id)) {
        parentCandidates.add(seg.groupId);
      }
    }
    const commonParentId =
      parentCandidates.size === 1 ? Array.from(parentCandidates)[0] : undefined;

    const groupName = name?.trim() || `Group ${existingGroups.length + 1}`;
    const newGroupObj: IgmGroupObject = {
      id: newGroupId,
      name: groupName,
      ...(commonParentId ? { parentGroupId: commonParentId } : {}),
    };

    const nextGroups: IgmGroupObject[] = [
      ...existingGroups.map((g) =>
        fullGroupsToNest.has(g.id) ? { ...g, parentGroupId: newGroupId } : g,
      ),
      newGroupObj,
    ];

    const nextShapes = layer.shapes?.map((sh) =>
      shapesToAssign.has(sh.id) ? { ...sh, groupId: newGroupId } : sh,
    );

    const nextSegments = layer.segments.map((seg) =>
      seg.id && looseSegIdsToAssign.has(seg.id) ? { ...seg, groupId: newGroupId } : seg,
    );

    return pruneEmptyGroups({
      ...layer,
      groups: nextGroups,
      ...(nextShapes ? { shapes: nextShapes } : {}),
      segments: nextSegments,
    });
  });

  if (totalGroupedSegs < 2) return { doc, shapeId: null, groupId: null };
  return { doc: rebuildDoc(doc, layers), shapeId: newGroupId, groupId: newGroupId };
}

/**
 * Renames an `IgmGroupObject` (by `id`) or legacy `shapeId` group within a layer.
 */
export function renameShapeGroup(
  doc: IgmDocument,
  layerId: string,
  oldGroupId: string,
  newName: string,
): IgmDocument {
  const trimmed = newName.trim();
  if (!trimmed || trimmed === oldGroupId) return doc;
  let changed = false;
  const layers = doc.layers.map((layer) => {
    if (layer.id !== layerId) return layer;
    if (layer.groups?.some((g) => g.id === oldGroupId)) {
      changed = true;
      return {
        ...layer,
        groups: layer.groups.map((g) => (g.id === oldGroupId ? { ...g, name: trimmed } : g)),
      };
    }
    const segments = layer.segments.map((seg) => {
      if (seg.shapeId !== oldGroupId) return seg;
      changed = true;
      return { ...seg, shapeId: trimmed };
    });
    return changed ? { ...layer, segments } : layer;
  });
  return changed ? rebuildDoc(doc, layers) : doc;
}

/**
 * Returns the IDs of the outermost `IgmGroupObject`s on `layer` whose descendant
 * segments are ALL contained in `segmentIds`.
 * - If an entire outer group is selected, returns `[outerGroupId]`.
 * - If only a specific nested sub-group is selected (e.g. via Geometry Tree), returns `[subGroupId]`.
 */
export function getSelectedGroupIds(
  layer: IgmLayer,
  segmentIds: ReadonlySet<string>,
): string[] {
  const groups = layer.groups;
  if (!groups || groups.length === 0 || segmentIds.size === 0) return [];

  const fullySelected = new Set<string>();
  for (const g of groups) {
    const gIds = getGroupSegmentIds(layer, g.id);
    if (gIds.length > 0 && gIds.every((id) => segmentIds.has(id))) {
      fullySelected.add(g.id);
    }
  }
  if (fullySelected.size === 0) return [];

  const groupById = new Map(groups.map((g) => [g.id, g]));
  const result: string[] = [];
  for (const id of fullySelected) {
    let ancestor = groupById.get(id)?.parentGroupId;
    let coveredBySelectedAncestor = false;
    const seen = new Set<string>([id]);
    while (ancestor && !seen.has(ancestor)) {
      seen.add(ancestor);
      if (fullySelected.has(ancestor)) {
        coveredBySelectedAncestor = true;
        break;
      }
      ancestor = groupById.get(ancestor)?.parentGroupId;
    }
    if (!coveredBySelectedAncestor) {
      result.push(id);
    }
  }
  return result;
}

/**
 * Dissolves the selected `IgmGroupObject`(s) while keeping all parametric
 * `IgmShapeObject`s and child sub-groups intact.
 * - If a nested sub-group is selected, only that sub-group is dissolved and its
 *   children are promoted into its parent group (`parentGroupId`).
 * - If an outer group is selected, the outer group is dissolved and its direct
 *   children are promoted to root level.
 * Also supports legacy unowned `shapeId` groups for backwards compatibility.
 */
export function ungroupSegments(
  doc: IgmDocument,
  segmentIds: ReadonlySet<string>,
): IgmDocument {
  if (segmentIds.size === 0) return doc;

  const layers = doc.layers.map((layer) => {
    const shapeIdsInLayer = new Set((layer.shapes ?? []).map((sh) => sh.id));
    const groupById = new Map((layer.groups ?? []).map((g) => [g.id, g]));

    // Prefer the exact outermost fully-selected groups (handles nested sub-group selection).
    const groupsToDissolve = new Set<string>(getSelectedGroupIds(layer, segmentIds));

    // Fallback for partial selection (e.g. Alt+click on a single segment inside a group):
    // dissolve the direct containing group of each selected segment.
    if (groupsToDissolve.size === 0) {
      for (const seg of layer.segments) {
        if (!seg.id || !segmentIds.has(seg.id)) continue;
        const directGroup = getSegmentDirectGroupId(layer, seg);
        if (directGroup) {
          groupsToDissolve.add(directGroup);
        }
      }
    }

    if (groupsToDissolve.size > 0) {
      // Resolve the surviving ancestor for any dissolved group (handles nested dissolution cleanly)
      const resolvePromotedParent = (dissolvedId: string): string | undefined => {
        let cur = groupById.get(dissolvedId)?.parentGroupId;
        const seen = new Set<string>([dissolvedId]);
        while (cur && groupsToDissolve.has(cur) && !seen.has(cur)) {
          seen.add(cur);
          cur = groupById.get(cur)?.parentGroupId;
        }
        return cur && groupById.has(cur) ? cur : undefined;
      };

      const nextGroups = (layer.groups ?? [])
        .filter((g) => !groupsToDissolve.has(g.id))
        .map((g) => {
          if (g.parentGroupId && groupsToDissolve.has(g.parentGroupId)) {
            const promotedParent = resolvePromotedParent(g.parentGroupId);
            const { parentGroupId: _drop, ...promoted } = g;
            return promotedParent ? { ...promoted, parentGroupId: promotedParent } : promoted;
          }
          return g;
        });

      const nextShapes = layer.shapes?.map((sh) => {
        if (sh.groupId && groupsToDissolve.has(sh.groupId)) {
          const promotedParent = resolvePromotedParent(sh.groupId);
          const { groupId: _drop, ...promoted } = sh;
          return promotedParent ? { ...promoted, groupId: promotedParent } : promoted;
        }
        return sh;
      });

      const nextSegments = layer.segments.map((seg) => {
        if (seg.groupId && groupsToDissolve.has(seg.groupId)) {
          const promotedParent = resolvePromotedParent(seg.groupId);
          const { groupId: _drop, ...promoted } = seg;
          return (
            promotedParent ? { ...promoted, groupId: promotedParent } : promoted
          ) as IgmSegment;
        }
        return seg;
      });

      const { groups: _oldG, shapes: _oldS, ...rest } = layer;
      return {
        ...rest,
        ...(nextShapes && nextShapes.length > 0 ? { shapes: nextShapes } : {}),
        ...(nextGroups.length > 0 ? { groups: nextGroups } : {}),
        segments: nextSegments,
      };
    }

    // Legacy fallback: clear non-parametric `seg.shapeId` groups
    let changed = false;
    const segments = layer.segments.map((seg) => {
      if (!seg.id || !segmentIds.has(seg.id) || !seg.shapeId || shapeIdsInLayer.has(seg.shapeId)) {
        return seg;
      }
      changed = true;
      const { shapeId: _drop, ...rest } = seg;
      return rest as IgmSegment;
    });
    return changed ? { ...layer, segments } : layer;
  });

  return rebuildDoc(doc, layers);
}

/**
 * Merges collinear adjacent `LineSegment`s within the selected set into fewer clean lines.
 * Preserves shared `shapeId` when merged lines belonged to the same group.
 */
export function joinAdjacentSegments(
  doc: IgmDocument,
  segmentIds: ReadonlySet<string>,
  toleranceMm = 1e-3,
): { doc: IgmDocument; resultIds: string[]; mergedCount: number } {
  if (segmentIds.size < 2) {
    return { doc, resultIds: Array.from(segmentIds), mergedCount: 0 };
  }

  let mergedCount = 0;
  const resultIds: string[] = [];

  const near3 = (a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }) =>
    Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) <= toleranceMm;

  const canMergeCollinear = (a: LineSegment, b: LineSegment): boolean => {
    if (a.kind !== b.kind || a.layer !== b.layer) return false;
    if (a.cornerFeature || b.cornerFeature) return false;
    const ax = a.end.x - a.start.x;
    const ay = a.end.y - a.start.y;
    const az = a.end.z - a.start.z;
    const bx = b.end.x - b.start.x;
    const by = b.end.y - b.start.y;
    const bz = b.end.z - b.start.z;
    const lenA = Math.hypot(ax, ay, az);
    const lenB = Math.hypot(bx, by, bz);
    if (lenA < EPS || lenB < EPS) return true;
    const dot = (ax * bx + ay * by + az * bz) / (lenA * lenB);
    return Math.abs(dot) > 1 - 1e-5;
  };

  const tryMergeTwo = (a: LineSegment, b: LineSegment): LineSegment | null => {
    if (!canMergeCollinear(a, b)) return null;
    const sharedShapeId = a.shapeId && a.shapeId === b.shapeId ? a.shapeId : undefined;
    const sharedGroupId = a.groupId && a.groupId === b.groupId ? a.groupId : undefined;
    const base = {
      ...a,
      ...(sharedShapeId ? { shapeId: sharedShapeId } : { shapeId: undefined }),
      ...(sharedGroupId ? { groupId: sharedGroupId } : { groupId: undefined }),
    };

    if (near3(a.end, b.start)) {
      return { ...base, end: { ...b.end } };
    }
    if (near3(b.end, a.start)) {
      return { ...base, start: { ...b.start } };
    }
    if (near3(a.end, b.end)) {
      return { ...base, end: { ...b.start } };
    }
    if (near3(a.start, b.start)) {
      return { ...base, start: { ...b.end } };
    }
    return null;
  };

  const layers = doc.layers.map((layer) => {
    const unselected: IgmSegment[] = [];
    const selectedLines: LineSegment[] = [];
    const selectedOther: IgmSegment[] = [];

    for (const seg of layer.segments) {
      if (seg.id && segmentIds.has(seg.id)) {
        if (seg.type === 'line') selectedLines.push(seg);
        else selectedOther.push(seg);
      } else {
        unselected.push(seg);
      }
    }

    if (selectedLines.length < 2) {
      for (const s of [...selectedLines, ...selectedOther]) {
        if (s.id) resultIds.push(s.id);
      }
      return layer;
    }

    // Iteratively merge any pair of collinear touching lines in the selection
    const pool = [...selectedLines];
    let didMerge = true;
    while (didMerge) {
      didMerge = false;
      for (let i = 0; i < pool.length && !didMerge; i++) {
        for (let j = i + 1; j < pool.length; j++) {
          const merged = tryMergeTwo(pool[i]!, pool[j]!);
          if (merged) {
            pool[i] = merged;
            pool.splice(j, 1);
            mergedCount++;
            didMerge = true;
            break;
          }
        }
      }
    }

    for (const s of [...pool, ...selectedOther]) {
      if (s.id) resultIds.push(s.id);
    }

    return {
      ...layer,
      segments: [...unselected, ...pool, ...selectedOther],
    };
  });

  if (mergedCount === 0) {
    return { doc, resultIds, mergedCount: 0 };
  }
  return { doc: rebuildDoc(doc, layers), resultIds, mergedCount };
}

/**
 * Trims (or splits, removing the clicked span) a line or arc segment at its
 * nearest intersection(s) with any other visible segment in the document.
 */
export function trimSegmentAtPoint(
  doc: IgmDocument,
  segmentId: string,
  clickPoint: Point2D,
): { doc: IgmDocument; trimmed: boolean } {
  let targetLayerIdx = -1;
  let targetSegIdx = -1;
  for (let lIdx = 0; lIdx < doc.layers.length; lIdx++) {
    const idx = doc.layers[lIdx]!.segments.findIndex((s) => s.id === segmentId);
    if (idx !== -1) {
      targetLayerIdx = lIdx;
      targetSegIdx = idx;
      break;
    }
  }
  if (targetLayerIdx === -1) return { doc, trimmed: false };

  const targetSeg = doc.layers[targetLayerIdx]!.segments[targetSegIdx]!;
  if (targetSeg.type !== 'line' && targetSeg.type !== 'arc') {
    return { doc, trimmed: false };
  }

  // Gather all strict interior intersection points with every other visible segment
  const otherSegs: IgmSegment[] = [];
  for (const layer of doc.layers) {
    if (!layer.visible) continue;
    for (const seg of layer.segments) {
      if (seg.id === segmentId) continue;
      if (seg.type === 'line' || seg.type === 'arc') otherSegs.push(seg);
    }
  }

  if (targetSeg.type === 'line') {
    const dx = targetSeg.end.x - targetSeg.start.x;
    const dy = targetSeg.end.y - targetSeg.start.y;
    const lenSq = dx * dx + dy * dy;
    if (lenSq < EPS) return { doc, trimmed: false };

    const tList: number[] = [];
    for (const other of otherSegs) {
      for (const pt of intersectSegments2D(targetSeg, other)) {
        const t = ((pt.x - targetSeg.start.x) * dx + (pt.y - targetSeg.start.y) * dy) / lenSq;
        if (t > 1e-4 && t < 1 - 1e-4) {
          tList.push(t);
        }
      }
    }
    if (tList.length === 0) return { doc, trimmed: false };

    tList.sort((a, b) => a - b);
    const uniqueT: number[] = [tList[0]!];
    for (let i = 1; i < tList.length; i++) {
      if (tList[i]! - uniqueT[uniqueT.length - 1]! > 1e-4) uniqueT.push(tList[i]!);
    }

    const clickT = Math.max(
      0,
      Math.min(1, ((clickPoint.x - targetSeg.start.x) * dx + (clickPoint.y - targetSeg.start.y) * dy) / lenSq),
    );
    const knots = [0, ...uniqueT, 1];
    let spanIdx = 0;
    for (let i = 0; i < knots.length - 1; i++) {
      if (clickT >= knots[i]! - 1e-6 && clickT <= knots[i + 1]! + 1e-6) {
        spanIdx = i;
        break;
      }
    }

    const ptAt = (t: number) => ({
      ...targetSeg.start,
      x: targetSeg.start.x + t * dx,
      y: targetSeg.start.y + t * dy,
    });

    const replacements: LineSegment[] = [];
    if (spanIdx === 0) {
      replacements.push({ ...targetSeg, start: ptAt(knots[1]!) });
    } else if (spanIdx === knots.length - 2) {
      replacements.push({ ...targetSeg, end: ptAt(knots[knots.length - 2]!) });
    } else {
      const id2 = createSegmentId('line');
      replacements.push(
        { ...targetSeg, end: ptAt(knots[spanIdx]!) },
        {
          ...targetSeg,
          id: id2,
          sourceRef: { source: 'cad', key: id2, label: `CAD #${id2}` },
          start: ptAt(knots[spanIdx + 1]!),
        },
      );
    }

    const touchedShapeIds = targetSeg.shapeId ? new Set([targetSeg.shapeId]) : new Set<string>();
    const nextLayers = doc.layers.map((l, i) => {
      if (i !== targetLayerIdx) return l;
      const segs = [...l.segments];
      segs.splice(targetSegIdx, 1, ...replacements);
      return dropParametricShapes({ ...l, segments: segs }, touchedShapeIds);
    });
    return { doc: rebuildDoc(doc, nextLayers), trimmed: true };
  }

  // Arc trim
  const progList: Array<{ delta: number; pt: Point2D }> = [];
  let absSweep = Math.PI * 2;
  for (const other of otherSegs) {
    for (const pt of intersectSegments2D(targetSeg, other)) {
      const p = arcProgressForPoint(targetSeg, pt);
      if (!p) continue;
      absSweep = p.absSweep;
      if (p.delta > 1e-4 && p.delta < p.absSweep - 1e-4) {
        progList.push({ delta: p.delta, pt });
      }
    }
  }
  if (progList.length === 0) return { doc, trimmed: false };

  progList.sort((a, b) => a.delta - b.delta);
  const uniqueP: Array<{ delta: number; pt: Point2D }> = [progList[0]!];
  for (let i = 1; i < progList.length; i++) {
    if (progList[i]!.delta - uniqueP[uniqueP.length - 1]!.delta > 1e-4) {
      uniqueP.push(progList[i]!);
    }
  }

  const clickProg = arcProgressForPoint(targetSeg, clickPoint, Math.PI);
  const clickDelta = clickProg?.delta ?? 0;

  // Full circle needs >= 2 intersections to remove an arc span cleanly
  const isFullCircle = absSweep >= Math.PI * 2 - 1e-4;
  if (isFullCircle) {
    if (uniqueP.length < 2) return { doc, trimmed: false };
    // Find which cyclic interval contains clickDelta and keep the complement arc
    let idx = uniqueP.length - 1;
    for (let i = 0; i < uniqueP.length; i++) {
      const a = uniqueP[i]!.delta;
      const b = i + 1 < uniqueP.length ? uniqueP[i + 1]!.delta : uniqueP[0]!.delta + Math.PI * 2;
      const cd = clickDelta < a ? clickDelta + Math.PI * 2 : clickDelta;
      if (cd >= a && cd <= b) {
        idx = i;
        break;
      }
    }
    const nextIdx = (idx + 1) % uniqueP.length;
    const keepStart = uniqueP[nextIdx]!.pt;
    const keepEnd = uniqueP[idx]!.pt;
    const trimmedArc: ArcSegment = {
      ...targetSeg,
      start: { ...targetSeg.start, x: keepStart.x, y: keepStart.y },
      end: { ...targetSeg.end, x: keepEnd.x, y: keepEnd.y },
    };
    const touchedShapeIds = targetSeg.shapeId ? new Set([targetSeg.shapeId]) : new Set<string>();
    const nextLayers = doc.layers.map((l, i) => {
      if (i !== targetLayerIdx) return l;
      const segs = [...l.segments];
      segs.splice(targetSegIdx, 1, trimmedArc);
      return dropParametricShapes({ ...l, segments: segs }, touchedShapeIds);
    });
    return { doc: rebuildDoc(doc, nextLayers), trimmed: true };
  }

  const knots: Array<{ delta: number; pt: Point2D }> = [
    { delta: 0, pt: targetSeg.start },
    ...uniqueP,
    { delta: absSweep, pt: targetSeg.end },
  ];
  let spanIdx = 0;
  for (let i = 0; i < knots.length - 1; i++) {
    if (clickDelta >= knots[i]!.delta - 1e-5 && clickDelta <= knots[i + 1]!.delta + 1e-5) {
      spanIdx = i;
      break;
    }
  }

  const replacements: ArcSegment[] = [];
  if (spanIdx === 0) {
    const p = knots[1]!.pt;
    replacements.push({ ...targetSeg, start: { ...targetSeg.start, x: p.x, y: p.y } });
  } else if (spanIdx === knots.length - 2) {
    const p = knots[knots.length - 2]!.pt;
    replacements.push({ ...targetSeg, end: { ...targetSeg.end, x: p.x, y: p.y } });
  } else {
    const p1 = knots[spanIdx]!.pt;
    const p2 = knots[spanIdx + 1]!.pt;
    const id2 = createSegmentId('arc');
    replacements.push(
      { ...targetSeg, end: { ...targetSeg.end, x: p1.x, y: p1.y } },
      {
        ...targetSeg,
        id: id2,
        sourceRef: { source: 'cad', key: id2, label: `CAD #${id2}` },
        start: { ...targetSeg.start, x: p2.x, y: p2.y },
      },
    );
  }

  const touchedShapeIds = targetSeg.shapeId ? new Set([targetSeg.shapeId]) : new Set<string>();
  const nextLayers = doc.layers.map((l, i) => {
    if (i !== targetLayerIdx) return l;
    const segs = [...l.segments];
    segs.splice(targetSegIdx, 1, ...replacements);
    return dropParametricShapes({ ...l, segments: segs }, touchedShapeIds);
  });
  return { doc: rebuildDoc(doc, nextLayers), trimmed: true };
}

/**
 * Extends the clicked end of a `LineSegment` outward along its direction until it
 * meets the nearest other visible line or arc segment in the document.
 */
export function extendSegmentToBoundary(
  doc: IgmDocument,
  segmentId: string,
  clickPoint: Point2D,
): { doc: IgmDocument; extended: boolean } {
  let targetLayerIdx = -1;
  let targetSegIdx = -1;
  for (let lIdx = 0; lIdx < doc.layers.length; lIdx++) {
    const idx = doc.layers[lIdx]!.segments.findIndex((s) => s.id === segmentId);
    if (idx !== -1) {
      targetLayerIdx = lIdx;
      targetSegIdx = idx;
      break;
    }
  }
  if (targetLayerIdx === -1) return { doc, extended: false };

  const seg = doc.layers[targetLayerIdx]!.segments[targetSegIdx]!;
  if (seg.type !== 'line') return { doc, extended: false };

  const dx = seg.end.x - seg.start.x;
  const dy = seg.end.y - seg.start.y;
  const len = Math.hypot(dx, dy);
  if (len < EPS) return { doc, extended: false };

  const dStart = Math.hypot(clickPoint.x - seg.start.x, clickPoint.y - seg.start.y);
  const dEnd = Math.hypot(clickPoint.x - seg.end.x, clickPoint.y - seg.end.y);
  const extendStart = dStart < dEnd;

  const origin = extendStart ? seg.start : seg.end;
  const ux = extendStart ? -dx / len : dx / len;
  const uy = extendStart ? -dy / len : dy / len;

  let bestDist = Infinity;
  let bestPt: Point2D | null = null;

  for (const layer of doc.layers) {
    if (!layer.visible) continue;
    for (const other of layer.segments) {
      if (other.id === segmentId) continue;
      for (const hit of intersectRaySegment2D(origin, ux, uy, other)) {
        if (hit.dist < bestDist) {
          bestDist = hit.dist;
          bestPt = hit.point;
        }
      }
    }
  }

  if (!bestPt) return { doc, extended: false };

  const updated: LineSegment = extendStart
    ? { ...seg, start: { ...seg.start, x: bestPt.x, y: bestPt.y } }
    : { ...seg, end: { ...seg.end, x: bestPt.x, y: bestPt.y } };

  const touchedShapeIds = seg.shapeId ? new Set([seg.shapeId]) : new Set<string>();
  const nextLayers = doc.layers.map((l, i) => {
    if (i !== targetLayerIdx) return l;
    const segs = l.segments.map((s, j) => (j === targetSegIdx ? updated : s));
    return dropParametricShapes({ ...l, segments: segs }, touchedShapeIds);
  });
  return { doc: rebuildDoc(doc, nextLayers), extended: true };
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
          sourceRef: { source: 'cad', key: id, label: `CAD #${id}` },
          start: { ...seg.start, x: seg.start.x + offsetX, y: seg.start.y + offsetY },
          end: { ...seg.end, x: seg.end.x + offsetX, y: seg.end.y + offsetY },
        });
      } else if (seg.type === 'bezier') {
        clones.push({
          ...seg,
          id,
          sourceRef: { source: 'cad', key: id, label: `CAD #${id}` },
          start: { ...seg.start, x: seg.start.x + offsetX, y: seg.start.y + offsetY },
          cp1: { ...seg.cp1, x: seg.cp1.x + offsetX, y: seg.cp1.y + offsetY },
          cp2: { ...seg.cp2, x: seg.cp2.x + offsetX, y: seg.cp2.y + offsetY },
          end: { ...seg.end, x: seg.end.x + offsetX, y: seg.end.y + offsetY },
        });
      } else if (seg.type === 'spline') {
        clones.push({
          ...seg,
          id,
          sourceRef: { source: 'cad', key: id, label: `CAD #${id}` },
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
      } else if (seg.type === 'point') {
        const pt = { ...seg.start, x: seg.start.x + offsetX, y: seg.start.y + offsetY };
        clones.push({
          ...seg,
          id,
          sourceRef: { source: 'cad', key: id, label: `CAD #${id}` },
          start: pt,
          end: { ...pt },
        });
      } else {
        clones.push({
          ...seg,
          id,
          sourceRef: { source: 'cad', key: id, label: `CAD #${id}` },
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
        if (seg.type === 'point') {
          const pt = { ...seg.start, x: seg.start.x + dx, y: seg.start.y + dy };
          return { ...seg, id, layer: layerId, start: pt, end: { ...pt } };
        }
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
  const cleanShape = sanitizeParametricShape(shape);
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
        ? { ...sh, ...(nextName ? { name: nextName } : {}), shape: { ...cleanShape } }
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
    const targetShape = layer.shapes?.find((s) => s.id === shapeId);
    if (!targetShape) return layer;
    const inheritedGroupId = targetShape.groupId;
    const nextShapes = layer.shapes!.filter((s) => s.id !== shapeId);
    const nextSegments = layer.segments.map((seg) => {
      if (seg.shapeId !== shapeId) return seg;
      const { shapeId: _drop, ...restSeg } = seg;
      return inheritedGroupId ? { ...restSeg, groupId: inheritedGroupId } : restSeg;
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
    return pruneEmptyGroups({
      ...rest,
      ...(nextShapes.length > 0 ? { shapes: nextShapes } : {}),
      segments: nextSegments,
    });
  });
  return rebuildDoc(doc, layers);
}

import type {
  Bounds8,
  IgmDocument,
  IgmGroupObject,
  IgmLayer,
  IgmParametricShape,
  IgmSegment,
  IgmShapeObject,
} from '@kmxcnc/igm';
import { getSegmentMetrics } from './geometry';
import {
  findSegmentById,
  getGroupSegmentIds,
  getOutermostGroupId,
  getSegmentDirectGroupId,
  getSelectedGroupIds,
  getSelectionBounds,
} from './operations';
import type { SegmentMetrics } from './types';

// ---------------------------------------------------------------------------
// 1. Parametric Shape Clamping & Polygon Conversions
// ---------------------------------------------------------------------------

/** Converts a regular polygon's circumradius (center-to-vertex) to flat-to-flat width. */
export function polygonRadiusToFlatToFlat(radius: number, sides: number): number {
  const n = Math.max(3, Math.round(sides));
  return 2 * Math.max(0.05, radius) * Math.cos(Math.PI / n);
}

/** Converts a regular polygon's flat-to-flat width to circumradius (center-to-vertex). */
export function polygonFlatToFlatToRadius(flatToFlat: number, sides: number): number {
  const n = Math.max(3, Math.round(sides));
  const cosHalf = Math.cos(Math.PI / n);
  return Math.max(0.05, flatToFlat) / (2 * cosHalf);
}

/**
 * Clamps and validates a parametric 2D shape so dimensions, side counts, and corner radii
 * are always geometrically valid (used both by GUI inputs and headless `updateShapeObject`).
 */
export function sanitizeParametricShape(shape: IgmParametricShape): IgmParametricShape {
  if (shape.kind === 'rect') {
    const lengthX = Math.max(0.1, Number.isFinite(shape.lengthX) ? shape.lengthX : 10);
    const widthY = Math.max(0.1, Number.isFinite(shape.widthY) ? shape.widthY : 10);
    const maxCr = Math.min(lengthX, widthY) / 2;
    const cornerRadius = Math.max(
      0,
      Math.min(Number.isFinite(shape.cornerRadius) ? shape.cornerRadius : 0, maxCr),
    );
    return {
      ...shape,
      lengthX,
      widthY,
      cornerRadius,
    };
  }
  if (shape.kind === 'circle') {
    const diameter = Math.max(0.1, Number.isFinite(shape.diameter) ? shape.diameter : 10);
    return { ...shape, diameter };
  }
  if (shape.kind === 'slot') {
    const width = Math.max(0.1, Number.isFinite(shape.width) ? shape.width : 6);
    const length = Math.max(width, Number.isFinite(shape.length) ? shape.length : width);
    const angleDeg = Number.isFinite(shape.angleDeg) ? shape.angleDeg : 0;
    return { ...shape, length, width, angleDeg };
  }
  // polygon
  const sides = Math.max(3, Math.min(64, Math.round(Number.isFinite(shape.sides) ? shape.sides : 6)));
  const radius = Math.max(0.05, Number.isFinite(shape.radius) ? shape.radius : 10);
  const maxCr = radius * Math.cos(Math.PI / sides);
  const cornerRadius = Math.max(
    0,
    Math.min(Number.isFinite(shape.cornerRadius) ? shape.cornerRadius : 0, maxCr),
  );
  const angleDeg = Number.isFinite(shape.angleDeg) ? shape.angleDeg : 0;
  return {
    ...shape,
    sides,
    radius,
    angleDeg,
    cornerRadius,
  };
}

// ---------------------------------------------------------------------------
// 2. Hierarchical Layer Breakdown (Geometry Tree Model)
// ---------------------------------------------------------------------------

export interface ParametricShapeTreeEntry {
  shape: IgmShapeObject;
  segments: IgmSegment[];
  ids: string[];
}

export interface LegacySegmentGroupEntry {
  shapeId: string;
  segments: IgmSegment[];
  ids: string[];
}

export interface LayerHierarchy {
  rootGroups: IgmGroupObject[];
  childGroupsByParent: Map<string, IgmGroupObject[]>;
  shapesByGroup: Map<string, ParametricShapeTreeEntry[]>;
  looseSegsByGroup: Map<string, IgmSegment[]>;
  rootShapes: ParametricShapeTreeEntry[];
  legacyGroups: LegacySegmentGroupEntry[];
  looseSegments: IgmSegment[];
  allIds: string[];
}

/**
 * Builds the hierarchical object tree of a CAD `IgmLayer` (nested `IgmGroupObject`s,
 * parametric `IgmShapeObject`s, legacy `shapeId` groups, and loose segments).
 */
export function buildLayerHierarchy(layer: IgmLayer): LayerHierarchy {
  const shapeById = new Map<string, IgmShapeObject>();
  for (const sh of layer.shapes ?? []) {
    shapeById.set(sh.id, sh);
  }
  const groupById = new Map<string, IgmGroupObject>();
  for (const g of layer.groups ?? []) {
    groupById.set(g.id, g);
  }

  const shapeSegs = new Map<string, IgmSegment[]>();
  const legacyGroupSegs = new Map<string, IgmSegment[]>();
  const looseSegsByGroup = new Map<string, IgmSegment[]>();
  const looseSegments: IgmSegment[] = [];
  const allIds: string[] = [];

  for (const seg of layer.segments) {
    if (seg.id) allIds.push(seg.id);
    if (seg.shapeId && shapeById.has(seg.shapeId)) {
      const list = shapeSegs.get(seg.shapeId) ?? [];
      list.push(seg);
      shapeSegs.set(seg.shapeId, list);
    } else if (seg.groupId && groupById.has(seg.groupId)) {
      const list = looseSegsByGroup.get(seg.groupId) ?? [];
      list.push(seg);
      looseSegsByGroup.set(seg.groupId, list);
    } else if (seg.shapeId) {
      const list = legacyGroupSegs.get(seg.shapeId) ?? [];
      list.push(seg);
      legacyGroupSegs.set(seg.shapeId, list);
    } else {
      looseSegments.push(seg);
    }
  }

  const rootShapes: ParametricShapeTreeEntry[] = [];
  const shapesByGroup = new Map<string, ParametricShapeTreeEntry[]>();
  for (const shape of layer.shapes ?? []) {
    const segs = shapeSegs.get(shape.id) ?? [];
    const entry: ParametricShapeTreeEntry = {
      shape,
      segments: segs,
      ids: segs.map((s) => s.id).filter((id): id is string => Boolean(id)),
    };
    if (shape.groupId && groupById.has(shape.groupId)) {
      const list = shapesByGroup.get(shape.groupId) ?? [];
      list.push(entry);
      shapesByGroup.set(shape.groupId, list);
    } else {
      rootShapes.push(entry);
    }
  }

  const rootGroups: IgmGroupObject[] = [];
  const childGroupsByParent = new Map<string, IgmGroupObject[]>();
  for (const g of layer.groups ?? []) {
    if (g.parentGroupId && groupById.has(g.parentGroupId)) {
      const list = childGroupsByParent.get(g.parentGroupId) ?? [];
      list.push(g);
      childGroupsByParent.set(g.parentGroupId, list);
    } else {
      rootGroups.push(g);
    }
  }

  const legacyGroups: LegacySegmentGroupEntry[] = Array.from(legacyGroupSegs.entries()).map(
    ([shapeId, segs]) => ({
      shapeId,
      segments: segs,
      ids: segs.map((s) => s.id).filter((id): id is string => Boolean(id)),
    }),
  );

  return {
    rootGroups,
    childGroupsByParent,
    shapesByGroup,
    looseSegsByGroup,
    rootShapes,
    legacyGroups,
    looseSegments,
    allIds,
  };
}

// ---------------------------------------------------------------------------
// 3. Click Selection Unit Resolution & Selection Capability Matrix
// ---------------------------------------------------------------------------

/**
 * Resolves which segment IDs should be selected when clicking `segmentId` on `layerId`:
 * - When `isolateSegment` is true (e.g. Alt+click): returns `[segmentId]`.
 * - Otherwise selects the outermost `IgmGroupObject` containing the segment, or its
 *   parametric/legacy `shapeId`, or `[segmentId]` for a loose segment.
 */
export function resolveClickSelectionIds(
  doc: IgmDocument,
  layerId: string,
  segmentId: string,
  isolateSegment = false,
): string[] {
  if (isolateSegment) return [segmentId];
  const hitLayer = doc.layers.find((l) => l.id === layerId);
  if (!hitLayer) return [segmentId];
  const seg = hitLayer.segments.find((s) => s.id === segmentId);
  if (!seg) return [segmentId];

  const directGroupId = getSegmentDirectGroupId(hitLayer, seg);
  if (directGroupId) {
    const outerId = getOutermostGroupId(hitLayer, directGroupId);
    const gIds = getGroupSegmentIds(hitLayer, outerId);
    if (gIds.length > 0) return gIds;
  } else if (seg.shapeId) {
    const sIds = hitLayer.segments
      .filter((s) => s.shapeId === seg.shapeId && s.id)
      .map((s) => s.id!);
    if (sIds.length > 0) return sIds;
  }
  return [segmentId];
}

export interface SelectionGroupInfo {
  anyGrouped: boolean;
  isSingleGroup: boolean;
  singleGroupId: string | null;
  singleGroupName: string | null;
  hasMultipleLines: boolean;
}

export interface SelectionCapabilities {
  canMove: boolean;
  canRotate: boolean;
  canFlipInPlace: boolean;
  canMirrorLine: boolean;
  canScale: boolean;
  canGroup: boolean;
  canUngroup: boolean;
  canJoinLines: boolean;
  canMoveToLayer: boolean;
  canCreatePocket: boolean;
  canCreateContour: boolean;
  canCreateDrill: boolean;
}

export interface SelectionAnalysis {
  singleEntry: { layer: IgmLayer; segment: IgmSegment } | null;
  singleMetrics: SegmentMetrics | null;
  selectedShapeEntry: { layerId: string; shapeObj: IgmShapeObject; segmentIds: string[] } | null;
  bounds: Bounds8 | null;
  groupInfo: SelectionGroupInfo;
  capabilities: SelectionCapabilities;
}

/**
 * Analyzes a selection of segment IDs in `doc` and returns its single-segment metrics,
 * owning parametric `IgmShapeObject` (if an entire shape is selected), group membership,
 * bounding box, and the allowed CAD/CAM capability matrix.
 */
export function analyzeSelection(
  doc: IgmDocument,
  selectedIds: ReadonlySet<string>,
): SelectionAnalysis {
  const singleEntry =
    selectedIds.size === 1 ? findSegmentById(doc, Array.from(selectedIds)[0]!) : null;
  const singleMetrics = singleEntry ? getSegmentMetrics(singleEntry.segment) : null;
  const bounds = selectedIds.size > 0 ? getSelectionBounds(doc, selectedIds) : null;

  // Detect if the entire selection belongs to a single editable parametric IgmShapeObject
  let selectedShapeEntry: { layerId: string; shapeObj: IgmShapeObject; segmentIds: string[] } | null = null;
  if (selectedIds.size > 0) {
    let commonShapeId: string | null = null;
    let commonLayer: IgmLayer | null = null;
    let valid = true;
    for (const layer of doc.layers) {
      for (const seg of layer.segments) {
        if (!seg.id || !selectedIds.has(seg.id)) continue;
        if (!seg.shapeId) {
          valid = false;
          break;
        }
        if (commonShapeId === null) {
          commonShapeId = seg.shapeId;
          commonLayer = layer;
        } else if (commonShapeId !== seg.shapeId || commonLayer !== layer) {
          valid = false;
          break;
        }
      }
      if (!valid) break;
    }
    if (valid && commonShapeId && commonLayer?.shapes) {
      const shapeObj = commonLayer.shapes.find((s) => s.id === commonShapeId);
      if (shapeObj) {
        const segmentIds = commonLayer.segments
          .filter((s) => s.shapeId === commonShapeId && s.id)
          .map((s) => s.id!);
        selectedShapeEntry = { layerId: commonLayer.id, shapeObj, segmentIds };
      }
    }
  }

  // Group membership analysis (supports nested sub-groups & legacy shapeId groups)
  const outerGroupIds = new Set<string>();
  let anyGrouped = false;
  let allGrouped = selectedIds.size > 0;
  let lineCount = 0;
  let matchedGroupId: string | null = null;
  let matchedGroupName: string | null = null;
  let matchedGroupSegCount = 0;
  const exactSelectedGroups: Array<{ id: string; name: string; segCount: number }> = [];

  for (const layer of doc.layers) {
    const shapeIdsInLayer = new Set((layer.shapes ?? []).map((s) => s.id));
    for (const gId of getSelectedGroupIds(layer, selectedIds)) {
      const gObj = layer.groups?.find((g) => g.id === gId);
      exactSelectedGroups.push({
        id: gId,
        name: gObj?.name ?? gId,
        segCount: getGroupSegmentIds(layer, gId).length,
      });
    }
    for (const seg of layer.segments) {
      if (!seg.id || !selectedIds.has(seg.id)) continue;
      if (seg.type === 'line') lineCount++;
      const directGroupId = getSegmentDirectGroupId(layer, seg);
      if (directGroupId) {
        const outerId = getOutermostGroupId(layer, directGroupId);
        anyGrouped = true;
        outerGroupIds.add(outerId);
      } else if (seg.shapeId && !shapeIdsInLayer.has(seg.shapeId)) {
        anyGrouped = true;
        outerGroupIds.add(seg.shapeId);
        if (outerGroupIds.size === 1) {
          matchedGroupId = seg.shapeId;
          matchedGroupName = seg.shapeId;
          matchedGroupSegCount = layer.segments.filter((s) => s.shapeId === seg.shapeId).length;
        }
      } else {
        allGrouped = false;
      }
    }
  }

  const isExactIgmGroup =
    exactSelectedGroups.length === 1 &&
    selectedIds.size > 0 &&
    selectedIds.size === exactSelectedGroups[0]!.segCount;
  const isSingleLegacyGroup =
    !isExactIgmGroup &&
    allGrouped &&
    outerGroupIds.size === 1 &&
    selectedIds.size > 0 &&
    selectedIds.size === matchedGroupSegCount;

  const isSingleGroup = isExactIgmGroup || isSingleLegacyGroup;
  const singleGroupId = isExactIgmGroup
    ? exactSelectedGroups[0]!.id
    : isSingleLegacyGroup
      ? matchedGroupId
      : null;
  const singleGroupName = isExactIgmGroup
    ? exactSelectedGroups[0]!.name
    : isSingleLegacyGroup
      ? matchedGroupName
      : null;

  const groupInfo: SelectionGroupInfo = {
    anyGrouped,
    isSingleGroup,
    singleGroupId,
    singleGroupName,
    hasMultipleLines: lineCount > 1,
  };

  // Capability matrix
  const capabilities = computeSelectionCapabilities(
    doc,
    selectedIds,
    singleEntry,
    singleMetrics,
    selectedShapeEntry,
    groupInfo,
    bounds,
  );

  return {
    singleEntry,
    singleMetrics,
    selectedShapeEntry,
    bounds,
    groupInfo,
    capabilities,
  };
}

function computeSelectionCapabilities(
  doc: IgmDocument,
  selectedIds: ReadonlySet<string>,
  singleEntry: { layer: IgmLayer; segment: IgmSegment } | null,
  singleMetrics: SegmentMetrics | null,
  selectedShapeEntry: { layerId: string; shapeObj: IgmShapeObject; segmentIds: string[] } | null,
  groupInfo: SelectionGroupInfo,
  bounds: Bounds8 | null,
): SelectionCapabilities {
  const isSingleCornerFeature = Boolean(
    singleEntry &&
      (singleEntry.segment.type === 'line' || singleEntry.segment.type === 'arc') &&
      singleEntry.segment.cornerFeature,
  );
  if (isSingleCornerFeature) {
    return {
      canMove: false,
      canRotate: false,
      canFlipInPlace: false,
      canMirrorLine: false,
      canScale: false,
      canGroup: false,
      canUngroup: false,
      canJoinLines: false,
      canMoveToLayer: false,
      canCreatePocket: false,
      canCreateContour: false,
      canCreateDrill: false,
    };
  }

  const isSinglePoint = Boolean(singleEntry && singleEntry.segment.type === 'point');
  if (isSinglePoint) {
    return {
      canMove: true,
      canRotate: false,
      canFlipInPlace: false,
      canMirrorLine: true,
      canScale: false,
      canGroup: false,
      canUngroup: false,
      canJoinLines: false,
      canMoveToLayer: true,
      canCreatePocket: false,
      canCreateContour: false,
      canCreateDrill: true,
    };
  }

  const isParametricShape = Boolean(selectedShapeEntry);
  const shapeKind = selectedShapeEntry?.shapeObj.shape.kind;
  const isSingleFullCircle = Boolean(
    singleEntry && singleMetrics?.type === 'arc' && singleMetrics.isFullCircle,
  );

  if (shapeKind === 'circle' || isSingleFullCircle) {
    return {
      canMove: true,
      canRotate: false,
      canFlipInPlace: false,
      canMirrorLine: true,
      canScale: false,
      canGroup: false,
      canUngroup: false,
      canJoinLines: false,
      canMoveToLayer: true,
      canCreatePocket: true,
      canCreateContour: true,
      canCreateDrill: true,
    };
  }

  if (isParametricShape) {
    return {
      canMove: true,
      canRotate: true,
      canFlipInPlace: shapeKind !== 'rect',
      canMirrorLine: true,
      canScale: false,
      canGroup: false,
      canUngroup: false,
      canJoinLines: false,
      canMoveToLayer: true,
      canCreatePocket: true,
      canCreateContour: true,
      canCreateDrill: false,
    };
  }

  if (singleEntry) {
    const seg = singleEntry.segment;
    const isCurve = seg.type === 'bezier' || seg.type === 'spline';
    const isClosedCurve = seg.type === 'spline' && Boolean(seg.closed);
    return {
      canMove: true,
      canRotate: true,
      canFlipInPlace: true,
      canMirrorLine: true,
      canScale: isCurve,
      canGroup: false,
      canUngroup: false,
      canJoinLines: false,
      canMoveToLayer: true,
      canCreatePocket: isClosedCurve,
      canCreateContour: true,
      canCreateDrill: false,
    };
  }

  let allPoints = true;
  let hasPointOrCircle = false;
  for (const layer of doc.layers) {
    for (const seg of layer.segments) {
      if (!seg.id || !selectedIds.has(seg.id)) continue;
      if (seg.type !== 'point') allPoints = false;
      if (seg.type === 'point') {
        hasPointOrCircle = true;
      } else if (seg.type === 'arc') {
        const m = getSegmentMetrics(seg);
        if (m.type === 'arc' && m.isFullCircle) hasPointOrCircle = true;
      }
    }
  }
  const has2DExtent = Boolean(
    bounds &&
      !bounds.empty &&
      (bounds.max.x - bounds.min.x > 1e-3 || bounds.max.y - bounds.min.y > 1e-3),
  );

  return {
    canMove: true,
    canRotate: true,
    canFlipInPlace: true,
    canMirrorLine: true,
    canScale: has2DExtent && !allPoints,
    canGroup: selectedIds.size > 1 && !groupInfo.isSingleGroup,
    canUngroup: groupInfo.anyGrouped,
    canJoinLines: groupInfo.hasMultipleLines,
    canMoveToLayer: true,
    canCreatePocket: !allPoints,
    canCreateContour: !allPoints,
    canCreateDrill: hasPointOrCircle,
  };
}

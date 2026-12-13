import { describe, expect, it } from 'vitest';
import { createEmptyDocument } from '@kmxcnc/igm';
import {
  DEFAULT_SNAP_OPTIONS,
  addSegmentsToLayer,
  addShapeToLayer,
  analyzeSelection,
  applyOrthoConstraint,
  buildLayerHierarchy,
  canRedo,
  canUndo,
  chamferCorner,
  createArcFrom3Points,
  createBezierSegment,
  createCircleSegment,
  createHistory,
  createLineSegment,
  createPointSegment,
  createRectSegments,
  createSplineSegment,
  deleteSegments,
  deleteShapeObject,
  detachShapeObject,
  duplicateSegments,
  ensureLayer,
  extendSegmentToBoundary,
  filletCorner,
  findConnectedContourIds,
  findSegmentById,
  findSnapPoint,
  getSegmentMetrics,
  groupSegments,
  hitTestDocument,
  hitTestMarquee,
  joinAdjacentSegments,
  mergeDocumentInto,
  mirrorSegments,
  moveSegments,
  moveSegmentsToLayer,
  pointAtDistance,
  pushHistory,
  polygonFlatToFlatToRadius,
  polygonRadiusToFlatToFlat,
  redoHistory,
  renameShapeGroup,
  resolveClickSelectionIds,
  rotateSegments,
  sanitizeParametricShape,
  scaleSegments,
  scaleSelectionToSize,
  setLayerElevation,
  setLayerRole,
  setPointMetadata,
  setPointPosition,
  setArcCenter,
  setArcRadius,
  setArcSweepAngle,
  setBezierPoint,
  setLineAngle,
  setLineLength,
  setSplineControlPoint,
  toggleSplineClosed,
  trimSegmentAtPoint,
  undoHistory,
  ungroupSegments,
  updateCornerFeature,
  updateShapeObject,
} from './index';

describe('@kmxcnc/cad-editor', () => {
  it('creates lines, computes metrics, and updates exact line length with anchors', () => {
    const line = createLineSegment({ x: 10, y: 20 }, { x: 40, y: 20 }, 'sketch');
    let doc = addSegmentsToLayer(createEmptyDocument(false), 'sketch', [line], 'Sketch');

    const m0 = getSegmentMetrics(line);
    expect(m0.type).toBe('line');
    if (m0.type === 'line') {
      expect(m0.length2d).toBeCloseTo(30, 6);
      expect(m0.angleDeg).toBeCloseTo(0, 6);
    }

    // Set length to 50 keeping start fixed
    doc = setLineLength(doc, line.id!, 50, 'start');
    const updated1 = findSegmentById(doc, line.id!)!.segment;
    expect(updated1.start.x).toBeCloseTo(10, 6);
    expect(updated1.end.x).toBeCloseTo(60, 6);

    // Set length to 20 keeping center fixed (center was x=35)
    doc = setLineLength(doc, line.id!, 20, 'center');
    const updated2 = findSegmentById(doc, line.id!)!.segment;
    expect(updated2.start.x).toBeCloseTo(25, 6);
    expect(updated2.end.x).toBeCloseTo(45, 6);

    // Set angle to 90 degrees keeping start fixed
    doc = setLineAngle(doc, line.id!, 90, 'start');
    const updated3 = findSegmentById(doc, line.id!)!.segment;
    expect(updated3.end.x).toBeCloseTo(25, 6);
    expect(updated3.end.y).toBeCloseTo(40, 6);
  });

  it('creates 3-point arcs and circles, and updates radius & center', () => {
    const arc = createArcFrom3Points({ x: 10, y: 0 }, { x: 0, y: 10 }, { x: -10, y: 0 }, 'sketch');
    expect(arc.type).toBe('arc');
    if (arc.type === 'arc') {
      expect(arc.center.x).toBeCloseTo(0, 6);
      expect(arc.center.y).toBeCloseTo(0, 6);
      expect(arc.clockwise).toBe(false);
    }

    const circle = createCircleSegment({ x: 50, y: 50 }, 15, 'sketch');
    let doc = addSegmentsToLayer(createEmptyDocument(false), 'sketch', [arc, circle], 'Sketch');

    const cm = getSegmentMetrics(circle);
    expect(cm.type).toBe('arc');
    if (cm.type === 'arc') {
      expect(cm.radius).toBeCloseTo(15, 6);
      expect(cm.isFullCircle).toBe(true);
      expect(cm.arcLength).toBeCloseTo(2 * Math.PI * 15, 5);
    }

    doc = setArcRadius(doc, circle.id!, 25);
    doc = setArcCenter(doc, circle.id!, 100, 80);
    const nextCircle = findSegmentById(doc, circle.id!)!.segment;
    const cm2 = getSegmentMetrics(nextCircle);
    if (cm2.type === 'arc') {
      expect(cm2.radius).toBeCloseTo(25, 6);
      expect(cm2.center.x).toBeCloseTo(100, 6);
      expect(cm2.center.y).toBeCloseTo(80, 6);
    }
  });

  it('performs hit testing, marquee selection, and snapping', () => {
    const rectSegs = createRectSegments({ x: 0, y: 0 }, { x: 40, y: 20 }, 'sketch');
    const circle = createCircleSegment({ x: 20, y: 10 }, 5, 'sketch');
    const doc = addSegmentsToLayer(createEmptyDocument(false), 'sketch', [...rectSegs, circle]);

    const hit = hitTestDocument(doc, { x: 20, y: 0.4 }, 1.5);
    expect(hit).not.toBeNull();
    expect(hit!.segmentId).toBe(rectSegs[0]!.id);

    const marquee = hitTestMarquee(doc, { x: 14, y: 4 }, { x: 26, y: 16 });
    expect(marquee).toContain(circle.id);
    // Window (L->R) excludes rect edges that extend outside the marquee
    expect(marquee).not.toContain(rectSegs[0]!.id);
    // Crossing (R->L) includes partially overlapping rect edges
    const crossing = hitTestMarquee(doc, { x: 26, y: 16 }, { x: 14, y: -1 });
    expect(crossing).toContain(circle.id);
    expect(crossing).toContain(rectSegs[0]!.id);

    // Double-click loop select on one edge of rectangle selects all 4 edges (and not the separate circle)
    const connected = findConnectedContourIds(doc, rectSegs[0]!.id!);
    expect(connected).toHaveLength(4);
    expect(connected).not.toContain(circle.id);

    // Endpoint snap beats grid
    const epSnap = findSnapPoint(doc, { x: 39.2, y: 19.3 }, { ...DEFAULT_SNAP_OPTIONS, snapRadiusMm: 2 });
    expect(epSnap.kind).toBe('endpoint');
    expect(epSnap.point.x).toBeCloseTo(40, 6);
    expect(epSnap.point.y).toBeCloseTo(20, 6);

    // Center snap on circle
    const cSnap = findSnapPoint(doc, { x: 20.5, y: 9.8 }, { ...DEFAULT_SNAP_OPTIONS, snapRadiusMm: 2 });
    expect(cSnap.kind).toBe('center');
    expect(cSnap.point.x).toBeCloseTo(20, 6);
    expect(cSnap.point.y).toBeCloseTo(10, 6);

    // Grid snap when away from objects
    const gSnap = findSnapPoint(doc, { x: 101.2, y: 98.9 }, { ...DEFAULT_SNAP_OPTIONS, gridStepMm: 5, snapRadiusMm: 2 });
    expect(gSnap.kind).toBe('grid');
    expect(gSnap.point.x).toBe(100);
    expect(gSnap.point.y).toBe(100);
  });

  it('moves, rotates, scales to target size, duplicates, deletes, and merges documents', () => {
    const rect = createRectSegments({ x: 0, y: 0 }, { x: 20, y: 10 }, 'base');
    let doc = addSegmentsToLayer(createEmptyDocument(false), 'base', rect, 'Base');
    const ids = new Set(rect.map((s) => s.id!));

    doc = scaleSelectionToSize(doc, ids, 60, undefined, true);
    expect(doc.bounds.max.x - doc.bounds.min.x).toBeCloseTo(60, 5);
    expect(doc.bounds.max.y - doc.bounds.min.y).toBeCloseTo(30, 5);

    doc = moveSegments(doc, ids, 10, 5);
    expect(doc.bounds.min.x).toBeCloseTo(10, 5);
    expect(doc.bounds.min.y).toBeCloseTo(5, 5);

    doc = rotateSegments(doc, ids, 90);
    expect(doc.bounds.max.x - doc.bounds.min.x).toBeCloseTo(30, 5);
    expect(doc.bounds.max.y - doc.bounds.min.y).toBeCloseTo(60, 5);

    const { doc: dupDoc, newIds } = duplicateSegments(doc, ids, 50, 0);
    expect(newIds).toHaveLength(4);
    expect(dupDoc.layers[0]!.segments).toHaveLength(8);

    const afterDelete = deleteSegments(dupDoc, new Set(newIds));
    expect(afterDelete.layers[0]!.segments).toHaveLength(4);

    // Merge another doc
    const extra = addSegmentsToLayer(
      createEmptyDocument(false),
      'holes',
      [createCircleSegment({ x: 5, y: 5 }, 2, 'holes')],
      'Holes',
    );
    const merged = mergeDocumentInto(afterDelete, extra, { layerNamePrefix: 'Gen', offset: { x: 100, y: 0 } });
    expect(merged.doc.layers).toHaveLength(2);
    expect(merged.addedSegmentIds).toHaveLength(1);
    expect(merged.doc.layers[1]!.name).toBe('Gen · Holes');
  });

  it('supports ortho constraint, exact distance helper, and undo/redo history', () => {
    const ortho = applyOrthoConstraint({ x: 0, y: 0 }, { x: 10, y: 1 });
    expect(ortho.y).toBeCloseTo(0, 6);

    const pt = pointAtDistance({ x: 0, y: 0 }, { x: 3, y: 4 }, 10);
    expect(pt.x).toBeCloseTo(6, 6);
    expect(pt.y).toBeCloseTo(8, 6);

    let h = createHistory(1);
    expect(canUndo(h)).toBe(false);
    h = pushHistory(h, 2);
    h = pushHistory(h, 3);
    expect(canUndo(h)).toBe(true);
    h = undoHistory(h);
    expect(h.present).toBe(2);
    expect(canRedo(h)).toBe(true);
    h = redoHistory(h);
    expect(h.present).toBe(3);
  });

  it('keeps IgmShapeObject in sync on add, move, update, detach, and delete', () => {
    const circle = createCircleSegment({ x: 20, y: 30 }, 10, 'features');
    const added = addShapeToLayer(
      createEmptyDocument(false),
      'features',
      {
        id: 'shape-1',
        name: 'Circle Ø20',
        shape: { kind: 'circle', centerX: 20, centerY: 30, diameter: 20 },
      },
      [circle],
      'Features',
    );
    let doc = added.doc;
    expect(doc.layers[0]!.shapes).toHaveLength(1);
    expect(doc.layers[0]!.segments[0]!.shapeId).toBe('shape-1');

    // Moving all segments of shape-1 shifts its shape center
    doc = moveSegments(doc, new Set(added.segmentIds), 15, -5);
    expect(doc.layers[0]!.shapes![0]!.shape).toEqual({
      kind: 'circle',
      centerX: 35,
      centerY: 25,
      diameter: 20,
    });

    // Updating shape-1 regenerates its segments & name
    const bigger = createCircleSegment({ x: 35, y: 25 }, 20, 'features');
    const updated = updateShapeObject(
      doc,
      'shape-1',
      { kind: 'circle', centerX: 35, centerY: 25, diameter: 40 },
      [bigger],
      'Circle Ø40',
    );
    expect(updated.segmentIds).toHaveLength(1);
    expect(updated.doc.layers[0]!.shapes![0]!.name).toBe('Circle Ø40');
    expect(updated.doc.layers[0]!.shapes![0]!.shape).toEqual({
      kind: 'circle',
      centerX: 35,
      centerY: 25,
      diameter: 40,
    });

    // Detaching removes shape metadata while keeping geometry
    const detached = detachShapeObject(updated.doc, 'shape-1');
    expect(detached.layers[0]!.shapes).toBeUndefined();
    expect(detached.layers[0]!.segments).toHaveLength(1);
    expect(detached.layers[0]!.segments[0]!.shapeId).toBeUndefined();

    // Deleting shape removes both shape metadata and its segments
    const deleted = deleteShapeObject(updated.doc, 'shape-1');
    expect(deleted.layers[0]!.shapes).toBeUndefined();
    expect(deleted.layers[0]!.segments).toHaveLength(0);

    // Moving all segments of a shape to another layer moves the IgmShapeObject with it (no empty orphan left behind)
    const movedDoc = moveSegmentsToLayer(updated.doc, new Set(updated.segmentIds), 'holes');
    const oldLayer = movedDoc.layers.find((l) => l.id === 'features')!;
    const newLayer = movedDoc.layers.find((l) => l.id === 'holes')!;
    expect(oldLayer.segments).toHaveLength(0);
    expect(oldLayer.shapes).toBeUndefined();
    expect(newLayer.segments).toHaveLength(1);
    expect(newLayer.segments[0]!.shapeId).toBe('shape-1');
    expect(newLayer.shapes).toHaveLength(1);
    expect(newLayer.shapes![0]!.id).toBe('shape-1');

    // Moving only a subset of a multi-segment shape detaches the moved segment and keeps the shape on source layer
    const rectSegs = createRectSegments({ x: 0, y: 0 }, { x: 20, y: 10 }, 'features');
    const withRect = addShapeToLayer(
      createEmptyDocument(false),
      'features',
      {
        id: 'rect-1',
        name: 'Rect 20×10',
        shape: { kind: 'rect', centerX: 10, centerY: 5, lengthX: 20, widthY: 10, cornerRadius: 0 },
      },
      rectSegs,
      'Features',
    );
    const partialMoved = moveSegmentsToLayer(
      withRect.doc,
      new Set([withRect.segmentIds[0]!]),
      'other',
    );
    const rectSrc = partialMoved.layers.find((l) => l.id === 'features')!;
    const rectDst = partialMoved.layers.find((l) => l.id === 'other')!;
    expect(rectSrc.segments).toHaveLength(3);
    expect(rectSrc.shapes).toHaveLength(1);
    expect(rectDst.segments).toHaveLength(1);
    expect(rectDst.segments[0]!.shapeId).toBeUndefined();
    expect(rectDst.shapes).toBeUndefined();
  });

  it('creates and edits Bezier and Spline control points with hit-testing and metrics', () => {
    const bez = createBezierSegment(
      { x: 0, y: 0 },
      { x: 10, y: 20 },
      { x: 30, y: 20 },
      { x: 40, y: 0 },
      'curves',
    );
    const spl = createSplineSegment(
      [
        { x: 0, y: 30 },
        { x: 15, y: 45 },
        { x: 30, y: 25 },
        { x: 45, y: 40 },
      ],
      'curves',
      3,
      false,
    );

    let doc = addSegmentsToLayer(createEmptyDocument(false), 'curves', [bez, spl], 'Curves');

    // Hit-test midpoint of cubic Bezier at (20, 15)
    const hit = hitTestDocument(doc, { x: 20, y: 15.2 }, 1.0);
    expect(hit).not.toBeNull();
    expect(hit!.segmentId).toBe(bez.id);

    // Edit Bezier control point cp1
    doc = setBezierPoint(doc, bez.id!, 'cp1', { x: 10, y: 40 });
    const editedBez = findSegmentById(doc, bez.id!)!.segment;
    expect(editedBez.type).toBe('bezier');
    if (editedBez.type === 'bezier') {
      expect(editedBez.cp1.y).toBeCloseTo(40, 6);
    }

    // Edit Spline control point P1 and toggle closed
    doc = setSplineControlPoint(doc, spl.id!, 0, { x: 5, y: 35 });
    doc = toggleSplineClosed(doc, spl.id!);
    const editedSpl = findSegmentById(doc, spl.id!)!.segment;
    expect(editedSpl.type).toBe('spline');
    if (editedSpl.type === 'spline') {
      expect(editedSpl.controlPoints[0]!.x).toBeCloseTo(5, 6);
      expect(editedSpl.start.x).toBeCloseTo(5, 6);
      expect(editedSpl.closed).toBe(true);
      expect(editedSpl.end.x).toBeCloseTo(5, 6);
      expect(editedSpl.end.y).toBeCloseTo(35, 6);
    }

    const m = getSegmentMetrics(editedBez);
    expect(m.type).toBe('bezier');
    if (m.type === 'bezier') {
      expect(m.length).toBeGreaterThan(45);
    }
  });

  it('applies first-class fillet and chamfer corners and updates them parametrically', () => {
    // 40 x 30 rectangle
    const rect = createRectSegments({ x: 0, y: 0 }, { x: 40, y: 30 }, 'part');
    let doc = addSegmentsToLayer(createEmptyDocument(false), 'part', rect, 'Part');

    // Fillet bottom-right corner (seg 0 -> seg 1) with R5
    const fRes = filletCorner(doc, rect[0]!.id!, rect[1]!.id!, 5);
    expect(fRes.cornerSegmentId).not.toBeNull();
    doc = fRes.doc;
    const filletSeg = findSegmentById(doc, fRes.cornerSegmentId!)!.segment;
    expect(filletSeg.type).toBe('arc');
    if (filletSeg.type === 'arc') {
      expect(filletSeg.cornerFeature).toEqual({
        kind: 'fillet',
        radius: 5,
        cornerX: 40,
        cornerY: 0,
      });
      expect(filletSeg.start.x).toBeCloseTo(35, 5);
      expect(filletSeg.end.y).toBeCloseTo(5, 5);
    }

    // Parametrically update fillet radius from R5 -> R8
    doc = updateCornerFeature(doc, fRes.cornerSegmentId!, 8);
    const updatedFillet = findSegmentById(doc, fRes.cornerSegmentId!)!.segment;
    expect(updatedFillet.type).toBe('arc');
    if (updatedFillet.type === 'arc') {
      expect(updatedFillet.cornerFeature?.kind).toBe('fillet');
      expect(updatedFillet.start.x).toBeCloseTo(32, 5);
      expect(updatedFillet.end.y).toBeCloseTo(8, 5);
    }

    // Chamfer top-right corner (seg 1 -> seg 2) with 4 mm
    const cRes = chamferCorner(doc, rect[1]!.id!, rect[2]!.id!, 4);
    expect(cRes.cornerSegmentId).not.toBeNull();
    doc = cRes.doc;
    const chamferSeg = findSegmentById(doc, cRes.cornerSegmentId!)!.segment;
    expect(chamferSeg.type).toBe('line');
    if (chamferSeg.type === 'line') {
      expect(chamferSeg.cornerFeature).toEqual({
        kind: 'chamfer',
        size: 4,
        cornerX: 40,
        cornerY: 30,
      });
      expect(chamferSeg.start.y).toBeCloseTo(26, 5);
      expect(chamferSeg.end.x).toBeCloseTo(36, 5);
    }

    // Parametrically update chamfer size from 4 -> 6 mm
    doc = updateCornerFeature(doc, cRes.cornerSegmentId!, 6);
    const updatedChamfer = findSegmentById(doc, cRes.cornerSegmentId!)!.segment;
    expect(updatedChamfer.type).toBe('line');
    if (updatedChamfer.type === 'line') {
      expect(updatedChamfer.start.y).toBeCloseTo(24, 5);
      expect(updatedChamfer.end.x).toBeCloseTo(34, 5);
    }
  });

  it('mirrors CAD geometry across X, Y, and arbitrary lines with optional keepOriginal', () => {
    const line = createLineSegment({ x: 10, y: 0 }, { x: 20, y: 10 }, 'sym');
    const arc = createArcFrom3Points({ x: 20, y: 10 }, { x: 25, y: 5 }, { x: 20, y: 0 }, 'sym');
    let doc = addSegmentsToLayer(createEmptyDocument(false), 'sym', [line, arc], 'Sym');

    // Mirror copy across x = 0 (creates symmetric left half)
    const { doc: mirroredDoc, mirroredIds } = mirrorSegments(
      doc,
      new Set([line.id!, arc.id!]),
      { axis: 'x', pivot: { x: 0, y: 0 }, keepOriginal: true },
    );
    expect(mirroredIds).toHaveLength(2);
    expect(mirroredDoc.layers[0]!.segments).toHaveLength(4);
    const mirLine = findSegmentById(mirroredDoc, mirroredIds[0]!)!.segment;
    expect(mirLine.start.x).toBeCloseTo(-10, 5);
    expect(mirLine.end.x).toBeCloseTo(-20, 5);
    const mirArc = findSegmentById(mirroredDoc, mirroredIds[1]!)!.segment;
    expect(mirArc.type).toBe('arc');
    if (mirArc.type === 'arc' && arc.type === 'arc') {
      expect(mirArc.clockwise).toBe(!arc.clockwise);
    }

    // In-place mirror across y = x diagonal line
    const { doc: diagDoc } = mirrorSegments(doc, new Set([line.id!]), {
      axis: { p1: { x: 0, y: 0 }, p2: { x: 10, y: 10 } },
      keepOriginal: false,
    });
    const diagLine = findSegmentById(diagDoc, line.id!)!.segment;
    expect(diagLine.start.x).toBeCloseTo(0, 5);
    expect(diagLine.start.y).toBeCloseTo(10, 5);
    expect(diagLine.end.x).toBeCloseTo(10, 5);
    expect(diagLine.end.y).toBeCloseTo(20, 5);
  });

  it('groups/ungroups via shapeId, joins collinear lines, trims/extends, and snaps to intersections', () => {
    // 1. Group & Ungroup
    const l1 = createLineSegment({ x: 0, y: 0 }, { x: 10, y: 0 }, 'g');
    const l2 = createLineSegment({ x: 10, y: 0 }, { x: 25, y: 0 }, 'g');
    const l3 = createLineSegment({ x: 25, y: 0 }, { x: 25, y: 15 }, 'g');
    let doc = addSegmentsToLayer(createEmptyDocument(false), 'g', [l1, l2, l3], 'G');

    const grouped = groupSegments(doc, new Set([l1.id!, l2.id!, l3.id!]));
    expect(grouped.groupId).not.toBeNull();
    doc = grouped.doc;
    expect(doc.layers[0]!.groups).toHaveLength(1);
    expect(doc.layers[0]!.segments.every((s) => s.groupId === grouped.groupId)).toBe(true);

    // 2. Join collinear adjacent lines (l1 + l2 -> single 25 mm line, preserving shared groupId)
    const joined = joinAdjacentSegments(doc, new Set([l1.id!, l2.id!, l3.id!]));
    expect(joined.mergedCount).toBe(1);
    doc = joined.doc;
    expect(doc.layers[0]!.segments).toHaveLength(2);
    expect(doc.layers[0]!.segments.every((s) => s.groupId === grouped.groupId)).toBe(true);

    // Ungroup clears groupId and removes empty group
    doc = ungroupSegments(doc, new Set(joined.resultIds));
    expect(doc.layers[0]!.groups).toBeUndefined();
    expect(doc.layers[0]!.segments.every((s) => s.groupId === undefined)).toBe(true);

    // 3. Intersection Osnap + Trim + Extend
    const horiz = createLineSegment({ x: 0, y: 10 }, { x: 30, y: 10 }, 'te');
    const vert = createLineSegment({ x: 15, y: 0 }, { x: 15, y: 20 }, 'te');
    const shortLine = createLineSegment({ x: 5, y: 5 }, { x: 10, y: 5 }, 'te');
    let teDoc = addSegmentsToLayer(createEmptyDocument(false), 'te', [horiz, vert, shortLine], 'TE');

    // Intersection Osnap at (15, 10)
    const ixSnap = findSnapPoint(teDoc, { x: 15.3, y: 9.7 }, { ...DEFAULT_SNAP_OPTIONS, snapRadiusMm: 2 });
    expect(ixSnap.kind).toBe('intersection');
    expect(ixSnap.point.x).toBeCloseTo(15, 5);
    expect(ixSnap.point.y).toBeCloseTo(10, 5);

    // Trim right tail of horiz at click (25, 10) -> trims end to x = 15
    const trimRes = trimSegmentAtPoint(teDoc, horiz.id!, { x: 25, y: 10 });
    expect(trimRes.trimmed).toBe(true);
    teDoc = trimRes.doc;
    const trimmedHoriz = findSegmentById(teDoc, horiz.id!)!.segment;
    expect(trimmedHoriz.end.x).toBeCloseTo(15, 5);

    // Extend right end of shortLine (5,5)->(10,5) to meet vert at x = 15
    const extRes = extendSegmentToBoundary(teDoc, shortLine.id!, { x: 9.5, y: 5 });
    expect(extRes.extended).toBe(true);
    teDoc = extRes.doc;
    const extendedShort = findSegmentById(teDoc, shortLine.id!)!.segment;
    expect(extendedShort.end.x).toBeCloseTo(15, 5);
    expect(extendedShort.end.y).toBeCloseTo(5, 5);
  });

  it('inherits shapeId in filletCorner/chamferCorner and auto-detaches IgmShapeObject into a group on individual edits', () => {
    // 1. Rect group (4 lines sharing groupId) -> fillet & chamfer inherit that groupId
    const rectSegs = createRectSegments({ x: 0, y: 0 }, { x: 40, y: 20 }, 'sketch');
    let doc = addSegmentsToLayer(createEmptyDocument(false), 'sketch', rectSegs, 'Sketch');
    const grouped = groupSegments(doc, new Set(rectSegs.map((s) => s.id!)));
    const sharedGroupId = grouped.groupId!;
    expect(sharedGroupId).toBeTruthy();
    doc = grouped.doc;
    const fRes = filletCorner(doc, rectSegs[0]!.id!, rectSegs[1]!.id!, 4);
    expect(fRes.cornerSegmentId).toBeTruthy();
    doc = fRes.doc;
    const filletSeg = findSegmentById(doc, fRes.cornerSegmentId!)!.segment;
    expect(filletSeg.groupId).toBe(sharedGroupId);

    const cRes = chamferCorner(doc, rectSegs[2]!.id!, rectSegs[3]!.id!, 3);
    expect(cRes.cornerSegmentId).toBeTruthy();
    doc = cRes.doc;
    const chamferSeg = findSegmentById(doc, cRes.cornerSegmentId!)!.segment;
    expect(chamferSeg.groupId).toBe(sharedGroupId);
    expect(doc.layers[0]!.segments.every((s) => s.groupId === sharedGroupId)).toBe(true);

    // 2. Parametric IgmShapeObject -> filleting one corner drops the parametric recipe while keeping shapeId group
    const rectLines = [
      createLineSegment({ x: 0, y: 0 }, { x: 40, y: 0 }, 'p'),
      createLineSegment({ x: 40, y: 0 }, { x: 40, y: 20 }, 'p'),
      createLineSegment({ x: 40, y: 20 }, { x: 0, y: 20 }, 'p'),
      createLineSegment({ x: 0, y: 20 }, { x: 0, y: 0 }, 'p'),
    ];
    const added = addShapeToLayer(
      createEmptyDocument(false),
      'p',
      {
        id: 'rect-param-1',
        name: 'Rect 40×20',
        shape: { kind: 'rect', centerX: 20, centerY: 10, lengthX: 40, widthY: 20, cornerRadius: 0 },
      },
      rectLines,
      'P',
    );
    expect(added.doc.layers[0]!.shapes).toHaveLength(1);

    const paramFillet = filletCorner(added.doc, added.segmentIds[0]!, added.segmentIds[1]!, 5);
    expect(paramFillet.cornerSegmentId).toBeTruthy();
    expect(paramFillet.doc.layers[0]!.shapes).toBeUndefined();
    expect(paramFillet.doc.layers[0]!.segments).toHaveLength(5);
    expect(paramFillet.doc.layers[0]!.segments.every((s) => s.shapeId === 'rect-param-1')).toBe(true);

    // 3. Deleting a single edge of an IgmShapeObject drops the parametric recipe while keeping remaining lines grouped
    const afterDelete = deleteSegments(added.doc, new Set([added.segmentIds[0]!]));
    expect(afterDelete.layers[0]!.shapes).toBeUndefined();
    expect(afterDelete.layers[0]!.segments).toHaveLength(3);
    expect(afterDelete.layers[0]!.segments.every((s) => s.shapeId === 'rect-param-1')).toBe(true);
  });

  it('syncs IgmShapeObject on preserving transforms and auto-detaches to group on non-preserving transforms', () => {
    const rectLines = [
      createLineSegment({ x: 0, y: 0 }, { x: 40, y: 0 }, 't'),
      createLineSegment({ x: 40, y: 0 }, { x: 40, y: 20 }, 't'),
      createLineSegment({ x: 40, y: 20 }, { x: 0, y: 20 }, 't'),
      createLineSegment({ x: 0, y: 20 }, { x: 0, y: 0 }, 't'),
    ];
    const added = addShapeToLayer(
      createEmptyDocument(false),
      't',
      {
        id: 'rect-t',
        name: 'Rect 40×20',
        shape: { kind: 'rect', centerX: 20, centerY: 10, lengthX: 40, widthY: 20, cornerRadius: 0 },
      },
      rectLines,
      'T',
    );
    const allIds = new Set(added.segmentIds);

    // 1. 90° rotation preserves axis-aligned rect by swapping lengthX & widthY
    const rot90 = rotateSegments(added.doc, allIds, 90, { x: 20, y: 10 });
    expect(rot90.layers[0]!.shapes).toHaveLength(1);
    expect(rot90.layers[0]!.shapes![0]!.shape).toEqual({
      kind: 'rect',
      centerX: 20,
      centerY: 10,
      lengthX: 20,
      widthY: 40,
      cornerRadius: 0,
    });

    // 2. 30° rotation auto-detaches rect to shapeId group
    const rot30 = rotateSegments(added.doc, allIds, 30, { x: 20, y: 10 });
    expect(rot30.layers[0]!.shapes).toBeUndefined();
    expect(rot30.layers[0]!.segments.every((s) => s.shapeId === 'rect-t')).toBe(true);

    // 3. Non-uniform scale of sharp rect updates lengthX & widthY
    const scaled = scaleSegments(added.doc, allIds, 2, 1.5, { x: 0, y: 0 });
    expect(scaled.layers[0]!.shapes).toHaveLength(1);
    expect(scaled.layers[0]!.shapes![0]!.shape).toEqual({
      kind: 'rect',
      centerX: 40,
      centerY: 15,
      lengthX: 80,
      widthY: 30,
      cornerRadius: 0,
    });

    // 4. Mirror across X updates centerX; keepOriginal gives copy a fresh group shapeId
    const mirInPlace = mirrorSegments(added.doc, allIds, { axis: 'x', pivot: { x: 0, y: 0 } });
    expect(mirInPlace.doc.layers[0]!.shapes).toHaveLength(1);
    expect(mirInPlace.doc.layers[0]!.shapes![0]!.shape.centerX).toBeCloseTo(-20, 5);

    const mirCopy = mirrorSegments(added.doc, allIds, {
      axis: 'x',
      pivot: { x: 0, y: 0 },
      keepOriginal: true,
    });
    expect(mirCopy.doc.layers[0]!.shapes).toHaveLength(1);
    const copyShapeIds = new Set(
      mirCopy.mirroredIds.map((id) => findSegmentById(mirCopy.doc, id)!.segment.shapeId),
    );
    expect(copyShapeIds.size).toBe(1);
    expect(copyShapeIds.has('rect-t')).toBe(false);

    // 5. Polygon preserves angleDeg on rotate and radius on uniform scale
    const hexAdded = addShapeToLayer(
      createEmptyDocument(false),
      'h',
      {
        id: 'hex-1',
        name: 'Hexagon R10',
        shape: { kind: 'polygon', centerX: 0, centerY: 0, sides: 6, radius: 10, angleDeg: 0, cornerRadius: 2 },
      },
      [createLineSegment({ x: 10, y: 0 }, { x: 5, y: 8.66 }, 'h')],
      'H',
    );
    const hexIds = new Set(hexAdded.segmentIds);
    const hexRot = rotateSegments(hexAdded.doc, hexIds, 30, { x: 0, y: 0 });
    expect(hexRot.layers[0]!.shapes![0]!.shape).toMatchObject({ kind: 'polygon', angleDeg: 30 });
    const hexScale = scaleSegments(hexRot, hexIds, 2, 2, { x: 0, y: 0 });
    expect(hexScale.layers[0]!.shapes![0]!.shape).toMatchObject({
      kind: 'polygon',
      radius: 20,
      cornerRadius: 4,
    });
  });

  it('updates layer elevationZ and toggles reference/geometry layer role', () => {
    let doc = addSegmentsToLayer(
      createEmptyDocument(false),
      'clamps',
      [createLineSegment({ x: 0, y: 0 }, { x: 20, y: 0 }, 'clamps')],
      'Clamps',
    );
    doc = setLayerElevation(doc, 'clamps', 15);
    expect(doc.layers[0]!.elevationZ).toBe(15);
    doc = setLayerRole(doc, 'clamps', 'reference');
    expect(doc.layers[0]!.role).toBe('reference');
    doc = setLayerRole(doc, 'clamps', 'geometry');
    expect(doc.layers[0]!.role).toBeUndefined();
    doc = setLayerElevation(doc, 'clamps', undefined);
    expect(doc.layers[0]!.elevationZ).toBeUndefined();
  });

  it('creates, hit-tests, snaps, edits, and transforms first-class PointSegments', () => {
    const p1 = createPointSegment({ x: 10, y: 20 }, 'drill-pts', { diameter: 5, label: 'M6' });
    let doc = addSegmentsToLayer(createEmptyDocument(false), 'drill-pts', [p1], 'Drill Points');

    const hit = hitTestDocument(doc, { x: 10.4, y: 20.2 }, 1.0);
    expect(hit?.segmentId).toBe(p1.id);

    const snap = findSnapPoint(doc, { x: 10.3, y: 19.8 }, DEFAULT_SNAP_OPTIONS);
    expect(['endpoint', 'center']).toContain(snap.kind);
    expect(snap.point).toEqual({ x: 10, y: 20 });

    doc = setPointPosition(doc, p1.id!, 15, 25, -2);
    doc = setPointMetadata(doc, p1.id!, { diameter: 6.5, label: 'Dowel' });
    const edited = findSegmentById(doc, p1.id!)!.segment;
    expect(edited.type).toBe('point');
    if (edited.type === 'point') {
      expect(edited.start).toEqual({ x: 15, y: 25, z: -2 });
      expect(edited.end).toEqual({ x: 15, y: 25, z: -2 });
      expect(edited.diameter).toBe(6.5);
      expect(edited.label).toBe('Dowel');
    }

    doc = moveSegments(doc, new Set([p1.id!]), 5, -5);
    expect(findSegmentById(doc, p1.id!)!.segment.start).toMatchObject({ x: 20, y: 20 });

    const { doc: dupDoc, newIds } = duplicateSegments(doc, new Set([p1.id!]), 10, 0);
    expect(newIds).toHaveLength(1);
    expect(findSegmentById(dupDoc, newIds[0]!)!.segment.start).toMatchObject({ x: 30, y: 20 });
  });

  it('snaps to exact tangent points on circles from an anchor point', () => {
    // Circle at (20, 0) with R = 10; from anchor (0, 0), d = 20, cos(phi) = 10/20 = 0.5 => phi = 60°
    // Exact tangent points: (20 - 10*cos(60°), ±10*sin(60°)) = (15, ±8.66025)
    const circle = createCircleSegment({ x: 20, y: 0 }, 10, 'c');
    const doc = addSegmentsToLayer(createEmptyDocument(false), 'c', [circle], 'C');

    const snap = findSnapPoint(
      doc,
      { x: 15.3, y: 8.4 },
      { ...DEFAULT_SNAP_OPTIONS, anchorPoint: { x: 0, y: 0 }, snapRadiusMm: 2 },
    );
    expect(snap.kind).toBe('tangent');
    expect(snap.point.x).toBeCloseTo(15, 4);
    expect(snap.point.y).toBeCloseTo(Math.sqrt(75), 4);
  });

  it('supports hierarchical nested IgmGroupObjects preserving parametric shapes, ungrouping outer only, and moving across layers', () => {
    // 1. Add a parametric Rect and a parametric Polygon on layer 'src'
    const rectSegs = createRectSegments({ x: 0, y: 0 }, { x: 20, y: 10 }, 'src');
    let { doc, shapeId: rectId, segmentIds: rectIds } = addShapeToLayer(
      createEmptyDocument(false),
      'src',
      {
        id: 'rect-1',
        name: 'Rect 20×10',
        shape: { kind: 'rect', centerX: 10, centerY: 5, lengthX: 20, widthY: 10, cornerRadius: 0 },
      },
      rectSegs,
      'Source',
    );
    const polySegs = createRectSegments({ x: 30, y: 0 }, { x: 40, y: 10 }, 'src');
    const addedPoly = addShapeToLayer(
      doc,
      'src',
      {
        id: 'hex-1',
        name: 'Hexagon',
        shape: { kind: 'polygon', centerX: 35, centerY: 5, sides: 6, radius: 5, angleDeg: 0, cornerRadius: 0 },
      },
      polySegs,
      'Source',
    );
    doc = addedPoly.doc;
    const polyId = addedPoly.shapeId;
    const polyIds = addedPoly.segmentIds;

    // 2. Group Rect + Polygon -> BOTH parametric shapes must remain intact with shape.groupId = g1
    const g1Res = groupSegments(doc, new Set([...rectIds, ...polyIds]), 'Inner Group');
    expect(g1Res.groupId).toBeTruthy();
    doc = g1Res.doc;
    const g1Id = g1Res.groupId!;
    expect(doc.layers[0]!.shapes).toHaveLength(2);
    expect(doc.layers[0]!.shapes!.every((s) => s.groupId === g1Id)).toBe(true);
    expect(doc.layers[0]!.groups).toEqual([{ id: g1Id, name: 'Inner Group' }]);
    // Parametric segment shapeIds must NOT be overwritten
    expect(rectIds.every((id) => findSegmentById(doc, id)!.segment.shapeId === rectId)).toBe(true);
    expect(polyIds.every((id) => findSegmentById(doc, id)!.segment.shapeId === polyId)).toBe(true);

    // 3. Add a loose point and nest Inner Group + Point into an Outer Group
    const pt = createPointSegment({ x: 50, y: 5 }, 'src', { diameter: 6 });
    doc = addSegmentsToLayer(doc, 'src', [pt], 'Source');
    const g2Res = groupSegments(doc, new Set([...rectIds, ...polyIds, pt.id!]), 'Outer Group');
    expect(g2Res.groupId).toBeTruthy();
    doc = g2Res.doc;
    const g2Id = g2Res.groupId!;
    const innerGroup = doc.layers[0]!.groups!.find((g) => g.id === g1Id)!;
    expect(innerGroup.parentGroupId).toBe(g2Id);
    expect(findSegmentById(doc, pt.id!)!.segment.groupId).toBe(g2Id);

    // 4. Rename Outer Group & move to a new layer -> groups, shapes, and segments all move together
    doc = renameShapeGroup(doc, 'src', g2Id, 'Assembly A');
    expect(doc.layers[0]!.groups!.find((g) => g.id === g2Id)!.name).toBe('Assembly A');
    doc = ensureLayer(doc, 'dst', 'Dest');
    const allIds = [...rectIds, ...polyIds, pt.id!];
    doc = moveSegmentsToLayer(doc, new Set(allIds), 'dst');
    const srcLayer = doc.layers.find((l) => l.id === 'src')!;
    const dstLayer = doc.layers.find((l) => l.id === 'dst')!;
    expect(srcLayer.segments).toHaveLength(0);
    expect(srcLayer.shapes).toBeUndefined();
    expect(srcLayer.groups).toBeUndefined();
    expect(dstLayer.segments).toHaveLength(allIds.length);
    expect(dstLayer.shapes).toHaveLength(2);
    expect(dstLayer.groups).toHaveLength(2);

    // 5. Ungrouping ONLY the selected Inner Group dissolves Inner Group and promotes its shapes into Outer Group
    const afterSubUngroupDoc = ungroupSegments(doc, new Set([...rectIds, ...polyIds]));
    const afterSubUngroup = afterSubUngroupDoc.layers.find((l) => l.id === 'dst')!;
    expect(afterSubUngroup.groups).toEqual([{ id: g2Id, name: 'Assembly A' }]);
    expect(afterSubUngroup.shapes).toHaveLength(2);
    expect(afterSubUngroup.shapes!.every((s) => s.groupId === g2Id)).toBe(true);
    expect(findSegmentById(afterSubUngroupDoc, pt.id!)!.segment.groupId).toBe(g2Id);

    // 5b. Grouping ONLY 2 of the 3 items inside Assembly A creates a sub-group INSIDE Assembly A
    //     and leaves the 3rd item (pt) untouched as a sibling inside Assembly A!
    const subGroupRes = groupSegments(afterSubUngroupDoc, new Set([...rectIds, ...polyIds]), 'Pair');
    expect(subGroupRes.groupId).toBeTruthy();
    const afterSubGroup = subGroupRes.doc.layers.find((l) => l.id === 'dst')!;
    const pairGroup = afterSubGroup.groups!.find((g) => g.id === subGroupRes.groupId)!;
    expect(pairGroup).toEqual({ id: subGroupRes.groupId, name: 'Pair', parentGroupId: g2Id });
    expect(afterSubGroup.shapes!.every((s) => s.groupId === subGroupRes.groupId)).toBe(true);
    expect(findSegmentById(subGroupRes.doc, pt.id!)!.segment.groupId).toBe(g2Id);

    // 6. Ungrouping the entire Outer Group dissolves ONLY Outer Group; Inner Group + both parametric shapes survive
    doc = ungroupSegments(doc, new Set(allIds));
    const afterUngroup = doc.layers.find((l) => l.id === 'dst')!;
    expect(afterUngroup.groups).toEqual([{ id: g1Id, name: 'Inner Group' }]);
    expect(afterUngroup.shapes).toHaveLength(2);
    expect(afterUngroup.shapes!.every((s) => s.groupId === g1Id)).toBe(true);
    expect(findSegmentById(doc, pt.id!)!.segment.groupId).toBeUndefined();
  });

  it('provides headless analyzeSelection, resolveClickSelectionIds, buildLayerHierarchy, and sanitizeParametricShape', () => {
    const rectSegs = createRectSegments({ x: 0, y: 0 }, { x: 20, y: 10 }, 'l1');
    let { doc, segmentIds: rectIds } = addShapeToLayer(
      createEmptyDocument(false),
      'l1',
      {
        id: 'rect-a',
        name: 'Rect A',
        shape: { kind: 'rect', centerX: 10, centerY: 5, lengthX: 20, widthY: 10, cornerRadius: 0 },
      },
      rectSegs,
      'Layer 1',
    );
    const pt = createPointSegment({ x: 30, y: 5 }, 'l1', { diameter: 5 });
    doc = addSegmentsToLayer(doc, 'l1', [pt], 'Layer 1');
    const grp = groupSegments(doc, new Set([...rectIds, pt.id!]), 'Bracket Group');
    doc = grp.doc;

    // 1. resolveClickSelectionIds selects whole group on plain click, single segment on isolate
    const plainClick = resolveClickSelectionIds(doc, 'l1', rectIds[0]!, false);
    expect(new Set(plainClick)).toEqual(new Set([...rectIds, pt.id!]));
    expect(resolveClickSelectionIds(doc, 'l1', rectIds[0]!, true)).toEqual([rectIds[0]!]);

    // 2. buildLayerHierarchy places the group at root with Rect A + Point inside
    const hierarchy = buildLayerHierarchy(doc.layers[0]!);
    expect(hierarchy.rootGroups).toHaveLength(1);
    expect(hierarchy.rootShapes).toHaveLength(0);
    expect(hierarchy.shapesByGroup.get(grp.groupId!) ?? []).toHaveLength(1);
    expect(hierarchy.looseSegsByGroup.get(grp.groupId!) ?? []).toHaveLength(1);

    // 3. analyzeSelection computes capabilities for group vs single parametric shape vs single point
    const grpAnalysis = analyzeSelection(doc, new Set(plainClick));
    expect(grpAnalysis.groupInfo.isSingleGroup).toBe(true);
    expect(grpAnalysis.groupInfo.singleGroupName).toBe('Bracket Group');
    expect(grpAnalysis.capabilities.canUngroup).toBe(true);
    expect(grpAnalysis.capabilities.canGroup).toBe(false);
    expect(grpAnalysis.capabilities.canCreateDrill).toBe(true);

    const ptAnalysis = analyzeSelection(doc, new Set([pt.id!]));
    expect(ptAnalysis.capabilities.canMove).toBe(true);
    expect(ptAnalysis.capabilities.canRotate).toBe(false);
    expect(ptAnalysis.capabilities.canCreateDrill).toBe(true);

    // 4. sanitizeParametricShape clamps oversized cornerRadius and polygon sides/flat-to-flat
    const clampedRect = sanitizeParametricShape({
      kind: 'rect',
      centerX: 0,
      centerY: 0,
      lengthX: 20,
      widthY: 10,
      cornerRadius: 99,
    });
    expect(clampedRect.kind === 'rect' && clampedRect.cornerRadius).toBe(5);

    const hexRadius = polygonFlatToFlatToRadius(20, 6);
    expect(polygonRadiusToFlatToFlat(hexRadius, 6)).toBeCloseTo(20, 6);
    const clampedPoly = sanitizeParametricShape({
      kind: 'polygon',
      centerX: 0,
      centerY: 0,
      sides: 2,
      radius: 10,
      angleDeg: 0,
      cornerRadius: 50,
    });
    expect(clampedPoly.kind === 'polygon' && clampedPoly.sides).toBe(3);
    expect(clampedPoly.kind === 'polygon' && clampedPoly.cornerRadius).toBeCloseTo(5, 5);
  });

  it('sets exact arc sweep angle with polarHint and preserves polarHint across move/rotate', () => {
    const arc = createArcFrom3Points({ x: 10, y: 0 }, { x: 0, y: 10 }, { x: -10, y: 0 }, 'a')!;
    let doc = addSegmentsToLayer(createEmptyDocument(false), 'a', [arc], 'A');
    doc = setArcSweepAngle(doc, arc.id!, 90);
    const updated = findSegmentById(doc, arc.id!)!.segment;
    expect(updated.type).toBe('arc');
    if (updated.type === 'arc') {
      expect(updated.end.x).toBeCloseTo(0, 4);
      expect(updated.end.y).toBeCloseTo(10, 4);
      expect(updated.polarHint).toEqual({ mode: 'incremental', angleDeg: 90 });
    }
    // Move & rotate preserve incremental polarHint
    doc = moveSegments(doc, new Set([arc.id!]), 5, 5);
    doc = rotateSegments(doc, new Set([arc.id!]), 45);
    const afterRot = findSegmentById(doc, arc.id!)!.segment;
    expect(afterRot.type === 'arc' && afterRot.polarHint).toEqual({ mode: 'incremental', angleDeg: 90 });
  });
});

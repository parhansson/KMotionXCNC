import React, { useEffect, useMemo, useState } from 'react';
import {
  Box,
  Copy,
  FlipHorizontal2,
  Move,
  RotateCw,
  Ruler,
  Trash2,
  Unlink,
} from 'lucide-react';
import type { IgmDocument, IgmParametricShape, IgmShapeObject } from '@kmxcnc/igm';
import {
  findSegmentById,
  getGroupSegmentIds,
  getOutermostGroupId,
  getSegmentDirectGroupId,
  getSelectedGroupIds,
  getSegmentMetrics,
  getSelectionBounds,
  type BezierHandleKey,
  type LineLengthAnchor,
  type Point2D,
} from '@kmxcnc/cad-editor';

export interface CadInspectorPanelProps {
  doc: IgmDocument;
  selectedIds: ReadonlySet<string>;
  onSetLineLength: (segmentId: string, lengthMm: number, anchor: LineLengthAnchor) => void;
  onSetLineAngle: (segmentId: string, angleDeg: number, anchor: LineLengthAnchor) => void;
  onSetLineEndpoints: (
    segmentId: string,
    start: { x?: number; y?: number },
    end: { x?: number; y?: number },
  ) => void;
  onSetPointPosition?: (segmentId: string, x: number, y: number, z?: number) => void;
  onSetPointMetadata?: (
    segmentId: string,
    patch: { diameter?: number | null; label?: string | null },
  ) => void;
  onSetArcRadius: (segmentId: string, radiusMm: number) => void;
  onSetArcCenter: (segmentId: string, cx: number, cy: number) => void;
  onToggleArcDirection: (segmentId: string) => void;
  onSetBezierPoint?: (segmentId: string, handle: BezierHandleKey, point: Point2D) => void;
  onSetSplineControlPoint?: (segmentId: string, index: number, point: Point2D) => void;
  onToggleSplineClosed?: (segmentId: string) => void;
  onUpdateCornerFeature?: (segmentId: string, newValue: number) => void;
  onMoveSelection: (dx: number, dy: number) => void;
  onStartMove2Pt?: () => void;
  onRotateSelection: (angleDeg: number, pivot?: Point2D) => void;
  onMirrorSelection?: (axis: 'x' | 'y', keepOriginal: boolean, pivot?: Point2D) => void;
  onStartMirrorLine?: (keepOriginal: boolean) => void;
  onGroupSelection?: () => void;
  onUngroupSelection?: () => void;
  onJoinCollinear?: () => void;
  onScaleSelectionToSize: (widthMm?: number, heightMm?: number, uniform?: boolean) => void;
  onDuplicateSelection: () => void;
  onMoveToLayer: (targetLayerId: string) => void;
  onCreatePocketOpFromSelection?: () => void;
  onCreateContourOpFromSelection?: () => void;
  onCreateDrillOpFromSelection?: () => void;
  onUpdateShapeObject?: (shapeId: string, shape: IgmParametricShape) => void;
  onDetachShapeObject?: (shapeId: string) => void;
  onSelectShapeSegments?: (shapeId: string) => void;
  onDeleteSelection: () => void;
}

function fmt(n: number): string {
  return Number.isFinite(n) ? n.toFixed(3).replace(/\.?0+$/, '') : '0';
}

export const CadInspectorPanel: React.FC<CadInspectorPanelProps> = ({
  doc,
  selectedIds,
  onSetLineLength,
  onSetLineAngle,
  onSetLineEndpoints,
  onSetPointPosition,
  onSetPointMetadata,
  onSetArcRadius,
  onSetArcCenter,
  onToggleArcDirection,
  onSetBezierPoint,
  onSetSplineControlPoint,
  onToggleSplineClosed,
  onUpdateCornerFeature,
  onMoveSelection,
  onStartMove2Pt,
  onRotateSelection,
  onMirrorSelection,
  onStartMirrorLine,
  onGroupSelection,
  onUngroupSelection,
  onJoinCollinear,
  onScaleSelectionToSize,
  onDuplicateSelection,
  onMoveToLayer,
  onCreatePocketOpFromSelection,
  onCreateContourOpFromSelection,
  onCreateDrillOpFromSelection,
  onUpdateShapeObject,
  onDetachShapeObject,
  onSelectShapeSegments,
  onDeleteSelection,
}) => {
  const singleId = selectedIds.size === 1 ? Array.from(selectedIds)[0]! : null;
  const singleEntry = useMemo(
    () => (singleId ? findSegmentById(doc, singleId) : null),
    [doc, singleId],
  );
  const singleMetrics = useMemo(
    () => (singleEntry ? getSegmentMetrics(singleEntry.segment) : null),
    [singleEntry],
  );
  const selBounds = useMemo(
    () => (selectedIds.size > 0 ? getSelectionBounds(doc, selectedIds) : null),
    [doc, selectedIds],
  );

  // Detect if all selected segments belong to a single IgmShapeObject
  const selectedShapeEntry = useMemo<{
    shapeObj: IgmShapeObject;
    segmentIds: string[];
  } | null>(() => {
    if (selectedIds.size === 0) return null;
    let foundShapeId: string | null = null;
    let foundLayer: (typeof doc.layers)[number] | null = null;
    for (const layer of doc.layers) {
      for (const seg of layer.segments) {
        if (!seg.id || !selectedIds.has(seg.id)) continue;
        if (!seg.shapeId) return null;
        if (foundShapeId && foundShapeId !== seg.shapeId) return null;
        foundShapeId = seg.shapeId;
        foundLayer = layer;
      }
    }
    if (!foundShapeId || !foundLayer?.shapes) return null;
    const shapeObj = foundLayer.shapes.find((s) => s.id === foundShapeId);
    if (!shapeObj) return null;
    const segmentIds = foundLayer.segments
      .filter((s) => s.shapeId === foundShapeId && s.id)
      .map((s) => s.id!);
    return { shapeObj, segmentIds };
  }, [doc.layers, selectedIds]);

  // Line form state
  const [anchor, setAnchor] = useState<LineLengthAnchor>('start');
  const [lengthInput, setLengthInput] = useState('');
  const [angleInput, setAngleInput] = useState('');
  const [sxInput, setSxInput] = useState('');
  const [syInput, setSyInput] = useState('');
  const [exInput, setExInput] = useState('');
  const [eyInput, setEyInput] = useState('');

  // Arc form state
  const [radiusInput, setRadiusInput] = useState('');
  const [diameterInput, setDiameterInput] = useState('');
  const [cxInput, setCxInput] = useState('');
  const [cyInput, setCyInput] = useState('');

  // Multi-selection transform state
  const [targetW, setTargetW] = useState('');
  const [targetH, setTargetH] = useState('');
  const [uniformScale, setUniformScale] = useState(true);
  const [moveDx, setMoveDx] = useState('0');
  const [moveDy, setMoveDy] = useState('0');
  const [rotDeg, setRotDeg] = useState('90');
  const [mirrorKeepOrig, setMirrorKeepOrig] = useState(false);

  useEffect(() => {
    if (singleEntry && singleMetrics?.type === 'line') {
      setLengthInput(fmt(singleMetrics.length2d));
      setAngleInput(fmt(singleMetrics.angleDeg));
      setSxInput(fmt(singleEntry.segment.start.x));
      setSyInput(fmt(singleEntry.segment.start.y));
      setExInput(fmt(singleEntry.segment.end.x));
      setEyInput(fmt(singleEntry.segment.end.y));
    } else if (singleEntry && singleMetrics?.type === 'arc') {
      setRadiusInput(fmt(singleMetrics.radius));
      setDiameterInput(fmt(singleMetrics.diameter));
      setCxInput(fmt(singleMetrics.center.x));
      setCyInput(fmt(singleMetrics.center.y));
    }
  }, [singleEntry, singleMetrics]);

  useEffect(() => {
    if (selBounds && !selBounds.empty) {
      setTargetW(fmt(selBounds.max.x - selBounds.min.x));
      setTargetH(fmt(selBounds.max.y - selBounds.min.y));
    }
  }, [selBounds]);

  const renderParametricShapeEditor = () => {
    if (!selectedShapeEntry || !onUpdateShapeObject) return null;
    const { shapeObj, segmentIds } = selectedShapeEntry;
    const shape = shapeObj.shape;
    const update = (next: IgmParametricShape) =>
      onUpdateShapeObject(shapeObj.id, next);
    const allShapeSelected =
      segmentIds.length > 0 && segmentIds.every((id) => selectedIds.has(id));

    return (
      <div className="space-y-2 rounded-md border border-cyan-500/35 bg-cyan-500/5 p-2.5">
        <div className="flex items-center justify-between gap-1.5">
          <span className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-cyan-300">
            <Box className="h-3.5 w-3.5" />
            {shape.kind === 'rect'
              ? 'Editable Rect Shape'
              : shape.kind === 'circle'
                ? 'Editable Circle Shape'
                : shape.kind === 'polygon'
                  ? 'Editable Polygon Shape'
                  : 'Editable Slot Shape'}
          </span>
          <div className="flex items-center gap-1">
            {onSelectShapeSegments && !allShapeSelected && (
              <button
                type="button"
                onClick={() => onSelectShapeSegments(shapeObj.id)}
                title="Select all segments of this shape"
                className="btn-workshop !min-h-5 !px-1.5 !text-[10px]"
              >
                Select All
              </button>
            )}
            {onDetachShapeObject && (
              <button
                type="button"
                onClick={() => onDetachShapeObject(shapeObj.id)}
                title="Detach parametric link and edit as free 2D geometry"
                className="btn-workshop !min-h-5 !px-1.5 !text-[10px] text-[var(--text-muted)]"
              >
                <Unlink className="h-3 w-3" />
              </button>
            )}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-1.5 text-[11px]">
          <label className="flex flex-col gap-0.5">
            <span className="text-[10px] text-[var(--text-secondary)]">Center X (mm)</span>
            <input
              type="number"
              step="any"
              value={Number(shape.centerX.toFixed(3))}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v)) update({ ...shape, centerX: v });
              }}
              className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular"
            />
          </label>
          <label className="flex flex-col gap-0.5">
            <span className="text-[10px] text-[var(--text-secondary)]">Center Y (mm)</span>
            <input
              type="number"
              step="any"
              value={Number(shape.centerY.toFixed(3))}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v)) update({ ...shape, centerY: v });
              }}
              className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular"
            />
          </label>

          {shape.kind === 'rect' && (
            <>
              <label className="flex flex-col gap-0.5">
                <span className="text-[10px] text-[var(--text-secondary)]">Length X (mm)</span>
                <input
                  type="number"
                  step="any"
                  min={0.1}
                  value={Number(shape.lengthX.toFixed(3))}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    if (Number.isFinite(v) && v > 0.05) {
                      const maxCr = Math.min(v, shape.widthY) / 2;
                      update({
                        ...shape,
                        lengthX: v,
                        cornerRadius: Math.min(shape.cornerRadius, maxCr),
                      });
                    }
                  }}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular"
                />
              </label>
              <label className="flex flex-col gap-0.5">
                <span className="text-[10px] text-[var(--text-secondary)]">Width Y (mm)</span>
                <input
                  type="number"
                  step="any"
                  min={0.1}
                  value={Number(shape.widthY.toFixed(3))}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    if (Number.isFinite(v) && v > 0.05) {
                      const maxCr = Math.min(shape.lengthX, v) / 2;
                      update({
                        ...shape,
                        widthY: v,
                        cornerRadius: Math.min(shape.cornerRadius, maxCr),
                      });
                    }
                  }}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular"
                />
              </label>
              <label className="col-span-2 flex flex-col gap-0.5">
                <span className="text-[10px] text-[var(--text-secondary)]">Corner Radius (mm)</span>
                <input
                  type="number"
                  step="any"
                  min={0}
                  max={Math.min(shape.lengthX, shape.widthY) / 2}
                  value={Number(shape.cornerRadius.toFixed(3))}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    if (Number.isFinite(v) && v >= 0) {
                      const maxCr = Math.min(shape.lengthX, shape.widthY) / 2;
                      update({ ...shape, cornerRadius: Math.min(v, maxCr) });
                    }
                  }}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular"
                />
              </label>
            </>
          )}

          {shape.kind === 'circle' && (
            <label className="col-span-2 flex flex-col gap-0.5">
              <span className="text-[10px] text-[var(--text-secondary)]">Diameter (mm)</span>
              <input
                type="number"
                step="any"
                min={0.1}
                value={Number(shape.diameter.toFixed(3))}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (Number.isFinite(v) && v > 0.05) update({ ...shape, diameter: v });
                }}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular"
              />
            </label>
          )}

          {shape.kind === 'polygon' && (() => {
            const n = Math.max(3, Math.round(shape.sides));
            const cosHalf = Math.cos(Math.PI / n);
            const flatToFlat = 2 * shape.radius * cosHalf;
            const maxCr = shape.radius * cosHalf;
            return (
              <>
                <label className="flex flex-col gap-0.5">
                  <span className="text-[10px] text-[var(--text-secondary)]">Sides</span>
                  <div className="flex items-center gap-1">
                    <input
                      type="number"
                      step={1}
                      min={3}
                      max={64}
                      value={n}
                      onChange={(e) => {
                        const v = Math.round(Number(e.target.value));
                        if (Number.isFinite(v) && v >= 3 && v <= 64) {
                          const nextMaxCr = shape.radius * Math.cos(Math.PI / v);
                          update({
                            ...shape,
                            sides: v,
                            cornerRadius: Math.min(shape.cornerRadius, nextMaxCr),
                          });
                        }
                      }}
                      className="min-w-0 flex-1 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular"
                    />
                    {[5, 6, 8].map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => {
                          const nextMaxCr = shape.radius * Math.cos(Math.PI / preset);
                          update({
                            ...shape,
                            sides: preset,
                            cornerRadius: Math.min(shape.cornerRadius, nextMaxCr),
                          });
                        }}
                        className={`rounded px-1 py-0.5 font-mono text-[10px] ${
                          n === preset
                            ? 'bg-cyan-500/30 text-cyan-200'
                            : 'bg-[var(--bg-input)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {preset}
                      </button>
                    ))}
                  </div>
                </label>
                <label className="flex flex-col gap-0.5">
                  <span className="text-[10px] text-[var(--text-secondary)]">Angle (°)</span>
                  <input
                    type="number"
                    step="any"
                    value={Number(shape.angleDeg.toFixed(2))}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      if (Number.isFinite(v)) update({ ...shape, angleDeg: v });
                    }}
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular"
                  />
                </label>
                <label className="flex flex-col gap-0.5">
                  <span className="text-[10px] text-[var(--text-secondary)]">Radius (mm)</span>
                  <input
                    type="number"
                    step="any"
                    min={0.1}
                    value={Number(shape.radius.toFixed(3))}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      if (Number.isFinite(v) && v > 0.05) {
                        const nextMaxCr = v * cosHalf;
                        update({
                          ...shape,
                          radius: v,
                          cornerRadius: Math.min(shape.cornerRadius, nextMaxCr),
                        });
                      }
                    }}
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular"
                  />
                </label>
                <label className="flex flex-col gap-0.5">
                  <span className="text-[10px] text-[var(--text-secondary)]">Flat-to-Flat (mm)</span>
                  <input
                    type="number"
                    step="any"
                    min={0.1}
                    value={Number(flatToFlat.toFixed(3))}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      if (Number.isFinite(v) && v > 0.05) {
                        const nextR = v / (2 * cosHalf);
                        const nextMaxCr = nextR * cosHalf;
                        update({
                          ...shape,
                          radius: nextR,
                          cornerRadius: Math.min(shape.cornerRadius, nextMaxCr),
                        });
                      }
                    }}
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular"
                  />
                </label>
                <label className="col-span-2 flex flex-col gap-0.5">
                  <span className="text-[10px] text-[var(--text-secondary)]">Corner Radius (mm)</span>
                  <input
                    type="number"
                    step="any"
                    min={0}
                    max={maxCr}
                    value={Number(shape.cornerRadius.toFixed(3))}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      if (Number.isFinite(v) && v >= 0) {
                        update({ ...shape, cornerRadius: Math.min(v, maxCr) });
                      }
                    }}
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular"
                  />
                </label>
              </>
            );
          })()}

          {shape.kind === 'slot' && (
            <>
              <label className="flex flex-col gap-0.5">
                <span className="text-[10px] text-[var(--text-secondary)]">Slot Length (mm)</span>
                <input
                  type="number"
                  step="any"
                  min={0.1}
                  value={Number(shape.length.toFixed(3))}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    if (Number.isFinite(v) && v > 0.05) update({ ...shape, length: v });
                  }}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular"
                />
              </label>
              <label className="flex flex-col gap-0.5">
                <span className="text-[10px] text-[var(--text-secondary)]">Slot Width (mm)</span>
                <input
                  type="number"
                  step="any"
                  min={0.1}
                  value={Number(shape.width.toFixed(3))}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    if (Number.isFinite(v) && v > 0.05) update({ ...shape, width: v });
                  }}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular"
                />
              </label>
              <label className="col-span-2 flex flex-col gap-0.5">
                <span className="text-[10px] text-[var(--text-secondary)]">Angle (°)</span>
                <input
                  type="number"
                  step="any"
                  value={Number(shape.angleDeg.toFixed(2))}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    if (Number.isFinite(v)) update({ ...shape, angleDeg: v });
                  }}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular"
                />
              </label>
            </>
          )}
        </div>
      </div>
    );
  };

  const selectionGroupInfo = useMemo(() => {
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
          // Legacy non-parametric shapeId group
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

    // Exact single IgmGroupObject selected (works for both outer groups and nested sub-groups)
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
    return {
      anyGrouped,
      isSingleGroup,
      singleGroupId,
      singleGroupName,
      hasMultipleLines: lineCount > 1,
    };
  }, [doc, selectedIds]);

  const selectionCaps = useMemo(() => {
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

    // Multi-selection or non-parametric Group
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
      selBounds &&
        !selBounds.empty &&
        (selBounds.max.x - selBounds.min.x > 1e-3 || selBounds.max.y - selBounds.min.y > 1e-3),
    );

    return {
      canMove: true,
      canRotate: true,
      canFlipInPlace: true,
      canMirrorLine: true,
      canScale: has2DExtent && !allPoints,
      canGroup: selectedIds.size > 1 && !selectionGroupInfo.isSingleGroup,
      canUngroup: selectionGroupInfo.anyGrouped,
      canJoinLines: selectionGroupInfo.hasMultipleLines,
      canMoveToLayer: true,
      canCreatePocket: !allPoints,
      canCreateContour: !allPoints,
      canCreateDrill: hasPointOrCircle,
    };
  }, [doc.layers, selectedIds, singleEntry, singleMetrics, selectedShapeEntry, selectionGroupInfo, selBounds]);

  if (selectedIds.size === 0) {
    return (
      <section className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-3 text-xs text-[var(--text-muted)]">
        <div className="mb-1 flex items-center gap-1.5 font-bold uppercase tracking-wider text-[var(--text-secondary)]">
          <Ruler className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
          Geometry Inspector
        </div>
        <p>Select a shape, line, arc, or circle in the 2D canvas or Geometry tree to edit dimensions, or select an operation in CAM Operations.</p>
      </section>
    );
  }

  return (
    <section className="space-y-3 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-3 text-xs">
      {renderParametricShapeEditor()}

      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 font-bold uppercase tracking-wider text-[var(--text-secondary)]">
          <Ruler className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
          {selectedShapeEntry
            ? 'Shape Actions'
            : singleEntry
              ? singleMetrics?.type === 'point'
                ? 'Point Properties'
                : singleMetrics?.type === 'line'
                  ? 'Line Properties'
                  : singleMetrics?.type === 'arc'
                    ? singleMetrics.isFullCircle
                      ? 'Circle Properties'
                      : 'Arc Properties'
                    : singleMetrics?.type === 'bezier'
                      ? 'Bézier Properties'
                      : 'Spline Properties'
              : selectionGroupInfo.isSingleGroup
                ? `Group (${selectedIds.size} segs)`
                : `Selection (${selectedIds.size} segs)`}
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={onDuplicateSelection}
            title="Duplicate selection"
            className="btn-workshop !min-h-6 !px-1.5 !text-[11px]"
          >
            <Copy className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={onDeleteSelection}
            title="Delete selection"
            className="btn-workshop !min-h-6 !px-1.5 !text-[11px] text-red-400"
          >
            <Trash2 className="h-3 w-3" />
          </button>
        </div>
      </div>

      {selectionGroupInfo.isSingleGroup && !selectedShapeEntry && (
        <div className="flex items-center justify-between gap-2 rounded border border-cyan-500/40 bg-cyan-500/10 px-2 py-1 text-[11px] text-cyan-200">
          <span className="truncate font-mono-tabular font-semibold" title={selectionGroupInfo.singleGroupId ?? undefined}>
            {selectionGroupInfo.singleGroupName ?? selectionGroupInfo.singleGroupId}
          </span>
          <span className="shrink-0 text-[10px] text-[var(--text-muted)]">
            Alt+click for segment
          </span>
        </div>
      )}

      {/* Parametric Corner Feature (Fillet RND / Chamfer CHF) editor */}
      {singleEntry &&
        (singleEntry.segment.type === 'line' || singleEntry.segment.type === 'arc') &&
        singleEntry.segment.cornerFeature &&
        onUpdateCornerFeature && (
          <div className="space-y-1.5 rounded border border-amber-500/40 bg-amber-500/10 p-2">
            <div className="flex items-center justify-between text-[11px] font-bold text-amber-300">
              <span>
                {singleEntry.segment.cornerFeature.kind === 'fillet'
                  ? 'Corner Fillet (RND)'
                  : 'Corner Chamfer (CHF)'}
              </span>
              <span className="font-mono-tabular text-[10px] text-[var(--text-muted)]">
                ({fmt(singleEntry.segment.cornerFeature.cornerX)},{' '}
                {fmt(singleEntry.segment.cornerFeature.cornerY)})
              </span>
            </div>
            <label className="flex items-center justify-between gap-2 text-[11px]">
              <span className="text-[var(--text-secondary)]">
                {singleEntry.segment.cornerFeature.kind === 'fillet'
                  ? 'Fillet Radius (mm)'
                  : 'Chamfer Size (mm)'}
              </span>
              <input
                type="number"
                step="any"
                min={0.05}
                defaultValue={fmt(
                  singleEntry.segment.cornerFeature.kind === 'fillet'
                    ? singleEntry.segment.cornerFeature.radius
                    : singleEntry.segment.cornerFeature.size,
                )}
                key={`${singleEntry.segment.id}-cf-${
                  singleEntry.segment.cornerFeature.kind === 'fillet'
                    ? singleEntry.segment.cornerFeature.radius
                    : singleEntry.segment.cornerFeature.size
                }`}
                onBlur={(e) => {
                  const v = Number(e.target.value);
                  if (Number.isFinite(v) && v > 0) {
                    onUpdateCornerFeature(singleEntry.segment.id!, v);
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    const v = Number((e.target as HTMLInputElement).value);
                    if (Number.isFinite(v) && v > 0) {
                      onUpdateCornerFeature(singleEntry.segment.id!, v);
                    }
                  }
                }}
                className="w-24 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-0.5 font-mono-tabular text-xs"
              />
            </label>
          </div>
        )}

      {/* Single Line Inspector */}
      {singleEntry && singleMetrics?.type === 'line' && (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span className="text-[var(--text-secondary)]">Anchor point</span>
            <div className="flex overflow-hidden rounded border border-[var(--border-default)]">
              {(['start', 'center', 'end'] as LineLengthAnchor[]).map((a) => (
                <button
                  key={a}
                  type="button"
                  onClick={() => setAnchor(a)}
                  className={`px-2 py-0.5 text-[10px] font-semibold capitalize ${
                    anchor === a
                      ? 'bg-[var(--accent-primary)] text-slate-950'
                      : 'bg-[var(--bg-surface)] text-[var(--text-secondary)]'
                  }`}
                >
                  {a}
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-semibold text-amber-300">Length (mm)</span>
              <input
                type="number"
                step="any"
                min={0.001}
                value={lengthInput}
                onChange={(e) => setLengthInput(e.target.value)}
                onBlur={() => {
                  const v = Number(lengthInput);
                  if (v > 0) onSetLineLength(singleEntry.segment.id!, v, anchor);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    const v = Number(lengthInput);
                    if (v > 0) onSetLineLength(singleEntry.segment.id!, v, anchor);
                  }
                }}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
              />
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[var(--text-secondary)]">Angle (°)</span>
              <input
                type="number"
                step="any"
                value={angleInput}
                onChange={(e) => setAngleInput(e.target.value)}
                onBlur={() => {
                  const v = Number(angleInput);
                  if (Number.isFinite(v)) onSetLineAngle(singleEntry.segment.id!, v, anchor);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    const v = Number(angleInput);
                    if (Number.isFinite(v)) onSetLineAngle(singleEntry.segment.id!, v, anchor);
                  }
                }}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
              />
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[var(--text-secondary)]">Start X (mm)</span>
              <input
                type="number"
                step="any"
                value={sxInput}
                onChange={(e) => setSxInput(e.target.value)}
                onBlur={() =>
                  onSetLineEndpoints(singleEntry.segment.id!, { x: Number(sxInput) }, {})
                }
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    onSetLineEndpoints(singleEntry.segment.id!, { x: Number(sxInput) }, {});
                  }
                }}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
              />
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[var(--text-secondary)]">Start Y (mm)</span>
              <input
                type="number"
                step="any"
                value={syInput}
                onChange={(e) => setSyInput(e.target.value)}
                onBlur={() =>
                  onSetLineEndpoints(singleEntry.segment.id!, { y: Number(syInput) }, {})
                }
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    onSetLineEndpoints(singleEntry.segment.id!, { y: Number(syInput) }, {});
                  }
                }}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
              />
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[var(--text-secondary)]">End X (mm)</span>
              <input
                type="number"
                step="any"
                value={exInput}
                onChange={(e) => setExInput(e.target.value)}
                onBlur={() =>
                  onSetLineEndpoints(singleEntry.segment.id!, {}, { x: Number(exInput) })
                }
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    onSetLineEndpoints(singleEntry.segment.id!, {}, { x: Number(exInput) });
                  }
                }}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
              />
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[var(--text-secondary)]">End Y (mm)</span>
              <input
                type="number"
                step="any"
                value={eyInput}
                onChange={(e) => setEyInput(e.target.value)}
                onBlur={() =>
                  onSetLineEndpoints(singleEntry.segment.id!, {}, { y: Number(eyInput) })
                }
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    onSetLineEndpoints(singleEntry.segment.id!, {}, { y: Number(eyInput) });
                  }
                }}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
              />
            </label>
          </div>
        </div>
      )}

      {/* Single Arc / Circle Inspector (hidden when parametric Circle shape editor is already shown) */}
      {singleEntry && singleMetrics?.type === 'arc' && !selectedShapeEntry && (
        <div className="space-y-2">
          <div className="grid grid-cols-2 gap-2">
            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-semibold text-amber-300">Radius (mm)</span>
              <input
                type="number"
                step="any"
                min={0.01}
                value={radiusInput}
                onChange={(e) => setRadiusInput(e.target.value)}
                onBlur={() => {
                  const v = Number(radiusInput);
                  if (v > 0) onSetArcRadius(singleEntry.segment.id!, v);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    const v = Number(radiusInput);
                    if (v > 0) onSetArcRadius(singleEntry.segment.id!, v);
                  }
                }}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
              />
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[var(--text-secondary)]">Diameter (mm)</span>
              <input
                type="number"
                step="any"
                min={0.02}
                value={diameterInput}
                onChange={(e) => setDiameterInput(e.target.value)}
                onBlur={() => {
                  const v = Number(diameterInput);
                  if (v > 0) onSetArcRadius(singleEntry.segment.id!, v / 2);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    const v = Number(diameterInput);
                    if (v > 0) onSetArcRadius(singleEntry.segment.id!, v / 2);
                  }
                }}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
              />
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[var(--text-secondary)]">Center X (mm)</span>
              <input
                type="number"
                step="any"
                value={cxInput}
                onChange={(e) => setCxInput(e.target.value)}
                onBlur={() =>
                  onSetArcCenter(singleEntry.segment.id!, Number(cxInput), Number(cyInput))
                }
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    onSetArcCenter(singleEntry.segment.id!, Number(cxInput), Number(cyInput));
                  }
                }}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
              />
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[var(--text-secondary)]">Center Y (mm)</span>
              <input
                type="number"
                step="any"
                value={cyInput}
                onChange={(e) => setCyInput(e.target.value)}
                onBlur={() =>
                  onSetArcCenter(singleEntry.segment.id!, Number(cxInput), Number(cyInput))
                }
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    onSetArcCenter(singleEntry.segment.id!, Number(cxInput), Number(cyInput));
                  }
                }}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
              />
            </label>
          </div>

          <div className="flex items-center justify-between rounded bg-[var(--bg-surface)] px-2 py-1 font-mono-tabular text-[11px] text-[var(--text-secondary)]">
            <span>Arc L: {singleMetrics.arcLength.toFixed(2)} mm</span>
            <span>Sweep: {singleMetrics.sweepDeg.toFixed(1)}°</span>
            {!singleMetrics.isFullCircle && (
              <button
                type="button"
                onClick={() => onToggleArcDirection(singleEntry.segment.id!)}
                className="flex items-center gap-1 rounded bg-[var(--bg-panel)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--accent-cyan)] hover:bg-[var(--bg-hover)]"
              >
                <FlipHorizontal2 className="h-3 w-3" />
                {singleMetrics.clockwise ? 'CW' : 'CCW'}
              </button>
            )}
          </div>
        </div>
      )}

      {/* Single Bezier editor */}
      {singleEntry && singleEntry.segment.type === 'bezier' && singleMetrics?.type === 'bezier' && (
        <div className="space-y-2">
          <div className="flex items-center justify-between rounded bg-[var(--bg-surface)] px-2 py-1 font-mono-tabular text-[11px] text-[var(--text-secondary)]">
            <span>Length: {singleMetrics.length.toFixed(2)} mm</span>
            <span className="text-[10px] text-cyan-300">Drag handles in 2D</span>
          </div>
          {onSetBezierPoint && (
            <div className="space-y-1.5">
              {(
                [
                  { key: 'start' as const, label: 'Start', pt: singleEntry.segment.start },
                  { key: 'cp1' as const, label: 'CP 1', pt: singleEntry.segment.cp1 },
                  { key: 'cp2' as const, label: 'CP 2', pt: singleEntry.segment.cp2 },
                  { key: 'end' as const, label: 'End', pt: singleEntry.segment.end },
                ] as const
              ).map(({ key, label, pt }) => (
                <div key={key} className="grid grid-cols-5 items-center gap-1.5">
                  <span className="text-[10px] font-semibold text-[var(--text-secondary)]">
                    {label}
                  </span>
                  <input
                    type="number"
                    step="any"
                    aria-label={`${label} X`}
                    defaultValue={fmt(pt.x)}
                    key={`${singleEntry.segment.id}-${key}-x-${fmt(pt.x)}`}
                    onBlur={(e) => {
                      const x = Number(e.target.value);
                      if (Number.isFinite(x)) {
                        onSetBezierPoint(singleEntry.segment.id!, key, { x, y: pt.y });
                      }
                    }}
                    className="col-span-2 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                  />
                  <input
                    type="number"
                    step="any"
                    aria-label={`${label} Y`}
                    defaultValue={fmt(pt.y)}
                    key={`${singleEntry.segment.id}-${key}-y-${fmt(pt.y)}`}
                    onBlur={(e) => {
                      const y = Number(e.target.value);
                      if (Number.isFinite(y)) {
                        onSetBezierPoint(singleEntry.segment.id!, key, { x: pt.x, y });
                      }
                    }}
                    className="col-span-2 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                  />
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Single Point editor */}
      {singleEntry && singleEntry.segment.type === 'point' && singleMetrics?.type === 'point' && (
        <div className="space-y-2">
          <div className="rounded bg-[var(--bg-surface)] px-2 py-1 font-mono-tabular text-[11px] text-[var(--text-secondary)]">
            Point · ({fmt(singleMetrics.position.x)}, {fmt(singleMetrics.position.y)},{' '}
            {fmt(singleMetrics.z)}) mm
          </div>
          {onSetPointPosition && (
            <div className="grid grid-cols-3 gap-1.5">
              {(['x', 'y', 'z'] as const).map((axis) => (
                <label key={axis} className="flex flex-col gap-0.5 text-[10px] text-[var(--text-secondary)]">
                  <span className="uppercase">{axis} (mm)</span>
                  <input
                    key={`${singleEntry.segment.id}-${axis}-${singleEntry.segment.start[axis]}`}
                    type="number"
                    step="0.1"
                    defaultValue={Number(singleEntry.segment.start[axis].toFixed(3))}
                    onBlur={(e) => {
                      const val = parseFloat(e.target.value);
                      if (!Number.isFinite(val)) return;
                      const cur = singleEntry.segment.start;
                      onSetPointPosition(
                        singleEntry.segment.id!,
                        axis === 'x' ? val : cur.x,
                        axis === 'y' ? val : cur.y,
                        axis === 'z' ? val : cur.z,
                      );
                    }}
                    className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-1 font-mono-tabular text-[11px] text-[var(--text-primary)]"
                  />
                </label>
              ))}
            </div>
          )}
          {onSetPointMetadata && (
            <div className="grid grid-cols-2 gap-1.5">
              <label className="flex flex-col gap-0.5 text-[10px] text-[var(--text-secondary)]">
                <span>Nominal Ø (mm)</span>
                <input
                  key={`${singleEntry.segment.id}-dia-${singleEntry.segment.diameter ?? ''}`}
                  type="number"
                  min="0"
                  step="0.1"
                  placeholder="Optional"
                  defaultValue={singleEntry.segment.diameter ?? ''}
                  onBlur={(e) => {
                    const raw = e.target.value.trim();
                    const val = raw === '' ? null : parseFloat(raw);
                    onSetPointMetadata(singleEntry.segment.id!, { diameter: val });
                  }}
                  className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-1 font-mono-tabular text-[11px] text-[var(--text-primary)]"
                />
              </label>
              <label className="flex flex-col gap-0.5 text-[10px] text-[var(--text-secondary)]">
                <span>Label</span>
                <input
                  key={`${singleEntry.segment.id}-lbl-${singleEntry.segment.label ?? ''}`}
                  type="text"
                  placeholder="e.g. M6 tap"
                  defaultValue={singleEntry.segment.label ?? ''}
                  onBlur={(e) =>
                    onSetPointMetadata(singleEntry.segment.id!, { label: e.target.value })
                  }
                  className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-1 text-[11px] text-[var(--text-primary)]"
                />
              </label>
            </div>
          )}
        </div>
      )}

      {/* Single Spline editor */}
      {singleEntry && singleEntry.segment.type === 'spline' && singleMetrics?.type === 'spline' && (
        <div className="space-y-2">
          <div className="flex items-center justify-between rounded bg-[var(--bg-surface)] px-2 py-1 font-mono-tabular text-[11px] text-[var(--text-secondary)]">
            <span>L: {singleMetrics.length.toFixed(2)} mm</span>
            <span>
              Deg {singleEntry.segment.degree} · {singleEntry.segment.controlPoints.length} pts
            </span>
            {onToggleSplineClosed && (
              <button
                type="button"
                onClick={() => onToggleSplineClosed(singleEntry.segment.id!)}
                className="rounded bg-[var(--bg-panel)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--accent-cyan)] hover:bg-[var(--bg-hover)]"
              >
                {singleEntry.segment.closed ? 'Closed' : 'Open'}
              </button>
            )}
          </div>
          {onSetSplineControlPoint && (
            <div className="max-h-36 space-y-1 overflow-y-auto pr-0.5">
              {singleEntry.segment.controlPoints.map((cp, idx) => (
                <div key={idx} className="grid grid-cols-5 items-center gap-1.5">
                  <span className="text-[10px] font-semibold text-[var(--text-secondary)]">
                    P{idx + 1}
                  </span>
                  <input
                    type="number"
                    step="any"
                    aria-label={`P${idx + 1} X`}
                    defaultValue={fmt(cp.x)}
                    key={`${singleEntry.segment.id}-p${idx}-x-${fmt(cp.x)}`}
                    onBlur={(e) => {
                      const x = Number(e.target.value);
                      if (Number.isFinite(x)) {
                        onSetSplineControlPoint(singleEntry.segment.id!, idx, { x, y: cp.y });
                      }
                    }}
                    className="col-span-2 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                  />
                  <input
                    type="number"
                    step="any"
                    aria-label={`P${idx + 1} Y`}
                    defaultValue={fmt(cp.y)}
                    key={`${singleEntry.segment.id}-p${idx}-y-${fmt(cp.y)}`}
                    onBlur={(e) => {
                      const y = Number(e.target.value);
                      if (Number.isFinite(y)) {
                        onSetSplineControlPoint(singleEntry.segment.id!, idx, { x: cp.x, y });
                      }
                    }}
                    className="col-span-2 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                  />
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Selection size / scale (only when selectionCaps.canScale) */}
      {selectionCaps.canScale && selBounds && !selBounds.empty && (
        <div className="space-y-2">
          <div className="grid grid-cols-2 gap-2">
            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-semibold text-amber-300">Width (mm)</span>
              <input
                type="number"
                step="any"
                min={0.01}
                value={targetW}
                onChange={(e) => setTargetW(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    const v = Number(targetW);
                    if (v > 0) onScaleSelectionToSize(v, undefined, uniformScale);
                  }
                }}
                onBlur={() => {
                  const v = Number(targetW);
                  const curW = selBounds.max.x - selBounds.min.x;
                  if (v > 0 && Math.abs(v - curW) > 1e-3) {
                    onScaleSelectionToSize(v, undefined, uniformScale);
                  }
                }}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
              />
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-semibold text-amber-300">Height (mm)</span>
              <input
                type="number"
                step="any"
                min={0.01}
                value={targetH}
                onChange={(e) => setTargetH(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    const v = Number(targetH);
                    if (v > 0) onScaleSelectionToSize(undefined, v, uniformScale);
                  }
                }}
                onBlur={() => {
                  const v = Number(targetH);
                  const curH = selBounds.max.y - selBounds.min.y;
                  if (v > 0 && Math.abs(v - curH) > 1e-3) {
                    onScaleSelectionToSize(undefined, v, uniformScale);
                  }
                }}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
              />
            </label>
          </div>
          <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
            <input
              type="checkbox"
              checked={uniformScale}
              onChange={(e) => setUniformScale(e.target.checked)}
              className="accent-amber-500"
            />
            Lock aspect ratio
          </label>
        </div>
      )}

      {/* Common Transform actions driven by selectionCaps matrix */}
      {(selectionCaps.canMove ||
        selectionCaps.canRotate ||
        selectionCaps.canFlipInPlace ||
        selectionCaps.canMirrorLine ||
        selectionCaps.canGroup ||
        selectionCaps.canUngroup ||
        selectionCaps.canJoinLines ||
        (selectionCaps.canMoveToLayer && doc.layers.length > 1) ||
        (selectionCaps.canCreatePocket && onCreatePocketOpFromSelection) ||
        (selectionCaps.canCreateContour && onCreateContourOpFromSelection) ||
        (selectionCaps.canCreateDrill && onCreateDrillOpFromSelection)) && (
      <div className="space-y-2 border-t border-[var(--border-subtle)] pt-2">
        {selectionCaps.canMove && (
          <div className="flex items-end gap-1.5">
            <label className="flex flex-1 flex-col gap-0.5">
              <span className="text-[10px] text-[var(--text-muted)]">Move ΔX</span>
              <input
                type="number"
                step="any"
                value={moveDx}
                onChange={(e) => setMoveDx(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    onMoveSelection(Number(moveDx) || 0, Number(moveDy) || 0);
                  }
                }}
                className="w-full rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
              />
            </label>
            <label className="flex flex-1 flex-col gap-0.5">
              <span className="text-[10px] text-[var(--text-muted)]">Move ΔY</span>
              <input
                type="number"
                step="any"
                value={moveDy}
                onChange={(e) => setMoveDy(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    onMoveSelection(Number(moveDx) || 0, Number(moveDy) || 0);
                  }
                }}
                className="w-full rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
              />
            </label>
            <button
              type="button"
              onClick={() => {
                onMoveSelection(Number(moveDx) || 0, Number(moveDy) || 0);
              }}
              className="btn-workshop !min-h-7 !px-2 !text-[11px]"
            >
              <Move className="h-3 w-3" />
              Move
            </button>
            {onStartMove2Pt && (
              <button
                type="button"
                onClick={onStartMove2Pt}
                title="Move by picking base point and destination point in 2D canvas"
                className="btn-workshop !min-h-7 !px-1.5 !text-[10px]"
              >
                2-Pt
              </button>
            )}
          </div>
        )}

        {selectionCaps.canRotate && (
          <div className="space-y-1">
            <div className="flex items-end gap-1.5">
              <label className="flex flex-1 flex-col gap-0.5">
                <span className="text-[10px] text-[var(--text-muted)]">Rotate (°)</span>
                <input
                  type="number"
                  step="any"
                  value={rotDeg}
                  onChange={(e) => setRotDeg(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      onRotateSelection(Number(rotDeg) || 0);
                    }
                  }}
                  className="w-full rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
                />
              </label>
              <button
                type="button"
                onClick={() => onRotateSelection(Number(rotDeg) || 0)}
                className="btn-workshop !min-h-7 !px-2 !text-[11px]"
              >
                <RotateCw className="h-3 w-3" />
                Rotate
              </button>
            </div>
            <div className="grid grid-cols-3 gap-1">
              {[-90, 90, 180].map((deg) => (
                <button
                  key={deg}
                  type="button"
                  onClick={() => onRotateSelection(deg)}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono-tabular text-[10px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  {deg > 0 ? `+${deg}°` : `${deg}°`}
                </button>
              ))}
            </div>
          </div>
        )}

        {((selectionCaps.canFlipInPlace && onMirrorSelection) ||
          (selectionCaps.canMirrorLine && onStartMirrorLine)) && (
          <div className="flex items-center justify-between gap-1.5">
            <label className="flex cursor-pointer items-center gap-1 text-[10px] text-[var(--text-secondary)]">
              <input
                type="checkbox"
                checked={mirrorKeepOrig}
                onChange={(e) => setMirrorKeepOrig(e.target.checked)}
                className="accent-amber-500"
              />
              <span>Copy</span>
            </label>
            <div className="flex flex-1 gap-1">
              {selectionCaps.canFlipInPlace && onMirrorSelection && (
                <>
                  <button
                    type="button"
                    onClick={() => onMirrorSelection('x', mirrorKeepOrig)}
                    title="Flip horizontally in place"
                    className="btn-workshop flex-1 !min-h-7 !px-1.5 !text-[11px]"
                  >
                    <FlipHorizontal2 className="h-3 w-3" />
                    Flip H
                  </button>
                  <button
                    type="button"
                    onClick={() => onMirrorSelection('y', mirrorKeepOrig)}
                    title="Flip vertically in place"
                    className="btn-workshop flex-1 !min-h-7 !px-1.5 !text-[11px]"
                  >
                    <FlipHorizontal2 className="h-3 w-3 rotate-90" />
                    Flip V
                  </button>
                </>
              )}
              {selectionCaps.canMirrorLine && onStartMirrorLine && (
                <button
                  type="button"
                  onClick={() => onStartMirrorLine(mirrorKeepOrig)}
                  title="Mirror across an arbitrary 2-point axis line in the 2D canvas"
                  className="btn-workshop flex-1 !min-h-7 !px-1.5 !text-[11px]"
                >
                  Mirror Line
                </button>
              )}
            </div>
          </div>
        )}

        {((onGroupSelection && selectionCaps.canGroup) ||
          (onUngroupSelection && selectionCaps.canUngroup) ||
          (onJoinCollinear && selectionCaps.canJoinLines)) && (
          <div className="flex flex-wrap gap-1 pt-0.5">
            {onGroupSelection && selectionCaps.canGroup && (
              <button
                type="button"
                onClick={onGroupSelection}
                title="Group selected segments under a shared shapeId (Alt+click to pick sub-segments)"
                className="btn-workshop flex-1 !min-h-7 !px-2 !text-[11px]"
              >
                Group
              </button>
            )}
            {onUngroupSelection && selectionCaps.canUngroup && (
              <button
                type="button"
                onClick={onUngroupSelection}
                title="Ungroup selected segments (clear shapeId)"
                className="btn-workshop flex-1 !min-h-7 !px-2 !text-[11px]"
              >
                Ungroup
              </button>
            )}
            {onJoinCollinear && selectionCaps.canJoinLines && (
              <button
                type="button"
                onClick={onJoinCollinear}
                title="Merge collinear adjacent line segments in selection"
                className="btn-workshop flex-1 !min-h-7 !px-2 !text-[11px]"
              >
                Join Lines
              </button>
            )}
          </div>
        )}

        {selectionCaps.canMoveToLayer && doc.layers.length > 1 && (
          <label className="flex items-center justify-between gap-2 text-[11px]">
            <span className="text-[var(--text-secondary)]">Move to Layer</span>
            <select
              value={singleEntry?.layer.id ?? ''}
              onChange={(e) => {
                if (e.target.value) onMoveToLayer(e.target.value);
              }}
              className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 text-[11px] text-[var(--text-primary)]"
            >
              {!singleEntry && <option value="">Choose layer…</option>}
              {doc.layers.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name || l.id}
                </option>
              ))}
            </select>
          </label>
        )}
        {((selectionCaps.canCreatePocket && onCreatePocketOpFromSelection) ||
          (selectionCaps.canCreateContour && onCreateContourOpFromSelection) ||
          (selectionCaps.canCreateDrill && onCreateDrillOpFromSelection)) && (
          <div className="flex flex-wrap gap-1.5 pt-0.5">
            {selectionCaps.canCreatePocket && onCreatePocketOpFromSelection && (
              <button
                type="button"
                onClick={onCreatePocketOpFromSelection}
                className="btn-workshop flex-1 !min-h-7 !border-cyan-500/40 !bg-cyan-500/10 !text-[11px] !text-cyan-300 hover:!bg-cyan-500/20"
              >
                <Box className="h-3.5 w-3.5" />
                + Pocket Op
              </button>
            )}
            {selectionCaps.canCreateContour && onCreateContourOpFromSelection && (
              <button
                type="button"
                onClick={onCreateContourOpFromSelection}
                className="btn-workshop flex-1 !min-h-7 !border-amber-500/40 !bg-amber-500/10 !text-[11px] !text-amber-300 hover:!bg-amber-500/20"
              >
                <Ruler className="h-3.5 w-3.5" />
                + Contour Op
              </button>
            )}
            {selectionCaps.canCreateDrill && onCreateDrillOpFromSelection && (
              <button
                type="button"
                onClick={onCreateDrillOpFromSelection}
                className="btn-workshop flex-1 !min-h-7 !border-emerald-500/40 !bg-emerald-500/10 !text-[11px] !text-emerald-300 hover:!bg-emerald-500/20"
              >
                + Drill Op
              </button>
            )}
          </div>
        )}
      </div>
      )}
    </section>
  );
};

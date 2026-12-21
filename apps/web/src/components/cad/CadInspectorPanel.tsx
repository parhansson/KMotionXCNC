import React, { useMemo, useState } from 'react';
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
import type { IgmDocument, IgmParametricShape } from '@kmxcnc/igm';
import {
  analyzeSelection,
  polygonFlatToFlatToRadius,
  polygonRadiusToFlatToFlat,
  sanitizeParametricShape,
  type BezierHandleKey,
  type LineLengthAnchor,
  type Point2D,
} from '@kmxcnc/cad-editor';
import { NumberInput } from '../ui/NumberInput';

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
  onSetArcSweepAngle?: (segmentId: string, sweepDeg: number) => void;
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
  onOffsetSelection?: (distanceMm: number, keepOriginal: boolean) => void;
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
  onSetArcSweepAngle,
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
  onOffsetSelection,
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
  const analysis = useMemo(() => analyzeSelection(doc, selectedIds), [doc, selectedIds]);
  const {
    singleEntry,
    singleMetrics,
    selectedShapeEntry,
    bounds: selBounds,
    groupInfo: selectionGroupInfo,
    capabilities: selectionCaps,
  } = analysis;

  // Line form state
  const [anchor, setAnchor] = useState<LineLengthAnchor>('start');

  // Multi-selection transform state
  const [uniformScale, setUniformScale] = useState(true);
  const [offsetDist, setOffsetDist] = useState(2);
  const [offsetKeepOrig, setOffsetKeepOrig] = useState(true);
  const [moveDx, setMoveDx] = useState(0);
  const [moveDy, setMoveDy] = useState(0);
  const [rotDeg, setRotDeg] = useState(90);
  const [mirrorKeepOrig, setMirrorKeepOrig] = useState(false);

  const renderParametricShapeEditor = () => {
    if (!selectedShapeEntry || !onUpdateShapeObject) return null;
    const { shapeObj, segmentIds } = selectedShapeEntry;
    const shape = shapeObj.shape;
    const update = (next: IgmParametricShape) =>
      onUpdateShapeObject(shapeObj.id, sanitizeParametricShape(next));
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
            <NumberInput
              step="any"
              value={Number(shape.centerX.toFixed(3))}
              onChange={(v) => update({ ...shape, centerX: v })}
              className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular"
            />
          </label>
          <label className="flex flex-col gap-0.5">
            <span className="text-[10px] text-[var(--text-secondary)]">Center Y (mm)</span>
            <NumberInput
              step="any"
              value={Number(shape.centerY.toFixed(3))}
              onChange={(v) => update({ ...shape, centerY: v })}
              className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular"
            />
          </label>

          {shape.kind === 'rect' && (
            <>
              <label className="flex flex-col gap-0.5">
                <span className="text-[10px] text-[var(--text-secondary)]">Length X (mm)</span>
                <NumberInput
                  step="any"
                  min={0.1}
                  value={Number(shape.lengthX.toFixed(3))}
                  onChange={(v) => {
                    const maxCr = Math.min(v, shape.widthY) / 2;
                    update({
                      ...shape,
                      lengthX: v,
                      cornerRadius: Math.min(shape.cornerRadius, maxCr),
                    });
                  }}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular"
                />
              </label>
              <label className="flex flex-col gap-0.5">
                <span className="text-[10px] text-[var(--text-secondary)]">Width Y (mm)</span>
                <NumberInput
                  step="any"
                  min={0.1}
                  value={Number(shape.widthY.toFixed(3))}
                  onChange={(v) => {
                    const maxCr = Math.min(shape.lengthX, v) / 2;
                    update({
                      ...shape,
                      widthY: v,
                      cornerRadius: Math.min(shape.cornerRadius, maxCr),
                    });
                  }}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular"
                />
              </label>
              <label className="col-span-2 flex flex-col gap-0.5">
                <span className="text-[10px] text-[var(--text-secondary)]">Corner Radius (mm)</span>
                <NumberInput
                  step="any"
                  min={0}
                  max={Math.min(shape.lengthX, shape.widthY) / 2}
                  value={Number(shape.cornerRadius.toFixed(3))}
                  onChange={(v) => {
                    const maxCr = Math.min(shape.lengthX, shape.widthY) / 2;
                    update({ ...shape, cornerRadius: Math.min(v, maxCr) });
                  }}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular"
                />
              </label>
            </>
          )}

          {shape.kind === 'circle' && (
            <label className="col-span-2 flex flex-col gap-0.5">
              <span className="text-[10px] text-[var(--text-secondary)]">Diameter (mm)</span>
              <NumberInput
                step="any"
                min={0.1}
                value={Number(shape.diameter.toFixed(3))}
                onChange={(v) => update({ ...shape, diameter: v })}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular"
              />
            </label>
          )}

          {shape.kind === 'polygon' && (() => {
            const n = Math.max(3, Math.round(shape.sides));
            const flatToFlat = polygonRadiusToFlatToFlat(shape.radius, n);
            const maxCr = flatToFlat / 2;
            return (
              <>
                <label className="flex flex-col gap-0.5">
                  <span className="text-[10px] text-[var(--text-secondary)]">Sides</span>
                  <div className="flex items-center gap-1">
                    <NumberInput
                      step={1}
                      min={3}
                      max={64}
                      integer
                      value={n}
                      onChange={(v) => update({ ...shape, sides: v })}
                      className="min-w-0 flex-1 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular"
                    />
                    {[5, 6, 8].map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => update({ ...shape, sides: preset })}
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
                  <NumberInput
                    step="any"
                    value={Number(shape.angleDeg.toFixed(2))}
                    onChange={(v) => update({ ...shape, angleDeg: v })}
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular"
                  />
                </label>
                <label className="flex flex-col gap-0.5">
                  <span className="text-[10px] text-[var(--text-secondary)]">Radius (mm)</span>
                  <NumberInput
                    step="any"
                    min={0.1}
                    value={Number(shape.radius.toFixed(3))}
                    onChange={(v) => update({ ...shape, radius: v })}
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular"
                  />
                </label>
                <label className="flex flex-col gap-0.5">
                  <span className="text-[10px] text-[var(--text-secondary)]">Flat-to-Flat (mm)</span>
                  <NumberInput
                    step="any"
                    min={0.1}
                    value={Number(flatToFlat.toFixed(3))}
                    onChange={(v) =>
                      update({ ...shape, radius: polygonFlatToFlatToRadius(v, n) })
                    }
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular"
                  />
                </label>
                <label className="col-span-2 flex flex-col gap-0.5">
                  <span className="text-[10px] text-[var(--text-secondary)]">Corner Radius (mm)</span>
                  <NumberInput
                    step="any"
                    min={0}
                    max={maxCr}
                    value={Number(shape.cornerRadius.toFixed(3))}
                    onChange={(v) => update({ ...shape, cornerRadius: Math.min(v, maxCr) })}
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
                <NumberInput
                  step="any"
                  min={0.1}
                  value={Number(shape.length.toFixed(3))}
                  onChange={(v) => update({ ...shape, length: v })}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular"
                />
              </label>
              <label className="flex flex-col gap-0.5">
                <span className="text-[10px] text-[var(--text-secondary)]">Slot Width (mm)</span>
                <NumberInput
                  step="any"
                  min={0.1}
                  value={Number(shape.width.toFixed(3))}
                  onChange={(v) => update({ ...shape, width: v })}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular"
                />
              </label>
              <label className="col-span-2 flex flex-col gap-0.5">
                <span className="text-[10px] text-[var(--text-secondary)]">Angle (°)</span>
                <NumberInput
                  step="any"
                  value={Number(shape.angleDeg.toFixed(2))}
                  onChange={(v) => update({ ...shape, angleDeg: v })}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular"
                />
              </label>
            </>
          )}
        </div>
      </div>
    );
  };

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
              <NumberInput
                step="any"
                min={0.05}
                value={Number(
                  (singleEntry.segment.cornerFeature.kind === 'fillet'
                    ? singleEntry.segment.cornerFeature.radius
                    : singleEntry.segment.cornerFeature.size
                  ).toFixed(3),
                )}
                onChange={(v) => onUpdateCornerFeature(singleEntry.segment.id!, v)}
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
              <NumberInput
                step="any"
                min={0.001}
                value={Number(singleMetrics.length2d.toFixed(3))}
                onChange={(v) => onSetLineLength(singleEntry.segment.id!, v, anchor)}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
              />
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[var(--text-secondary)]">Angle (°)</span>
              <NumberInput
                step="any"
                value={Number(singleMetrics.angleDeg.toFixed(3))}
                onChange={(v) => onSetLineAngle(singleEntry.segment.id!, v, anchor)}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
              />
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[var(--text-secondary)]">Start X (mm)</span>
              <NumberInput
                step="any"
                value={Number(singleEntry.segment.start.x.toFixed(3))}
                onChange={(v) => onSetLineEndpoints(singleEntry.segment.id!, { x: v }, {})}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
              />
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[var(--text-secondary)]">Start Y (mm)</span>
              <NumberInput
                step="any"
                value={Number(singleEntry.segment.start.y.toFixed(3))}
                onChange={(v) => onSetLineEndpoints(singleEntry.segment.id!, { y: v }, {})}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
              />
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[var(--text-secondary)]">End X (mm)</span>
              <NumberInput
                step="any"
                value={Number(singleEntry.segment.end.x.toFixed(3))}
                onChange={(v) => onSetLineEndpoints(singleEntry.segment.id!, {}, { x: v })}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
              />
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[var(--text-secondary)]">End Y (mm)</span>
              <NumberInput
                step="any"
                value={Number(singleEntry.segment.end.y.toFixed(3))}
                onChange={(v) => onSetLineEndpoints(singleEntry.segment.id!, {}, { y: v })}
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
              <NumberInput
                step="any"
                min={0.01}
                value={Number(singleMetrics.radius.toFixed(3))}
                onChange={(v) => onSetArcRadius(singleEntry.segment.id!, v)}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
              />
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[var(--text-secondary)]">Diameter (mm)</span>
              <NumberInput
                step="any"
                min={0.02}
                value={Number(singleMetrics.diameter.toFixed(3))}
                onChange={(v) => onSetArcRadius(singleEntry.segment.id!, v / 2)}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
              />
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[var(--text-secondary)]">Center X (mm)</span>
              <NumberInput
                step="any"
                value={Number(singleMetrics.center.x.toFixed(3))}
                onChange={(v) =>
                  onSetArcCenter(singleEntry.segment.id!, v, singleMetrics.center.y)
                }
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
              />
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[var(--text-secondary)]">Center Y (mm)</span>
              <NumberInput
                step="any"
                value={Number(singleMetrics.center.y.toFixed(3))}
                onChange={(v) =>
                  onSetArcCenter(singleEntry.segment.id!, singleMetrics.center.x, v)
                }
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
              />
            </label>
          </div>

          {!singleMetrics.isFullCircle && onSetArcSweepAngle && (
            <div className="flex items-end gap-1.5">
              <label className="flex flex-1 flex-col gap-1">
                <span className="flex items-center justify-between text-[11px] text-[var(--text-secondary)]">
                  <span>Sweep Angle (°)</span>
                  {singleEntry.segment.type === 'arc' && singleEntry.segment.polarHint && (
                    <span className="rounded bg-cyan-500/15 px-1 text-[9px] font-semibold text-cyan-300">
                      {singleEntry.segment.polarHint.mode === 'incremental' ? 'CP IPA' : 'CP PA'}
                    </span>
                  )}
                </span>
                <NumberInput
                  step="any"
                  min={0.1}
                  max={360}
                  value={Number(singleMetrics.sweepDeg.toFixed(3))}
                  onChange={(v) => onSetArcSweepAngle(singleEntry.segment.id!, v)}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
                />
              </label>
              {[90, 180].map((deg) => (
                <button
                  key={deg}
                  type="button"
                  onClick={() => onSetArcSweepAngle(singleEntry.segment.id!, deg)}
                  title={`Set sweep angle to ${deg}°`}
                  className="btn-workshop !min-h-7 !px-1.5 font-mono-tabular !text-[10px]"
                >
                  {deg}°
                </button>
              ))}
            </div>
          )}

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
                  <NumberInput
                    step="any"
                    aria-label={`${label} X`}
                    value={Number(pt.x.toFixed(3))}
                    onChange={(x) =>
                      onSetBezierPoint(singleEntry.segment.id!, key, { x, y: pt.y })
                    }
                    className="col-span-2 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                  />
                  <NumberInput
                    step="any"
                    aria-label={`${label} Y`}
                    value={Number(pt.y.toFixed(3))}
                    onChange={(y) =>
                      onSetBezierPoint(singleEntry.segment.id!, key, { x: pt.x, y })
                    }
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
                  <NumberInput
                    step={0.1}
                    value={Number(singleEntry.segment.start[axis].toFixed(3))}
                    onChange={(val) => {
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
                <NumberInput
                  min={0}
                  step={0.1}
                  placeholder="Optional"
                  value={singleEntry.segment.diameter ?? ''}
                  onChange={(val) => onSetPointMetadata(singleEntry.segment.id!, { diameter: val })}
                  onClear={() => onSetPointMetadata(singleEntry.segment.id!, { diameter: null })}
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
                  <NumberInput
                    step="any"
                    aria-label={`P${idx + 1} X`}
                    value={Number(cp.x.toFixed(3))}
                    onChange={(x) =>
                      onSetSplineControlPoint(singleEntry.segment.id!, idx, { x, y: cp.y })
                    }
                    className="col-span-2 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                  />
                  <NumberInput
                    step="any"
                    aria-label={`P${idx + 1} Y`}
                    value={Number(cp.y.toFixed(3))}
                    onChange={(y) =>
                      onSetSplineControlPoint(singleEntry.segment.id!, idx, { x: cp.x, y })
                    }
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
              <NumberInput
                step="any"
                min={0.01}
                value={Number((selBounds.max.x - selBounds.min.x).toFixed(3))}
                onChange={(v) => {
                  const curW = selBounds.max.x - selBounds.min.x;
                  if (Math.abs(v - curW) > 1e-3) {
                    onScaleSelectionToSize(v, undefined, uniformScale);
                  }
                }}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
              />
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-semibold text-amber-300">Height (mm)</span>
              <NumberInput
                step="any"
                min={0.01}
                value={Number((selBounds.max.y - selBounds.min.y).toFixed(3))}
                onChange={(v) => {
                  const curH = selBounds.max.y - selBounds.min.y;
                  if (Math.abs(v - curH) > 1e-3) {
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
              <NumberInput
                step="any"
                debounceMs={0}
                value={moveDx}
                onChange={setMoveDx}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    onMoveSelection(moveDx, moveDy);
                  }
                }}
                className="w-full rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
              />
            </label>
            <label className="flex flex-1 flex-col gap-0.5">
              <span className="text-[10px] text-[var(--text-muted)]">Move ΔY</span>
              <NumberInput
                step="any"
                debounceMs={0}
                value={moveDy}
                onChange={setMoveDy}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    onMoveSelection(moveDx, moveDy);
                  }
                }}
                className="w-full rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
              />
            </label>
            <button
              type="button"
              onClick={() => {
                onMoveSelection(moveDx, moveDy);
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
                <NumberInput
                  step="any"
                  debounceMs={0}
                  value={rotDeg}
                  onChange={setRotDeg}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      onRotateSelection(rotDeg);
                    }
                  }}
                  className="w-full rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
                />
              </label>
              <button
                type="button"
                onClick={() => onRotateSelection(rotDeg)}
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

        {onOffsetSelection && selectedIds.size > 0 && (
          <div className="flex items-center justify-between gap-1.5">
            <label className="flex cursor-pointer items-center gap-1 text-[10px] text-[var(--text-secondary)]">
              <input
                type="checkbox"
                checked={offsetKeepOrig}
                onChange={(e) => setOffsetKeepOrig(e.target.checked)}
                className="accent-cyan-500"
              />
              <span>Copy</span>
            </label>
            <div className="flex flex-1 items-center gap-1">
              <span className="text-[10px] text-[var(--text-muted)]">Offset</span>
              <NumberInput
                step={0.5}
                min={0.05}
                value={offsetDist}
                onChange={(v) => setOffsetDist(Math.max(0.05, Math.abs(v)))}
                className="w-14 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
              />
              <button
                type="button"
                onClick={() => onOffsetSelection(-Math.abs(offsetDist), offsetKeepOrig)}
                title="Parallel offset inward (closed loop) or right (open path), preserving exact arcs"
                className="btn-workshop flex-1 !min-h-7 !px-1.5 !text-[11px]"
              >
                In
              </button>
              <button
                type="button"
                onClick={() => onOffsetSelection(Math.abs(offsetDist), offsetKeepOrig)}
                title="Parallel offset outward (closed loop) or left (open path), preserving exact arcs"
                className="btn-workshop flex-1 !min-h-7 !px-1.5 !text-[11px]"
              >
                Out
              </button>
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

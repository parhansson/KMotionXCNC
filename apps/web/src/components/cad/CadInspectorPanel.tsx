import React, { useEffect, useMemo, useState } from 'react';
import {
  Box,
  Copy,
  FlipHorizontal2,
  Move,
  RotateCw,
  Ruler,
  Trash2,
} from 'lucide-react';
import type { IgmDocument } from '@kmxcnc/igm';
import {
  findSegmentById,
  getSegmentMetrics,
  getSelectionBounds,
  type LineLengthAnchor,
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
  onSetArcRadius: (segmentId: string, radiusMm: number) => void;
  onSetArcCenter: (segmentId: string, cx: number, cy: number) => void;
  onToggleArcDirection: (segmentId: string) => void;
  onMoveSelection: (dx: number, dy: number) => void;
  onRotateSelection: (angleDeg: number) => void;
  onScaleSelectionToSize: (widthMm?: number, heightMm?: number, uniform?: boolean) => void;
  onDuplicateSelection: () => void;
  onMoveToLayer: (targetLayerId: string) => void;
  onCreatePocketLayerFromSelection?: () => void;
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
  onSetArcRadius,
  onSetArcCenter,
  onToggleArcDirection,
  onMoveSelection,
  onRotateSelection,
  onScaleSelectionToSize,
  onDuplicateSelection,
  onMoveToLayer,
  onCreatePocketLayerFromSelection,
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

  if (selectedIds.size === 0) {
    return (
      <section className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-3 text-xs text-[var(--text-muted)]">
        <div className="mb-1 flex items-center gap-1.5 font-bold uppercase tracking-wider text-[var(--text-secondary)]">
          <Ruler className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
          Geometry Inspector
        </div>
        <p>Select a line, arc, circle, or box-select geometry in the 2D canvas to inspect or edit exact lengths, radii, and coordinates.</p>
      </section>
    );
  }

  return (
    <section className="space-y-3 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-3 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 font-bold uppercase tracking-wider text-[var(--text-secondary)]">
          <Ruler className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
          {singleEntry
            ? singleMetrics?.type === 'line'
              ? 'Line Properties'
              : singleMetrics?.isFullCircle
                ? 'Circle Properties'
                : 'Arc Properties'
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

      {/* Single Arc / Circle Inspector */}
      {singleEntry && singleMetrics?.type === 'arc' && (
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

      {/* Multi-selection size / transform */}
      {selectedIds.size > 1 && selBounds && !selBounds.empty && (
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

      {/* Common Transform actions (Move, Rotate, Layer) */}
      <div className="space-y-2 border-t border-[var(--border-subtle)] pt-2">
        <div className="flex items-end gap-1.5">
          <label className="flex flex-1 flex-col gap-0.5">
            <span className="text-[10px] text-[var(--text-muted)]">Move ΔX</span>
            <input
              type="number"
              step="any"
              value={moveDx}
              onChange={(e) => setMoveDx(e.target.value)}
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
        </div>

        <div className="flex items-end gap-1.5">
          <label className="flex flex-1 flex-col gap-0.5">
            <span className="text-[10px] text-[var(--text-muted)]">Rotate (°)</span>
            <input
              type="number"
              step="any"
              value={rotDeg}
              onChange={(e) => setRotDeg(e.target.value)}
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

        {doc.layers.length > 1 && (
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
        {onCreatePocketLayerFromSelection && (
          <button
            type="button"
            onClick={onCreatePocketLayerFromSelection}
            className="btn-workshop w-full !min-h-7 !border-cyan-500/40 !bg-cyan-500/10 !text-[11px] !text-cyan-300 hover:!bg-cyan-500/20"
          >
            <Box className="h-3.5 w-3.5" />
            Move Selection to New 2.5D Pocket Layer
          </button>
        )}
      </div>
    </section>
  );
};

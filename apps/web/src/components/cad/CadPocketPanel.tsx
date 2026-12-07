import React, { useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Box,
  Circle,
  Minus,
  PlusCircle,
  Square,
} from 'lucide-react';
import type { IgmDocument, IgmTool } from '@kmxcnc/igm';
import {
  generatePocketIgm,
  validateParametricPocket,
  type ParametricPocketKind,
  type ParametricPocketSpec,
} from '@kmxcnc/cam-engine';
import { useCncStore } from '../../context/CncContext';

export interface CadPocketPanelProps {
  onInsertPocket: (doc: IgmDocument, label: string) => void;
}

export const CadPocketPanel: React.FC<CadPocketPanelProps> = ({
  onInsertPocket,
}) => {
  const toolTable: IgmTool[] = useCncStore((s) => s.toolTable);

  const [kind, setKind] = useState<ParametricPocketKind>('rect_pocket');
  const [centerX, setCenterX] = useState(50);
  const [centerY, setCenterY] = useState(40);

  // Rect pocket
  const [lengthX, setLengthX] = useState(40);
  const [widthY, setWidthY] = useState(25);
  const [cornerRadius, setCornerRadius] = useState(4);

  // Circular pocket
  const [diameter, setDiameter] = useState(30);

  // Slot
  const [slotLength, setSlotLength] = useState(35);
  const [slotWidth, setSlotWidth] = useState(10);
  const [slotAngleDeg, setSlotAngleDeg] = useState(0);

  // Tool & milling params
  const [toolNumber, setToolNumber] = useState<number | undefined>(() =>
    toolTable[0]?.number,
  );
  const [toolDiameter, setToolDiameter] = useState<number>(() =>
    toolTable[0] && toolTable[0].diameter > 0 ? toolTable[0].diameter : 6,
  );
  const [surfaceZ, setSurfaceZ] = useState(0);
  const [depth, setDepth] = useState(6);
  const [retractZ, setRetractZ] = useState(5);
  const [stepDown, setStepDown] = useState(2);
  const [stepOverPct, setStepOverPct] = useState(50);
  const [feed, setFeed] = useState(400);
  const [plungeFeed, setPlungeFeed] = useState(120);
  const [clockwise, setClockwise] = useState(false);
  const [finishAllowance, setFinishAllowance] = useState(0);

  const spec = useMemo<ParametricPocketSpec>(() => {
    const base = {
      centerX,
      centerY,
      toolDiameter,
      ...(toolNumber !== undefined ? { toolNumber } : {}),
      surfaceZ,
      depth,
      retractZ,
      stepDown,
      stepOverPct,
      feed,
      plungeFeed,
      clockwise,
      ...(finishAllowance > 0 ? { finishAllowance } : {}),
    };
    if (kind === 'rect_pocket') {
      return { ...base, kind: 'rect_pocket', lengthX, widthY, cornerRadius };
    }
    if (kind === 'circ_pocket') {
      return { ...base, kind: 'circ_pocket', diameter };
    }
    return { ...base, kind: 'slot', length: slotLength, width: slotWidth, angleDeg: slotAngleDeg };
  }, [
    kind,
    centerX,
    centerY,
    lengthX,
    widthY,
    cornerRadius,
    diameter,
    slotLength,
    slotWidth,
    slotAngleDeg,
    toolDiameter,
    toolNumber,
    surfaceZ,
    depth,
    retractZ,
    stepDown,
    stepOverPct,
    feed,
    plungeFeed,
    clockwise,
    finishAllowance,
  ]);

  const validation = useMemo(() => validateParametricPocket(spec), [spec]);

  const previewDoc = useMemo(() => {
    if (!validation.valid) return null;
    try {
      return generatePocketIgm(spec);
    } catch {
      return null;
    }
  }, [spec, validation.valid]);

  const pocketLabel =
    kind === 'rect_pocket'
      ? `Rect Pocket ${lengthX}×${widthY}`
      : kind === 'circ_pocket'
        ? `Circ Pocket Ø${diameter}`
        : `Slot ${slotLength}×${slotWidth}`;

  const handleInsert = () => {
    if (!previewDoc) return;
    onInsertPocket(previewDoc, pocketLabel);
  };

  const handleSelectTool = (val: string) => {
    if (!val) {
      setToolNumber(undefined);
      return;
    }
    const num = Number(val);
    setToolNumber(num);
    const found = toolTable.find((t) => t.number === num);
    if (found && found.diameter > 0) {
      setToolDiameter(found.diameter);
    }
  };

  const cutCount = useMemo(
    () =>
      previewDoc
        ? previewDoc.layers.reduce(
            (sum, l) => sum + l.segments.filter((s) => s.kind === 'cut').length,
            0,
          )
        : 0,
    [previewDoc],
  );

  return (
    <section className="space-y-3 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-3 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 font-bold uppercase tracking-wider text-[var(--text-secondary)]">
          <Box className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
          Parametric Pocket (2.5D)
        </span>
        {cutCount > 0 && (
          <span className="font-mono-tabular text-[10px] text-[var(--accent-cyan)]">
            {cutCount} cut segs
          </span>
        )}
      </div>

      {/* Pocket Shape Tabs */}
      <div className="grid grid-cols-3 gap-1 rounded bg-[var(--bg-surface)] p-1">
        <button
          type="button"
          onClick={() => setKind('rect_pocket')}
          className={`flex items-center justify-center gap-1 rounded py-1 text-[11px] font-bold transition ${
            kind === 'rect_pocket'
              ? 'bg-[var(--accent-primary)] text-slate-950'
              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
          }`}
        >
          <Square className="h-3 w-3" />
          Rect
        </button>
        <button
          type="button"
          onClick={() => setKind('circ_pocket')}
          className={`flex items-center justify-center gap-1 rounded py-1 text-[11px] font-bold transition ${
            kind === 'circ_pocket'
              ? 'bg-[var(--accent-primary)] text-slate-950'
              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
          }`}
        >
          <Circle className="h-3 w-3" />
          Circle
        </button>
        <button
          type="button"
          onClick={() => setKind('slot')}
          className={`flex items-center justify-center gap-1 rounded py-1 text-[11px] font-bold transition ${
            kind === 'slot'
              ? 'bg-[var(--accent-primary)] text-slate-950'
              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
          }`}
        >
          <Minus className="h-3 w-3" />
          Slot
        </button>
      </div>

      {/* Geometry Fields */}
      <div className="grid grid-cols-2 gap-2">
        <label className="flex flex-col gap-1">
          <span className="text-[11px] text-[var(--text-secondary)]">Center X (mm)</span>
          <input
            type="number"
            step="any"
            value={centerX}
            onChange={(e) => setCenterX(Number(e.target.value) || 0)}
            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-[11px] text-[var(--text-secondary)]">Center Y (mm)</span>
          <input
            type="number"
            step="any"
            value={centerY}
            onChange={(e) => setCenterY(Number(e.target.value) || 0)}
            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
          />
        </label>

        {kind === 'rect_pocket' && (
          <>
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[var(--text-secondary)]">Length X (mm)</span>
              <input
                type="number"
                step="any"
                min={0.1}
                value={lengthX}
                onChange={(e) => setLengthX(Number(e.target.value) || 0)}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[var(--text-secondary)]">Width Y (mm)</span>
              <input
                type="number"
                step="any"
                min={0.1}
                value={widthY}
                onChange={(e) => setWidthY(Number(e.target.value) || 0)}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
              />
            </label>
            <label className="col-span-2 flex flex-col gap-1">
              <span className="text-[11px] text-[var(--text-secondary)]">Corner Radius (mm)</span>
              <input
                type="number"
                step="any"
                min={0}
                value={cornerRadius}
                onChange={(e) => setCornerRadius(Math.max(0, Number(e.target.value) || 0))}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
              />
            </label>
          </>
        )}

        {kind === 'circ_pocket' && (
          <label className="col-span-2 flex flex-col gap-1">
            <span className="text-[11px] text-[var(--text-secondary)]">Diameter (mm)</span>
            <input
              type="number"
              step="any"
              min={0.1}
              value={diameter}
              onChange={(e) => setDiameter(Number(e.target.value) || 0)}
              className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
            />
          </label>
        )}

        {kind === 'slot' && (
          <>
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[var(--text-secondary)]">Slot Length (mm)</span>
              <input
                type="number"
                step="any"
                min={0.1}
                value={slotLength}
                onChange={(e) => setSlotLength(Number(e.target.value) || 0)}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[var(--text-secondary)]">Slot Width (mm)</span>
              <input
                type="number"
                step="any"
                min={0.1}
                value={slotWidth}
                onChange={(e) => setSlotWidth(Number(e.target.value) || 0)}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
              />
            </label>
            <label className="col-span-2 flex flex-col gap-1">
              <span className="text-[11px] text-[var(--text-secondary)]">Angle (°)</span>
              <input
                type="number"
                step="any"
                value={slotAngleDeg}
                onChange={(e) => setSlotAngleDeg(Number(e.target.value) || 0)}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
              />
            </label>
          </>
        )}
      </div>

      {/* Tool & Cutting Parameters */}
      <div className="grid grid-cols-2 gap-2 border-t border-[var(--border-subtle)] pt-2">
        {toolTable.length > 0 && (
          <label className="col-span-2 flex flex-col gap-1">
            <span className="text-[11px] text-[var(--text-secondary)]">Tool Table Preset</span>
            <select
              value={toolNumber ?? ''}
              onChange={(e) => handleSelectTool(e.target.value)}
              className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 text-xs"
            >
              <option value="">Custom tool diameter</option>
              {toolTable.map((t) => (
                <option key={t.number} value={t.number}>
                  T{t.number} · Ø{t.diameter.toFixed(2)} mm {t.name ? `(${t.name})` : ''}
                </option>
              ))}
            </select>
          </label>
        )}

        <label className="flex flex-col gap-1">
          <span className="text-[11px] text-[var(--text-secondary)]">Tool Ø (mm)</span>
          <input
            type="number"
            step="any"
            min={0.1}
            value={toolDiameter}
            onChange={(e) => setToolDiameter(Number(e.target.value) || 0)}
            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-[11px] text-[var(--text-secondary)]">Step Over (%)</span>
          <input
            type="number"
            min={5}
            max={100}
            value={stepOverPct}
            onChange={(e) => setStepOverPct(Number(e.target.value) || 50)}
            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
          />
        </label>

        <label className="flex flex-col gap-1">
          <span className="text-[11px] text-[var(--text-secondary)]">Cut Depth (mm)</span>
          <input
            type="number"
            step="any"
            min={0.05}
            value={depth}
            onChange={(e) => setDepth(Number(e.target.value) || 0)}
            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-[11px] text-[var(--text-secondary)]">Step Down (mm)</span>
          <input
            type="number"
            step="any"
            min={0.05}
            value={stepDown}
            onChange={(e) => setStepDown(Number(e.target.value) || 0)}
            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
          />
        </label>

        <label className="flex flex-col gap-1">
          <span className="text-[11px] text-[var(--text-secondary)]">Surface Z (mm)</span>
          <input
            type="number"
            step="any"
            value={surfaceZ}
            onChange={(e) => setSurfaceZ(Number(e.target.value) || 0)}
            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-[11px] text-[var(--text-secondary)]">Safe Z (mm)</span>
          <input
            type="number"
            step="any"
            value={retractZ}
            onChange={(e) => setRetractZ(Number(e.target.value) || 0)}
            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
          />
        </label>

        <label className="flex flex-col gap-1">
          <span className="text-[11px] text-[var(--text-secondary)]">Feed (mm/min)</span>
          <input
            type="number"
            min={1}
            value={feed}
            onChange={(e) => setFeed(Number(e.target.value) || 100)}
            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-[11px] text-[var(--text-secondary)]">Plunge (mm/min)</span>
          <input
            type="number"
            min={1}
            value={plungeFeed}
            onChange={(e) => setPlungeFeed(Number(e.target.value) || 50)}
            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
          />
        </label>

        <label className="flex flex-col gap-1">
          <span className="text-[11px] text-[var(--text-secondary)]">Direction</span>
          <select
            value={clockwise ? 'cw' : 'ccw'}
            onChange={(e) => setClockwise(e.target.value === 'cw')}
            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 text-xs"
          >
            <option value="ccw">Climb (CCW)</option>
            <option value="cw">Conventional (CW)</option>
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-[11px] text-[var(--text-secondary)]">Finish Allow (mm)</span>
          <input
            type="number"
            step="any"
            min={0}
            value={finishAllowance}
            onChange={(e) => setFinishAllowance(Math.max(0, Number(e.target.value) || 0))}
            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
          />
        </label>
      </div>

      {/* Validation Errors & Warnings */}
      {validation.errors.map((err, idx) => (
        <div
          key={idx}
          className="flex items-start gap-1.5 rounded border border-red-500/40 bg-red-500/10 p-2 text-[11px] text-red-300"
        >
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{err}</span>
        </div>
      ))}
      {validation.warnings.map((w, idx) => (
        <div
          key={idx}
          className="flex items-start gap-1.5 rounded border border-amber-500/40 bg-amber-500/10 p-2 text-[11px] text-amber-200"
        >
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{w}</span>
        </div>
      ))}

      {/* Insert into IGM */}
      <button
        type="button"
        disabled={!previewDoc}
        onClick={handleInsert}
        className="btn-workshop w-full !min-h-8 !bg-[var(--accent-primary)] !text-slate-950 !border-transparent font-bold hover:opacity-90 disabled:opacity-40"
      >
        <PlusCircle className="h-4 w-4" />
        Insert {pocketLabel} into IGM
      </button>
    </section>
  );
};

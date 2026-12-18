import React from 'react';
import type {
  IgmTool,
  IgmToolShapeAxis,
  IgmToolShapeCenterMode,
  IgmToolShapeScaleMode,
  IgmToolShapeTransform,
} from '@kmxcnc/igm';
import type { NormalizedToolMeshResult } from '@kmxcnc/viewer-3d';

export interface ToolMeshSetupControlsProps {
  tool: IgmTool;
  normalized: NormalizedToolMeshResult;
  onUpdateTool: (patch: Partial<IgmTool>) => void;
}

const AXIS_OPTIONS: Array<{ value: IgmToolShapeAxis; label: string }> = [
  { value: 'auto', label: 'Auto' },
  { value: 'Z', label: 'Z' },
  { value: 'Y', label: 'Y' },
  { value: 'X', label: 'X' },
];

const CENTER_OPTIONS: Array<{ value: IgmToolShapeCenterMode; label: string; title: string }> = [
  { value: 'shank', label: 'Shank', title: 'Center spindle axis on the top 20% shank cylinder (best for 1-flute / 3-flute / fly-cutters)' },
  { value: 'origin', label: 'Origin', title: 'Keep model authored (0, 0) spindle centerline' },
  { value: 'bbox', label: 'BBox', title: 'Center on overall bounding-box midpoint' },
];

const SCALE_OPTIONS: Array<{ value: IgmToolShapeScaleMode; label: string; title: string }> = [
  { value: 'match-diameter', label: 'Match Ø', title: 'Scale uniformly so cutting diameter matches Tool Ø' },
  { value: 'raw-mm', label: 'Raw mm', title: 'Use exact model coordinates in millimeters' },
  { value: 'raw-inch', label: 'Raw in', title: 'Convert raw model coordinates from inches to mm (×25.4)' },
];

export const ToolMeshSetupControls: React.FC<ToolMeshSetupControlsProps> = ({
  tool,
  normalized,
  onUpdateTool,
}) => {
  const tr = tool.shapeTransform ?? {};
  const axis = tr.axis ?? 'auto';
  const flip = Boolean(tr.flip);
  const centerMode = tr.centerMode ?? 'shank';
  const scaleMode = tr.scaleMode ?? 'match-diameter';
  const fluteLengthMm = tr.fluteLengthMm;

  const updateTransform = (patch: Partial<IgmToolShapeTransform>) => {
    onUpdateTool({
      shapeTransform: {
        ...tr,
        ...patch,
      },
    });
  };

  const handleApplyDims = () => {
    const nextDia = Math.max(0.05, Math.round(normalized.measuredDiameterMm * 1000) / 1000);
    const nextLen = Math.max(0.5, Math.round(normalized.measuredLengthMm * 100) / 100);
    onUpdateTool({ diameter: nextDia, length: nextLen });
  };

  const pillCls = (active: boolean) =>
    `rounded border px-1.5 py-0.5 text-[10px] font-medium transition ${
      active
        ? 'border-[var(--accent)] bg-[var(--accent)]/15 text-[var(--accent)]'
        : 'border-[var(--border-subtle)] bg-[var(--bg-panel)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
    }`;

  return (
    <div className="space-y-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 p-2 text-[10px]">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <span className="font-semibold uppercase tracking-wide text-[var(--text-muted)]">
          3D Model Setup
        </span>
        <span className="font-mono-tabular text-[var(--text-secondary)]">
          Axis {normalized.resolvedAxis} &middot; Ø {normalized.measuredDiameterMm.toFixed(2)} &times; L{' '}
          {normalized.measuredLengthMm.toFixed(1)} mm
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1">
          <span className="text-[var(--text-muted)]">Axis</span>
          {AXIS_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              onClick={() => updateTransform({ axis: opt.value })}
              className={pillCls(axis === opt.value)}
            >
              {opt.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => updateTransform({ flip: !flip })}
          title="Flip tool 180° (swaps tip and shank)"
          className={pillCls(flip)}
        >
          Flip 180°
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1">
          <span className="text-[var(--text-muted)]">Center</span>
          {CENTER_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              title={opt.title}
              onClick={() => updateTransform({ centerMode: opt.value })}
              className={pillCls(centerMode === opt.value)}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-1">
          <span className="text-[var(--text-muted)]">Scale</span>
          {SCALE_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              title={opt.title}
              onClick={() => updateTransform({ scaleMode: opt.value })}
              className={pillCls(scaleMode === opt.value)}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
        <label
          className="flex items-center gap-1.5 text-[var(--text-muted)]"
          title="Optional cutting-flute Z cutoff in mm above the tip so wider tool holders/collets are ignored for Ø calibration and cut sim"
        >
          <span>Flute Z (mm)</span>
          <input
            type="number"
            min={0}
            step={1}
            placeholder="Full"
            value={fluteLengthMm ?? ''}
            onChange={(e) => {
              const raw = e.target.value.trim();
              if (!raw) {
                updateTransform({ fluteLengthMm: undefined });
              } else {
                const n = Number(raw);
                if (Number.isFinite(n) && n >= 0) {
                  updateTransform({ fluteLengthMm: n > 0 ? n : undefined });
                }
              }
            }}
            className="w-16 rounded border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-1.5 py-0.5 font-mono-tabular text-[10px] text-[var(--text-primary)]"
          />
        </label>

        <button
          type="button"
          onClick={handleApplyDims}
          disabled={normalized.measuredDiameterMm <= 0}
          title="Set Tool Diameter and Length from the 3D model's measured dimensions"
          className="rounded border border-[var(--border-default)] bg-[var(--bg-panel)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-primary)] hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:opacity-40"
        >
          Apply Ø &amp; L from model
        </button>
      </div>
    </div>
  );
};

import { useState } from 'react';
import { Compass, RotateCcw } from 'lucide-react';
import type { ModelDatumPreset } from '../../lib/model-setup-transform';

export interface ModelSetupControlsProps {
  hasTransform: boolean;
  onRotateAxis: (axis: 'X' | 'Y' | 'Z', angleDeg: number) => void;
  onApplyDatum: (preset: ModelDatumPreset) => void;
  onReset: () => void;
}

const DATUM_OPTIONS: ReadonlyArray<{ id: ModelDatumPreset; label: string; title: string }> = [
  { id: 'top-center', label: 'Center', title: 'Set X=0, Y=0 at part center, Z=0 at top' },
  { id: 'front-left', label: 'Front-Left', title: 'Set X=0, Y=0 at front-left corner, Z=0 at top' },
  { id: 'back-left', label: 'Back-Left', title: 'Set X=0, Y=0 at back-left (fixed jaw) corner, Z=0 at top' },
  { id: 'front-right', label: 'Front-Right', title: 'Set X=0, Y=0 at front-right corner, Z=0 at top' },
  { id: 'back-right', label: 'Back-Right', title: 'Set X=0, Y=0 at back-right corner, Z=0 at top' },
];

export function ModelSetupControls({
  hasTransform,
  onRotateAxis,
  onApplyDatum,
  onReset,
}: ModelSetupControlsProps) {
  const [open, setOpen] = useState(false);

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        title="Model Setup: orient part (90°/Flip) and set work zero (Z=0 top + XY datum)"
        className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-semibold transition ${
          open || hasTransform
            ? 'border-amber-400/60 bg-amber-500/25 text-amber-200'
            : 'border-cyan-400/40 bg-cyan-500/15 text-cyan-200 hover:bg-cyan-500/30'
        }`}
      >
        <Compass className="h-3 w-3" />
        Setup
      </button>

      {open && (
        <div className="absolute right-0 top-full z-40 mt-1.5 w-64 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-2.5 text-left text-[10px] text-[var(--text-primary)] shadow-xl">
          <div className="mb-2 flex items-center justify-between">
            <span className="font-bold uppercase tracking-wider text-[var(--text-secondary)]">
              Model Setup (Orientering)
            </span>
            {hasTransform && (
              <button
                type="button"
                onClick={onReset}
                title="Reset model back to original STEP/STL coordinates"
                className="inline-flex items-center gap-1 rounded border border-[var(--border-default)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                <RotateCcw className="h-2.5 w-2.5" />
                Reset
              </button>
            )}
          </div>

          <div className="mb-2">
            <div className="mb-1 text-[9px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              Rotate (Top → Z=0)
            </div>
            <div className="grid grid-cols-4 gap-1">
              <button
                type="button"
                onClick={() => onRotateAxis('X', 90)}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-1 font-semibold hover:border-[var(--accent-primary)]"
              >
                X 90°
              </button>
              <button
                type="button"
                onClick={() => onRotateAxis('Y', 90)}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-1 font-semibold hover:border-[var(--accent-primary)]"
              >
                Y 90°
              </button>
              <button
                type="button"
                onClick={() => onRotateAxis('Z', 90)}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-1 font-semibold hover:border-[var(--accent-primary)]"
              >
                Z 90°
              </button>
              <button
                type="button"
                onClick={() => onRotateAxis('X', 180)}
                title="Flip part upside-down (Setup 2)"
                className="rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-1 font-semibold hover:border-[var(--accent-primary)]"
              >
                Flip
              </button>
            </div>
          </div>

          <div className="mb-1.5">
            <div className="mb-1 text-[9px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              Work Zero / Datum (Top = Z0)
            </div>
            <div className="flex flex-wrap gap-1">
              {DATUM_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  title={opt.title}
                  onClick={() => onApplyDatum(opt.id)}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-1 font-semibold hover:border-[var(--accent-primary)]"
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <p className="mt-1.5 text-[9px] text-[var(--text-muted)]">
            Tip: Klicka på valfri plan STEP-yta och tryck <strong>Topp (Z=0)</strong> för att lägga den vågrätt uppåt.
          </p>
        </div>
      )}
    </div>
  );
}

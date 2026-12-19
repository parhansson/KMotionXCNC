import { useState } from 'react';
import { SlidersHorizontal } from 'lucide-react';
import type { IgmViseFixture } from '@kmxcnc/igm';

export interface ViseFixtureControlsProps {
  enabled: boolean;
  onToggle: (enabled: boolean) => void;
  config: IgmViseFixture;
  onUpdate: (patch: Partial<IgmViseFixture>) => void;
  collisionCount: number;
}

export function ViseFixtureControls({
  enabled,
  onToggle,
  config,
  onUpdate,
  collisionCount,
}: ViseFixtureControlsProps) {
  const [open, setOpen] = useState(false);

  return (
    <div className="relative flex items-center gap-1 border-l border-[var(--border-subtle)] pl-2.5">
      <button
        type="button"
        onClick={() => onToggle(!enabled)}
        title="Auto-clamp parametric machine vise around active stock and check tool/holder crashes"
        className={`rounded border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider transition ${
          enabled
            ? collisionCount > 0
              ? 'border-red-500/80 bg-red-500/20 text-red-300'
              : 'border-[var(--accent-primary)] bg-[var(--accent-primary)]/20 text-[var(--accent-primary)]'
            : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
        }`}
      >
        Vise{enabled ? ` (${config.clampAxis})` : ''}
      </button>

      {enabled && (
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          title="Configure vise jaw dimensions, stick-out & clearance"
          className={`rounded border p-0.5 transition ${
            open
              ? 'border-[var(--accent-primary)] bg-[var(--accent-primary)]/15 text-[var(--accent-primary)]'
              : 'border-[var(--border-subtle)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
          }`}
        >
          <SlidersHorizontal className="h-3 w-3" />
        </button>
      )}

      {enabled && open && (
        <div className="absolute bottom-full right-0 z-30 mb-1.5 w-64 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-2.5 shadow-xl">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-secondary)]">
              Machine Vise (Auto-Clamp)
            </span>
            <div className="flex gap-1">
              {(['Y', 'X'] as const).map((ax) => (
                <button
                  key={ax}
                  type="button"
                  onClick={() => onUpdate({ clampAxis: ax })}
                  className={`rounded border px-1.5 py-0.5 text-[10px] font-bold ${
                    config.clampAxis === ax
                      ? 'border-[var(--accent-primary)] bg-[var(--accent-primary)]/20 text-[var(--accent-primary)]'
                      : 'border-[var(--border-default)] text-[var(--text-muted)]'
                  }`}
                >
                  {ax}
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-1.5 text-[10px]">
            <label className="flex flex-col gap-0.5 text-[var(--text-muted)]">
              <span>Stick-out (mm)</span>
              <input
                type="number"
                min={0}
                max={80}
                step={0.5}
                value={config.stickOutMm}
                onChange={(e) => onUpdate({ stickOutMm: Math.max(0, Number(e.target.value) || 0) })}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[var(--text-primary)]"
              />
            </label>
            <label className="flex flex-col gap-0.5 text-[var(--text-muted)]">
              <span>Clearance (mm)</span>
              <input
                type="number"
                min={0}
                max={10}
                step={0.1}
                value={config.clearanceMm ?? 0.5}
                onChange={(e) => onUpdate({ clearanceMm: Math.max(0, Number(e.target.value) || 0) })}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[var(--text-primary)]"
              />
            </label>
            <label className="flex flex-col gap-0.5 text-[var(--text-muted)]">
              <span>Jaw Width (mm)</span>
              <input
                type="number"
                min={20}
                max={400}
                step={5}
                value={config.jawWidthMm}
                onChange={(e) => onUpdate({ jawWidthMm: Math.max(20, Number(e.target.value) || 20) })}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[var(--text-primary)]"
              />
            </label>
            <label className="flex flex-col gap-0.5 text-[var(--text-muted)]">
              <span>Jaw Height (mm)</span>
              <input
                type="number"
                min={10}
                max={120}
                step={2}
                value={config.jawHeightMm}
                onChange={(e) => onUpdate({ jawHeightMm: Math.max(10, Number(e.target.value) || 10) })}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[var(--text-primary)]"
              />
            </label>
            <label className="flex flex-col gap-0.5 text-[var(--text-muted)]">
              <span>Jaw Thick (mm)</span>
              <input
                type="number"
                min={5}
                max={60}
                step={1}
                value={config.jawThicknessMm}
                onChange={(e) =>
                  onUpdate({ jawThicknessMm: Math.max(5, Number(e.target.value) || 5) })
                }
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[var(--text-primary)]"
              />
            </label>
            <label className="flex flex-col gap-0.5 text-[var(--text-muted)]">
              <span>Step Jaw (mm)</span>
              <input
                type="number"
                min={0}
                max={15}
                step={0.5}
                value={config.stepDepthMm ?? 0}
                onChange={(e) => {
                  const v = Math.max(0, Number(e.target.value) || 0);
                  onUpdate({ stepDepthMm: v, stepWidthMm: v });
                }}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[var(--text-primary)]"
              />
            </label>
          </div>
        </div>
      )}
    </div>
  );
}

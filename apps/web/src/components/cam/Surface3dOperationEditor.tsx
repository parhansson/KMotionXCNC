import type { CamOperationSurface3dParams, IgmTool } from '@kmxcnc/igm';
import { NumberInput } from '../ui/NumberInput';
import { resolveToolNumberForSpec } from '../../lib/tool-match';

export interface Surface3dOperationEditorProps {
  params: CamOperationSurface3dParams;
  toolTable: readonly IgmTool[];
  resolvedTool?: IgmTool;
  onSaveAutoTool?: (tool: IgmTool) => void;
  onChange: (patch: Partial<CamOperationSurface3dParams>) => void;
}

export function Surface3dOperationEditor({
  params,
  toolTable,
  resolvedTool,
  onSaveAutoTool,
  onChange,
}: Surface3dOperationEditorProps) {
  const isRough = params.strategy === 'waterline';

  return (
    <div className="space-y-2.5 rounded border border-cyan-500/30 bg-cyan-500/5 p-2.5 text-[11px]">
      {/* Strategy toggle */}
      <div className="flex items-center justify-between gap-2">
        <span className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
          3D Strategy
        </span>
        <div className="flex gap-1">
          <button
            type="button"
            onClick={() =>
              onChange({
                strategy: 'waterline',
                toolShape: 'flat',
                finishAllowanceMm: params.finishAllowanceMm || 0.3,
              })
            }
            className={`rounded border px-2 py-0.5 text-[10px] font-semibold transition ${
              isRough
                ? 'border-orange-400/70 bg-orange-500/25 text-orange-200'
                : 'border-[var(--border-default)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            3D Rough
          </button>
          <button
            type="button"
            onClick={() =>
              onChange({
                strategy: 'parallel',
                toolShape: 'ball',
                finishAllowanceMm: 0,
              })
            }
            className={`rounded border px-2 py-0.5 text-[10px] font-semibold transition ${
              !isRough
                ? 'border-emerald-400/70 bg-emerald-500/25 text-emerald-200'
                : 'border-[var(--border-default)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            3D Finish
          </button>
        </div>
      </div>

      {/* Tool shape */}
      <div className="flex items-center justify-between gap-2">
        <span className="text-[10px] font-semibold text-[var(--text-muted)]">Cutter Shape</span>
        <div className="flex gap-1">
          {(['ball', 'flat', 'bullnose'] as const).map((shape) => (
            <button
              key={shape}
              type="button"
              onClick={() => {
                onChange({
                  toolShape: shape,
                  toolNumber: resolveToolNumberForSpec(
                    params.toolNumber,
                    params.toolDiameter,
                    shape,
                    toolTable,
                  ),
                  ...(shape === 'bullnose' && !params.cornerRadius
                    ? { cornerRadius: Number((params.toolDiameter * 0.15).toFixed(2)) }
                    : {}),
                });
              }}
              className={`rounded border px-2 py-0.5 text-[10px] font-semibold capitalize transition ${
                params.toolShape === shape
                  ? 'border-[var(--accent-primary)] bg-[var(--accent-primary)]/20 text-[var(--accent-primary)]'
                  : 'border-[var(--border-default)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              {shape}
            </button>
          ))}
        </div>
      </div>

      {/* Tool number & diameter */}
      <div className="grid grid-cols-2 gap-2">
        <label className="flex flex-col gap-0.5">
          <span className="text-[10px] text-[var(--text-muted)]">Tool</span>
          <select
            value={params.toolNumber ?? ''}
            onChange={(e) => {
              const num = e.target.value ? Number(e.target.value) : undefined;
              const match = num !== undefined ? toolTable.find((t) => t.number === num) : undefined;
              onChange({
                toolNumber: num,
                ...(match && match.diameter > 0 ? { toolDiameter: match.diameter } : {}),
                ...(match?.type === 'ball'
                  ? { toolShape: 'ball' }
                  : match?.type === 'flat'
                    ? { toolShape: 'flat' }
                    : {}),
              });
            }}
            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 text-[11px]"
          >
            <option value="">
              {resolvedTool ? `Auto (T${resolvedTool.number})` : 'Auto'}
            </option>
            {toolTable.map((t) => (
              <option key={t.number} value={t.number}>
                T{t.number} · {t.type} Ø{t.diameter} {t.name ? `(${t.name})` : ''}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-0.5">
          <span className="text-[10px] text-[var(--text-muted)]">Diameter (mm)</span>
          <NumberInput
            min={0.5}
            max={100}
            step={0.5}
            value={params.toolDiameter}
            onChange={(v) => {
              onChange({
                toolDiameter: v,
                toolNumber: resolveToolNumberForSpec(
                  params.toolNumber,
                  v,
                  params.toolShape,
                  toolTable,
                ),
              });
            }}
            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
          />
        </label>
      </div>

      {params.toolNumber === undefined && resolvedTool && onSaveAutoTool && (
        <div className="flex items-center justify-between gap-2 rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[10px]">
          <span className="font-mono-tabular text-amber-200">
            Auto → T{resolvedTool.number} ({resolvedTool.type} Ø{Number(resolvedTool.diameter.toFixed(2))})
          </span>
          <button
            type="button"
            onClick={() => {
              onSaveAutoTool({
                ...resolvedTool,
                length: resolvedTool.length > 0 ? resolvedTool.length : 40,
              });
              onChange({ toolNumber: resolvedTool.number });
            }}
            className="rounded border border-amber-400/50 bg-amber-500/20 px-1.5 py-0.5 text-[9px] font-semibold uppercase text-amber-200 hover:bg-amber-500/30"
          >
            Save to Tools
          </button>
        </div>
      )}

      {params.toolShape === 'bullnose' && (
        <label className="flex items-center justify-between gap-2">
          <span className="text-[10px] text-[var(--text-muted)]">Corner Radius (mm)</span>
          <NumberInput
            min={0.1}
            max={params.toolDiameter * 0.49}
            step={0.1}
            value={params.cornerRadius ?? 0.5}
            onChange={(v) => onChange({ cornerRadius: v })}
            className="w-24 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 text-right font-mono-tabular text-[11px]"
          />
        </label>
      )}

      {/* Stepover, Stepdown, Sample Step, Allowance */}
      <div className="grid grid-cols-2 gap-2">
        <label className="flex flex-col gap-0.5">
          <span className="text-[10px] text-[var(--text-muted)]">Stepover (mm)</span>
          <NumberInput
            min={0.15}
            max={50}
            step={0.1}
            value={params.stepOverMm}
            onChange={(v) => onChange({ stepOverMm: v })}
            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
          />
        </label>

        {isRough ? (
          <label className="flex flex-col gap-0.5">
            <span className="text-[10px] text-[var(--text-muted)]">Stepdown Z (mm)</span>
            <NumberInput
              min={0.25}
              max={30}
              step={0.25}
              value={params.stepDownMm}
              onChange={(v) => onChange({ stepDownMm: v })}
              className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
            />
          </label>
        ) : (
          <label className="flex flex-col gap-0.5">
            <span className="text-[10px] text-[var(--text-muted)]">Sample Step (mm)</span>
            <NumberInput
              min={0.2}
              max={10}
              step={0.1}
              value={params.sampleStepMm}
              onChange={(v) => onChange({ sampleStepMm: v })}
              className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
            />
          </label>
        )}

        <label className="flex flex-col gap-0.5">
          <span className="text-[10px] text-[var(--text-muted)]">Allowance (mm)</span>
          <NumberInput
            min={0}
            max={5}
            step={0.05}
            value={params.finishAllowanceMm}
            onChange={(v) => onChange({ finishAllowanceMm: v })}
            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
          />
        </label>

        <label className="flex flex-col gap-0.5">
          <span className="text-[10px] text-[var(--text-muted)]">Angle (deg)</span>
          <div className="flex items-center gap-1">
            <NumberInput
              min={-180}
              max={180}
              step={15}
              value={params.angleDeg}
              onChange={(v) => onChange({ angleDeg: v })}
              className="w-full rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
            />
            {[0, 45, 90].map((ang) => (
              <button
                key={ang}
                type="button"
                onClick={() => onChange({ angleDeg: ang })}
                className={`rounded border px-1 py-0.5 text-[9px] font-semibold ${
                  Math.abs(params.angleDeg - ang) < 0.1
                    ? 'border-[var(--accent-primary)] text-[var(--accent-primary)]'
                    : 'border-[var(--border-default)] text-[var(--text-muted)]'
                }`}
              >
                {ang}°
              </button>
            ))}
          </div>
        </label>
      </div>

      {!isRough && (
        <label className="flex cursor-pointer items-center gap-2 text-[11px] text-[var(--text-secondary)]">
          <input
            type="checkbox"
            checked={Boolean(params.crossPass)}
            onChange={(e) => onChange({ crossPass: e.target.checked })}
            className="accent-[var(--accent-primary)]"
          />
          <span>Cross Pass (+90° perpendicular finishing pass)</span>
        </label>
      )}

      {/* Feed & Plunge */}
      <div className="grid grid-cols-2 gap-2">
        <label className="flex flex-col gap-0.5">
          <span className="text-[10px] text-[var(--text-muted)]">Feed (mm/min)</span>
          <NumberInput
            min={10}
            max={20000}
            step={50}
            value={params.feedRate ?? 800}
            onChange={(v) => onChange({ feedRate: v })}
            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
          />
        </label>
        <label className="flex flex-col gap-0.5">
          <span className="text-[10px] text-[var(--text-muted)]">Plunge (mm/min)</span>
          <NumberInput
            min={10}
            max={5000}
            step={20}
            value={params.plungeFeed ?? 200}
            onChange={(v) => onChange({ plungeFeed: v })}
            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
          />
        </label>
      </div>
    </div>
  );
}

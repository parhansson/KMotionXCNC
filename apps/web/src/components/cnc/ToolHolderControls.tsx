import {
  createToolHolderFromPreset,
  TOOL_HOLDER_PRESETS,
  type IgmTool,
  type ToolHolderPresetId,
} from '@kmxcnc/igm';

export interface ToolHolderControlsProps {
  tool: IgmTool;
  onChange: (patch: Partial<IgmTool>) => void;
}

export function ToolHolderControls({ tool, onChange }: ToolHolderControlsProps) {
  const activePreset = (tool.holder?.preset ?? 'none') as ToolHolderPresetId;
  const activeSpec = TOOL_HOLDER_PRESETS.find((p) => p.id === activePreset);
  const stickout = tool.holder?.stickoutMm ?? Math.max(tool.length || 30, 12);

  return (
    <div className="flex flex-col gap-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
          Tool Holder
        </span>
        {activeSpec && activePreset !== 'none' && (
          <span className="truncate text-[10px] text-[var(--text-muted)]">
            {activeSpec.description}
          </span>
        )}
      </div>

      <div className="flex flex-wrap gap-1">
        {TOOL_HOLDER_PRESETS.map((preset) => {
          const selected = activePreset === preset.id;
          return (
            <button
              key={preset.id}
              type="button"
              onClick={() =>
                onChange({
                  holder: createToolHolderFromPreset(preset.id, stickout),
                })
              }
              className={`rounded border px-2 py-0.5 text-[10px] font-semibold transition ${
                selected
                  ? 'border-[var(--accent-primary)] bg-[var(--accent-primary)]/20 text-[var(--accent-primary)]'
                  : 'border-[var(--border-default)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              {preset.label}
            </button>
          );
        })}
      </div>

      {tool.holder && tool.holder.segments.length > 0 && (
        <label className="mt-0.5 flex items-center justify-between gap-2 text-[11px] text-[var(--text-secondary)]">
          <span>Stickout (tip → nut, mm)</span>
          <input
            type="number"
            min={4}
            max={200}
            step={1}
            value={stickout}
            onChange={(e) => {
              const next = Math.max(4, Number(e.target.value) || 4);
              onChange({
                holder: {
                  ...tool.holder!,
                  stickoutMm: next,
                },
              });
            }}
            className="w-20 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-0.5 text-right font-mono-tabular text-[11px]"
          />
        </label>
      )}
    </div>
  );
}

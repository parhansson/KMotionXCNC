import React, { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Wrench } from 'lucide-react';
import type { IgmTool } from '@kmxcnc/igm';
import { editLibraryTool, isUndercut, undercutOptions } from '../../lib/undercut-tools';

export interface ProgramToolsCardProps {
  /** Saved project tools from `workingIgm.tools`. */
  projectTools: readonly IgmTool[];
  /** Live resolved tools required by the compiled CAM program (`optimizedIgm.tools`). */
  programTools: readonly IgmTool[];
  /** Tool numbers actively referenced by enabled CAM operations. */
  usedToolNumbers: readonly number[];
  onOpenLibrary: () => void;
  /** Upserts a tool into `workingIgm.tools` (promotes an auto-allocated tool or edits an existing one). */
  onUpsertProjectTool: (tool: IgmTool) => void;
}

const TOOL_TYPE_OPTIONS: ReadonlyArray<{ value: IgmTool['type']; label: string }> = [
  { value: 'flat', label: 'Flat' },
  { value: 'ball', label: 'Ball' },
  { value: 'bullnose', label: 'Bullnose' },
  ...undercutOptions,
  { value: 'drill', label: 'Drill' },
  { value: 'vbit', label: 'V-Bit' },
  { value: 'laser', label: 'Laser' },
  { value: 'custom', label: 'Custom' },
];

export const ProgramToolsCard: React.FC<ProgramToolsCardProps> = ({
  projectTools,
  programTools,
  usedToolNumbers,
  onOpenLibrary,
  onUpsertProjectTool,
}) => {
  const [expanded, setExpanded] = useState(false);
  const [showAll, setShowAll] = useState(false);

  const usedSet = useMemo(() => new Set(usedToolNumbers), [usedToolNumbers]);

  const allRows = useMemo(() => {
    const projectMap = new Map<number, IgmTool>();
    for (const t of projectTools) projectMap.set(t.number, t);

    const merged = new Map<number, { tool: IgmTool; isAuto: boolean; inUse: boolean }>();
    for (const t of projectTools) {
      merged.set(t.number, { tool: t, isAuto: false, inUse: usedSet.has(t.number) });
    }
    for (const t of programTools) {
      const existing = projectMap.get(t.number);
      const inUse = usedSet.has(t.number);
      if (existing && Math.abs(existing.diameter - t.diameter) <= 0.05) {
        merged.set(t.number, { tool: existing, isAuto: false, inUse });
      } else {
        merged.set(t.number, { tool: t, isAuto: true, inUse });
      }
    }
    return Array.from(merged.values()).sort((a, b) => a.tool.number - b.tool.number);
  }, [projectTools, programTools, usedSet]);

  const usedRows = useMemo(() => allRows.filter((r) => r.inUse), [allRows]);
  const visibleRows = showAll ? allRows : usedRows;

  return (
    <section className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] px-2.5 py-2 text-xs">
      <div className="flex items-center justify-between gap-1.5">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex min-w-0 items-center gap-1.5 text-left font-bold uppercase tracking-wider text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          title={expanded ? 'Collapse tool list' : 'Expand program tool list'}
        >
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          )}
          <Wrench className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
          <span>Tools</span>
          <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono-tabular text-[10px] font-semibold text-[var(--text-primary)]">
            {usedRows.length}
            {allRows.length > usedRows.length ? `/${allRows.length}` : ''}
          </span>
        </button>

        <div className="flex items-center gap-1">
          {expanded && allRows.length > usedRows.length && (
            <button
              type="button"
              onClick={() => setShowAll((v) => !v)}
              title="Toggle between tools used in active operations and all project tools"
              className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold transition ${
                showAll
                  ? 'border-[var(--accent-primary)]/60 bg-[var(--accent-primary)]/15 text-[var(--accent-primary)]'
                  : 'border-[var(--border-default)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
              }`}
            >
              {showAll ? 'All' : 'Used'}
            </button>
          )}
          <button
            type="button"
            onClick={onOpenLibrary}
            className="rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] font-semibold text-[var(--accent-cyan)] transition hover:border-[var(--accent-cyan)]/60"
          >
            Machining Library…
          </button>
        </div>
      </div>

      {expanded && (
        <div className="mt-2 space-y-1">
          {visibleRows.length === 0 ? (
            <div className="px-1 py-1 text-[10px] text-[var(--text-muted)]">
              No tools assigned to active operations yet.
            </div>
          ) : (
            visibleRows.map(({ tool, isAuto, inUse }) => (
              <div
                key={tool.number}
                className={`flex items-center gap-1.5 rounded border px-2 py-1 text-[11px] ${
                  inUse
                    ? 'border-[var(--border-subtle)] bg-[var(--bg-surface)]/70'
                    : 'border-[var(--border-subtle)]/50 bg-[var(--bg-surface)]/30 opacity-70'
                }`}
              >
                <span className="w-7 shrink-0 font-mono-tabular font-bold text-[var(--accent-primary)]">
                  T{tool.number}
                </span>
                <select
                  value={tool.type}
                  onChange={(e) => {
                    const type = e.target.value as IgmTool['type'];
                    let updated: IgmTool;
                    try {
                      updated = editLibraryTool(tool, {
                        type, length: tool.length > 0 ? tool.length : 40,
                      });
                    } catch {
                      onOpenLibrary();
                      return;
                    }
                    onUpsertProjectTool(updated);
                  }}
                  title="Change tool type (updates Cut Sim & Project Tools)"
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1 py-0.5 text-[10px] text-[var(--text-primary)]"
                >
                  {TOOL_TYPE_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
                <span className="font-mono-tabular text-[var(--text-primary)]">
                  Ø{Number(tool.diameter.toFixed(2))}
                  {isUndercut(tool.type) && (
                    <span className="block text-amber-300">
                      H{tool.headHeight ?? '—'} · neck Ø{tool.neckDiameter ?? '—'} mm.
                      Verify dimensions in Manage… and check entry and exit clearance.
                    </span>
                  )}
                </span>
                {tool.holder?.preset && tool.holder.preset !== 'none' && (
                  <span className="rounded bg-slate-700/60 px-1 py-0.5 font-mono-tabular text-[9px] uppercase text-slate-300">
                    {tool.holder.preset}
                  </span>
                )}
                {isAuto && (
                  <button
                    type="button"
                    onClick={() =>
                      onUpsertProjectTool({
                        ...tool,
                        length: tool.length > 0 ? tool.length : 40,
                      })
                    }
                    title="Auto-allocated for this program — click to save into Project Tools"
                    className="ml-auto rounded border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[9px] font-semibold uppercase text-amber-300 hover:bg-amber-500/25"
                  >
                    auto · Save
                  </button>
                )}
              </div>
            ))
          )}
        </div>
      )}
    </section>
  );
};

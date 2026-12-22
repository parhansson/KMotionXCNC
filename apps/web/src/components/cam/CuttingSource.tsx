import React, { useState } from 'react';
import { Settings } from 'lucide-react';
import { LibrarySelect } from '../ui/LibrarySelect';
import { calculateMilling, machineWarnings, recipeConflicts } from '@kmxcnc/cam-engine';
import type { IgmTool, MachiningSetup, MillingCalculation } from '@kmxcnc/igm';
import type { PluginRegistry } from '@kmxcnc/plugin-sdk';
import { useLibraryRows } from './JobLibraryPicker';
import { LibraryRow } from '../modals/LibraryLayout';

type Mode = 'job' | 'manual' | 'calculated' | 'recipe';
const field = 'w-full min-w-0 rounded border border-[var(--border-default)] bg-[var(--bg-input)] p-1.5';

export function SourceMode({ mode, operation, calculated, change }: {
  mode: Mode; operation?: boolean; calculated: boolean; change: (mode: Mode) => void;
}) {
  return <LibraryRow label="Source"><select className={field} value={mode} onChange={e => change(e.target.value as Mode)}>
    {operation && <option value="job">Inherit from job</option>}
    <option value="manual">Manual</option>
    {calculated && <option value="calculated">Calculated</option>}
    <option value="recipe">Recipe</option>
  </select></LibraryRow>;
}

export function MillingCalculator({ registry, setup = {}, tool, saved, paused = false, manage, choose }: {
  registry: PluginRegistry; setup?: MachiningSetup; tool?: IgmTool; saved?: MillingCalculation;
  paused?: boolean; manage?: (target?: MillingCalculation['recommendation']) => void; choose: (value: MillingCalculation) => void;
}) {
  const { rows, error, sourcePicker } = useLibraryRows(registry, 'recommendation', paused, saved?.recommendation);
  const [selection, select] = useState<MillingCalculation['recommendation']>();
  const candidates = rows.map(row => ({ row, conflicts: recipeConflicts(row.data, setup, tool) }))
    .sort((a, b) => a.conflicts.length - b.conflicts.length);
  const selected = candidates.find(({ row }) => row.id === selection?.id &&
    row.pluginId === selection.pluginId && row.providerId === selection.providerId)?.row ??
    candidates[0]?.row ?? saved?.recommendation;
  let proposal: MillingCalculation | undefined;
  let reason = '';
  if (selected) {
    try { proposal = calculateMilling(selected, setup, tool); }
    catch (e) { reason = (e as Error).message; }
  }
  const warnings = proposal ? machineWarnings({ setup, ...proposal, coolant: selected?.data.coolant }) : [];
  return <div className="space-y-1 py-1">
    {sourcePicker}
    <LibraryRow searchable label="Cutting data">
      <span className="flex min-w-0 items-center gap-1">
        <LibrarySelect label="Cutting data" value={String(candidates.findIndex(c => c.row === selected))}
          choose={key => select(candidates[Number(key)]?.row)}
          options={candidates.length ? candidates.map(({ row, conflicts }, i) => ({
            value: String(i), label: row.name + (conflicts.length ? ` · Check: ${conflicts.join(', ')}` : ''),
            keywords: `${row.data.material} ${row.data.cutterMaterial} ${row.data.toolType}`,
          })) : [{ value: '-1', label: selected?.name ?? 'No cutting data', disabled: true }]} />
        {manage && <button type="button" aria-label="Manage cutting data" onClick={() => manage(selected)}><Settings size={16} /></button>}
      </span>
    </LibraryRow>
    {selected && <>
      <div>Vc {selected.data.vc} m/min · fz {selected.data.fz} mm/tooth</div>
      {selected.data.notes && <p className="text-[var(--text-muted)]">{selected.data.notes}</p>}
    </>}
    {proposal && <div>Proposed: {proposal.spindleSpeed} rpm · {proposal.feedRate} mm/min</div>}
    {[error, reason, ...warnings].filter(Boolean).map(w => <p className="text-amber-500" key={w}>{w}</p>)}
    {saved && <p>Stored: {saved.recommendation.name} · {saved.spindleSpeed} rpm · {saved.feedRate} mm/min</p>}
    <button type="button" className="btn-workshop" disabled={!proposal || !!warnings.length}
      onClick={() => proposal && choose(proposal)}>Use calculated speeds</button>
    <p className="text-[var(--text-muted)]">Check plunge separately. Changes only when selected.</p>
  </div>;
}

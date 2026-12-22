import React, { useState } from 'react';
import type { IgmTool, PendingTool, ToolDefinition } from '@kmxcnc/igm';
import { useCncRuntime } from '../../context/CncContext';
import { useLibraryRows } from '../cam/JobLibraryPicker';
import { LibrarySelect } from '../ui/LibrarySelect';
import { assignDefinition, mismatches } from '../../lib/library-target';
import type { ToolTemplate } from '../../lib/global-tool-library-storage';

export function ToolMatch({ slot, suggested, occupied, machine, templates, initial, assign, close }: {
  slot?: PendingTool; suggested: number; occupied: Set<number>; machine: readonly IgmTool[];
  templates: ToolTemplate[]; initial?: string; assign: (tool: IgmTool) => void; close: () => void;
}) {
  const { pluginRegistry } = useCncRuntime();
  const { rows, sourcePicker, error } = useLibraryRows(pluginRegistry, 'tool', false);
  const [key, setKey] = useState(initial ?? '');
  const [text, setText] = useState(String(suggested));
  const number = slot?.number ?? Number(text);
  const candidates: { value: string; name: string; data: ToolDefinition }[] = [
    ...templates.map(t => ({ value: t.id, name: t.name, data: t.data })),
    ...rows.filter(r => r.pluginId !== 'local-machining-data' || r.providerId !== 'local')
      .map(r => ({ value: JSON.stringify([r.pluginId, r.providerId, r.id]), name: `${r.name} (${r.providerId})`, data: r.data })),
    ...machine.filter(t => t.number === number && t.diameter > 0 && t.length > 0)
      .map(t => ({ value: `machine:${number}`, name: `Machine T${number} · ${t.name ?? ''}`, data: t })),
  ];
  const options = candidates.map(({ value, name, data }) => {
    const conflicts = slot ? mismatches(slot, data) : [];
    return { value, conflicts, label: `${name} · ${data.type} Ø${data.diameter} L${data.length}` +
      (conflicts.length ? ` · Check: ${conflicts.join(', ')}` : '') };
  }).sort((a, b) => a.conflicts.length - b.conflicts.length);
  const chosen = candidates.find(c => c.value === key);
  const invalid = !Number.isSafeInteger(number) || number < 1 || (!slot && occupied.has(number));
  return <div className="space-y-2 border-b border-[var(--border-default)] p-3 text-xs">
    {sourcePicker}
    <div className="flex flex-wrap items-center gap-2">
      {slot ? <strong>Match T{number} · {slot.type ?? 'Unknown type'} · Ø{slot.diameter ?? '?'} · L{slot.length ?? '?'}</strong>
        : <label>Project T <input type="number" min={1} step={1} value={text}
          className="w-16 bg-[var(--bg-input)] p-1" onChange={e => setText(e.target.value)} /></label>}
      <LibrarySelect label="Tool definition" value={key} choose={setKey} options={options} />
      <button type="button" className="btn-workshop" disabled={!chosen || invalid}
        onClick={() => {
          if (!chosen || invalid) return;
          if (slot && mismatches(slot, chosen.data).length &&
              !window.confirm(`Replace known dimensions or type for T${number}? Original NC is not changed.`)) return;
          assign(assignDefinition(number, chosen.data));
        }}>{slot ? `Assign to T${number}` : 'Add to project'}</button>
      <button type="button" className="btn-workshop" onClick={close}>Close</button>
    </div>
    {invalid && <p role="alert">Choose an unused positive project number.</p>}
    {error && <p role="alert">{error}</p>}
    {!options.length && <p>Create a definition in Tool Library first.</p>}
  </div>;
}

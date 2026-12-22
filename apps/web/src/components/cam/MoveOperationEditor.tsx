import type { OperationEditorProps } from './OperationEditorProps';
import { Plus, Trash2 } from 'lucide-react';
import type { CamMoveWaypoint } from '@kmxcnc/igm';
import { NumberInput } from '../ui/NumberInput';

export function MoveOperationEditor({
  op,
  jobDefaults,
  onUpdateOperation,
}: OperationEditorProps) {
  const waypoints: CamMoveWaypoint[] = op.move?.waypoints ?? [];
  const setWaypoints = (next: CamMoveWaypoint[]) =>
    onUpdateOperation(op.id, (cur) => ({
      ...cur,
      move: { waypoints: next },
    }));

  return (
    <div className="space-y-1.5 text-[10px]">
      <div className="flex items-center justify-between">
        <span className="text-[var(--text-muted)]">
          Waypoints (blank axis = keep current)
        </span>
        <button
          type="button"
          onClick={() =>
            setWaypoints([...waypoints, { rapid: true }])
          }
          className="btn-workshop !min-h-5 !px-1.5 !text-[10px]"
        >
          <Plus className="h-3 w-3" />
          Waypoint
        </button>
      </div>

      {waypoints.length === 0 ? (
        <div className="rounded border border-dashed border-[var(--border-default)] p-2 text-[var(--text-muted)]">
          Add waypoints to route the tool across Z planes or around clamps/fixtures.
        </div>
      ) : (
        <div className="space-y-1">
          {waypoints.map((wp, wpIdx) => (
            <div
              key={wpIdx}
              className="grid grid-cols-[44px_1fr_1fr_1fr_auto] items-center gap-1"
            >
              <button
                type="button"
                onClick={() => {
                  const next = waypoints.map((w, i) =>
                    i === wpIdx ? { ...w, rapid: !w.rapid } : w,
                  );
                  setWaypoints(next);
                }}
                title="Toggle Rapid (G0 / FMAX) vs Linear Feed (G1)"
                className={`rounded border px-1 py-0.5 font-mono-tabular text-[10px] font-bold ${
                  wp.rapid
                    ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                    : 'border-amber-500/40 bg-amber-500/15 text-amber-300'
                }`}
              >
                {wp.rapid ? 'G0' : 'G1'}
              </button>
              {(['x', 'y', 'z'] as const).map((axis) => (
                <NumberInput
                  key={axis}
                  step="any"
                  placeholder={axis.toUpperCase()}
                  value={wp[axis] ?? ''}
                  onChange={(v) => {
                    const next = waypoints.map((w, i) =>
                      i === wpIdx ? { ...w, [axis]: v } : w,
                    );
                    setWaypoints(next);
                  }}
                  onClear={() => {
                    const next = waypoints.map((w, i) =>
                      i === wpIdx ? { ...w, [axis]: undefined } : w,
                    );
                    setWaypoints(next);
                  }}
                  className="min-w-0 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1 py-0.5 font-mono-tabular text-[10px]"
                />
              ))}
              <button
                type="button"
                onClick={() => setWaypoints(waypoints.filter((_, i) => i !== wpIdx))}
                title="Remove waypoint"
                className="rounded p-0.5 text-[var(--text-muted)] hover:text-red-400"
              >
                <Trash2 className="h-3 w-3" />
              </button>
              {!wp.rapid && (
                <NumberInput
                  min={1}
                  placeholder={`Feed (${jobDefaults.feedRate})`}
                  value={wp.feed ?? ''}
                  onChange={(v) => {
                    const next = waypoints.map((w, i) =>
                      i === wpIdx ? { ...w, feed: v } : w,
                    );
                    setWaypoints(next);
                  }}
                  onClear={() => {
                    const next = waypoints.map((w, i) =>
                      i === wpIdx ? { ...w, feed: undefined } : w,
                    );
                    setWaypoints(next);
                  }}
                  className="col-span-4 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1 py-0.5 font-mono-tabular text-[10px]"
                />
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

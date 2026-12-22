import React, { useId, useRef } from 'react';
import { KinematicsSelector, type KinematicsSelectorProps } from './KinematicsSelector';

/** Use the browser top layer so a narrow dock or clipped toolbar cannot crop the controls. */
export function KinematicsDialog({ temporary, ...props }: KinematicsSelectorProps & { temporary?: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const selected = props.models.find(m => m.pluginId === props.value?.pluginId && m.id === props.value.id);
  return <>
    <button type="button" aria-haspopup="dialog" onClick={() => dialog.current?.showModal()}
      className="max-w-48 truncate rounded-md border border-emerald-400/50 bg-[var(--bg-panel)] px-2 py-1 text-xs font-semibold text-emerald-300">
      Model: {selected?.shortLabel ?? (props.value ? 'Unavailable' : 'Unassigned')}
    </button>
    <dialog ref={dialog} aria-labelledby={title}
      className="pointer-events-auto fixed inset-0 m-auto max-h-[85dvh] w-[min(34rem,calc(100vw-2rem))] overflow-y-auto rounded-xl border border-[var(--border-default)] bg-[var(--bg-panel)] p-4 text-sm text-[var(--text-primary)] shadow-xl backdrop:bg-black/50 sm:p-6">
      <div className="min-w-0 space-y-4 [overflow-wrap:anywhere]">
        <h2 id={title} className="text-base font-semibold">CAD/CAM · Cut Sim</h2>
        <KinematicsSelector {...props} />
        <p className="text-xs text-[var(--text-muted)]">
          {temporary ? 'Only applies to this demo.' : 'Applies immediately to playback and Cut Sim across jobs in this browser.'}{' '}
          Uses workpiece XYZ, not cylindrical wrapping. Machine settings and STEP are unchanged.
        </p>
        <form method="dialog" className="flex justify-end">
          <button className="min-h-10 rounded-md border border-[var(--border-default)] px-5 font-semibold">Done</button>
        </form>
      </div>
    </dialog>
  </>;
}

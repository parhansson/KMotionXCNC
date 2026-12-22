import React, { useState } from 'react';
import { jobCuttingFields, jobWarnings, resolveJobDefaults, type CamJobDefaults } from '@kmxcnc/cam-engine';
import type { CamWorkOriginPreset, MachiningSetup } from '@kmxcnc/igm';
import { JobLibraryPicker } from './JobLibraryPicker';
import { CuttingFields } from './CamToolSection';
import { LibraryRow } from '../modals/LibraryLayout';
import { NumberInput } from '../ui/NumberInput';

export const DEFAULT_JOB_DEFAULTS = {
  clearanceZ: 5, cutZ: -1, passCount: 1, feedRate: 600, plungeFeedRate: 120, spindleSpeed: 0,
};

interface JobDraft {
  job: CamJobDefaults;
  workOrigin: CamWorkOriginPreset;
  joinAdjacent: boolean;
  shortestPath: boolean;
  mirrorX: boolean;
  mirrorY: boolean;
}

type Props = Omit<React.ComponentProps<typeof JobLibraryPicker>, 'setup' | 'onChange'> & {
  initial: JobDraft;
  apply: (draft: JobDraft) => void;
  cancel: () => void;
};

export function changeSetup(job: CamJobDefaults, setup: MachiningSetup): CamJobDefaults {
  if (setup.recipe === job.setup?.recipe) return { ...job, setup };
  const { feedRate, plungeFeedRate, spindleSpeed, coolant, ...rest } = job;
  return { ...rest, setup };
}

const origins: CamWorkOriginPreset[] = ['cad','bottom-left','bottom-center','bottom-right','middle-left',
  'center','middle-right','top-left','top-center','top-right'];
const flags = { joinAdjacent: 'Join adjacent paths', shortestPath: 'Shortest path', mirrorX: 'CAM mirror X', mirrorY: 'CAM mirror Y' };
const input = 'rounded border border-[var(--border-default)] bg-[var(--bg-input)] p-1.5';

export function JobSetupDialog({ initial, apply, cancel, ...library }: Props) {
  const [draft, setDraft] = useState(initial);
  const { job } = draft;
  const current = { ...DEFAULT_JOB_DEFAULTS, ...resolveJobDefaults(job) };
  const update = (patch: CamJobDefaults) => setDraft(prev => {
    const next = { ...prev.job, ...patch };
    for (const key of Object.keys(patch) as (keyof CamJobDefaults)[]) {
      if (next[key] === undefined) delete next[key];
    }
    return { ...prev, job: next };
  });
  return <div className="fixed inset-0 z-40 flex items-center justify-center bg-slate-950/75 p-4"
    inert={library.paused} onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); cancel(); } }}>
    <div role="dialog" aria-modal="true" aria-label="Job Setup"
      className="flex max-h-[90vh] w-full max-w-xl flex-col rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] text-xs text-[var(--text-primary)] shadow-xl">
      <h2 className="border-b border-[var(--border-default)] p-4 text-base font-semibold">Job Setup</h2>
      <div className="overflow-y-auto px-5 py-3">
        <JobLibraryPicker {...library} setup={job.setup ?? {}}
          onChange={setup => setDraft(prev => ({ ...prev, job: changeSetup(prev.job, setup) }))} />
        {jobWarnings(current).map(message => <p key={message} className="py-1 text-amber-500">{message}</p>)}
        <h3 className="mt-4 font-bold">Feeds &amp; Speeds</h3>
        <CuttingFields rows {...jobCuttingFields(job, DEFAULT_JOB_DEFAULTS)} update={update}
          caps={{ feed: true, plunge: true, spindle: true, coolant: true }} />
        <h3 className="mt-4 font-bold">Heights and passes</h3>
        {([['clearanceZ','Clearance Z (mm)'],['cutZ','Cut Z (mm)'],['passCount','Passes']] as const).map(([key,label]) =>
          <LibraryRow key={key} label={label}>
            <NumberInput className={input} value={current[key]} min={key === 'passCount' ? 1 : undefined}
              integer={key === 'passCount'} step={key === 'passCount' ? 1 : 'any'} onChange={v => update({ [key]: v })} />
          </LibraryRow>)}
        <h3 className="mt-4 font-bold">Position and path order</h3>
        <LibraryRow label="Work origin">
          <select className={input} value={draft.workOrigin}
            onChange={e => setDraft({ ...draft, workOrigin: e.target.value as CamWorkOriginPreset })}>
            {origins.map(o => <option key={o} value={o}>{o === 'cad' ? 'CAD origin (keep)' : o.replace('-', ' ')}</option>)}
          </select>
        </LibraryRow>
        {(Object.keys(flags) as (keyof typeof flags)[]).map(key =>
          <LibraryRow key={key} label={flags[key]}><input type="checkbox" className="justify-self-start"
            checked={draft[key]} onChange={e => setDraft({ ...draft, [key]: e.target.checked })} /></LibraryRow>)}
      </div>
      <footer className="flex justify-end gap-2 border-t border-[var(--border-default)] p-3">
        <button type="button" className="btn-workshop" autoFocus onClick={cancel}>Cancel</button>
        <button type="button" className="btn-workshop !bg-amber-500 !text-slate-950" onClick={() => apply(draft)}>Apply</button>
      </footer>
    </div>
  </div>;
}

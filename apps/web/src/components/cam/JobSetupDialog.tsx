import React, { useState } from 'react';
import { jobCuttingFields, jobWarnings, resolveJobDefaults, resolveJobTool, type CamJobDefaults } from '@kmxcnc/cam-engine';
import type { CamWorkOriginPreset, MachiningSetup } from '@kmxcnc/igm';
import { JobLibraryPicker } from './JobLibraryPicker';
import { CuttingFields } from './CamToolSection';
import { LibraryRow } from '../modals/LibraryLayout';
import { NumberInput } from '../ui/NumberInput';
import { MillingCalculator, SourceMode } from './CuttingSource';
import { X } from 'lucide-react';

export const DEFAULT_JOB_DEFAULTS = {
  clearanceZ: 5, cutZ: -1, passCount: 1, feedRate: 600, plungeFeedRate: 120, spindleSpeed: 0,
};

interface JobSettings {
  job: CamJobDefaults;
  workOrigin: CamWorkOriginPreset;
  joinAdjacent: boolean;
  shortestPath: boolean;
  mirrorX: boolean;
  mirrorY: boolean;
}

type Props = Omit<React.ComponentProps<typeof JobLibraryPicker>, 'setup' | 'onChange'> & {
  value: JobSettings;
  onChange: (value: JobSettings) => void;
  close: () => void;
};

export function changeSetup(job: CamJobDefaults, setup: MachiningSetup): CamJobDefaults {
  if (setup.recipe === job.setup?.recipe) return { ...job, setup };
  const { feedRate, plungeFeedRate, spindleSpeed, coolant, calculation, ...rest } = job;
  return { ...rest, setup };
}

const origins: CamWorkOriginPreset[] = ['cad','bottom-left','bottom-center','bottom-right','middle-left',
  'center','middle-right','top-left','top-center','top-right'];
const flags = { joinAdjacent: 'Join adjacent paths', shortestPath: 'Shortest path', mirrorX: 'CAM mirror X', mirrorY: 'CAM mirror Y' };
const input = 'rounded border border-[var(--border-default)] bg-[var(--bg-input)] p-1.5';

export function JobSetupDialog({ value, onChange, close, ...library }: Props) {
  const { job } = value;
  const tool = resolveJobTool(job.setup, library.projectTools);
  const [mode, setMode] = useState<'manual' | 'calculated' | 'recipe'>(job.calculation ? 'calculated' : job.setup?.recipe ? 'recipe' : 'manual');
  const current = { ...DEFAULT_JOB_DEFAULTS, ...resolveJobDefaults(job) };
  const update = (patch: CamJobDefaults) => {
    const next = { ...job, ...patch };
    for (const key of Object.keys(patch) as (keyof CamJobDefaults)[]) {
      if (next[key] === undefined) delete next[key];
    }
    onChange({ ...value, job: next });
  };
  const { recipe, ...withoutRecipe } = job.setup ?? {};
  return <div className="fixed inset-0 z-40 flex items-center justify-center bg-slate-950/75 p-4"
    inert={library.paused} onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); close(); } }}>
    <div role="dialog" aria-modal="true" aria-label="Job Setup"
      className="flex max-h-[90vh] w-full max-w-xl flex-col rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] text-xs text-[var(--text-primary)] shadow-xl">
      <header className="flex items-center justify-between border-b border-[var(--border-default)] p-4">
        <h2 className="text-base font-semibold">Job Setup</h2>
        <button type="button" aria-label="Close Job Setup" autoFocus onClick={close}><X size={18} /></button>
      </header>
      <div className="overflow-y-auto px-5 py-3">
        <SourceMode mode={mode} calculated change={next => {
          if (next === 'job') return;
          setMode(next);
          if (next === 'manual') update({ setup: withoutRecipe, calculation: undefined, feedRate: current.feedRate,
            spindleSpeed: current.spindleSpeed, plungeFeedRate: current.plungeFeedRate, coolant: current.coolant });
        }} />
        <JobLibraryPicker {...library} showRecipe={mode === 'recipe'} setup={job.setup ?? {}}
          onChange={setup => onChange({ ...value, job: changeSetup(job, setup) })} />
        {mode === 'calculated' && <MillingCalculator registry={library.registry} setup={job.setup}
          tool={tool} saved={job.calculation} paused={library.paused}
          manage={target => library.manage('recommendation', target)}
          choose={calculation => update({ setup: withoutRecipe, calculation, feedRate: undefined,
            spindleSpeed: undefined, plungeFeedRate: current.plungeFeedRate,
            coolant: calculation.recommendation.data.coolant ? undefined : current.coolant })} />}
        {((mode === 'recipe' && !recipe) || (mode === 'calculated' && !job.calculation)) &&
          <p>Current values stay in effect until you select a recipe or use calculated speeds.</p>}
        {jobWarnings(current, tool).map(message => <p key={message} className="py-1 text-amber-500">{message}</p>)}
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
          <select className={input} value={value.workOrigin}
            onChange={e => onChange({ ...value, workOrigin: e.target.value as CamWorkOriginPreset })}>
            {origins.map(o => <option key={o} value={o}>{o === 'cad' ? 'CAD origin (keep)' : o.replace('-', ' ')}</option>)}
          </select>
        </LibraryRow>
        {(Object.keys(flags) as (keyof typeof flags)[]).map(key =>
          <LibraryRow key={key} label={flags[key]}><input type="checkbox" className="justify-self-start"
            checked={value[key]} onChange={e => onChange({ ...value, [key]: e.target.checked })} /></LibraryRow>)}
      </div>
    </div>
  </div>;
}

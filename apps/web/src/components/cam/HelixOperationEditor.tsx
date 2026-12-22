import React from 'react';
import type { CamOperation, IgmTool } from '@kmxcnc/igm';
import { NumberInput } from '../ui/NumberInput';
import { CamSection } from './CamToolSection';

type Params = NonNullable<CamOperation['helix']>;

const fields = [
  ['centerX', 'Center X (mm)', 0.1],
  ['centerY', 'Center Y (mm)', 0.1],
  ['radius', 'Toolpath radius (mm)', 0.1],
  ['startAngleDeg', 'Start angle (°)', 1],
  ['sweepDeg', 'Total sweep (°)', 360],
  ['clearanceZ', 'Clearance Z (mm)', 0.1],
  ['startZ', 'Start Z (mm)', 0.1],
  ['endZ', 'End Z (mm)', 0.1],
  ['feed', 'Feed (mm/min)', 10],
] as const;

const inputClass = 'min-w-0 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]';

export function HelixOperationEditor({ params, toolTable, onChange, linked }: {
  linked: boolean;
  params: Params;
  toolTable: readonly IgmTool[];
  onChange: (patch: Partial<Params>) => void;
}) {
  const turns = params.sweepDeg / 360;
  const pitch = Math.abs(params.endZ - params.startZ) / turns;
  const toolsId = React.useId();
  return (
    <CamSection title="Helix · Absolute CAM coordinates">
      <div className="grid grid-cols-2 gap-1.5">
        {fields.filter(([key]) => !linked || !['centerX', 'centerY', 'radius'].includes(key)).map(([key, label, step]) => (
          <label key={key} className="flex flex-col gap-0.5">
            <span className="text-[var(--text-muted)]">{label}</span>
            <NumberInput
              className={inputClass}
              value={params[key] ?? 0}
              step={step}
              onChange={(value) => onChange({ [key]: value })}
            />
          </label>
        ))}
        <label className="flex flex-col gap-0.5">
          <span className="text-[var(--text-muted)]">Tool number</span>
          <NumberInput
            className={inputClass}
            list={toolsId}
            placeholder="Optional"
            integer
            min={1}
            value={params.toolNumber}
            onChange={(toolNumber) => onChange({ toolNumber })}
            onClear={() => onChange({ toolNumber: undefined })}
          />
          <datalist id={toolsId}>
            {toolTable.map((tool) => (
              <option key={tool.number} value={tool.number}>
                T{tool.number} · {tool.name || tool.type} Ø{tool.diameter} mm
              </option>
            ))}
          </datalist>
        </label>
        <label className="col-span-2 flex flex-col gap-0.5">
          <span className="text-[var(--text-muted)]">Direction</span>
          <select
            className={inputClass}
            value={params.clockwise ? 'cw' : 'ccw'}
            onChange={(e) => onChange({ clockwise: e.target.value === 'cw' })}
          >
            <option value="cw">Clockwise (G2)</option>
            <option value="ccw">Counterclockwise (G3)</option>
          </select>
        </label>
      </div>
      <div className="font-mono-tabular text-sky-300">
        {turns > 0 && Number.isFinite(pitch)
          ? `${Number(turns.toPrecision(6))} turns · Pitch ${Number(pitch.toPrecision(6))} mm/rev`
          : 'Enter a positive total sweep.'}
      </div>
    </CamSection>
  );
}

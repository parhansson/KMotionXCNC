import type { OperationEditorProps } from './OperationEditorProps';
import type { CamOperation, IgmTool } from '@kmxcnc/igm';
import { NumberInput } from '../ui/NumberInput';
import { CamSection, CamToolSection } from './CamToolSection';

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

function HelixFields({ params, toolTable, onChange, linked, defaultDiameter, resolvedTool, onSaveAutoTool }: {
  defaultDiameter: number;
  resolvedTool?: IgmTool;
  onSaveAutoTool?: (tool: IgmTool) => void;
  linked: boolean;
  params: Params;
  toolTable: readonly IgmTool[];
  onChange: (patch: Partial<Params>) => void;
}) {
  const turns = params.sweepDeg / 360;
  const pitch = Math.abs(params.endZ - params.startZ) / turns;
  const selected = toolTable.find(t => t.number === params.toolNumber);
  return (
    <>
    <CamToolSection
      toolTable={toolTable}
      resolvedTool={resolvedTool}
      defaultDiameter={defaultDiameter}
      toolNumber={params.toolNumber}
      toolDiameter={params.toolDiameter ?? selected?.diameter}
      toolType={params.toolType ?? selected?.type ?? resolvedTool?.type ?? 'flat'}
      allowedTypes={['flat', 'ball', 'bullnose', 'vbit']}
      allowClearDiameter
      onSelectTool={(toolNumber, tool) => onChange({ toolNumber,
        ...(tool ? { toolType: tool.type, toolDiameter: tool.diameter } : {}) })}
      onChangeDiameter={(toolDiameter, toolNumber) => onChange({ toolDiameter, toolNumber })}
      onClearDiameter={() => onChange({ toolDiameter: undefined })}
      onChangeType={(toolType, toolNumber) => onChange({ toolType, toolNumber })}
      onSaveAutoTool={onSaveAutoTool}
    />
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
    </>
  );
}

export function HelixOperationEditor({
  op,
  defaultToolDia,
  resolvedToolsByOpId,
  toolTable,
  onSaveProjectTool,
  onUpdateOperation,
}: OperationEditorProps) {
  if (!op.helix) return null;
  return (
    <HelixFields
      key={op.id}
      params={op.helix}
      defaultDiameter={defaultToolDia}
      resolvedTool={resolvedToolsByOpId?.[op.id]}
      onSaveAutoTool={onSaveProjectTool}
      linked={op.target.type !== 'segments' || op.target.segmentIds.length > 0}
      toolTable={toolTable}
      onChange={(patch) =>
        onUpdateOperation(op.id, (cur) =>
          cur.helix ? { ...cur, helix: { ...cur.helix, ...patch } } : cur,
        )
      }
    />
  );
}

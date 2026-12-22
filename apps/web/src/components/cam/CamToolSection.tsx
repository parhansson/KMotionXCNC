import React from 'react';
import { Save, Settings, Trash2 } from 'lucide-react';
import { MillingCalculator, SourceMode } from './CuttingSource';
import { LibrarySelect } from '../ui/LibrarySelect';
import { undercutHead, type CamCoolantMode, type IgmTool, type IgmToolType } from '@kmxcnc/igm';
import {
  resolveToolNumberForSpec,
  recipeConflicts,
  machineWarnings,
  operationCutting,
  CAM_OPERATION_CAPABILITIES,
  resolveOperationCutting,
  updateOperationCutting,
} from '@kmxcnc/cam-engine';
import type { OperationEditorProps, OperationPresetActions } from './OperationEditorProps';
import { NumberInput } from '../ui/NumberInput';
import { isUndercut, undercutOptions } from '../../lib/undercut-tools';

const ALL_TOOL_TYPES: ReadonlyArray<{ value: IgmToolType; label: string }> = [
  { value: 'flat', label: 'Flat' },
  { value: 'ball', label: 'Ball' },
  { value: 'bullnose', label: 'Bullnose' },
  ...undercutOptions,
  { value: 'drill', label: 'Drill' },
  { value: 'vbit', label: 'V-Bit' },
  { value: 'laser', label: 'Laser' },
];

export const CamSection: React.FC<{
  title: string;
  children: React.ReactNode;
}> = ({ title, children }) => (
  <div className="space-y-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)]/50 p-2 text-[10px]">
    <div className="text-[9px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
      {title}
    </div>
    {children}
  </div>
);

export const InheritedTool = React.createContext<IgmTool | undefined>(undefined);

export interface CamToolSectionProps {
  toolNumber: number | undefined;
  toolDiameter: number | undefined;
  defaultDiameter: number;
  toolType: IgmToolType;
  allowedTypes?: readonly IgmToolType[];
  toolTable: readonly IgmTool[];
  resolvedTool?: IgmTool;
  allowClearDiameter?: boolean;
  minDiameter?: number;
  cornerRadius?: number;
  onCornerRadiusChange?: (r: number) => void;
  onSelectTool: (toolNumber: number | undefined, matched: IgmTool | undefined) => void;
  onChangeDiameter: (diameter: number, nextToolNumber: number | undefined) => void;
  onClearDiameter?: () => void;
  onChangeType: (toolType: IgmToolType, nextToolNumber: number | undefined) => void;
  onSaveAutoTool?: (tool: IgmTool) => void;
}

export const CamToolSection: React.FC<CamToolSectionProps> = ({
  toolNumber,
  toolDiameter,
  defaultDiameter,
  toolType,
  allowedTypes,
  toolTable,
  resolvedTool,
  allowClearDiameter = false,
  minDiameter = 0.1,
  cornerRadius,
  onCornerRadiusChange,
  onSelectTool,
  onChangeDiameter,
  onClearDiameter,
  onChangeType,
  onSaveAutoTool,
}) => {
  const typeOptions = allowedTypes
    ? ALL_TOOL_TYPES.filter((o) => allowedTypes.includes(o.value))
    : ALL_TOOL_TYPES;
  const inherited = React.useContext(InheritedTool);
  if (inherited) return <CamSection title="Tool">
    T{inherited.number} · {inherited.type} Ø{inherited.diameter} mm · Job
  </CamSection>;
  const selected = toolTable.find((t) => t.number === toolNumber);
  const undercut = isUndercut(toolType) || isUndercut(selected?.type ?? resolvedTool?.type ?? toolType);
  const validHeads = toolTable.filter((tool) => {
    try {
      return !!undercutHead(tool);
    } catch {
      return false;
    }
  });
  const supported = (type: IgmToolType) => !allowedTypes || allowedTypes.includes(type);
  const matchingHead = (type: IgmToolType) =>
    validHeads.find((t) => t.type === type && t.diameter === (toolDiameter ?? defaultDiameter)) ??
    validHeads.find((t) => t.type === type);

  return (
    <CamSection title="Tool">
      <div className="grid grid-cols-2 gap-1.5">
        {toolTable.length > 0 && (
          <label className="col-span-2 flex flex-col gap-0.5">
            <span className="text-[var(--text-muted)]">Tool</span>
            <select
              value={toolNumber ?? ''}
              onChange={(e) => {
                const num = e.target.value ? Number(e.target.value) : undefined;
                const found = num !== undefined ? toolTable.find((t) => t.number === num) : undefined;
                onSelectTool(num, found);
              }}
              className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 text-[11px]"
            >
              <option value="" disabled={undercut}>
                {undercut ? 'Select project tool' : resolvedTool ? `Auto (T${resolvedTool.number})` : 'Auto'}
              </option>
              {toolTable.map((t) => (
                <option key={t.number} value={t.number} disabled={!supported(t.type) || (isUndercut(t.type) && !validHeads.includes(t))}>
                  T{t.number} · {t.type} Ø{Number(t.diameter.toFixed(2))} mm{' '}
                  {t.name ? `(${t.name})` : ''}
                  {isUndercut(t.type) && (validHeads.includes(t)
                    ? ` · H${t.headHeight} · neck Ø${t.neckDiameter}` : ' (invalid dimensions)')}
                </option>
              ))}
            </select>
          </label>
        )}

        {undercut && (
          <p role="alert" className="col-span-2 text-amber-300">
            {!supported(selected?.type ?? toolType) || !supported(toolType)
              ? 'Undercut tools are unsupported for this operation. Choose another tool.'
              : !selected || !validHeads.includes(selected) || selected.type !== toolType ||
                  (toolDiameter !== undefined && toolDiameter !== selected.diameter)
                ? 'Select a matching project tool with valid head and neck dimensions in Tools.'
                : `Verify entry, links and exit through cleared stock. Center cutting: ${
                    selected.centerCutting === undefined ? 'unknown' : selected.centerCutting ? 'yes' : 'no'
                  }. Check neck and shank clearance.`}
          </p>
        )}
        <label className="flex flex-col gap-0.5">
          <span className="text-[var(--text-muted)]">Tool Type</span>
          <select
            value={toolType}
            onChange={(e) => {
              const nextType = e.target.value as IgmToolType;
              if (isUndercut(nextType)) {
                const tool = matchingHead(nextType);
                if (tool) onSelectTool(tool.number, tool);
                return;
              }
              const dia = toolDiameter ?? defaultDiameter;
              onChangeType(
                nextType,
                resolveToolNumberForSpec(toolNumber, dia, nextType, toolTable),
              );
            }}
            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 text-[11px]"
          >
            {isUndercut(toolType) && !supported(toolType) && (
              <option disabled value={toolType}>{toolType} (unsupported)</option>
            )}
            {typeOptions.map((opt) => (
              <option key={opt.value} value={opt.value} disabled={isUndercut(opt.value) && !matchingHead(opt.value)}>
                {opt.label}
                {isUndercut(opt.value) && !matchingHead(opt.value) && ' (add in Tools)'}
              </option>
            ))}
          </select>
        </label>

        <label className="flex flex-col gap-0.5">
          <span className="text-[var(--text-muted)]">Diameter (mm)</span>
          {undercut ? <output>{selected?.diameter ?? '—'}</output> : <NumberInput
            step={0.5}
            min={minDiameter}
            placeholder={String(defaultDiameter)}
            value={toolDiameter ?? ''}
            onChange={(v) =>
              onChangeDiameter(v, resolveToolNumberForSpec(toolNumber, v, toolType, toolTable))
            }
            onClear={allowClearDiameter ? onClearDiameter : undefined}
            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
          />}
        </label>

        {toolType === 'bullnose' && onCornerRadiusChange && (
          <label className="col-span-2 flex items-center justify-between gap-2">
            <span className="text-[var(--text-muted)]">Corner Radius (mm)</span>
            <NumberInput
              min={0.1}
              max={(toolDiameter ?? defaultDiameter) * 0.49}
              step={0.1}
              value={cornerRadius ?? 0.5}
              onChange={onCornerRadiusChange}
              className="w-24 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 text-right font-mono-tabular text-[11px]"
            />
          </label>
        )}

        {!undercut && toolNumber === undefined && resolvedTool && onSaveAutoTool && (
          <div className="col-span-2 flex items-center justify-between gap-2 rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[10px]">
            <span className="font-mono-tabular text-amber-200">
              Auto → T{resolvedTool.number} ({resolvedTool.type} Ø
              {Number(resolvedTool.diameter.toFixed(2))})
            </span>
            <button
              type="button"
              onClick={() => {
                onSaveAutoTool({
                  ...resolvedTool,
                  length: resolvedTool.length > 0 ? resolvedTool.length : 40,
                });
                onSelectTool(resolvedTool.number, resolvedTool);
              }}
              className="rounded border border-amber-400/50 bg-amber-500/20 px-1.5 py-0.5 text-[9px] font-semibold uppercase text-amber-200 hover:bg-amber-500/30"
            >
              Save to Tools
            </button>
          </div>
        )}
      </div>
    </CamSection>
  );
};

export type CamFeedsSectionProps = OperationPresetActions & { tool?: IgmTool } &
  Pick<OperationEditorProps, 'op' | 'jobDefaults' | 'onUpdateOperation'>;

function FieldSource({ source, label, reset }: { source: string; label: string; reset: () => void }) {
  return (
    <div className="flex items-center justify-between text-[10px] text-[var(--text-muted)]">
      <span>{source}</span>
      {source === 'override' && (
        <button type="button" aria-label={`Reset ${label}`} className="underline" onClick={reset}>
          Reset
        </button>
      )}
    </div>
  );
}

export const CamFeedsSection: React.FC<CamFeedsSectionProps> = ({
  op,
  tool,
  library,
  jobDefaults,
  onUpdateOperation,
  millPresets,
  postProcessType = 'mill',
  onApplyPresetToOp,
  onSavePresetFromOp,
  onDeletePreset,
}) => {
  const caps = CAM_OPERATION_CAPABILITIES[op.kind];
  const cutting = operationCutting(op);
  const [mode, setMode] = React.useState<React.ComponentProps<typeof SourceMode>['mode']>(
    cutting.calculation ? 'calculated' : cutting.snapshot || op.presetId ? 'recipe' :
      Object.values(cutting.overrides ?? {}).some(v => v !== undefined) || cutting.coolant ? 'manual' : 'job');
  if (!caps.feed && !caps.plunge && !caps.spindle && !caps.coolant && !caps.preset) return null;
  const { values, sources, coolant, coolantSource } = resolveOperationCutting(op, jobDefaults);
  const update = (patch: Parameters<typeof updateOperationCutting>[1]) =>
    onUpdateOperation(op.id, cur => updateOperationCutting(cur, patch));
  const presets = millPresets.filter(pr => (pr.processType ?? 'mill') === postProcessType &&
    (pr.processType !== 'laser' || (op.kind !== 'helix' && op.kind !== 'surface3d')));
  const activePreset = presets.find(pr => pr.id === op.presetId);
  const canCalculate = !!library && postProcessType === 'mill' && op.kind !== 'drill';
  const hasSource = library && postProcessType === 'mill';
  return (
    <CamSection title="Feeds & Speeds">
      {hasSource && <SourceMode operation calculated={canCalculate} mode={mode} change={next => {
        setMode(next);
        if (next === 'job' || next === 'manual') {
          onUpdateOperation(op.id, cur => ({ ...cur, presetId: undefined, cutting: next === 'job' ? {} :
            { overrides: { ...values, feedRate: caps.feed ? values.feedRate : undefined }, coolant } }));
        }
      }} />}
      {canCalculate && mode === 'calculated' && <MillingCalculator registry={library.registry}
        paused={library.paused} manage={target => library.manage('recommendation', target)}
        setup={jobDefaults.setup} tool={tool} saved={cutting.calculation}
        choose={calculation => onUpdateOperation(op.id, cur => ({ ...cur, presetId: undefined,
          cutting: { calculation, overrides: { plungeFeedRate: values.plungeFeedRate },
            coolant: calculation.recommendation.data.coolant ? undefined : coolant } }))} />}
      {caps.preset && (
        <div className="flex items-center gap-1.5">
          {(!hasSource || mode === 'recipe') && <LibrarySelect
            value={activePreset?.id ?? ''}
            choose={id => { if (id) onApplyPresetToOp(op.id, id); }}
            label="Apply cutting recipe to this operation"
            options={[{ value: '', disabled: true, label: op.cutting?.snapshot ? 'Saved project settings' : 'Cutting recipe…' },
            ...presets.map((pr) => {
              const conflicts = pr.processType === 'laser' ? [] : recipeConflicts(pr, jobDefaults.setup, tool, op.kind);
              const label = pr.processType === 'laser'
                  ? `${pr.name} · P${pr.laserPpi ?? 0} Q${pr.laserPowerPct ?? 100}% · F${pr.feedRate}${
                      pr.passes && pr.passes > 1 ? ` · ${pr.passes}p` : ''
                    }`
                  : `${pr.name} · Ø${pr.toolDiameter} · F${pr.feedRate}`;
              return { value: pr.id, disabled: !!conflicts.length, keywords: `${pr.material} ${pr.cutterMaterial ?? ''}`,
                label: label + (conflicts.length ? ` · Check: ${conflicts.join(', ')}` : '') };
            })]} />}
          {library && <button type="button" aria-label="Manage recipes" onClick={() => library.manage('recipe',
            op.presetId ? { pluginId: 'local-machining-data', providerId: 'local', id: op.presetId } : undefined)}>
            <Settings size={14} />
          </button>}
          <button
            type="button"
            onClick={() => onSavePresetFromOp(op.id)}
            title="Save current settings as a cutting recipe"
            className="btn-workshop !min-h-6 !px-1.5 !text-[10px]"
          >
            <Save className="h-3 w-3" />
          </button>
          {activePreset && activePreset.id.startsWith('custom-') && (
            <button
              type="button"
              onClick={() => onDeletePreset(activePreset.id)}
              title="Delete selected custom preset"
              className="btn-workshop !min-h-6 !px-1.5 !text-[10px] text-red-400"
            >
              <Trash2 className="h-3 w-3" />
            </button>
          )}
        </div>
      )}

      <CuttingFields {...{ values, sources, coolant, coolantSource, update, caps }} />
      {machineWarnings({ ...values, coolant, setup: jobDefaults.setup }).map(w =>
        <p key={w} className="text-amber-500">{w}</p>)}
    </CamSection>
  );
};

export function CuttingFields({ values, sources, coolant, coolantSource, update, caps, rows }:
  ReturnType<typeof resolveOperationCutting> & {
    rows?: boolean;
    update: (patch: Parameters<typeof updateOperationCutting>[1]) => void;
    caps: { feed: boolean; plunge: boolean; spindle: boolean; coolant: boolean };
  }) {
  const fields = [
    ['feedRate', caps.feed, 'Feed (mm/min)', 50],
    ['plungeFeedRate', caps.plunge, 'Plunge (mm/min)', 25],
    ['spindleSpeed', caps.spindle, 'Spindle RPM', 500],
  ] as const;
  const layout = rows ? 'grid grid-cols-[40%_1fr] items-center gap-2 py-2 text-[var(--text-secondary)]'
    : 'flex flex-col gap-0.5 text-[var(--text-muted)]';
  return <div className={rows ? 'divide-y divide-[var(--border-subtle)] [&>div>div]:ml-[41%]' : 'grid grid-cols-2 gap-1.5'}>
        {fields.map(([key, enabled, label, step]) => enabled && (
          <div key={key} className="min-w-0">
            <label className={layout}>
              {label}
              <NumberInput
                min={key === 'spindleSpeed' ? 0 : 1}
                step={step}
                integer={key === 'spindleSpeed'}
                value={values[key]}
                onChange={value => update({ [key]: value })}
                onClear={() => update({ [key]: undefined })}
                className="min-w-0 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
              />
            </label>
            <FieldSource source={sources[key]} label={label} reset={() => update({ [key]: undefined })} />
          </div>
        ))}
        {caps.coolant && (
          <div>
            <label className={layout}>
              Coolant
              <select
                value={coolant ?? 'off'}
                onChange={(e) => update({ coolant: e.target.value as CamCoolantMode })}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 text-[11px]"
              >
                <option value="off">Off</option>
                <option value="flood">Flood (M8)</option>
                <option value="mist">Mist (M7)</option>
              </select>
            </label>
            <FieldSource source={coolantSource} label="Coolant" reset={() => update({ coolant: undefined })} />
          </div>
        )}
      </div>;
}

import type { OperationEditorProps } from './OperationEditorProps';
import type { CamOperationSurface3dParams, IgmTool } from '@kmxcnc/igm';
import { supportsSurfaceTool, surfaceToolTypes } from '@kmxcnc/cam-engine';
import { NumberInput } from '../ui/NumberInput';
import { CamFeedsSection, CamSection, CamToolSection } from './CamToolSection';

export interface Surface3dOperationEditorProps {
  params: CamOperationSurface3dParams;
  toolTable: readonly IgmTool[];
  resolvedTool?: IgmTool;
  onSaveAutoTool?: (tool: IgmTool) => void;
  onChange: (patch: Partial<CamOperationSurface3dParams>) => void;
}

function Surface3dFields({
  params,
  toolTable,
  resolvedTool,
  onSaveAutoTool,
  onChange,
}: Surface3dOperationEditorProps) {
  const isRough = params.strategy === 'waterline';

  return (
    <div className="space-y-2">
      <CamToolSection
        toolNumber={params.toolNumber}
        toolDiameter={params.toolDiameter}
        defaultDiameter={params.toolDiameter}
        toolType={params.toolShape}
        allowedTypes={surfaceToolTypes[params.strategy]}
        minDiameter={0.5}
        toolTable={toolTable}
        resolvedTool={resolvedTool}
        cornerRadius={params.cornerRadius}
        onCornerRadiusChange={(r) => onChange({ cornerRadius: r })}
        onSelectTool={(num, found) =>
          onChange({
            toolNumber: num,
            ...(found && found.diameter > 0 ? { toolDiameter: found.diameter } : {}),
            ...(found && supportsSurfaceTool(params.strategy, found.type)
              ? { toolShape: found.type }
              : {}),
          })
        }
        onChangeDiameter={(v, nextNum) =>
          onChange({ toolDiameter: v, toolNumber: nextNum })
        }
        onChangeType={(nextType, nextNum) => {
          if (!supportsSurfaceTool(params.strategy, nextType)) return;
          const shape = nextType;
          onChange({
            toolShape: shape,
            toolNumber: nextNum,
            ...(shape === 'bullnose' && !params.cornerRadius
              ? { cornerRadius: Number((params.toolDiameter * 0.15).toFixed(2)) }
              : {}),
          });
        }}
        onSaveAutoTool={onSaveAutoTool}
      />

      <p className="text-xs text-[var(--text-muted)]">
        V-bits support parallel finishing only. Set the included angle in the tool table (default 90°).
      </p>

      <CamSection title="3D Strategy">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[var(--text-muted)]">Mode</span>
          <div className="flex gap-1">
            <button
              type="button"
              onClick={() =>
                onChange({
                  strategy: 'waterline',
                  toolNumber: params.toolShape === 'flat' ? params.toolNumber : undefined,
                  toolShape: 'flat',
                  finishAllowanceMm: params.finishAllowanceMm || 0.3,
                })
              }
              className={`rounded border px-2 py-0.5 text-[10px] font-semibold transition ${
                isRough
                  ? 'border-orange-400/70 bg-orange-500/25 text-orange-200'
                  : 'border-[var(--border-default)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              3D Rough
            </button>
            <button
              type="button"
              onClick={() =>
                isRough && onChange({
                  strategy: 'parallel',
                  toolNumber: params.toolShape === 'ball' ? params.toolNumber : undefined,
                  toolShape: 'ball',
                  finishAllowanceMm: 0,
                })
              }
              className={`rounded border px-2 py-0.5 text-[10px] font-semibold transition ${
                !isRough
                  ? 'border-emerald-400/70 bg-emerald-500/25 text-emerald-200'
                  : 'border-[var(--border-default)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              3D Finish
            </button>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-1.5">
          <label className="flex flex-col gap-0.5">
            <span className="text-[var(--text-muted)]">Stepover (mm)</span>
            <NumberInput
              min={0.15}
              max={50}
              step={0.1}
              value={params.stepOverMm}
              onChange={(v) => onChange({ stepOverMm: v })}
              className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
            />
          </label>

          {isRough ? (
            <label className="flex flex-col gap-0.5">
              <span className="text-[var(--text-muted)]">Stepdown Z (mm)</span>
              <NumberInput
                min={0.25}
                max={30}
                step={0.25}
                value={params.stepDownMm}
                onChange={(v) => onChange({ stepDownMm: v })}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
              />
            </label>
          ) : (
            <label className="flex flex-col gap-0.5">
              <span className="text-[var(--text-muted)]">Sample Step (mm)</span>
              <NumberInput
                min={0.2}
                max={10}
                step={0.1}
                value={params.sampleStepMm}
                onChange={(v) => onChange({ sampleStepMm: v })}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
              />
            </label>
          )}

          <label className="flex flex-col gap-0.5">
            <span className="text-[var(--text-muted)]">Allowance (mm)</span>
            <NumberInput
              min={0}
              max={5}
              step={0.05}
              value={params.finishAllowanceMm}
              onChange={(v) => onChange({ finishAllowanceMm: v })}
              className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
            />
          </label>

          <label className="flex flex-col gap-0.5">
            <span className="text-[var(--text-muted)]">Angle (deg)</span>
            <div className="flex items-center gap-1">
              <NumberInput
                min={-180}
                max={180}
                step={15}
                value={params.angleDeg}
                onChange={(v) => onChange({ angleDeg: v })}
                className="w-full rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
              />
              {[0, 45, 90].map((ang) => (
                <button
                  key={ang}
                  type="button"
                  onClick={() => onChange({ angleDeg: ang })}
                  className={`rounded border px-1 py-0.5 text-[9px] font-semibold ${
                    Math.abs(params.angleDeg - ang) < 0.1
                      ? 'border-[var(--accent-primary)] text-[var(--accent-primary)]'
                      : 'border-[var(--border-default)] text-[var(--text-muted)]'
                  }`}
                >
                  {ang}°
                </button>
              ))}
            </div>
          </label>
        </div>

        {!isRough && (
          <label className="flex cursor-pointer items-center gap-2 pt-0.5 text-[11px] text-[var(--text-secondary)]">
            <input
              type="checkbox"
              checked={Boolean(params.crossPass)}
              onChange={(e) => onChange({ crossPass: e.target.checked })}
              className="accent-[var(--accent-primary)]"
            />
            <span>Cross Pass (+90° perpendicular finishing pass)</span>
          </label>
        )}
      </CamSection>
    </div>
  );
}

export function Surface3dOperationEditor({
  op,
  resolvedToolsByOpId,
  toolTable,
  onSaveProjectTool,
  feedControls,
  jobDefaults,
  onUpdateOperation,
}: OperationEditorProps) {
  if (!op.surface3d) return null;
  return (
    <div className="space-y-2">
      <Surface3dFields
        params={op.surface3d}
        toolTable={toolTable}
        resolvedTool={resolvedToolsByOpId?.[op.id]}
        onSaveAutoTool={onSaveProjectTool}
        onChange={(patch) =>
          onUpdateOperation(op.id, (cur) => ({
            ...cur,
            surface3d: cur.surface3d ? { ...cur.surface3d, ...patch } : undefined,
          }))
        }
      />
      <CamFeedsSection
        {...feedControls}
        feed={op.surface3d.feedRate ?? jobDefaults.feedRate}
        onFeedChange={(v) =>
          onUpdateOperation(op.id, (cur) => ({
            ...cur,
            surface3d: cur.surface3d ? { ...cur.surface3d, feedRate: v } : undefined,
          }))
        }
        plungeFeed={op.surface3d.plungeFeed ?? jobDefaults.plungeFeedRate}
        onPlungeChange={(v) =>
          onUpdateOperation(op.id, (cur) => ({
            ...cur,
            surface3d: cur.surface3d
              ? { ...cur.surface3d, plungeFeed: v }
              : undefined,
          }))
        }
      />
    </div>
  );
}

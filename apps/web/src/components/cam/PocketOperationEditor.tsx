import type { OperationEditorProps } from './OperationEditorProps';
import type { IgmToolType } from '@kmxcnc/igm';
import { CamFeedsSection, CamSection, CamToolSection } from './CamToolSection';
import { NumberInput } from '../ui/NumberInput';

export function PocketOperationEditor({
  op,
  defaultTool,
  defaultToolDia,
  resolvedToolsByOpId,
  toolTable,
  onSaveProjectTool,
  feedControls,
  jobDefaults,
  onUpdateOperation,
}: OperationEditorProps) {
  const p = op.pocket ?? {
    toolDiameter: defaultToolDia,
    toolNumber: defaultTool?.number,
    strategy: 'offset' as const,
    depth: 4,
    stepDown: 2,
    stepOverPct: 50,
    finishAllowance: 0,
    entry: 'plunge' as const,
    clockwise: false,
    feed: jobDefaults.feedRate,
    plungeFeed: jobDefaults.plungeFeedRate,
  };
  const resolvedOpTool = resolvedToolsByOpId?.[op.id];
  const effectiveToolType: IgmToolType =
    p.toolType ??
    (p.toolNumber !== undefined
      ? toolTable.find((t) => t.number === p.toolNumber)?.type
      : resolvedOpTool?.type) ??
    'flat';
  return (
    <div className="space-y-2">
      <CamToolSection
        toolNumber={p.toolNumber}
        toolDiameter={p.toolDiameter}
        defaultDiameter={defaultToolDia}
        toolType={effectiveToolType}
        allowedTypes={['flat', 'bullnose', 'ball', 'tslot', 'dovetail']}
        toolTable={toolTable}
        resolvedTool={resolvedOpTool}
        onSelectTool={(num, found) =>
          onUpdateOperation(op.id, (cur) => ({
            ...cur,
            pocket: {
              ...p,
              toolNumber: num,
              ...(found && found.diameter > 0 ? { toolDiameter: found.diameter } : {}),
              ...(found ? { toolType: found.type } : {}),
            },
          }))
        }
        onChangeDiameter={(v, nextNum) =>
          onUpdateOperation(op.id, (cur) => ({
            ...cur,
            pocket: { ...p, toolDiameter: v, toolNumber: nextNum },
          }))
        }
        onChangeType={(nextType, nextNum) =>
          onUpdateOperation(op.id, (cur) => ({
            ...cur,
            pocket: { ...p, toolType: nextType, toolNumber: nextNum },
          }))
        }
        onSaveAutoTool={onSaveProjectTool}
      />

      <CamSection title="Pocket Strategy">
        <div className="grid grid-cols-2 gap-1.5">
          <label className="flex flex-col gap-0.5">
            <span className="text-[var(--text-muted)]">Strategy</span>
            <select
              value={p.strategy ?? 'offset'}
              onChange={(e) =>
                onUpdateOperation(op.id, (cur) => ({
                  ...cur,
                  pocket: { ...p, strategy: e.target.value as 'offset' | 'zigzag' },
                }))
              }
              className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 text-[11px]"
            >
              <option value="offset">Offset</option>
              <option value="zigzag">Zig-Zag</option>
            </select>
          </label>

          <label className="flex flex-col gap-0.5">
            <span className="text-[var(--text-muted)]">Entry</span>
            <select
              value={p.entry ?? 'plunge'}
              onChange={(e) =>
                onUpdateOperation(op.id, (cur) => ({
                  ...cur,
                  pocket: { ...p, entry: e.target.value as 'plunge' | 'ramp' | 'helix' },
                }))
              }
              className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 text-[11px]"
            >
              <option value="plunge">Plunge</option>
              <option value="ramp">Ramp</option>
              <option value="helix">Helical Ramp</option>
            </select>
          </label>

          <label className="flex flex-col gap-0.5">
            <span className="text-[var(--text-muted)]">Step Down (mm)</span>
            <NumberInput
              step="any"
              min={0.05}
              value={p.stepDown ?? p.depth}
              onChange={(v) =>
                onUpdateOperation(op.id, (cur) => ({
                  ...cur,
                  pocket: { ...p, stepDown: v },
                }))
              }
              className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
            />
          </label>

          <label className="flex flex-col gap-0.5">
            <span className="text-[var(--text-muted)]">Step Over %</span>
            <NumberInput
              min={10}
              max={95}
              value={p.stepOverPct ?? 50}
              onChange={(v) =>
                onUpdateOperation(op.id, (cur) => ({
                  ...cur,
                  pocket: { ...p, stepOverPct: v },
                }))
              }
              className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
            />
          </label>

          <label className="flex flex-col gap-0.5">
            <span className="text-[var(--text-muted)]">Finish Allow (mm)</span>
            <NumberInput
              step="any"
              min={0}
              value={p.finishAllowance ?? 0}
              onChange={(v) =>
                onUpdateOperation(op.id, (cur) => ({
                  ...cur,
                  pocket: { ...p, finishAllowance: v },
                }))
              }
              className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
            />
          </label>

          <label className="flex flex-col gap-0.5">
            <span className="text-[var(--text-muted)]">Direction</span>
            <select
              value={p.clockwise ? 'cw' : 'ccw'}
              onChange={(e) =>
                onUpdateOperation(op.id, (cur) => ({
                  ...cur,
                  pocket: { ...p, clockwise: e.target.value === 'cw' },
                }))
              }
              className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 text-[11px]"
            >
              <option value="ccw">Climb (CCW)</option>
              <option value="cw">Conventional (CW)</option>
            </select>
          </label>
        </div>
      </CamSection>

      <CamSection title="Heights (Z)">
        <div className="grid grid-cols-2 gap-1.5">
          <label className="flex flex-col gap-0.5">
            <span className="text-[var(--text-muted)]">Surface Z (mm)</span>
            <NumberInput
              step="any"
              placeholder="0"
              value={p.surfaceZ ?? 0}
              onChange={(v) =>
                onUpdateOperation(op.id, (cur) => ({
                  ...cur,
                  pocket: { ...p, surfaceZ: v },
                }))
              }
              className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
            />
          </label>
          <label className="flex flex-col gap-0.5">
            <span className="text-[var(--text-muted)]">Depth (mm)</span>
            <NumberInput
              step="any"
              min={0.05}
              value={p.depth}
              onChange={(v) =>
                onUpdateOperation(op.id, (cur) => ({
                  ...cur,
                  pocket: { ...p, depth: v },
                }))
              }
              className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
            />
          </label>
          <label className="flex flex-col gap-0.5">
            <span className="text-[var(--text-muted)]">Clearance Z (mm)</span>
            <NumberInput
              step="any"
              placeholder={`Default (${jobDefaults.clearanceZ})`}
              value={p.clearanceZ ?? ''}
              onChange={(v) =>
                onUpdateOperation(op.id, (cur) => ({
                  ...cur,
                  pocket: { ...p, clearanceZ: v },
                }))
              }
              onClear={() =>
                onUpdateOperation(op.id, (cur) => ({
                  ...cur,
                  pocket: { ...p, clearanceZ: undefined },
                }))
              }
              className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
            />
          </label>
          <label className="flex flex-col gap-0.5">
            <span className="text-[var(--text-muted)]">Retract Z (mm)</span>
            <NumberInput
              step="any"
              placeholder={`Auto (${(p.surfaceZ ?? 0) + 2})`}
              value={p.retractZ ?? ''}
              onChange={(v) =>
                onUpdateOperation(op.id, (cur) => ({
                  ...cur,
                  pocket: { ...p, retractZ: v },
                }))
              }
              onClear={() =>
                onUpdateOperation(op.id, (cur) => ({
                  ...cur,
                  pocket: { ...p, retractZ: undefined },
                }))
              }
              className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
            />
          </label>
        </div>
      </CamSection>

      <CamFeedsSection
        {...feedControls}
        feed={p.feed ?? jobDefaults.feedRate}
        onFeedChange={(v) =>
          onUpdateOperation(op.id, (cur) => ({ ...cur, pocket: { ...p, feed: v } }))
        }
        plungeFeed={p.plungeFeed ?? jobDefaults.plungeFeedRate}
        onPlungeChange={(v) =>
          onUpdateOperation(op.id, (cur) => ({
            ...cur,
            pocket: { ...p, plungeFeed: v },
          }))
        }
      />
    </div>
  );
}

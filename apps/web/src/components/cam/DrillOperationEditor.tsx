import type { OperationEditorProps } from './OperationEditorProps';
import type { IgmToolType } from '@kmxcnc/igm';
import { CamFeedsSection, CamSection, CamToolSection } from './CamToolSection';
import { NumberInput } from '../ui/NumberInput';
import { extractDrillCenters, resolveOperationSegments } from '@kmxcnc/cam-engine';

export function DrillOperationEditor({
  op,
  defaultTool,
  defaultToolDia,
  doc,
  resolvedToolsByOpId,
  toolTable,
  onSaveProjectTool,
  feedControls,
  jobDefaults,
  onUpdateOperation,
}: OperationEditorProps) {
  const d = op.drill ?? {
    toolDiameter: defaultToolDia,
    toolNumber: defaultTool?.number,
    depth: Math.max(1, Math.abs(jobDefaults.cutZ) || 6),
    cycle: 'peck' as const,
    peckDepth: 2,
    plungeFeed: jobDefaults.plungeFeedRate,
  };
  const resolvedOpTool = resolvedToolsByOpId?.[op.id];
  const effectiveToolType: IgmToolType =
    d.toolType ??
    (d.toolNumber !== undefined
      ? toolTable.find((t) => t.number === d.toolNumber)?.type
      : resolvedOpTool?.type) ??
    'drill';
  const targetSegs = resolveOperationSegments(doc, op.target);
  const matchedHoles = extractDrillCenters(targetSegs, {
    minHoleDiameter: d.minHoleDiameter,
    maxHoleDiameter: d.maxHoleDiameter,
  });
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between rounded bg-[var(--bg-panel)] px-2 py-1 text-[10px] text-[var(--text-secondary)]">
        <span>Detected circular holes</span>
        <span className="font-mono-tabular font-bold text-violet-300">
          {matchedHoles.length} hole{matchedHoles.length === 1 ? '' : 's'}
        </span>
      </div>

      <CamToolSection
        toolNumber={d.toolNumber}
        toolDiameter={d.toolDiameter ?? defaultToolDia}
        defaultDiameter={defaultToolDia}
        toolType={effectiveToolType}
        allowedTypes={['drill', 'flat']}
        toolTable={toolTable}
        resolvedTool={resolvedOpTool}
        onSelectTool={(num, chosen) =>
          onUpdateOperation(op.id, (cur) => ({
            ...cur,
            drill: {
              ...d,
              toolNumber: num,
              ...(chosen && chosen.diameter > 0
                ? { toolDiameter: chosen.diameter }
                : {}),
              ...(chosen ? { toolType: chosen.type } : {}),
            },
          }))
        }
        onChangeDiameter={(v, nextNum) =>
          onUpdateOperation(op.id, (cur) => ({
            ...cur,
            drill: { ...d, toolDiameter: v, toolNumber: nextNum },
          }))
        }
        onChangeType={(nextType, nextNum) =>
          onUpdateOperation(op.id, (cur) => ({
            ...cur,
            drill: { ...d, toolType: nextType, toolNumber: nextNum },
          }))
        }
        onSaveAutoTool={onSaveProjectTool}
      />

      <CamSection title="Drill Cycle & Filter">
        <div className="grid grid-cols-2 gap-1.5">
          <label className="flex flex-col gap-0.5">
            <span className="text-[var(--text-muted)]">Cycle</span>
            <select
              value={d.cycle ?? 'peck'}
              onChange={(e) =>
                onUpdateOperation(op.id, (cur) => ({
                  ...cur,
                  drill: { ...d, cycle: e.target.value as 'simple' | 'peck' },
                }))
              }
              className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 text-[11px]"
            >
              <option value="peck">Peck Drill (chip break)</option>
              <option value="simple">Simple Drill (single plunge)</option>
            </select>
          </label>
          {(d.cycle ?? 'peck') === 'peck' && (
            <label className="flex flex-col gap-0.5">
              <span className="text-[var(--text-muted)]">Peck Depth (mm)</span>
              <NumberInput
                step={0.5}
                min={0.1}
                value={d.peckDepth ?? 2}
                onChange={(v) =>
                  onUpdateOperation(op.id, (cur) => ({
                    ...cur,
                    drill: { ...d, peckDepth: v },
                  }))
                }
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
              />
            </label>
          )}
          <label className="flex flex-col gap-0.5">
            <span className="text-[var(--text-muted)]">Min Hole Ø (optional)</span>
            <NumberInput
              step={0.5}
              min={0}
              placeholder="Any"
              value={d.minHoleDiameter ?? ''}
              onChange={(v) =>
                onUpdateOperation(op.id, (cur) => ({
                  ...cur,
                  drill: { ...d, minHoleDiameter: v },
                }))
              }
              onClear={() =>
                onUpdateOperation(op.id, (cur) => ({
                  ...cur,
                  drill: { ...d, minHoleDiameter: undefined },
                }))
              }
              className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
            />
          </label>
          <label className="flex flex-col gap-0.5">
            <span className="text-[var(--text-muted)]">Max Hole Ø (optional)</span>
            <NumberInput
              step={0.5}
              min={0}
              placeholder="Any"
              value={d.maxHoleDiameter ?? ''}
              onChange={(v) =>
                onUpdateOperation(op.id, (cur) => ({
                  ...cur,
                  drill: { ...d, maxHoleDiameter: v },
                }))
              }
              onClear={() =>
                onUpdateOperation(op.id, (cur) => ({
                  ...cur,
                  drill: { ...d, maxHoleDiameter: undefined },
                }))
              }
              className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
            />
          </label>
        </div>
      </CamSection>

      <CamSection title="Heights (Z)">
        <div className="grid grid-cols-2 gap-1.5">
          <label className="flex flex-col gap-0.5">
            <span className="text-[var(--text-muted)]">Surface Z (mm)</span>
            <NumberInput
              step={0.5}
              value={d.surfaceZ ?? 0}
              onChange={(v) =>
                onUpdateOperation(op.id, (cur) => ({
                  ...cur,
                  drill: { ...d, surfaceZ: v },
                }))
              }
              className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
            />
          </label>
          <label className="flex flex-col gap-0.5">
            <span className="text-[var(--text-muted)]">Drill Depth (mm)</span>
            <NumberInput
              step={0.5}
              min={0.1}
              value={d.depth}
              onChange={(v) =>
                onUpdateOperation(op.id, (cur) => ({
                  ...cur,
                  drill: { ...d, depth: v },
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
              value={d.clearanceZ ?? ''}
              onChange={(v) =>
                onUpdateOperation(op.id, (cur) => ({
                  ...cur,
                  drill: { ...d, clearanceZ: v },
                }))
              }
              onClear={() =>
                onUpdateOperation(op.id, (cur) => ({
                  ...cur,
                  drill: { ...d, clearanceZ: undefined },
                }))
              }
              className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
            />
          </label>
          <label className="flex flex-col gap-0.5">
            <span className="text-[var(--text-muted)]">Retract Z (mm)</span>
            <NumberInput
              step="any"
              placeholder={`Auto (${(d.surfaceZ ?? 0) + 2})`}
              value={d.retractZ ?? ''}
              onChange={(v) =>
                onUpdateOperation(op.id, (cur) => ({
                  ...cur,
                  drill: { ...d, retractZ: v },
                }))
              }
              onClear={() =>
                onUpdateOperation(op.id, (cur) => ({
                  ...cur,
                  drill: { ...d, retractZ: undefined },
                }))
              }
              className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
            />
          </label>
        </div>
      </CamSection>

      <CamFeedsSection
        {...feedControls}
        showFeed={false}
        plungeFeed={d.plungeFeed ?? jobDefaults.plungeFeedRate}
        onPlungeChange={(v) =>
          onUpdateOperation(op.id, (cur) => ({
            ...cur,
            drill: { ...d, plungeFeed: v },
          }))
        }
      />
    </div>
  );
}

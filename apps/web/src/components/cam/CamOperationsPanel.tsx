import React from 'react';
import { isUndercut } from '../../lib/undercut-tools';
import { AlertCircle, ArrowDown, ArrowUp, CheckSquare, ChevronDown, ChevronRight, Copy, ListOrdered, Plus, Square, Trash2 } from 'lucide-react';
import type { CamOperation, CamOperationKind, CamOperationTarget, IgmDocument } from '@kmxcnc/igm';
import { Surface3dOperationEditor } from './Surface3dOperationEditor';
import { HelixOperationEditor } from './HelixOperationEditor';
import { CamFeedsSection, InheritedTool } from './CamToolSection';
import { canUseJobTool, resolveJobTool, updateCamOperationTarget, withProjectTool } from '@kmxcnc/cam-engine';
import type { OperationEditorContext, OperationEditorOptions, OperationEditorProps, OperationPresetActions } from './OperationEditorProps';
import { MoveOperationEditor } from './MoveOperationEditor';
import { ContourOperationEditor } from './ContourOperationEditor';
import { PocketOperationEditor } from './PocketOperationEditor';
import { DrillOperationEditor } from './DrillOperationEditor';

const editors = {
  move: MoveOperationEditor,
  contour: ContourOperationEditor,
  pocket: PocketOperationEditor,
  drill: DrillOperationEditor,
  helix: HelixOperationEditor,
  surface3d: Surface3dOperationEditor,
} satisfies Record<CamOperationKind, React.ComponentType<OperationEditorProps>>;

export interface CamOperationsPanelProps extends OperationEditorContext, OperationPresetActions, Partial<OperationEditorOptions> {
  operations: readonly CamOperation[];
  selectedOpId: string | null;
  selectedSegmentIds: ReadonlySet<string>;
  warningsByOpId: Record<string, string[]>;
  opTimesSec?: Record<string, number>;
  totalTimeSec?: number;
  onSelectOp: (opId: string | null) => void;
  onAddOperation: (kind: Exclude<CamOperationKind, 'surface3d'>) => void;
  onMoveOperation: (opId: string, direction: 'up' | 'down') => void;
  onDuplicateOperation: (opId: string) => void;
  onDeleteOperation: (opId: string) => void;
  onAssignSelectionAsTarget: (opId: string) => void;
}

function formatDurationShort(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '';
  if (sec < 60) return `${Math.max(1, Math.round(sec))}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return s > 0 ? `${m}m ${s}s` : `${m}m`;
}

function formatTargetSummary(doc: IgmDocument, target: CamOperationTarget): string {
  if (target.type === 'layer') {
    const l = doc.layers.find((layer) => layer.id === target.layerId);
    return `Layer: ${l?.name || target.layerId}`;
  }
  if (target.type === 'shapes') {
    const allShapes = doc.layers.flatMap((l) => l.shapes ?? []);
    if (target.shapeIds.length === 1) {
      const sh = allShapes.find((s) => s.id === target.shapeIds[0]);
      return `Shape: ${sh?.name || target.shapeIds[0]}`;
    }
    return `${target.shapeIds.length} shapes`;
  }
  if (target.type === 'solid') {
    const s = target.solidId
      ? doc.solids?.find((solid) => solid.id === target.solidId)
      : doc.solids?.[0];
    return `3D: ${s?.name || 'Active model'}`;
  }
  return `${target.segmentIds.length} segs`;
}

export const CamOperationsPanel: React.FC<CamOperationsPanelProps> = ({
  doc,
  operations,
  selectedOpId,
  selectedSegmentIds,
  warningsByOpId,
  resolvedToolsByOpId,
  opTimesSec,
  totalTimeSec,
  toolTable,
  onSaveProjectTool,
  millPresets,
  library,
  postProcessType = 'mill',
  jobDefaults,
  onSelectOp,
  onAddOperation,
  onUpdateOperation,
  onMoveOperation,
  onDuplicateOperation,
  onDeleteOperation,
  onApplyPresetToOp,
  onSavePresetFromOp,
  onDeletePreset,
  onAssignSelectionAsTarget,
  camPickMode = 'none',
  onStartCamPick,
  arcFormatOptions = [],
}) => {
  const [collapsed, setCollapsed] = React.useState(false);
  const selectedOp = operations.find((o) => o.id === selectedOpId) ?? null;
  const allShapes = doc.layers.flatMap((l) =>
    (l.shapes ?? []).map((sh) => ({ layerId: l.id, layerName: l.name || l.id, shape: sh })),
  );

  const jobTool = resolveJobTool(jobDefaults.setup, toolTable);
  const defaultTool = toolTable.find((t) => !isUndercut(t.type));
  const defaultToolDia = defaultTool && defaultTool.diameter > 0 ? defaultTool.diameter : 6;

  return (
    <section className="space-y-2.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <button
          type="button"
          onClick={() => setCollapsed((v) => !v)}
          className="flex items-center gap-1.5 font-bold uppercase tracking-wider text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          title={collapsed ? 'Expand CAM Operations' : 'Collapse CAM Operations'}
        >
          {collapsed ? (
            <ChevronRight className="h-3.5 w-3.5 text-[var(--text-muted)]" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5 text-[var(--text-muted)]" />
          )}
          <ListOrdered className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
          CAM Operations ({operations.length})
          {totalTimeSec !== undefined && totalTimeSec > 0 && (
            <span
              className="rounded bg-[var(--bg-surface)] px-1 py-0.5 font-mono-tabular text-[9px] font-normal normal-case text-[var(--text-muted)]"
              title="Estimated total machining time"
            >
              ~{formatDurationShort(totalTimeSec)}
            </span>
          )}
        </button>
        {!collapsed && (
          <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            onClick={() => onAddOperation('pocket')}
            title="Add 2.5D Pocket operation (from selection or active layer)"
            className="btn-workshop !min-h-6 !px-1.5 !text-[10px] !border-cyan-500/40 !text-cyan-300"
          >
            <Plus className="h-3 w-3" />
            Pocket
          </button>
          <button
            type="button"
            onClick={() => onAddOperation('contour')}
            title="Add Contour operation (from selection or active layer)"
            className="btn-workshop !min-h-6 !px-1.5 !text-[10px] !border-amber-500/40 !text-amber-300"
          >
            <Plus className="h-3 w-3" />
            Contour
          </button>
          <button
            type="button"
            onClick={() => onAddOperation('drill')}
            title="Add Drill / Peck Drill operation on circular holes"
            className="btn-workshop !min-h-6 !px-1.5 !text-[10px] !border-violet-500/40 !text-violet-300"
          >
            <Plus className="h-3 w-3" />
            Drill
          </button>
          <button
            type="button"
            onClick={() => onAddOperation('helix')}
            title="Use a selected CAD circle or arc, or add a standalone helix"
            className="btn-workshop !min-h-6 !px-1.5 !text-[10px] !border-sky-500/40 !text-sky-300"
          >
            <Plus className="h-3 w-3" />
            Helix
          </button>
          <button
            type="button"
            onClick={() => onAddOperation('move')}
            title="Add explicit Move / Safe Transfer operation (waypoints across Z planes / around fixtures)"
            className="btn-workshop !min-h-6 !px-1.5 !text-[10px] !border-emerald-500/40 !text-emerald-300"
          >
            <Plus className="h-3 w-3" />
            Move
          </button>
          </div>
        )}
      </div>

      {!collapsed && (
        <>
      {operations.length === 0 ? (
        <div className="rounded border border-dashed border-[var(--border-default)] p-2.5 text-[11px] text-[var(--text-muted)]">
          No CAM operations yet. Add a <strong>Pocket</strong> or <strong>Contour</strong> operation to control toolpaths and machining order.
        </div>
      ) : (
        <div className="space-y-1">
          {operations.map((op, index) => {
            const isSelected = op.id === selectedOpId;
            const opWarnings = warningsByOpId[op.id] ?? [];
            const tool = op.kind === 'move' ? undefined : withProjectTool(op, jobTool, toolTable)[op.kind];
            const toolNum = tool?.toolNumber;
            const toolDia = tool?.toolDiameter;
            const movePts = op.move?.waypoints ?? [];
            const depthBadge =
              op.kind === 'move'
                ? `${movePts.length}pt`
                : op.kind === 'surface3d'
                  ? op.surface3d?.strategy === 'waterline'
                    ? 'RGH'
                    : 'FIN'
                  : op.kind === 'pocket'
                    ? `Z-${op.pocket?.depth ?? 4}`
                    : op.kind === 'drill'
                      ? `Z-${op.drill?.depth ?? 6}`
                      : op.kind === 'helix'
                        ? `Z${op.helix?.endZ ?? '—'}`
                      : op.contour?.cutZ !== undefined
                        ? `Z${op.contour.cutZ}`
                        : `Z${jobDefaults.cutZ}`;

            return (
              <div
                key={op.id}
                className={`flex items-center gap-1 rounded px-1.5 py-1 text-xs transition ${
                  isSelected
                    ? 'bg-[var(--accent-primary)]/15 ring-1 ring-[var(--accent-primary)]/50'
                    : 'hover:bg-[var(--bg-hover)]'
                } ${!op.enabled ? 'opacity-50' : ''}`}
              >
                <button
                  type="button"
                  onClick={() =>
                    onUpdateOperation(op.id, (cur) => ({ ...cur, enabled: !cur.enabled }))
                  }
                  title={op.enabled ? 'Disable operation' : 'Enable operation'}
                  className="shrink-0"
                >
                  {op.enabled ? (
                    <CheckSquare className="h-3.5 w-3.5 text-emerald-400" />
                  ) : (
                    <Square className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                  )}
                </button>

                <span className="w-4 shrink-0 font-mono-tabular text-[10px] text-[var(--text-muted)]">
                  {index + 1}.
                </span>

                <button
                  type="button"
                  onClick={() => onSelectOp(isSelected ? null : op.id)}
                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                >
                  <span
                    className={`shrink-0 rounded px-1 py-0.5 font-mono-tabular text-[9px] font-bold uppercase ${
                      op.kind === 'pocket'
                        ? 'bg-cyan-500/20 text-cyan-300'
                        : op.kind === 'drill'
                          ? 'bg-violet-500/20 text-violet-300'
                          : op.kind === 'move'
                            ? 'bg-emerald-500/20 text-emerald-300'
                            : op.kind === 'surface3d'
                              ? op.surface3d?.strategy === 'waterline'
                                ? 'bg-orange-500/20 text-orange-300'
                                : 'bg-teal-500/20 text-teal-300'
                              : op.kind === 'helix'
                                ? 'bg-sky-500/20 text-sky-300'
                                : 'bg-amber-500/20 text-amber-300'
                    }`}
                  >
                    {op.kind === 'pocket'
                      ? 'PKT'
                      : op.kind === 'drill'
                        ? 'DRL'
                        : op.kind === 'move'
                          ? 'MOV'
                          : op.kind === 'surface3d'
                            ? '3D'
                            : op.kind === 'helix' ? 'HLX' : 'CNT'}
                  </span>
                  <span
                    className={`min-w-0 flex-1 truncate ${
                      isSelected ? 'font-bold text-[var(--text-primary)]' : 'text-[var(--text-primary)]'
                    }`}
                  >
                    {op.name}
                  </span>
                </button>

                {toolNum !== undefined && (
                  <span
                    className="shrink-0 rounded bg-[var(--bg-surface)] px-1 py-0.5 font-mono-tabular text-[9px] text-[var(--text-secondary)]"
                    title={toolDia ? `Tool T${toolNum} · Ø${toolDia} mm` : `Tool T${toolNum}`}
                  >
                    T{toolNum}
                  </span>
                )}
                <span
                  className="shrink-0 font-mono-tabular text-[9px] text-[var(--text-muted)]"
                  title={op.kind === 'move' ? 'Waypoint count' : op.kind === 'helix' ? 'End Z (mm)' : 'Cut depth (mm)'}
                >
                  {depthBadge}
                </span>
                {opTimesSec && opTimesSec[op.id] !== undefined && opTimesSec[op.id]! > 0 && (
                  <span
                    className="shrink-0 font-mono-tabular text-[9px] text-[var(--text-muted)]"
                    title="Estimated operation time"
                  >
                    {formatDurationShort(opTimesSec[op.id]!)}
                  </span>
                )}

                {opWarnings.length > 0 && (
                  <span title={opWarnings.join('\n')} className="shrink-0 text-amber-400">
                    <AlertCircle className="h-3 w-3" />
                  </span>
                )}

                <div className="flex shrink-0 items-center">
                  <button
                    type="button"
                    disabled={index === 0}
                    onClick={() => onMoveOperation(op.id, 'up')}
                    title="Move earlier in execution order"
                    className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] disabled:opacity-25"
                  >
                    <ArrowUp className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    disabled={index === operations.length - 1}
                    onClick={() => onMoveOperation(op.id, 'down')}
                    title="Move later in execution order"
                    className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] disabled:opacity-25"
                  >
                    <ArrowDown className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => onDuplicateOperation(op.id)}
                    title="Duplicate operation"
                    className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    <Copy className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => onDeleteOperation(op.id)}
                    title="Delete operation"
                    className="rounded p-0.5 text-[var(--text-muted)] hover:text-red-400"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Selected Operation Inspector */}
      {selectedOp && (() => {
        const op = selectedOp;
        const Editor = editors[op.kind];
        const compatible = jobTool && canUseJobTool(op, jobTool);
        const slot = op.kind !== 'move' && !op.useJobTool ? op[op.kind]?.toolNumber : undefined;
        const pending = doc.pendingTools?.find(t => t.number === slot);
        const opWarnings = warningsByOpId[op.id] ?? [];

        const targetSelectValue =
          op.target.type === 'layer'
            ? `layer:${op.target.layerId}`
            : op.target.type === 'shapes' && op.target.shapeIds.length === 1
              ? `shape:${op.target.shapeIds[0]}`
              : '__custom__';

        return (
          <div className="space-y-2 border-t border-[var(--border-subtle)] pt-2.5 text-[11px]">
            {/* Name & Fixed Type Badge */}
            <div className="flex items-end gap-2">
              <label className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="text-[10px] text-[var(--text-muted)]">Operation Name</span>
                <input
                  type="text"
                  value={op.name}
                  onChange={(e) =>
                    onUpdateOperation(op.id, (cur) => ({ ...cur, name: e.target.value }))
                  }
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 text-[11px]"
                />
              </label>
              <span
                title="Operation type (create a new operation to use a different strategy)"
                className="shrink-0 rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-1 font-mono-tabular text-[10px] font-bold uppercase tracking-wider text-[var(--text-secondary)]"
              >
                {op.kind === 'surface3d'
                  ? op.surface3d?.strategy === 'waterline'
                    ? '3D Rough'
                    : '3D Finish'
                  : op.kind === 'move'
                    ? 'Move'
                    : op.kind}
              </span>
            </div>

            {/* Target Geometry (2D operations only) */}
            {op.kind !== 'move' && op.kind !== 'surface3d' && (
              <div className="flex items-end gap-1.5">
                <label className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="text-[10px] text-[var(--text-muted)]">
                    Target ({formatTargetSummary(doc, op.target)})
                  </span>
                  <select
                    value={targetSelectValue}
                    onChange={(e) => {
                      const v = e.target.value;
                      const nextTarget: CamOperationTarget | null = v.startsWith('layer:')
                        ? { type: 'layer', layerId: v.slice(6) }
                        : v.startsWith('shape:')
                          ? { type: 'shapes', shapeIds: [v.slice(6)] }
                          : null;
                      if (nextTarget) {
                        onUpdateOperation(op.id, (cur) => updateCamOperationTarget(cur, nextTarget));
                      }
                    }}
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 text-[11px]"
                  >
                    {targetSelectValue === '__custom__' && (
                      <option value="__custom__">{formatTargetSummary(doc, op.target)}</option>
                    )}
                    <optgroup label="CAD Layers">
                      {doc.layers.map((l) => (
                        <option key={l.id} value={`layer:${l.id}`}>
                          Layer: {l.name || l.id} ({l.segments.length})
                        </option>
                      ))}
                    </optgroup>
                    {allShapes.length > 0 && (
                      <optgroup label="Editable Shapes">
                        {allShapes.map(({ shape, layerName }) => (
                          <option key={shape.id} value={`shape:${shape.id}`}>
                            Shape: {shape.name} ({layerName})
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </select>
                </label>
                {selectedSegmentIds.size > 0 && (
                  <button
                    type="button"
                    onClick={() => onAssignSelectionAsTarget(op.id)}
                    title="Assign current 2D selection as this operation's target"
                    className="btn-workshop !min-h-6 shrink-0 !px-1.5 !text-[10px]"
                  >
                    Use Sel
                  </button>
                )}
              </div>
            )}

            {op.kind !== 'move' && (compatible || op.useJobTool) && <label className="text-xs">
              <input type="checkbox" checked={!!op.useJobTool}
                onChange={e => {
                  const useJobTool = e.currentTarget.checked;
                  onUpdateOperation(op.id, cur => ({ ...cur, useJobTool }));
                }} /> Use job tool {compatible ? `T${jobTool.number}${jobTool.name ? ` · ${jobTool.name}` : ''}` : '(missing or incompatible)'}
            </label>}
            {pending ? <div className="space-y-1 text-amber-500">
              <p>T{pending.number} · {pending.type ?? 'Unknown type'} · Ø{pending.diameter ?? '?'} · L{pending.length ?? '?'}</p>
              {library && <button type="button" className="btn-workshop" onClick={() =>
                library.manage('tools', { pluginId: 'project', providerId: 'match', id: String(pending.number) })}>
                Match T{pending.number}…
              </button>}
            </div> : <InheritedTool.Provider value={compatible && op.useJobTool ? jobTool : undefined}>
            <Editor
              key={op.id}
              op={withProjectTool(op, jobTool, toolTable)}
              defaultTool={defaultTool}
              defaultToolDia={defaultToolDia}
              doc={doc}
              resolvedToolsByOpId={resolvedToolsByOpId}
              toolTable={toolTable}
              onSaveProjectTool={onSaveProjectTool}
              jobDefaults={jobDefaults}
              onUpdateOperation={onUpdateOperation}
              camPickMode={camPickMode}
              onStartCamPick={onStartCamPick}
              arcFormatOptions={arcFormatOptions}
            />
            </InheritedTool.Provider>}

            <CamFeedsSection
              key={`cutting-${op.id}`}
              op={op}
              tool={op.useJobTool ? jobTool : resolvedToolsByOpId?.[op.id]}
              jobDefaults={jobDefaults}
              onUpdateOperation={onUpdateOperation}
              millPresets={millPresets}
              library={library}
              postProcessType={postProcessType}
              onApplyPresetToOp={onApplyPresetToOp}
              onSavePresetFromOp={onSavePresetFromOp}
              onDeletePreset={onDeletePreset}
            />

            {opWarnings.map((w, idx) => (
              <div key={idx} className="flex items-start gap-1.5 text-[11px] text-amber-300">
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{w}</span>
              </div>
            ))}
          </div>
        );
      })()}
        </>
      )}
    </section>
  );
};

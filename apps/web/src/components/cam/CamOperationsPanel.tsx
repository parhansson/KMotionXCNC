import React from 'react';
import { isUndercut } from '../../lib/undercut-tools';
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Copy,
  ListOrdered,
  Plus,
  Save,
  Square,
  Trash2,
} from 'lucide-react';
import type {
  CamCoolantMode,
  CamMoveWaypoint,
  CamOperation,
  CamOperationKind,
  CamOperationTarget,
  ContourEntryPlane,
  ContourLeadMode,
  ContourLeadOutMode,
  IgmDocument,
  IgmTool,
  IgmToolType,
} from '@kmxcnc/igm';
import { Surface3dOperationEditor } from './Surface3dOperationEditor';
import { HelixOperationEditor } from './HelixOperationEditor';
import { CamFeedsSection, CamSection, CamToolSection } from './CamToolSection';
import { NumberInput } from '../ui/NumberInput';
import {
  chainContourSegments,
  extractDrillCenters,
  resolveOperationSegments,
  updateCamOperationTarget,
  type ContourCompMode,
  type ContourCutSide,
  type CuttingPreset,
  type CuttingPresetProcessType,
} from '@kmxcnc/cam-engine';

export interface CamOperationsPanelProps {
  doc: IgmDocument;
  operations: readonly CamOperation[];
  selectedOpId: string | null;
  selectedSegmentIds: ReadonlySet<string>;
  warningsByOpId: Record<string, string[]>;
  resolvedToolsByOpId?: Record<string, IgmTool>;
  opTimesSec?: Record<string, number>;
  totalTimeSec?: number;
  toolTable: readonly IgmTool[];
  onSaveProjectTool?: (tool: IgmTool) => void;
  millPresets: readonly CuttingPreset[];
  postProcessType?: CuttingPresetProcessType;
  jobDefaults: {
    clearanceZ: number;
    cutZ: number;
    passCount: number;
    feedRate: number;
    plungeFeedRate: number;
  };
  onSelectOp: (opId: string | null) => void;
  onAddOperation: (kind: Exclude<CamOperationKind, 'surface3d'>) => void;
  onUpdateOperation: (opId: string, updater: (op: CamOperation) => CamOperation) => void;
  onMoveOperation: (opId: string, direction: 'up' | 'down') => void;
  onDuplicateOperation: (opId: string) => void;
  onDeleteOperation: (opId: string) => void;
  onApplyPresetToOp: (opId: string, presetId: string) => void;
  onSavePresetFromOp: (opId: string) => void;
  onDeletePreset: (presetId: string) => void;
  onAssignSelectionAsTarget: (opId: string) => void;
  camPickMode?: 'none' | 'start' | 'approach' | 'exit';
  onStartCamPick?: (mode: 'start' | 'approach' | 'exit') => void;
  /** Declarative arc output format options supported by the active postprocessor (derived from its `paramsSchema`). */
  arcFormatOptions?: readonly { value: string; label: string }[];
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
            const toolNum =
              op.kind === 'pocket'
                ? op.pocket?.toolNumber
                : op.kind === 'drill'
                  ? op.drill?.toolNumber
                  : op.kind === 'surface3d'
                    ? op.surface3d?.toolNumber
                    : op.kind === 'contour'
                      ? op.contour?.toolNumber
                      : op.helix?.toolNumber;
            const toolDia =
              op.kind === 'pocket'
                ? op.pocket?.toolDiameter
                : op.kind === 'drill'
                  ? op.drill?.toolDiameter
                  : op.kind === 'surface3d'
                    ? op.surface3d?.toolDiameter
                    : op.kind === 'contour'
                      ? op.contour?.toolDiameter
                      : undefined;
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
        const c = op.contour ?? {};
        const activePreset = millPresets.find((pr) => pr.id === op.presetId);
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

            {/* Move / Safe Transfer Waypoints */}
            {op.kind === 'helix' && op.helix && (
              <HelixOperationEditor
                key={op.id}
                params={op.helix}
                linked={op.target.type !== 'segments' || op.target.segmentIds.length > 0}
                toolTable={toolTable}
                onChange={(patch) =>
                  onUpdateOperation(op.id, (cur) =>
                    cur.helix ? { ...cur, helix: { ...cur.helix, ...patch } } : cur,
                  )
                }
              />
            )}

            {op.kind === 'move' && (() => {
              const waypoints: CamMoveWaypoint[] = op.move?.waypoints ?? [];
              const setWaypoints = (next: CamMoveWaypoint[]) =>
                onUpdateOperation(op.id, (cur) => ({
                  ...cur,
                  move: { waypoints: next },
                }));

              return (
                <div className="space-y-1.5 text-[10px]">
                  <div className="flex items-center justify-between">
                    <span className="text-[var(--text-muted)]">
                      Waypoints (blank axis = keep current)
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        setWaypoints([...waypoints, { rapid: true }])
                      }
                      className="btn-workshop !min-h-5 !px-1.5 !text-[10px]"
                    >
                      <Plus className="h-3 w-3" />
                      Waypoint
                    </button>
                  </div>

                  {waypoints.length === 0 ? (
                    <div className="rounded border border-dashed border-[var(--border-default)] p-2 text-[var(--text-muted)]">
                      Add waypoints to route the tool across Z planes or around clamps/fixtures.
                    </div>
                  ) : (
                    <div className="space-y-1">
                      {waypoints.map((wp, wpIdx) => (
                        <div
                          key={wpIdx}
                          className="grid grid-cols-[44px_1fr_1fr_1fr_auto] items-center gap-1"
                        >
                          <button
                            type="button"
                            onClick={() => {
                              const next = waypoints.map((w, i) =>
                                i === wpIdx ? { ...w, rapid: !w.rapid } : w,
                              );
                              setWaypoints(next);
                            }}
                            title="Toggle Rapid (G0 / FMAX) vs Linear Feed (G1)"
                            className={`rounded border px-1 py-0.5 font-mono-tabular text-[10px] font-bold ${
                              wp.rapid
                                ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                                : 'border-amber-500/40 bg-amber-500/15 text-amber-300'
                            }`}
                          >
                            {wp.rapid ? 'G0' : 'G1'}
                          </button>
                          {(['x', 'y', 'z'] as const).map((axis) => (
                            <NumberInput
                              key={axis}
                              step="any"
                              placeholder={axis.toUpperCase()}
                              value={wp[axis] ?? ''}
                              onChange={(v) => {
                                const next = waypoints.map((w, i) =>
                                  i === wpIdx ? { ...w, [axis]: v } : w,
                                );
                                setWaypoints(next);
                              }}
                              onClear={() => {
                                const next = waypoints.map((w, i) =>
                                  i === wpIdx ? { ...w, [axis]: undefined } : w,
                                );
                                setWaypoints(next);
                              }}
                              className="min-w-0 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1 py-0.5 font-mono-tabular text-[10px]"
                            />
                          ))}
                          <button
                            type="button"
                            onClick={() => setWaypoints(waypoints.filter((_, i) => i !== wpIdx))}
                            title="Remove waypoint"
                            className="rounded p-0.5 text-[var(--text-muted)] hover:text-red-400"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                          {!wp.rapid && (
                            <NumberInput
                              min={1}
                              placeholder={`Feed (${jobDefaults.feedRate})`}
                              value={wp.feed ?? ''}
                              onChange={(v) => {
                                const next = waypoints.map((w, i) =>
                                  i === wpIdx ? { ...w, feed: v } : w,
                                );
                                setWaypoints(next);
                              }}
                              onClear={() => {
                                const next = waypoints.map((w, i) =>
                                  i === wpIdx ? { ...w, feed: undefined } : w,
                                );
                                setWaypoints(next);
                              }}
                              className="col-span-4 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1 py-0.5 font-mono-tabular text-[10px]"
                            />
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })()}

            {/* Contour Parameters */}
            {op.kind === 'contour' && (() => {
              const resolvedOpTool = resolvedToolsByOpId?.[op.id];
              const effectiveToolType: IgmToolType =
                c.toolType ??
                (c.toolNumber !== undefined
                  ? toolTable.find((t) => t.number === c.toolNumber)?.type
                  : resolvedOpTool?.type) ??
                'flat';
              return (
              <div className="space-y-2">
                <CamToolSection
                  toolNumber={c.toolNumber}
                  toolDiameter={c.toolDiameter}
                  defaultDiameter={defaultToolDia}
                  toolType={effectiveToolType}
                  toolTable={toolTable}
                  resolvedTool={resolvedOpTool}
                  allowClearDiameter
                  onSelectTool={(num, found) =>
                    onUpdateOperation(op.id, (cur) => ({
                      ...cur,
                      contour: {
                        ...c,
                        toolNumber: num,
                        ...(found && found.diameter > 0 ? { toolDiameter: found.diameter } : {}),
                        ...(found ? { toolType: found.type } : {}),
                      },
                    }))
                  }
                  onChangeDiameter={(v, nextNum) =>
                    onUpdateOperation(op.id, (cur) => ({
                      ...cur,
                      contour: { ...c, toolDiameter: v, toolNumber: nextNum },
                    }))
                  }
                  onClearDiameter={() =>
                    onUpdateOperation(op.id, (cur) => ({
                      ...cur,
                      contour: { ...c, toolDiameter: undefined },
                    }))
                  }
                  onChangeType={(nextType, nextNum) =>
                    onUpdateOperation(op.id, (cur) => ({
                      ...cur,
                      contour: { ...c, toolType: nextType, toolNumber: nextNum },
                    }))
                  }
                  onSaveAutoTool={onSaveProjectTool}
                />

                <CamSection title="Contour Strategy">
                  <div className="grid grid-cols-2 gap-1.5">

                {(() => {
                  const targetSegs = resolveOperationSegments(doc, op.target);
                  const chains = chainContourSegments(targetSegs);
                  const hasClosed = chains.some((ch) => ch.closed);
                  const hasOpen = chains.some((ch) => !ch.closed);
                  const curSide = c.cutSide ?? 'on';
                  const showClosedOpts =
                    hasClosed ||
                    (!hasOpen && chains.length === 0) ||
                    curSide === 'outside' ||
                    curSide === 'inside';
                  const showOpenOpts =
                    hasOpen || curSide === 'left' || curSide === 'right';
                  const isMixed = showClosedOpts && showOpenOpts;

                  return (
                    <>
                      <label className="flex flex-col gap-0.5">
                        <span className="text-[var(--text-muted)]">Cut Side</span>
                        <select
                          value={curSide}
                          onChange={(e) => {
                            const side = e.target.value as ContourCutSide;
                            onUpdateOperation(op.id, (cur) => ({
                              ...cur,
                              contour: {
                                ...c,
                                cutSide: side,
                                ...(side !== 'on' && !c.toolDiameter
                                  ? { toolDiameter: defaultToolDia }
                                  : {}),
                              },
                            }));
                          }}
                          className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 text-[11px]"
                        >
                          <option value="on">On Center</option>
                          {isMixed ? (
                            <>
                              <optgroup label="Closed Contours">
                                <option value="outside">Outside</option>
                                <option value="inside">Inside</option>
                              </optgroup>
                              <optgroup label="Open Paths / Manual">
                                <option value="left">Left of Path (G41/RL)</option>
                                <option value="right">Right of Path (G42/RR)</option>
                              </optgroup>
                            </>
                          ) : (
                            <>
                              {showClosedOpts && (
                                <>
                                  <option value="outside">Outside</option>
                                  <option value="inside">Inside</option>
                                </>
                              )}
                              {showOpenOpts && (
                                <>
                                  <option value="left">Left of Path (G41/RL)</option>
                                  <option value="right">Right of Path (G42/RR)</option>
                                </>
                              )}
                            </>
                          )}
                        </select>
                      </label>

                      <label className="flex flex-col gap-0.5">
                        <span className="text-[var(--text-muted)]">Compensation</span>
                        <select
                          disabled={curSide === 'on'}
                          value={c.compMode ?? 'cam'}
                          onChange={(e) =>
                            onUpdateOperation(op.id, (cur) => ({
                              ...cur,
                              contour: { ...c, compMode: e.target.value as ContourCompMode },
                            }))
                          }
                          className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 text-[11px] disabled:opacity-40"
                        >
                          <option value="cam">CAM Offset</option>
                          <option value="controller">Controller (G41/G42 · RL/RR)</option>
                        </select>
                      </label>

                      {(curSide === 'outside' || curSide === 'inside') && (
                        <label className="col-span-2 flex flex-col gap-0.5">
                          <span className="text-[var(--text-muted)]">Cut Direction</span>
                          <select
                            value={c.clockwise ? 'conventional' : 'climb'}
                            onChange={(e) =>
                              onUpdateOperation(op.id, (cur) => ({
                                ...cur,
                                contour: {
                                  ...c,
                                  clockwise: e.target.value === 'conventional',
                                },
                              }))
                            }
                            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 text-[11px]"
                          >
                            <option value="climb">
                              Climb Milling (G41 / RL)
                            </option>
                            <option value="conventional">
                              Conventional Milling (G42 / RR)
                            </option>
                          </select>
                        </label>
                      )}

                      {(curSide === 'on' || curSide === 'left' || curSide === 'right') && (
                        <label className="col-span-2 flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
                          <input
                            type="checkbox"
                            checked={Boolean(c.reverse)}
                            onChange={(e) =>
                              onUpdateOperation(op.id, (cur) => ({
                                ...cur,
                                contour: { ...c, reverse: e.target.checked },
                              }))
                            }
                            className="accent-cyan-500"
                          />
                          <span>Reverse path direction (switch climb / conventional)</span>
                        </label>
                      )}
                    </>
                  );
                })()}

                <label className="flex flex-col gap-0.5">
                  <span className="text-[var(--text-muted)]">Passes</span>
                  <NumberInput
                    min={1}
                    integer
                    placeholder={String(jobDefaults.passCount)}
                    value={c.passCount ?? ''}
                    onChange={(v) =>
                      onUpdateOperation(op.id, (cur) => ({
                        ...cur,
                        contour: { ...c, passCount: v },
                      }))
                    }
                    onClear={() =>
                      onUpdateOperation(op.id, (cur) => ({
                        ...cur,
                        contour: { ...c, passCount: undefined },
                      }))
                    }
                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                  />
                </label>

                {/* Advanced: Lead-in / Lead-out, Entry Plane, Finish Pass & Holding Tabs */}
                {(() => {
                  const isCtrl = (c.cutSide ?? 'on') !== 'on' && (c.compMode ?? 'cam') === 'controller';
                  const effectiveLeadIn: ContourLeadMode =
                    c.leadIn?.mode ?? (isCtrl ? 'tangent-line' : 'none');
                  const effectiveEntryPlane: ContourEntryPlane = c.entryPlane ?? 'above-part';
                  const effectiveLeadOut: ContourLeadOutMode = c.leadOut?.mode ?? 'same';
                  const toolR = (c.toolDiameter ?? defaultToolDia) / 2;
                  const autoLen = Math.round(Math.max(toolR * 1.25, 2) * 100) / 100;
                  const hasCustomAdvanced = Boolean(
                    c.leadIn ||
                      c.leadOut ||
                      c.entryPlane ||
                      c.startHint ||
                      c.approachPoint ||
                      (c.tabs && c.tabs.count > 0) ||
                      (c.finishAllowance && c.finishAllowance > 0) ||
                      (c.arcFormat && c.arcFormat !== 'auto'),
                  );
                  return (
                    <details
                      open={hasCustomAdvanced || camPickMode !== 'none'}
                      className="col-span-2 rounded border border-[var(--border-subtle)] bg-[var(--bg-panel)]/60 p-1.5"
                    >
                      <summary className="cursor-pointer select-none text-[10px] font-semibold text-[var(--text-secondary)]">
                        Advanced (Lead-In/Out, Finish Pass, Holding Tabs &amp; Start Point)
                      </summary>
                      <div className="mt-1.5 grid grid-cols-2 gap-1.5">
                      <label className="flex flex-col gap-0.5">
                        <span className="text-[var(--text-muted)]">Lead-In</span>
                        <select
                          value={effectiveLeadIn}
                          onChange={(e) => {
                            const mode = e.target.value as ContourLeadMode;
                            onUpdateOperation(op.id, (cur) => ({
                              ...cur,
                              contour: {
                                ...c,
                                leadIn: { ...c.leadIn, mode },
                              },
                            }));
                          }}
                          className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 text-[11px]"
                        >
                          <option value="none">None</option>
                          <option value="tangent-line">Tangent Line</option>
                          <option value="normal-line">Normal Line</option>
                          <option value="arc">Tangent Arc</option>
                        </select>
                      </label>

                      <label className="flex flex-col gap-0.5">
                        <span className="text-[var(--text-muted)]">Entry Plane</span>
                        <select
                          disabled={effectiveLeadIn === 'none'}
                          value={effectiveEntryPlane}
                          onChange={(e) =>
                            onUpdateOperation(op.id, (cur) => ({
                              ...cur,
                              contour: {
                                ...c,
                                entryPlane: e.target.value as ContourEntryPlane,
                              },
                            }))
                          }
                          title="Above Part activates RL/RR (G41/G42) in the air at Retract Z before plunging vertically; Cut Plane plunges clear and leads in at cut depth."
                          className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 text-[11px] disabled:opacity-40"
                        >
                          <option value="above-part">Above Part (Retract Z)</option>
                          <option value="cut-plane">Cut Plane (At Depth)</option>
                        </select>
                      </label>

                      {effectiveLeadIn !== 'none' && (
                          <label className="flex flex-col gap-0.5">
                            <span className="text-[var(--text-muted)]">Lead Len (mm)</span>
                            <NumberInput
                              step="any"
                              min={0.1}
                              placeholder={`Auto (${autoLen})`}
                              value={c.leadIn?.lengthMm ?? ''}
                              onChange={(v) =>
                                onUpdateOperation(op.id, (cur) => ({
                                  ...cur,
                                  contour: {
                                    ...c,
                                    leadIn: { ...c.leadIn, mode: effectiveLeadIn, lengthMm: v },
                                  },
                                }))
                              }
                              onClear={() =>
                                onUpdateOperation(op.id, (cur) => ({
                                  ...cur,
                                  contour: {
                                    ...c,
                                    leadIn: { ...c.leadIn, mode: effectiveLeadIn, lengthMm: undefined },
                                  },
                                }))
                              }
                              className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                            />
                          </label>
                      )}

                          <label className="flex flex-col gap-0.5">
                            <span className="text-[var(--text-muted)]">Lead-Out</span>
                            <select
                              value={effectiveLeadOut}
                              onChange={(e) =>
                                onUpdateOperation(op.id, (cur) => ({
                                  ...cur,
                                  contour: {
                                    ...c,
                                    leadOut: {
                                      ...c.leadOut,
                                      mode: e.target.value as ContourLeadOutMode,
                                    },
                                  },
                                }))
                              }
                              className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 text-[11px]"
                            >
                              <option value="same">Same as Lead-In</option>
                              <option value="reverse-path">Reverse path</option>
                              <option value="return-to-approach">Return to approach</option>
                              {c.exitPoint && <option value="manual-exit">Picked exit</option>}
                              <option value="none">None</option>
                              <option value="tangent-line">Tangent Line</option>
                              <option value="normal-line">Normal Line</option>
                              <option value="arc">Tangent Arc</option>
                            </select>
                          </label>

                          {['reverse-path', 'return-to-approach', 'manual-exit'].includes(effectiveLeadOut) && (
                            <p className="col-span-2 text-[10px] text-[var(--text-muted)]">
                              {effectiveLeadOut === 'reverse-path'
                                ? 'Retrace the cut before lifting. Only Cut Plane includes the lead-in in the return.'
                                : 'Straight feed at cut depth before lifting. Check clearance in Cut Sim.'}
                              {isCtrl && ' Controller compensation can change this path. Use CAM offset for retracing.'}
                            </p>
                          )}
                          {effectiveEntryPlane === 'cut-plane' && effectiveLeadIn === 'arc' && (
                            <label className="flex flex-col gap-0.5">
                              <span className="text-[var(--text-muted)]">Lead Arc R (mm)</span>
                              <NumberInput
                                step="any"
                                min={0.5}
                                placeholder="Auto"
                                value={c.leadIn?.radiusMm ?? ''}
                                onChange={(v) =>
                                  onUpdateOperation(op.id, (cur) => ({
                                    ...cur,
                                    contour: {
                                      ...c,
                                      leadIn: { ...c.leadIn, mode: effectiveLeadIn, radiusMm: v },
                                    },
                                  }))
                                }
                                onClear={() =>
                                  onUpdateOperation(op.id, (cur) => ({
                                    ...cur,
                                    contour: {
                                      ...c,
                                      leadIn: { ...c.leadIn, mode: effectiveLeadIn, radiusMm: undefined },
                                    },
                                  }))
                                }
                                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                              />
                            </label>
                          )}

                          {/* Finish Pass Allowance (CAM outside/inside offset) */}
                          {(c.cutSide === 'outside' || c.cutSide === 'inside') &&
                            (c.compMode ?? 'cam') === 'cam' && (
                              <label className="flex flex-col gap-0.5">
                                <span className="text-[var(--text-muted)]">Finish Pass (mm)</span>
                                <NumberInput
                                  min={0}
                                  step={0.05}
                                  placeholder="0 (off)"
                                  value={c.finishAllowance ?? ''}
                                  onChange={(v) =>
                                    onUpdateOperation(op.id, (cur) => ({
                                      ...cur,
                                      contour: { ...c, finishAllowance: v },
                                    }))
                                  }
                                  onClear={() =>
                                    onUpdateOperation(op.id, (cur) => ({
                                      ...cur,
                                      contour: { ...c, finishAllowance: undefined },
                                    }))
                                  }
                                  className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                                />
                              </label>
                            )}

                          {/* Per-operation Arc Output Format override (driven by active postprocessor schema) */}
                          {(arcFormatOptions.length > 0 ||
                            (c.arcFormat && c.arcFormat !== 'auto')) && (
                            <label className="col-span-2 flex flex-col gap-0.5">
                              <span className="text-[var(--text-muted)]">Arc Output Format</span>
                              <select
                                value={c.arcFormat ?? 'auto'}
                                onChange={(e) => {
                                  const val = e.target.value as
                                    | 'auto'
                                    | 'cartesian'
                                    | 'polar'
                                    | 'ijk'
                                    | 'r';
                                  onUpdateOperation(op.id, (cur) => ({
                                    ...cur,
                                    contour: {
                                      ...c,
                                      ...(val === 'auto'
                                        ? { arcFormat: undefined }
                                        : { arcFormat: val }),
                                    },
                                  }));
                                }}
                                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 text-[11px]"
                              >
                                <option value="auto">Post Default (Auto)</option>
                                {arcFormatOptions.map((opt) => (
                                  <option key={opt.value} value={opt.value}>
                                    {opt.label}
                                  </option>
                                ))}
                                {c.arcFormat &&
                                  c.arcFormat !== 'auto' &&
                                  !arcFormatOptions.some((opt) => opt.value === c.arcFormat) && (
                                    <option value={c.arcFormat}>
                                      {c.arcFormat} (inactive for current post)
                                    </option>
                                  )}
                              </select>
                            </label>
                          )}

                          {/* Holding Tabs (Bridges) */}
                          <div className="col-span-2 grid grid-cols-3 gap-1.5 border-t border-[var(--border-subtle)] pt-1.5">
                            <label className="flex flex-col gap-0.5">
                              <span className="text-[var(--text-muted)]">Tabs (count)</span>
                              <NumberInput
                                min={0}
                                max={24}
                                step={1}
                                integer
                                value={c.tabs?.count ?? 0}
                                onChange={(count) =>
                                  onUpdateOperation(op.id, (cur) => ({
                                    ...cur,
                                    contour: {
                                      ...c,
                                      tabs:
                                        count > 0
                                          ? {
                                              count,
                                              widthMm: c.tabs?.widthMm ?? 4,
                                              heightMm: c.tabs?.heightMm ?? 1.5,
                                            }
                                          : undefined,
                                    },
                                  }))
                                }
                                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                              />
                            </label>
                            {(c.tabs?.count ?? 0) > 0 && (
                              <>
                                <label className="flex flex-col gap-0.5">
                                  <span className="text-[var(--text-muted)]">Tab W (mm)</span>
                                  <NumberInput
                                    min={0.5}
                                    step={0.5}
                                    value={c.tabs?.widthMm ?? 4}
                                    onChange={(v) =>
                                      onUpdateOperation(op.id, (cur) => ({
                                        ...cur,
                                        contour: {
                                          ...c,
                                          tabs: {
                                            count: c.tabs?.count ?? 2,
                                            widthMm: v,
                                            heightMm: c.tabs?.heightMm ?? 1.5,
                                          },
                                        },
                                      }))
                                    }
                                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                                  />
                                </label>
                                <label className="flex flex-col gap-0.5">
                                  <span className="text-[var(--text-muted)]">Tab H (mm)</span>
                                  <NumberInput
                                    min={0.2}
                                    step={0.25}
                                    value={c.tabs?.heightMm ?? 1.5}
                                    onChange={(v) =>
                                      onUpdateOperation(op.id, (cur) => ({
                                        ...cur,
                                        contour: {
                                          ...c,
                                          tabs: {
                                            count: c.tabs?.count ?? 2,
                                            widthMm: c.tabs?.widthMm ?? 4,
                                            heightMm: v,
                                          },
                                        },
                                      }))
                                    }
                                    className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                                  />
                                </label>
                              </>
                            )}
                          </div>

                          {/* Interactive contour points share the 2D Target Picker. */}
                          {onStartCamPick && (
                            <div className="col-span-2 flex flex-wrap items-center gap-1 pt-0.5">
                              <button
                                type="button"
                                onClick={() => onStartCamPick('start')}
                                title="Click on the contour in 2D Target Picker to choose the exact Start Point"
                                className={`btn-workshop !min-h-6 !px-1.5 !text-[10px] ${
                                  camPickMode === 'start'
                                    ? '!border-amber-400 !bg-amber-500/20 !text-amber-200'
                                    : ''
                                }`}
                              >
                                {c.startHint
                                  ? `Start (${c.startHint.x.toFixed(1)}, ${c.startHint.y.toFixed(1)})`
                                  : 'Pick Start'}
                              </button>
                              {c.startHint && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    onUpdateOperation(op.id, (cur) => ({
                                      ...cur,
                                      contour: { ...c, startHint: undefined },
                                    }))
                                  }
                                  title="Reset start point to smart automatic midpoint"
                                  className="rounded px-1 py-0.5 text-[10px] text-[var(--text-muted)] hover:text-red-400"
                                >
                                  ×
                                </button>
                              )}

                              {effectiveLeadIn !== 'none' || effectiveLeadOut === 'return-to-approach' || c.approachPoint ? <>
                              <button
                                type="button"
                                onClick={() => onStartCamPick('approach')}
                                title="Click in 2D Target Picker to set a manual Approach Point (P_pre)"
                                className={`btn-workshop !min-h-6 !px-1.5 !text-[10px] ${
                                  camPickMode === 'approach'
                                    ? '!border-emerald-400 !bg-emerald-500/20 !text-emerald-200'
                                    : ''
                                }`}
                              >
                                {c.approachPoint
                                  ? `P_pre (${c.approachPoint.x.toFixed(1)}, ${c.approachPoint.y.toFixed(1)})`
                                  : 'Pick Approach'}
                              </button>
                              {c.approachPoint && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    onUpdateOperation(op.id, (cur) => ({
                                      ...cur,
                                      contour: { ...c, approachPoint: undefined },
                                    }))
                                  }
                                  title="Reset approach point to automatic"
                                  className="rounded px-1 py-0.5 text-[10px] text-[var(--text-muted)] hover:text-red-400"
                                >
                                  ×
                                </button>
                              )}
                              </> : null}
                              <button type="button" onClick={() => onStartCamPick('exit')}
                                title="Pick a straight exit at cutting depth before retracting"
                                className={`btn-workshop !min-h-6 !px-1.5 !text-[10px] ${camPickMode === 'exit' ? '!border-amber-400 !bg-amber-500/20 !text-amber-200' : ''}`}>
                                {c.exitPoint ? `Exit (${c.exitPoint.x.toFixed(1)}, ${c.exitPoint.y.toFixed(1)})` : 'Pick Exit'}
                              </button>
                              {c.exitPoint && (
                                <button type="button" title="Clear picked exit"
                                  onClick={() => onUpdateOperation(op.id, cur => ({
                                    ...cur, contour: { ...c, exitPoint: undefined,
                                      leadOut: effectiveLeadOut === 'manual-exit' ? undefined : c.leadOut },
                                  }))} className="px-1 text-[10px] hover:text-red-400">×</button>
                              )}
                            </div>
                          )}
                      </div>
                    </details>
                  );
                })()}
                  </div>
                </CamSection>

                <CamSection title="Heights (Z)">
                  <div className="grid grid-cols-2 gap-1.5">
                    <label className="flex flex-col gap-0.5">
                      <span className="text-[var(--text-muted)]">Top Z (mm)</span>
                      <NumberInput
                        step="any"
                        placeholder="0"
                        value={c.topZ ?? ''}
                        onChange={(v) =>
                          onUpdateOperation(op.id, (cur) => ({
                            ...cur,
                            contour: { ...c, topZ: v },
                          }))
                        }
                        onClear={() =>
                          onUpdateOperation(op.id, (cur) => ({
                            ...cur,
                            contour: { ...c, topZ: undefined },
                          }))
                        }
                        className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                      />
                    </label>
                    <label className="flex flex-col gap-0.5">
                      <span className="text-[var(--text-muted)]">Cut Z (mm)</span>
                      <NumberInput
                        step="any"
                        placeholder={String(jobDefaults.cutZ)}
                        value={c.cutZ ?? ''}
                        onChange={(v) =>
                          onUpdateOperation(op.id, (cur) => ({
                            ...cur,
                            contour: { ...c, cutZ: v },
                          }))
                        }
                        onClear={() =>
                          onUpdateOperation(op.id, (cur) => ({
                            ...cur,
                            contour: { ...c, cutZ: undefined },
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
                        value={c.clearanceZ ?? ''}
                        onChange={(v) =>
                          onUpdateOperation(op.id, (cur) => ({
                            ...cur,
                            contour: { ...c, clearanceZ: v },
                          }))
                        }
                        onClear={() =>
                          onUpdateOperation(op.id, (cur) => ({
                            ...cur,
                            contour: { ...c, clearanceZ: undefined },
                          }))
                        }
                        className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                      />
                    </label>
                    <label className="flex flex-col gap-0.5">
                      <span className="text-[var(--text-muted)]">Retract Z (mm)</span>
                      <NumberInput
                        step="any"
                        placeholder={`Auto (${(c.topZ ?? 0) + 2})`}
                        value={c.retractZ ?? ''}
                        onChange={(v) =>
                          onUpdateOperation(op.id, (cur) => ({
                            ...cur,
                            contour: { ...c, retractZ: v },
                          }))
                        }
                        onClear={() =>
                          onUpdateOperation(op.id, (cur) => ({
                            ...cur,
                            contour: { ...c, retractZ: undefined },
                          }))
                        }
                        className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-0.5 font-mono-tabular text-[11px]"
                      />
                    </label>
                  </div>
                </CamSection>

                <CamFeedsSection
                  presetId={op.presetId}
                  millPresets={millPresets}
                  postProcessType={postProcessType}
                  onApplyPreset={(pid) => onApplyPresetToOp(op.id, pid)}
                  onSavePreset={() => onSavePresetFromOp(op.id)}
                  onDeletePreset={onDeletePreset}
                  feed={c.feed}
                  feedPlaceholder={String(jobDefaults.feedRate)}
                  onFeedChange={(v) =>
                    onUpdateOperation(op.id, (cur) => ({ ...cur, contour: { ...c, feed: v } }))
                  }
                  onFeedClear={() =>
                    onUpdateOperation(op.id, (cur) => ({
                      ...cur,
                      contour: { ...c, feed: undefined },
                    }))
                  }
                  plungeFeed={c.plungeFeed}
                  plungePlaceholder={String(jobDefaults.plungeFeedRate)}
                  onPlungeChange={(v) =>
                    onUpdateOperation(op.id, (cur) => ({
                      ...cur,
                      contour: { ...c, plungeFeed: v },
                    }))
                  }
                  onPlungeClear={() =>
                    onUpdateOperation(op.id, (cur) => ({
                      ...cur,
                      contour: { ...c, plungeFeed: undefined },
                    }))
                  }
                  spindleSpeed={op.spindleSpeed}
                  onSpindleChange={(v) =>
                    onUpdateOperation(op.id, (cur) => ({ ...cur, spindleSpeed: v }))
                  }
                  onSpindleClear={() =>
                    onUpdateOperation(op.id, (cur) => ({ ...cur, spindleSpeed: undefined }))
                  }
                  coolant={op.coolant}
                  onCoolantChange={(coolant) =>
                    onUpdateOperation(op.id, (cur) => ({ ...cur, coolant }))
                  }
                />
              </div>
              );
            })()}

            {/* Pocket Parameters */}
            {op.kind === 'pocket' && (() => {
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
                  presetId={op.presetId}
                  millPresets={millPresets}
                  postProcessType={postProcessType}
                  onApplyPreset={(pid) => onApplyPresetToOp(op.id, pid)}
                  onSavePreset={() => onSavePresetFromOp(op.id)}
                  onDeletePreset={onDeletePreset}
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
                  spindleSpeed={op.spindleSpeed}
                  onSpindleChange={(v) =>
                    onUpdateOperation(op.id, (cur) => ({ ...cur, spindleSpeed: v }))
                  }
                  onSpindleClear={() =>
                    onUpdateOperation(op.id, (cur) => ({ ...cur, spindleSpeed: undefined }))
                  }
                  coolant={op.coolant}
                  onCoolantChange={(coolant) =>
                    onUpdateOperation(op.id, (cur) => ({ ...cur, coolant }))
                  }
                />
              </div>
              );
            })()}

            {/* Drill Parameters */}
            {op.kind === 'drill' && (() => {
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
                    presetId={op.presetId}
                    millPresets={millPresets}
                    postProcessType={postProcessType}
                    onApplyPreset={(pid) => onApplyPresetToOp(op.id, pid)}
                    onSavePreset={() => onSavePresetFromOp(op.id)}
                    onDeletePreset={onDeletePreset}
                    showFeed={false}
                    plungeFeed={d.plungeFeed ?? jobDefaults.plungeFeedRate}
                    onPlungeChange={(v) =>
                      onUpdateOperation(op.id, (cur) => ({
                        ...cur,
                        drill: { ...d, plungeFeed: v },
                      }))
                    }
                    spindleSpeed={op.spindleSpeed}
                    onSpindleChange={(v) =>
                      onUpdateOperation(op.id, (cur) => ({ ...cur, spindleSpeed: v }))
                    }
                    onSpindleClear={() =>
                      onUpdateOperation(op.id, (cur) => ({ ...cur, spindleSpeed: undefined }))
                    }
                    coolant={op.coolant}
                    onCoolantChange={(coolant) =>
                      onUpdateOperation(op.id, (cur) => ({ ...cur, coolant }))
                    }
                  />
                </div>
              );
            })()}

            {op.kind === 'surface3d' && op.surface3d && (
              <div className="space-y-2">
                <Surface3dOperationEditor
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
                  presetId={op.presetId}
                  millPresets={millPresets}
                  postProcessType={postProcessType}
                  onApplyPreset={(pid) => onApplyPresetToOp(op.id, pid)}
                  onSavePreset={() => onSavePresetFromOp(op.id)}
                  onDeletePreset={onDeletePreset}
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
                  spindleSpeed={op.spindleSpeed}
                  onSpindleChange={(v) =>
                    onUpdateOperation(op.id, (cur) => ({ ...cur, spindleSpeed: v }))
                  }
                  onSpindleClear={() =>
                    onUpdateOperation(op.id, (cur) => ({ ...cur, spindleSpeed: undefined }))
                  }
                  coolant={op.coolant}
                  onCoolantChange={(coolant) =>
                    onUpdateOperation(op.id, (cur) => ({ ...cur, coolant }))
                  }
                />
              </div>
            )}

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

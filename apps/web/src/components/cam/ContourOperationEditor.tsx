import type { OperationEditorProps } from './OperationEditorProps';
import type { ContourEntryPlane, ContourLeadMode, ContourLeadOutMode, IgmToolType } from '@kmxcnc/igm';
import { CamFeedsSection, CamSection, CamToolSection } from './CamToolSection';
import { NumberInput } from '../ui/NumberInput';
import { chainContourSegments, resolveOperationSegments, type ContourCompMode, type ContourCutSide } from '@kmxcnc/cam-engine';

export function ContourOperationEditor({
  op,
  defaultToolDia,
  doc,
  resolvedToolsByOpId,
  toolTable,
  onSaveProjectTool,
  feedControls,
  jobDefaults,
  onUpdateOperation,
  camPickMode,
  onStartCamPick,
  arcFormatOptions,
}: OperationEditorProps) {
  const c = op.contour ?? {};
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
        {...feedControls}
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
      />
    </div>
  );
}

import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Compass,
  Plus,
  RefreshCw,
  Save,
  Trash2,
} from 'lucide-react';
import {
  KINEMATICS_MODELS,
  createDefaultKinematicsConfig,
  getKinematicsModel,
  serializeKinematicsTxt,
  type KinematicsConfig,
  type KinematicsType,
} from '@kmxcnc/cnc-core';
import { NumberInput } from '../ui/NumberInput';
import { useLiveModelSelection } from '../../lib/use-live-kinematics';

export interface KinematicsTabProps {
  kinematics: KinematicsConfig;
  canSave: boolean;
  onSaveKinematics: (next: KinematicsConfig) => Promise<void>;
  onReloadKinematics: () => Promise<void>;
}

const CATEGORY_LABELS: Record<string, string> = {
  cartesian: 'Cartesian (Standard)',
  '5axis-table': '5-Axis Rotary Table',
  '5axis-hybrid': '5-Axis Hybrid (Table + Gimbal)',
  '5axis-gimbal': '5-Axis Tilting Head (Gimbal)',
  robot: 'Planar Robot Arms',
  parallel: 'Parallel / Cable Mechanisms',
};

export const KinematicsTab: React.FC<KinematicsTabProps> = ({
  kinematics,
  canSave,
  onSaveKinematics,
  onReloadKinematics,
}) => {
  const [draft, setDraft] = useState<KinematicsConfig>(kinematics);
  const live = useLiveModelSelection();
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [newParamKey, setNewParamKey] = useState('');
  const [newParamVal, setNewParamVal] = useState<number>(0);

  useEffect(() => {
    setDraft(kinematics);
    setDirty(false);
  }, [kinematics]);

  const model = useMemo(() => getKinematicsModel(draft.type), [draft.type]);
  const knownKeys = useMemo(
    () => new Set(model.parameterDefs.map((d) => d.key)),
    [model],
  );
  const customEntries = useMemo(
    () => Object.entries(draft.params).filter(([k]) => !knownKeys.has(k)),
    [draft.params, knownKeys],
  );

  const groupedModels = useMemo(() => {
    const groups = new Map<string, typeof KINEMATICS_MODELS[number][]>();
    for (const m of KINEMATICS_MODELS) {
      const list = groups.get(m.category) ?? [];
      list.push(m);
      groups.set(m.category, list);
    }
    return Array.from(groups.entries());
  }, []);

  const previewTxt = useMemo(() => serializeKinematicsTxt(draft), [draft]);

  const handleSelectType = (nextType: KinematicsType) => {
    const defaults = createDefaultKinematicsConfig(nextType);
    // Preserve matching existing parameter values when switching
    const mergedParams: Record<string, number> = { ...defaults.params };
    for (const [k, v] of Object.entries(draft.params)) {
      if (k in mergedParams) mergedParams[k] = v;
    }
    setDraft({ type: nextType, params: mergedParams, fromFile: draft.fromFile });
    setDirty(true);
    setErrorMsg(null);
  };

  const setParam = (key: string, value: number) => {
    setDraft((prev) => ({
      ...prev,
      params: { ...prev.params, [key]: Number.isFinite(value) ? value : 0 },
    }));
    setDirty(true);
  };

  const removeParam = (key: string) => {
    setDraft((prev) => {
      const nextParams = { ...prev.params };
      delete nextParams[key];
      return { ...prev, params: nextParams };
    });
    setDirty(true);
  };

  const handleAddCustomParam = () => {
    const key = newParamKey.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      setErrorMsg('Parameter name must start with a letter and contain only letters/digits/_.');
      return;
    }
    if (!Number.isFinite(newParamVal)) {
      setErrorMsg('Parameter value must be a valid number.');
      return;
    }
    setParam(key, newParamVal);
    setNewParamKey('');
    setNewParamVal(0);
    setErrorMsg(null);
  };

  const handleSave = async () => {
    if (!canSave) return;
    setSaving(true);
    setErrorMsg(null);
    try {
      await onSaveKinematics(draft);
      setDirty(false);
      setStatusMsg(
        draft.type === 'Cartesian'
          ? 'Cleared kinematics config (Cartesian default; restart kmxWeb if previously non-Cartesian).'
          : 'Saved kinematics config (restart kmxWeb to activate in C++).',
      );
      setTimeout(() => setStatusMsg(null), 5000);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleReload = async () => {
    setReloading(true);
    setErrorMsg(null);
    try {
      await onReloadKinematics();
      setDirty(false);
      setStatusMsg('Reloaded data/Kinematics.txt');
      setTimeout(() => setStatusMsg(null), 2500);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setReloading(false);
    }
  };

  return (
    <div className="flex h-full flex-col gap-4 overflow-y-auto p-4">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-3">
        <div>
          <h2 className="flex items-center gap-1.5 text-sm font-bold text-[var(--text-primary)]">
            <Compass className="h-4 w-4 text-[var(--accent-primary)]" />
            Machine Kinematics (<code>data/Kinematics.txt</code>)
            {dirty && (
              <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-bold text-amber-300">
                UNSAVED
              </span>
            )}
          </h2>
          <p className="text-xs text-[var(--text-muted)]">
            Configures physical KMotionX kinematics. The live display model is selected separately.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {statusMsg && (
            <span className="flex items-center gap-1 text-xs font-semibold text-emerald-400">
              <CheckCircle2 className="h-3.5 w-3.5" />
              {statusMsg}
            </span>
          )}
          {errorMsg && <span className="text-xs font-semibold text-red-400">{errorMsg}</span>}
          <button
            type="button"
            disabled={reloading}
            onClick={() => void handleReload()}
            className="btn-workshop !min-h-8 !px-2.5 !text-xs"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${reloading ? 'animate-spin' : ''}`} />
            Reload
          </button>
          <button
            type="button"
            disabled={!canSave || saving}
            onClick={() => void handleSave()}
            className="btn-workshop !min-h-8 !px-3 !text-xs !bg-[var(--accent-primary)] !text-slate-950 !border-transparent"
          >
            <Save className="h-3.5 w-3.5" />
            Save Kinematics.txt
          </button>
        </div>
      </div>

      {/* Restart notice */}
      <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
        <div>
          <strong>KMotionX backend note:</strong> <code>CCoordMotion</code> reads{' '}
          <code>data/Kinematics.txt</code> once at startup. Restart <code>kmxWeb</code> after saving to switch the active C++ kinematics
          class. To return to default linear Cartesian kinematics in KMotionX, remove{' '}
          <code>data/Kinematics.txt</code> from your machine&apos;s <code>data/</code> directory.
        </div>
      </div>

      <section className="space-y-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-3 text-xs">
        <label className="flex flex-wrap items-center gap-3 font-semibold">
          Live 3D model for {kinematics.type}
          <select
            className="rounded border border-[var(--border-default)] bg-[var(--bg-panel)] p-2"
            disabled={!live.available}
            value={live.selected ? live.models.indexOf(live.selected) : live.ref ? 'missing' : ''}
            onChange={e => live.select(e.target.value === '' ? undefined : live.models[Number(e.target.value)])}
          >
            <option value="">Unassigned</option>
            {live.ref && !live.selected && <option value="missing" disabled>Model unavailable</option>}
            {live.models.map((m, i) => (
              <option key={JSON.stringify([m.pluginId, m.id])} value={i}>
                {m.label} · {m.capabilities.axes.length} axes · {m.pluginId}
              </option>
            ))}
          </select>
        </label>
        {live.selected && <p>
          {live.selected.capabilities.axes.map(a => `${a.name.toUpperCase()} (${a.target})`).join(' · ')}
          {' · '}Up to {live.selected.capabilities.simultaneousAxes} simultaneous axes.
          {' '}{live.selected.description}
        </p>}
        <p className="text-[var(--text-muted)]">
          Saved locally on selection for this connection, machine name and saved class. Check the match yourself.
          Only affects live tool orientation and links, not XYZ, Cut Sim or machine motion. No machine save needed.
        </p>
      </section>

      {/* Main content */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
        {/* Left: Class selector + Parameters */}
        <div className="space-y-4 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-4 xl:col-span-7">
          <label className="flex flex-col gap-1.5 text-xs">
            <span className="font-bold uppercase tracking-wider text-[var(--text-secondary)]">
              Kinematics Class
            </span>
            <select
              value={draft.type}
              onChange={(e) => handleSelectType(e.target.value as KinematicsType)}
              className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-3 py-2 text-xs font-semibold text-[var(--text-primary)]"
            >
              {groupedModels.map(([cat, models]) => (
                <optgroup key={cat} label={CATEGORY_LABELS[cat] ?? cat}>
                  {models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label} ({m.id})
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
            <span className="text-[11px] text-[var(--text-muted)]">{model.description}</span>
          </label>

          {/* Class parameters */}
          {model.parameterDefs.length > 0 && (
            <div className="space-y-2.5">
              <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--text-secondary)]">
                Kinematics Parameters (KMotionX <code>GetParameter</code>)
              </h3>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                {model.parameterDefs.map((def) => (
                  <label
                    key={def.key}
                    className="flex flex-col gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-[var(--text-primary)]">{def.label}</span>
                      {def.unit && (
                        <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono-tabular text-[10px] text-[var(--text-muted)]">
                          {def.unit}
                        </span>
                      )}
                    </div>
                    <NumberInput
                      step="any"
                      value={draft.params[def.key] ?? def.defaultValue}
                      onChange={(v) => setParam(def.key, v)}
                      className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
                    />
                    <span className="text-[10px] text-[var(--text-muted)]">
                      <code>{def.key}</code> — {def.description}
                    </span>
                  </label>
                ))}
              </div>
            </div>
          )}

          {/* Custom / extra parameters */}
          {draft.type !== 'Cartesian' && (
            <div className="space-y-2">
              <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--text-secondary)]">
                Additional Custom Parameters
              </h3>
              {customEntries.map(([key, val]) => (
                <div key={key} className="flex items-center gap-2 text-xs">
                  <code className="min-w-36 rounded bg-[var(--bg-surface)] px-2 py-1 text-[11px]">
                    {key}
                  </code>
                  <NumberInput
                    step="any"
                    value={val}
                    onChange={(v) => setParam(key, v)}
                    className="w-28 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
                  />
                  <button
                    type="button"
                    onClick={() => removeParam(key)}
                    className="rounded p-1 text-[var(--text-muted)] hover:bg-red-500/20 hover:text-red-400"
                    title="Remove parameter"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <input
                  type="text"
                  placeholder="ParamName"
                  value={newParamKey}
                  onChange={(e) => setNewParamKey(e.target.value)}
                  className="w-40 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
                />
                <NumberInput
                  step="any"
                  value={newParamVal}
                  onChange={setNewParamVal}
                  className="w-24 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
                />
                <button
                  type="button"
                  onClick={handleAddCustomParam}
                  className="btn-workshop !min-h-7 !px-2.5 !text-xs"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Add Param
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Right: Generated Kinematics.txt Preview */}
        <div className="flex flex-col gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-4 xl:col-span-5">
          <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--text-secondary)]">
            <code>data/Kinematics.txt</code> Preview
          </h3>
          {draft.type === 'Cartesian' ? (
            <div className="rounded border border-dashed border-[var(--border-default)] bg-[var(--bg-surface)] p-4 text-xs text-[var(--text-muted)]">
              No <code>data/Kinematics.txt</code> file is needed for default Cartesian kinematics.
            </div>
          ) : (
            <pre className="flex-1 overflow-auto rounded border border-[var(--border-default)] bg-[var(--bg-app)] p-3 font-mono-tabular text-xs text-emerald-300">
              {previewTxt}
            </pre>
          )}
        </div>
      </div>
    </div>
  );
};

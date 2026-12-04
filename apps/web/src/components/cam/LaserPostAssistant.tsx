import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Copy,
  Flame,
  Plus,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import {
  calculateLaserPpi,
  DEFAULT_LASER_MATERIALS,
  DEFAULT_LASER_PPI_INPUT,
  formatM100PpiCommand,
  parseM100PpiCommand,
  type LaserMaterialPreset,
} from '@kmxcnc/plugin-laser';

const STORAGE_KEY = 'kmxcnc:laser-materials:v1';

export function loadLaserMaterials(): LaserMaterialPreset[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as LaserMaterialPreset[];
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    }
  } catch {
    // Ignore storage errors
  }
  return [...DEFAULT_LASER_MATERIALS];
}

export function saveLaserMaterials(materials: LaserMaterialPreset[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(materials));
  } catch {
    // Ignore storage errors
  }
}

export interface LaserPostAssistantProps {
  ppiMcode: string;
  feedRate: number;
  passes: number;
  zStepPerPassMm?: number;
  laserOnCode?: string;
  laserOffCode?: string;
  materials: LaserMaterialPreset[];
  onMaterialsChange: (next: LaserMaterialPreset[]) => void;
  onChange: (patch: {
    ppiMcode?: string;
    feedRate?: number;
    passes?: number;
    zStepPerPassMm?: number;
    laserOnCode?: string;
    laserOffCode?: string;
  }) => void;
  canSendMdi?: boolean;
  onSendMdi?: (command: string) => void;
}

export const LaserPostAssistant: React.FC<LaserPostAssistantProps> = ({
  ppiMcode,
  feedRate,
  passes,
  zStepPerPassMm = 0,
  laserOnCode = 'M3',
  laserOffCode = 'M5',
  materials,
  onMaterialsChange,
  onChange,
  canSendMdi = false,
  onSendMdi,
}) => {
  const [calcExpanded, setCalcExpanded] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [pulseWidthMs, setPulseWidthMs] = useState(DEFAULT_LASER_PPI_INPUT.pulseWidthMs);
  const [laserWattage, setLaserWattage] = useState(DEFAULT_LASER_PPI_INPUT.laserWattage);
  const [beamDiameterMm, setBeamDiameterMm] = useState(
    DEFAULT_LASER_PPI_INPUT.beamDiameterMm ?? 0.2,
  );
  const [copied, setCopied] = useState(false);

  // Modal state for creating a preset from current settings
  const [newName, setNewName] = useState('');
  const [newThickness, setNewThickness] = useState(3);

  const parsed = useMemo(() => parseM100PpiCommand(ppiMcode), [ppiMcode]);
  const ppi = parsed.ppi ?? 1000;
  const powerPercent = parsed.powerPercent ?? 100;

  const ppiResult = useMemo(
    () =>
      calculateLaserPpi({
        ppi,
        powerPercent,
        feedRateMmPerMin: feedRate,
        pulseWidthMs,
        laserWattage,
        beamDiameterMm,
      }),
    [ppi, powerPercent, feedRate, pulseWidthMs, laserWattage, beamDiameterMm],
  );

  // Detect if current values match a saved preset
  const matchingPresetId = useMemo(() => {
    const normMcode = ppiMcode.trim().toUpperCase();
    const found = materials.find(
      (m) =>
        m.ppiMcode.trim().toUpperCase() === normMcode &&
        Math.abs(m.feedRate - feedRate) < 1e-3 &&
        m.passes === passes,
    );
    return found?.id ?? '';
  }, [materials, ppiMcode, feedRate, passes]);

  const handleSelectPreset = (presetId: string) => {
    const preset = materials.find((m) => m.id === presetId);
    if (!preset) return;
    onChange({
      ppiMcode: preset.ppiMcode,
      feedRate: preset.feedRate,
      passes: preset.passes,
    });
  };

  const updatePpiOrPower = (nextPpi: number, nextPower: number) => {
    onChange({ ppiMcode: formatM100PpiCommand(nextPpi, nextPower) });
  };

  const handleCopyCmd = () => {
    navigator.clipboard?.writeText(ppiMcode).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  };

  const handleAddPreset = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    const preset: LaserMaterialPreset = {
      id: `custom-${Date.now()}`,
      name: newName.trim(),
      ppiMcode: ppiMcode.trim() || formatM100PpiCommand(ppi, powerPercent),
      feedRate: Math.max(1, feedRate),
      passes: Math.max(1, Math.round(passes)),
      thicknessMm: Math.max(0, newThickness),
    };
    const next = [preset, ...materials];
    saveLaserMaterials(next);
    onMaterialsChange(next);
    setNewName('');
  };

  const handleDeletePreset = (id: string) => {
    const next = materials.filter((m) => m.id !== id);
    saveLaserMaterials(next);
    onMaterialsChange(next);
  };

  const handleResetDefaults = () => {
    const next = [...DEFAULT_LASER_MATERIALS];
    saveLaserMaterials(next);
    onMaterialsChange(next);
  };

  return (
    <div className="col-span-2 space-y-2.5">
      {/* Global Material Preset Picker */}
      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between">
          <span className="flex items-center gap-1 text-[11px] font-semibold text-[var(--text-secondary)]">
            <Flame className="h-3 w-3 text-[var(--accent-primary)]" />
            Default Material Preset
          </span>
          <button
            type="button"
            onClick={() => setModalOpen(true)}
            className="flex items-center gap-1 text-[10px] font-semibold text-[var(--accent-cyan)] hover:underline"
          >
            <SlidersHorizontal className="h-2.5 w-2.5" />
            Manage ({materials.length})
          </button>
        </div>
        <select
          value={matchingPresetId}
          onChange={(e) => handleSelectPreset(e.target.value)}
          className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
        >
          <option value="">Custom ({ppiMcode})</option>
          {materials.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name} ({m.feedRate} mm/m, {m.passes}×)
            </option>
          ))}
        </select>
      </div>

      {/* Primary Laser Controls: PPI, Power %, Feed, Passes */}
      <div className="grid grid-cols-2 gap-2">
        <label className="flex flex-col gap-1">
          <span className="text-[11px] text-[var(--text-secondary)]">PPI (pulses/in)</span>
          <input
            type="number"
            step={50}
            min={10}
            max={5000}
            value={ppi}
            onChange={(e) => updatePpiOrPower(Math.max(1, Number(e.target.value)), powerPercent)}
            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
          />
        </label>

        <label className="flex flex-col gap-1">
          <span className="text-[11px] text-[var(--text-secondary)]">Power (%)</span>
          <input
            type="number"
            step={5}
            min={1}
            max={100}
            value={powerPercent}
            onChange={(e) =>
              updatePpiOrPower(ppi, Math.max(1, Math.min(100, Number(e.target.value))))
            }
            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
          />
        </label>

        <label className="flex flex-col gap-1">
          <span className="text-[11px] text-[var(--text-secondary)]">Feed (mm/min)</span>
          <input
            type="number"
            step={10}
            min={1}
            value={feedRate}
            onChange={(e) => onChange({ feedRate: Math.max(1, Number(e.target.value)) })}
            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
          />
        </label>

        <label className="flex flex-col gap-1">
          <span className="text-[11px] text-[var(--text-secondary)]">Passes</span>
          <input
            type="number"
            min={1}
            max={50}
            step={1}
            value={passes}
            onChange={(e) => onChange({ passes: Math.max(1, Math.round(Number(e.target.value))) })}
            className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1 font-mono-tabular"
          />
        </label>
      </div>

      {/* Always-visible 1-line Live PPI Readout (click to expand calculator) */}
      <div className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        <button
          type="button"
          onClick={() => setCalcExpanded((v) => !v)}
          className="flex w-full items-center justify-between gap-1.5 px-2.5 py-1.5 text-left transition hover:bg-[var(--bg-hover)]"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 font-mono-tabular text-[11px]">
            <span className="font-bold text-[var(--accent-cyan)]">
              {ppiResult.pulsesPerMm.toFixed(1)} p/mm
            </span>
            <span className="text-[var(--text-muted)]">·</span>
            <span className="text-[var(--text-primary)]">
              {ppiResult.pulsesPerSec.toFixed(0)} Hz
            </span>
            <span className="text-[var(--text-muted)]">·</span>
            <span
              className={
                ppiResult.overDutyCycle ? 'font-bold text-amber-400' : 'text-emerald-400'
              }
            >
              {ppiResult.dutyCyclePercent.toFixed(0)}% duty
            </span>
            <span className="text-[var(--text-muted)]">·</span>
            <span className="text-[var(--accent-amber)]">
              {ppiResult.energyDensityJPerCm2.toFixed(0)} J/cm²
            </span>
          </div>
          <span className="flex shrink-0 items-center gap-1 text-[10px] text-[var(--text-muted)]">
            {ppiResult.overDutyCycle && <AlertTriangle className="h-3.5 w-3.5 text-amber-400" />}
            {calcExpanded ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" />
            )}
          </span>
        </button>

        {ppiResult.overDutyCycle && (
          <div className="flex items-center gap-1.5 border-t border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-[10px] text-amber-300">
            <AlertTriangle className="h-3 w-3 shrink-0" />
            <span>
              Duty cycle {ppiResult.dutyCyclePercent.toFixed(1)}% &gt; 100% — pulses overlap into
              continuous wave!
            </span>
          </div>
        )}

        {/* Expandable Advanced PPI Calculator & M-codes */}
        {calcExpanded && (
          <div className="space-y-2.5 border-t border-[var(--border-subtle)] p-2.5">
            <div className="grid grid-cols-3 gap-2">
              <label className="flex flex-col gap-0.5">
                <span className="text-[10px] text-[var(--text-muted)]">Pulse (ms)</span>
                <input
                  type="number"
                  step={0.1}
                  min={0.1}
                  max={20}
                  value={pulseWidthMs}
                  onChange={(e) => setPulseWidthMs(Math.max(0.1, Number(e.target.value)))}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
                />
              </label>
              <label className="flex flex-col gap-0.5">
                <span className="text-[10px] text-[var(--text-muted)]">Tube (W)</span>
                <input
                  type="number"
                  step={5}
                  min={1}
                  max={500}
                  value={laserWattage}
                  onChange={(e) => setLaserWattage(Math.max(1, Number(e.target.value)))}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
                />
              </label>
              <label className="flex flex-col gap-0.5">
                <span className="text-[10px] text-[var(--text-muted)]">Spot (mm)</span>
                <input
                  type="number"
                  step={0.05}
                  min={0.05}
                  max={2}
                  value={beamDiameterMm}
                  onChange={(e) => setBeamDiameterMm(Math.max(0.05, Number(e.target.value)))}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
                />
              </label>
            </div>

            <div className="grid grid-cols-3 gap-1.5 rounded bg-[var(--bg-panel)] px-2 py-1.5 font-mono-tabular text-[10px]">
              <div>
                <div className="text-[var(--text-muted)]">Period</div>
                <div className="font-bold text-[var(--text-primary)]">
                  {Number.isFinite(ppiResult.pulsePeriodMs)
                    ? `${ppiResult.pulsePeriodMs.toFixed(2)} ms`
                    : '∞'}
                </div>
              </div>
              <div>
                <div className="text-[var(--text-muted)]">Pulse E</div>
                <div className="font-bold text-[var(--text-primary)]">
                  {ppiResult.energyPerPulseMj.toFixed(1)} mJ
                </div>
              </div>
              <div>
                <div className="text-[var(--text-muted)]">Avg Power</div>
                <div className="font-bold text-emerald-400">
                  {ppiResult.deliveredPowerW.toFixed(1)} W
                </div>
              </div>
            </div>

            {/* Z Step + Laser On/Off + Raw M100 */}
            <div className="grid grid-cols-3 gap-2">
              <label className="flex flex-col gap-0.5">
                <span className="text-[10px] text-[var(--text-muted)]">Z Step/Pass</span>
                <input
                  type="number"
                  step={0.5}
                  value={zStepPerPassMm}
                  onChange={(e) => onChange({ zStepPerPassMm: Number(e.target.value) })}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
                />
              </label>
              <label className="flex flex-col gap-0.5">
                <span className="text-[10px] text-[var(--text-muted)]">Laser On</span>
                <input
                  type="text"
                  value={laserOnCode}
                  onChange={(e) => onChange({ laserOnCode: e.target.value })}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
                />
              </label>
              <label className="flex flex-col gap-0.5">
                <span className="text-[10px] text-[var(--text-muted)]">Laser Off</span>
                <input
                  type="text"
                  value={laserOffCode}
                  onChange={(e) => onChange({ laserOffCode: e.target.value })}
                  className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-1.5 py-1 font-mono-tabular text-[11px]"
                />
              </label>
            </div>

            {/* M100 Command Preview + Copy / Send MDI */}
            <div className="flex items-center justify-between gap-2 rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1.5">
              <input
                type="text"
                value={ppiMcode}
                onChange={(e) => onChange({ ppiMcode: e.target.value })}
                aria-label="Laser PPI M-Code"
                className="min-w-0 flex-1 bg-transparent font-mono-tabular text-xs font-bold text-[var(--accent-primary)] focus:outline-none"
              />
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  onClick={handleCopyCmd}
                  className="btn-workshop !min-h-6 !px-1.5 !text-[10px]"
                  title="Copy M100 command"
                >
                  <Copy className="h-3 w-3" />
                  {copied ? 'Copied' : 'Copy'}
                </button>
                {onSendMdi && (
                  <button
                    type="button"
                    disabled={!canSendMdi}
                    onClick={() => onSendMdi(ppiMcode)}
                    className="btn-workshop !min-h-6 !px-2 !text-[10px] !bg-[var(--accent-primary)] !text-slate-950 !border-transparent"
                  >
                    Send MDI
                  </button>
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Material Presets Manager Modal */}
      {modalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
          onClick={() => setModalOpen(false)}
        >
          <div
            className="flex max-h-[85vh] w-full max-w-2xl flex-col gap-3 overflow-hidden rounded-lg border border-[var(--border-default)] bg-[var(--bg-panel)] p-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-2.5">
              <div className="flex items-center gap-2">
                <Sparkles className="h-4 w-4 text-[var(--accent-cyan)]" />
                <div>
                  <h3 className="text-sm font-bold text-[var(--text-primary)]">
                    Laser Material Presets
                  </h3>
                  <p className="text-[11px] text-[var(--text-muted)]">
                    Shared across default postprocessor settings and per-layer overrides
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={handleResetDefaults}
                  title="Restore default presets"
                  className="btn-workshop !min-h-7 !px-2 !text-[11px]"
                >
                  <RotateCcw className="h-3 w-3" />
                  Defaults
                </button>
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            {/* Save Current Settings as Preset */}
            <form onSubmit={handleAddPreset} className="grid grid-cols-1 gap-2 sm:grid-cols-12">
              <input
                type="text"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder={`Save current (${ppiMcode}, ${feedRate} mm/m, ${passes}×) as…`}
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] sm:col-span-7 focus:border-[var(--accent-primary)] focus:outline-none"
              />
              <input
                type="number"
                step={0.5}
                min={0}
                value={newThickness}
                onChange={(e) => setNewThickness(Number(e.target.value))}
                title="Thickness (mm)"
                placeholder="mm"
                className="rounded border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1.5 font-mono-tabular text-xs text-[var(--text-primary)] sm:col-span-2"
              />
              <button
                type="submit"
                disabled={!newName.trim()}
                className="btn-workshop sm:col-span-3 !bg-emerald-600 !text-white !border-transparent"
              >
                <Plus className="h-3.5 w-3.5" />
                Save Preset
              </button>
            </form>

            {/* Presets Table */}
            <div className="flex-1 overflow-y-auto rounded border border-[var(--border-subtle)]">
              <table className="w-full text-left text-xs">
                <thead className="sticky top-0 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[10px] uppercase text-[var(--text-muted)]">
                  <tr>
                    <th className="px-3 py-2">Material</th>
                    <th className="px-3 py-2">M-Code</th>
                    <th className="px-3 py-2">Feed</th>
                    <th className="px-3 py-2">Passes</th>
                    <th className="px-3 py-2">Thick</th>
                    <th className="px-2 py-2 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {materials.map((m) => (
                    <tr
                      key={m.id}
                      onClick={() => {
                        handleSelectPreset(m.id);
                        setModalOpen(false);
                      }}
                      className="cursor-pointer transition hover:bg-[var(--bg-hover)]"
                    >
                      <td className="px-3 py-2 font-semibold text-[var(--text-primary)]">
                        {m.name}
                        {m.notes && (
                          <div className="text-[10px] font-normal text-[var(--text-muted)]">
                            {m.notes}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2 font-mono-tabular text-[var(--accent-primary)]">
                        {m.ppiMcode}
                      </td>
                      <td className="px-3 py-2 font-mono-tabular">{m.feedRate} mm/m</td>
                      <td className="px-3 py-2 font-mono-tabular">{m.passes}</td>
                      <td className="px-3 py-2 font-mono-tabular">{m.thicknessMm} mm</td>
                      <td className="px-2 py-2 text-right">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleDeletePreset(m.id);
                          }}
                          title="Delete preset"
                          className="rounded p-1 text-[var(--text-muted)] hover:bg-red-500/20 hover:text-red-400"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

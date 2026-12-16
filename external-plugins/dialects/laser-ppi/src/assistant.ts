import type { PluginMountCleanup, PostProcessorAssistantContext } from '@kmxcnc/plugin-sdk';

export interface LaserPpiInput {
  /** Pulse duration in milliseconds (ms). */
  pulseWidthMs: number;
  /** Pulses per inch (PPI). */
  ppi: number;
  /** Feed rate in mm/min. */
  feedRateMmPerMin: number;
  /** Power setting percentage (0-100, M100 Q<power%>). */
  powerPercent: number;
  /** Rated laser optical power in Watts (W). */
  laserWattage: number;
  /** Optional focused spot / kerf diameter in mm (default 0.2 mm) for J/cm² calculation. */
  beamDiameterMm?: number;
}

export interface LaserPpiResult {
  pulsesPerMm: number;
  pulsesPerSec: number;
  pulsePeriodMs: number;
  dutyCyclePercent: number;
  energyPerPulseMj: number;
  energyPerPulseJ: number;
  energyDensityJPerMm: number;
  energyDensityJPerCm2: number;
  /** Average optical power delivered to the material in Watts (W). */
  deliveredPowerW: number;
  overDutyCycle: boolean;
}

export const DEFAULT_LASER_PPI_INPUT: LaserPpiInput = {
  pulseWidthMs: 2,
  ppi: 1200,
  feedRateMmPerMin: 250,
  powerPercent: 100,
  laserWattage: 40,
  beamDiameterMm: 0.2,
};

export function calculateLaserPpi(input: LaserPpiInput): LaserPpiResult {
  const pulseWidthMs = Math.max(0, input.pulseWidthMs);
  const ppi = Math.max(0, input.ppi);
  const feedRateMmPerMin = Math.max(0, input.feedRateMmPerMin);
  const powerPercent = Math.max(0, Math.min(100, input.powerPercent));
  const laserWattage = Math.max(0, input.laserWattage);
  const beamDiameterMm =
    input.beamDiameterMm !== undefined && input.beamDiameterMm > 0
      ? input.beamDiameterMm
      : 0.2;

  const pulsesPerMm = ppi / 25.4;
  const pulsesPerSec = (pulsesPerMm * feedRateMmPerMin) / 60;
  const pulsePeriodMs = pulsesPerSec > 0 ? 1000 / pulsesPerSec : Number.POSITIVE_INFINITY;
  const dutyCyclePercent =
    Number.isFinite(pulsePeriodMs) && pulsePeriodMs > 0
      ? (pulseWidthMs / pulsePeriodMs) * 100
      : 0;

  const energyPerPulseMj = laserWattage * pulseWidthMs * (powerPercent / 100);
  const energyPerPulseJ = energyPerPulseMj / 1000;
  const energyDensityJPerMm = pulsesPerMm * energyPerPulseJ;
  const energyDensityJPerCm2 = (energyDensityJPerMm / beamDiameterMm) * 100;
  const deliveredPowerW = pulsesPerSec * energyPerPulseJ;
  const overDutyCycle =
    Number.isFinite(pulsePeriodMs) && pulseWidthMs > 0 && pulsePeriodMs <= pulseWidthMs;

  return {
    pulsesPerMm,
    pulsesPerSec,
    pulsePeriodMs,
    dutyCyclePercent,
    energyPerPulseMj,
    energyPerPulseJ,
    energyDensityJPerMm,
    energyDensityJPerCm2,
    deliveredPowerW,
    overDutyCycle,
  };
}

/**
 * Framework-agnostic DOM assistant mounted inside the CAM Postprocessor panel.
 * Uses only host CSS variables (`--bg-surface`, `--bg-input`, `--border-default`,
 * `--accent-primary`, `--text-primary`, `--text-secondary`, `--text-muted`) so it
 * adapts to dark/light themes automatically with zero React or Tailwind dependency.
 */
export function mountLaserPpiAssistant(
  el: HTMLElement,
  ctx: PostProcessorAssistantContext,
): PluginMountCleanup {
  const initialParams = ctx.getParams();
  let ppi = Number(initialParams.defaultPpi ?? 1000) || 1000;
  let powerPercent = Number(initialParams.defaultPowerPercent ?? 100);
  if (!Number.isFinite(powerPercent)) powerPercent = 100;
  let laserWattage = DEFAULT_LASER_PPI_INPUT.laserWattage;
  let pulseWidthMs = DEFAULT_LASER_PPI_INPUT.pulseWidthMs;
  let feedRateMmPerMin = DEFAULT_LASER_PPI_INPUT.feedRateMmPerMin;
  let beamDiameterMm = DEFAULT_LASER_PPI_INPUT.beamDiameterMm ?? 0.2;
  let selectedToolNum = '';

  const root = document.createElement('div');
  root.style.cssText = [
    'margin-top: 8px',
    'padding: 10px',
    'border-radius: 6px',
    'border: 1px solid var(--border-subtle, #334155)',
    'background: var(--bg-surface, #0f172a)',
    'font-size: 11px',
    'display: flex',
    'flex-direction: column',
    'gap: 8px',
  ].join(';');

  const header = document.createElement('div');
  header.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:6px;';
  const title = document.createElement('span');
  title.textContent = 'Laser PPI Calculator';
  title.style.cssText =
    'font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:var(--text-secondary,#cbd5e1);font-size:10px;';
  const mcodeBadge = document.createElement('code');
  mcodeBadge.style.cssText =
    'font-family:monospace;font-size:10px;padding:2px 6px;border-radius:4px;background:var(--bg-input,#1e293b);color:var(--accent-cyan,#38bdf8);border:1px solid var(--border-default,#334155);';
  header.append(title, mcodeBadge);

  const toolRow = document.createElement('div');
  toolRow.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:6px;';
  const toolLabel = document.createElement('span');
  toolLabel.textContent = 'Inspect Laser Tool';
  toolLabel.style.cssText = 'color:var(--text-muted,#94a3b8);font-size:10px;';
  const toolSelect = document.createElement('select');
  toolSelect.style.cssText =
    'flex:1;max-width:175px;border-radius:4px;border:1px solid var(--border-default,#334155);background:var(--bg-input,#1e293b);color:var(--text-primary,#f8fafc);padding:3px 6px;font-size:11px;';
  toolRow.append(toolLabel, toolSelect);

  const grid = document.createElement('div');
  grid.style.cssText = 'display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px;';

  const makeNumberField = (
    labelText: string,
    initial: number,
    opts: { min?: number; max?: number; step?: number },
    onInput: (v: number) => void,
  ) => {
    const wrap = document.createElement('label');
    wrap.style.cssText = 'display:flex;flex-direction:column;gap:3px;';
    const span = document.createElement('span');
    span.textContent = labelText;
    span.style.cssText = 'color:var(--text-muted,#94a3b8);font-size:10px;';
    const input = document.createElement('input');
    input.type = 'number';
    if (opts.min !== undefined) input.min = String(opts.min);
    if (opts.max !== undefined) input.max = String(opts.max);
    input.step = String(opts.step ?? 'any');
    input.value = String(initial);
    input.style.cssText =
      'width:100%;box-sizing:border-box;border-radius:4px;border:1px solid var(--border-default,#334155);background:var(--bg-input,#1e293b);color:var(--text-primary,#f8fafc);padding:4px 6px;font-family:monospace;font-size:11px;';
    input.addEventListener('input', () => {
      const n = Number(input.value);
      if (Number.isFinite(n) && n >= (opts.min ?? 0)) {
        onInput(n);
        render();
      }
    });
    wrap.append(span, input);
    return { wrap, input };
  };

  const ppiField = makeNumberField('PPI (P)', ppi, { min: 1, step: 10 }, (v) => {
    ppi = v;
  });
  const powerField = makeNumberField('Power % (Q)', powerPercent, { min: 0, max: 100, step: 5 }, (v) => {
    powerPercent = Math.min(100, Math.max(0, v));
  });
  const wattField = makeNumberField('Laser (W)', laserWattage, { min: 1, step: 5 }, (v) => {
    laserWattage = v;
  });
  const pulseField = makeNumberField('Pulse (ms)', pulseWidthMs, { min: 0.05, step: 0.1 }, (v) => {
    pulseWidthMs = v;
  });
  const feedField = makeNumberField('Feed mm/m', feedRateMmPerMin, { min: 1, step: 25 }, (v) => {
    feedRateMmPerMin = v;
  });
  const spotField = makeNumberField('Spot (mm)', beamDiameterMm, { min: 0.01, step: 0.05 }, (v) => {
    beamDiameterMm = v;
  });
  grid.append(
    ppiField.wrap,
    powerField.wrap,
    wattField.wrap,
    pulseField.wrap,
    feedField.wrap,
    spotField.wrap,
  );

  const metrics = document.createElement('div');
  metrics.style.cssText =
    'display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px;padding:6px;border-radius:4px;background:var(--bg-panel,#1e293b);font-family:monospace;font-size:10px;';

  const warningsBox = document.createElement('div');
  warningsBox.style.cssText =
    'display:none;padding:6px 8px;border-radius:4px;border:1px solid rgba(245,158,11,0.45);background:rgba(245,158,11,0.12);color:#fbbf24;font-size:10px;line-height:1.35;';

  const applyBtn = document.createElement('button');
  applyBtn.type = 'button';
  applyBtn.textContent = 'Apply P / Q to Fallback Defaults';
  applyBtn.style.cssText =
    'cursor:pointer;border-radius:4px;border:1px solid var(--border-default,#334155);background:var(--bg-elevated,#334155);color:var(--text-primary,#f8fafc);padding:5px 8px;font-size:11px;font-weight:600;';
  applyBtn.addEventListener('click', () => {
    ctx.patchParams({
      defaultPpi: Math.round(ppi),
      defaultPowerPercent: Math.round(Math.min(100, Math.max(0, powerPercent))),
    });
  });

  const populateTools = () => {
    const laserTools = ctx.getTools().filter((t) => t.type === 'laser');
    toolSelect.innerHTML = '';
    const defaultOpt = document.createElement('option');
    defaultOpt.value = '';
    defaultOpt.textContent =
      laserTools.length > 0 ? 'Custom / Fallback' : 'No laser tools in Default.tbl';
    toolSelect.append(defaultOpt);
    for (const t of laserTools) {
      const opt = document.createElement('option');
      opt.value = String(t.number);
      opt.textContent = `T${t.number} ${t.name ?? 'Laser'} (P${t.laserPpi ?? '?'} Q${t.laserPowerPct ?? '?'})`;
      toolSelect.append(opt);
    }
    toolSelect.value = selectedToolNum;
  };

  toolSelect.addEventListener('change', () => {
    selectedToolNum = toolSelect.value;
    if (!selectedToolNum) return;
    const t = ctx.getTools().find((item) => String(item.number) === selectedToolNum);
    if (!t) return;
    if (t.laserPpi && t.laserPpi > 0) {
      ppi = t.laserPpi;
      ppiField.input.value = String(ppi);
    }
    if (t.laserPowerPct !== undefined && t.laserPowerPct >= 0) {
      powerPercent = t.laserPowerPct;
      powerField.input.value = String(powerPercent);
    }
    if (t.diameter > 0) {
      beamDiameterMm = Math.round(t.diameter * 1000) / 1000;
      spotField.input.value = String(beamDiameterMm);
    }
    render();
  });

  const render = () => {
    const params = ctx.getParams();
    const ppiMcode = String(params.ppiMcode ?? 'M100').trim() || 'M100';
    const calc = calculateLaserPpi({
      ppi,
      pulseWidthMs,
      feedRateMmPerMin,
      powerPercent,
      laserWattage,
      beamDiameterMm,
    });

    mcodeBadge.textContent = `${ppiMcode} P${Math.round(ppi)} Q${Math.round(powerPercent)}`;

    const freqStr =
      calc.pulsesPerSec >= 1000
        ? `${(calc.pulsesPerSec / 1000).toFixed(2)} kHz`
        : `${calc.pulsesPerSec.toFixed(0)} Hz`;
    metrics.innerHTML = '';
    const entries: [string, string, boolean?][] = [
      ['W to Material', `${calc.deliveredPowerW.toFixed(1)} W`, true],
      ['Duty Cycle', `${calc.dutyCyclePercent.toFixed(1)}%`, calc.overDutyCycle],
      ['Freq', freqStr],
      ['Pulse Energy', `${calc.energyPerPulseMj.toFixed(1)} mJ`],
      ['Energy / mm', `${calc.energyDensityJPerMm.toFixed(2)} J/mm`],
      ['Fluence', `${calc.energyDensityJPerCm2.toFixed(1)} J/cm²`],
    ];
    for (const [k, v, accent] of entries) {
      const cell = document.createElement('div');
      const kEl = document.createElement('div');
      kEl.textContent = k;
      kEl.style.cssText = 'color:var(--text-muted,#94a3b8);font-size:9px;text-transform:uppercase;';
      const vEl = document.createElement('div');
      vEl.textContent = v;
      vEl.style.cssText = `font-weight:700;color:${
        accent && calc.overDutyCycle
          ? '#f87171'
          : accent
            ? 'var(--accent-primary,#f59e0b)'
            : 'var(--text-primary,#f8fafc)'
      };`;
      cell.append(kEl, vEl);
      metrics.append(cell);
    }

    if (calc.overDutyCycle) {
      warningsBox.style.display = 'block';
      warningsBox.textContent = `Over 100% duty cycle (${calc.dutyCyclePercent.toFixed(1)}%): pulses overlap into continuous wave — reduce PPI, pulse width (ms), or feed rate.`;
    } else {
      warningsBox.style.display = 'none';
    }
  };

  populateTools();
  render();
  root.append(header, toolRow, grid, metrics, warningsBox, applyBtn);
  el.replaceChildren(root);

  return () => {
    el.replaceChildren();
  };
}

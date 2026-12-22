import type {
  CamCoolantMode, CamCuttingConditions, CamFeedsAndSpeeds, CamOperation,
  CamOperationKind, CamHeights, IgmProjectJobDefaults,
} from '@kmxcnc/igm';
import type { CuttingPreset } from './mill-presets';
import { normalizeOperationCutting } from '@kmxcnc/igm';

export interface CamOperationCapabilities {
  tool: boolean;
  feed: boolean;
  plunge: boolean;
  spindle: boolean;
  coolant: boolean;
  preset: boolean;
  heights: readonly (keyof CamHeights)[];
}

const mill = {
  tool: true, feed: true, plunge: true, spindle: true, coolant: true, preset: true,
  heights: ['clearanceZ', 'retractZ', 'topZ', 'cutZ'],
} as const;

export const CAM_OPERATION_CAPABILITIES = {
  contour: mill,
  pocket: mill,
  drill: { ...mill, feed: false },
  helix: { ...mill, heights: ['clearanceZ'] },
  surface3d: { ...mill, heights: ['clearanceZ'] },
  move: { tool: false, feed: false, plunge: false, spindle: false, coolant: false, preset: false, heights: [] },
} as const satisfies Record<CamOperationKind, CamOperationCapabilities>;

type Key = keyof CamFeedsAndSpeeds;
type Source = 'override' | 'preset' | 'calculated' | 'job' | 'default';
const keys = ['feedRate', 'plungeFeedRate', 'spindleSpeed'] as const;
const defaults = { feedRate: 400, plungeFeedRate: 120, spindleSpeed: 0 };

/** Zero RPM means no requested spindle start. Never manufacture an RPM. */
export function resolveFeedsAndSpeeds(
  job: CamFeedsAndSpeeds = {},
  snapshot: CamFeedsAndSpeeds = {},
  overrides: CamFeedsAndSpeeds = {},
  fallback: Required<CamFeedsAndSpeeds> = defaults,
) {
  const values = { ...fallback };
  const sources: Record<Key, Source> = { feedRate: 'default', plungeFeedRate: 'default', spindleSpeed: 'default' };
  for (const key of keys) {
    for (const [source, fields] of [['override', overrides], ['preset', snapshot], ['job', job]] as const) {
      const value = fields[key];
      if (value === undefined || !Number.isFinite(value) || value < 0 ||
          (value === 0 && (key !== 'spindleSpeed' || source !== 'job'))) continue;
      values[key] = value;
      sources[key] = source;
      break;
    }
  }
  return { values, sources };
}

/** Lazy v1 migration. A saved preset ID alone never authorizes a library lookup. */
export function operationCutting(op: CamOperation): CamCuttingConditions {
  return op.cutting ?? normalizeOperationCutting(op).cutting ?? {};
}

/** With a recipe the job's numeric fields are sparse manual overrides. */
export function resolveJobDefaults<T extends IgmProjectJobDefaults>(job: T) {
  const recipe = job.setup?.recipe?.data;
  const calc = job.calculation;
  if (calc) return { ...job, feedRate: job.feedRate ?? calc.feedRate,
    spindleSpeed: job.spindleSpeed ?? calc.spindleSpeed,
    coolant: job.coolant ?? calc.recommendation.data.coolant };
  if (!recipe) return job;
  return { ...job, feedRate: job.feedRate ?? recipe.feedRate,
    plungeFeedRate: job.plungeFeedRate ?? recipe.plungeFeed,
    spindleSpeed: job.spindleSpeed ?? recipe.spindleSpeed, coolant: job.coolant ?? recipe.coolant };
}

export function jobCuttingFields(job: IgmProjectJobDefaults, fallback: Required<CamFeedsAndSpeeds>) {
  const recipe = job.setup?.recipe?.data;
  const resolved = resolveJobDefaults(job);
  const source = (key: Key) => job[key] !== undefined ? 'override' :
    job.calculation && key !== 'plungeFeedRate' ? 'calculated' : recipe ? 'preset' : 'default';
  return {
    values: { feedRate: resolved.feedRate ?? fallback.feedRate,
      plungeFeedRate: resolved.plungeFeedRate ?? fallback.plungeFeedRate,
      spindleSpeed: resolved.spindleSpeed ?? fallback.spindleSpeed },
    sources: { feedRate: source('feedRate'), plungeFeedRate: source('plungeFeedRate'),
      spindleSpeed: source('spindleSpeed') } as Record<Key, Source>,
    coolant: resolved.coolant,
    coolantSource: job.coolant !== undefined ? 'override' : job.calculation?.recommendation.data.coolant
      ? 'calculated' : recipe?.coolant ? 'preset' : 'default',
  };
}

export function resolveOperationCutting(op: CamOperation, job: IgmProjectJobDefaults = {}) {
  job = resolveJobDefaults(job);
  const cutting = operationCutting(op);
  const fallback = op.kind === 'surface3d' ? { ...defaults, feedRate: 800, plungeFeedRate: 200 } :
    op.kind === 'helix' ? { ...defaults, plungeFeedRate: 100 } : defaults;
  const calc = cutting.calculation;
  const result = resolveFeedsAndSpeeds(job, calc ?? cutting.snapshot, cutting.overrides, fallback);
  if (calc) for (const key of keys) {
    if (result.sources[key] === 'preset') result.sources[key] = 'calculated';
  }
  const calculatedCoolant = calc?.recommendation.data.coolant;
  return {
    ...result,
    coolant: cutting.coolant ?? calculatedCoolant ?? cutting.snapshotCoolant ?? job.coolant,
    coolantSource: cutting.coolant !== undefined ? 'override' :
      calculatedCoolant ? 'calculated' : cutting.snapshotCoolant !== undefined ? 'preset' : job.coolant !== undefined ? 'job' : 'default',
  };
}

/** Explicit undefined removes just that field, restoring the next source. */
export function updateOperationCutting(
  op: CamOperation, patch: CamFeedsAndSpeeds & { coolant?: CamCoolantMode },
): CamOperation {
  if (op.kind === 'move') return op;
  const cutting = operationCutting(op);
  const overrides = { ...cutting.overrides };
  for (const key of keys) {
    if (!(key in patch) || (key === 'feedRate' && !CAM_OPERATION_CAPABILITIES[op.kind].feed)) continue;
    const value = patch[key];
    if (value === undefined || (key === 'spindleSpeed' && value === 0)) delete overrides[key];
    else if (Number.isFinite(value) && value > 0) overrides[key] = value;
  }
  return normalizeOperationCutting({ ...op, cutting: { ...cutting, overrides,
    coolant: 'coolant' in patch ? patch.coolant : cutting.coolant } });
}

/** Only copy primitives. Removing or changing the library entry cannot affect a job. */
export function snapshotOperationPreset(op: CamOperation, preset: CuttingPreset): CamOperation {
  if (!CAM_OPERATION_CAPABILITIES[op.kind].preset) return op;
  const laser = preset.processType === 'laser';
  const snapshot: CamFeedsAndSpeeds = {
    ...(op.kind !== 'drill' ? { feedRate: preset.feedRate } : {}),
    ...(!laser ? { plungeFeedRate: preset.plungeFeed } :
      op.kind === 'drill' ? { plungeFeedRate: preset.feedRate } : {}),
    ...(!laser && preset.spindleSpeed > 0 ? { spindleSpeed: preset.spindleSpeed } : {}),
  };
  return normalizeOperationCutting({ ...op, presetId: preset.id, cutting: {
    snapshot, snapshotCoolant: preset.coolant,
    overrides: op.cutting?.overrides, coolant: op.cutting?.coolant,
  } });
}

/** Adapt once at the strategy boundary. Never persist resolved job defaults. */
export function withResolvedCutting(op: CamOperation, job: IgmProjectJobDefaults = {}): CamOperation {
  if (op.kind === 'move' || !op.enabled) return op;
  const { values, sources, coolant } = resolveOperationCutting(op, job);
  const { feedRate, plungeFeedRate: plungeFeed, spindleSpeed } = values;
  const base = { ...op, coolant, spindleSpeed };
  switch (op.kind) {
    // A standalone contour can still receive job defaults at posting time.
    case 'contour': return { ...base, contour: { ...op.contour,
      feed: sources.feedRate === 'default' ? undefined : feedRate,
      plungeFeed: sources.plungeFeedRate === 'default' ? undefined : plungeFeed } };
    case 'pocket': return { ...base, pocket: op.pocket && { ...op.pocket, feed: feedRate, plungeFeed } };
    case 'drill': return { ...base, drill: op.drill && { ...op.drill, plungeFeed } };
    case 'surface3d': return { ...base, surface3d: op.surface3d && { ...op.surface3d, feedRate, plungeFeed } };
    case 'helix': return { ...base, helix: op.helix && { ...op.helix, feed: feedRate, plungeFeed } };
  }
}

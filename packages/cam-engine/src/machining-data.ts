import { z } from 'zod';
import type { CamOperation, IgmProjectJobDefaults, IgmTool, MachiningDataKind, MachiningRecord, MachiningRecipe, MachiningSetup } from '@kmxcnc/igm';
import { cuttingPresetSchema, cuttingPresetCoolantSchema, recipeToolType } from './mill-presets';
import type { CuttingRecommendation, MachiningSnapshot, MillingCalculation } from '@kmxcnc/igm';

const text = z.string().trim().min(1).max(512);
const positive = z.number().finite().positive();
const optional = z.number().finite().optional();
const schemas = {
  material: z.object({ group: text, grade: text.optional() }),
  machine: z.object({
    minRpm: z.number().finite().nonnegative().optional(), maxRpm: positive,
    maxFeed: positive, powerKw: positive.optional(),
    coolant: z.array(cuttingPresetCoolantSchema).transform(modes => modes.filter(mode => mode !== 'off')),
  }).refine(m => (m.minRpm ?? 0) <= m.maxRpm, 'Minimum RPM exceeds maximum'),
  recommendation: z.object({
    material: text, materialGroup: z.boolean().optional(), toolType: recipeToolType,
    cutterMaterial: cuttingPresetSchema.shape.cutterMaterial.unwrap(), coating: text.optional(),
    minDiameter: positive, maxDiameter: positive, vc: positive, fz: positive,
    coolant: cuttingPresetCoolantSchema.optional(), notes: z.string().optional(),
  }).refine(row => row.minDiameter <= row.maxDiameter, 'Invalid diameter range'),
  recipe: cuttingPresetSchema.omit({ id: true, name: true }).extend({ feedRate: positive, toolDiameter: positive,
    plungeFeed: positive, spindleSpeed: z.number().finite().nonnegative() }),
  tool: z.object({
    type: recipeToolType,
    diameter: positive, length: z.number().finite().nonnegative(),
    ...cuttingPresetSchema.pick({ cutterMaterial: true, flutes: true, coating: true }).shape,
    id: optional, xOffset: optional, yOffset: optional, feedTime: optional, feedDist: optional,
    cornerRadius: optional, headHeight: positive.optional(), neckDiameter: positive.optional(),
    neckLength: positive.optional(), shankDiameter: positive.optional(), centerCutting: z.boolean().optional(),
    tipAngleDeg: optional, laserPpi: optional, laserPowerPct: optional, name: z.string().optional(),
    definedInProgram: z.boolean().optional(), shapeFile: z.string().optional(),
    shapeTransform: z.object({ axis: z.enum(['auto','Z','Y','X']).optional(), flip: z.boolean().optional(),
      centerMode: z.enum(['shank','origin','bbox']).optional(),
      scaleMode: z.enum(['match-diameter','raw-mm','raw-inch']).optional(), fluteLengthMm: optional }).optional(),
    holder: z.object({ preset: z.string().optional(), stickoutMm: optional,
      segments: z.array(z.object({ height: positive, bottomDiameter: positive, topDiameter: positive })) }).optional(),
  }),
};

/** Project copies contain validated data only, never provider methods. */
export function parseMachiningRecord<K extends MachiningDataKind>(kind: K, raw: unknown): MachiningRecord<K> {
  return z.object({ id: text, revision: text, name: text, data: schemas[kind] }).parse(raw) as MachiningRecord<K>;
}

export function resolveJobTool(setup: MachiningSetup | undefined, tools: readonly IgmTool[] | undefined): IgmTool | undefined {
  const number = setup?.toolNumber;
  if (!number || !Number.isSafeInteger(number) || number < 1) return undefined;
  const matches = tools?.filter(t => t.number === number);
  return matches?.length === 1 ? matches[0] : undefined;
}

export function canUseJobTool(op: CamOperation, tool: IgmTool) {
  if (op.kind === 'move') return false;
  if (op.kind === 'surface3d') return op.surface3d?.toolShape === tool.type;
  if (op.kind === 'drill') return tool.type === 'drill';
  return tool.type === 'flat' || tool.type === 'ball' || tool.type === 'bullnose';
}

export function withProjectTool(op: CamOperation, jobTool: IgmTool | undefined, tools: readonly IgmTool[]): CamOperation {
  if (op.kind === 'move') return op;
  const number = op[op.kind]?.toolNumber;
  const tool = op.useJobTool ? jobTool : tools.find(t => t.number === number);
  if (!tool || (op.useJobTool && !canUseJobTool(op, tool))) return op;
  return { ...op, [op.kind]: { ...op[op.kind], toolNumber: tool.number, toolDiameter: tool.diameter,
    ...(op.kind === 'surface3d' ? { cornerRadius: tool.cornerRadius } : { toolType: tool.type }) } };
}

/** Unknown properties are not matches or conflicts. Never select a recipe automatically. */
export function recipeConflicts(r: MachiningRecipe | CuttingRecommendation, setup?: MachiningSetup, tool?: Partial<IgmTool>, kind?: CamOperation['kind']) {
  const conflicts: string[] = [];
  if (setup?.material && r.material !== (r.materialGroup ? setup.material.data.group : setup.material.name)) conflicts.push('material');
  if (setup?.machine && 'machineName' in r && r.machineName && r.machineName !== setup.machine.name) conflicts.push('machine');
  if (kind && 'operation' in r && r.operation && kind !== r.operation) conflicts.push('operation');
  if (tool) {
    if (r.toolType && tool.type && r.toolType !== tool.type) conflicts.push('tool type');
    if (tool.diameter && ('vc' in r ? tool.diameter < r.minDiameter || tool.diameter > r.maxDiameter
      : Math.abs(tool.diameter - r.toolDiameter) > 0.001)) conflicts.push('diameter');
    for (const key of ['cutterMaterial','coating'] as const) {
      if (r[key] !== undefined && tool[key] !== undefined && r[key] !== tool[key]) conflicts.push(key);
    }
    if ('flutes' in r && r.flutes && tool.flutes && r.flutes !== tool.flutes) conflicts.push('flutes');
  }
  return conflicts;
}

/** Recalculate only on an explicit selection. Never infer plunge or clamp RPM to machine limits. */
export function calculateMilling(recommendation: MachiningSnapshot<'recommendation'>,
  setup: MachiningSetup, tool?: IgmTool): MillingCalculation {
  const r = schemas.recommendation.parse(recommendation.data);
  const conflicts = recipeConflicts(r, setup, tool);
  if (conflicts.length) throw new Error(`Check ${conflicts.join(', ')}.`);
  if (!setup.material || !tool?.cutterMaterial || !tool.flutes || !Number.isInteger(tool.flutes) ||
      tool.flutes < 1 || !(tool.diameter > 0) || (r.coating && !tool.coating))
    throw new Error('Select material and a tool with diameter, cutter material, flutes and any required coating.');
  if (!['flat','ball','bullnose'].includes(tool.type)) throw new Error('Select a milling tool.');
  const spindleSpeed = Math.round(1000 * r.vc / (Math.PI * tool.diameter));
  const feedRate = Math.round(spindleSpeed * tool.flutes * r.fz);
  if (![spindleSpeed, feedRate].every(n => Number.isSafeInteger(n) && n > 0)) throw new Error('Invalid speed or feed.');
  return { recommendation: { ...recommendation, data: r }, diameter: tool.diameter, flutes: tool.flutes,
    spindleSpeed, feedRate };
}

export function machineWarnings(job: IgmProjectJobDefaults) {
  const m = job.setup?.machine?.data;
  const warnings: string[] = [];
  if (m) {
    const rpm = job.spindleSpeed ?? 0;
    if (rpm > m.maxRpm || (rpm && rpm < (m.minRpm ?? 0))) warnings.push('RPM outside machine range.');
    if (Math.max(job.feedRate ?? 0, job.plungeFeedRate ?? 0) > m.maxFeed) warnings.push('Feed exceeds machine limit.');
    if (job.coolant && job.coolant !== 'off' && !m.coolant.includes(job.coolant)) warnings.push('Unsupported coolant.');
  }
  return warnings;
}

export function jobWarnings(job: IgmProjectJobDefaults, tool?: IgmTool) {
  const { toolNumber, recipe } = job.setup ?? {};
  const t = tool?.number === toolNumber ? tool : undefined, r = recipe?.data;
  const warnings: string[] = [];
  if (toolNumber !== undefined && !t) warnings.push(`Missing project tool T${toolNumber}.`);
  if (r) {
    const conflicts = recipeConflicts(r, job.setup, t);
    if (conflicts.length) warnings.push(`Recipe mismatch: ${conflicts.join(', ')}.`);
    if (!t || (['cutterMaterial','coating','flutes'] as const).some(k => r[k] !== undefined && t[k] === undefined))
      warnings.push('Verify tool data against recipe requirements.');
  }
  if (job.calculation) {
    const c = job.calculation;
    if (!job.setup?.material || !t?.cutterMaterial || c.diameter !== t.diameter || c.flutes !== t.flutes ||
        recipeConflicts(c.recommendation.data, job.setup, t).length)
      warnings.push('Tool or material changed. Check saved calculation.');
  }
  return [...warnings, ...machineWarnings(job)];
}

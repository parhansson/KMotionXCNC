import { z } from 'zod';
import type { CamOperation, IgmProjectJobDefaults, IgmTool, MachiningDataKind, MachiningRecord } from '@kmxcnc/igm';
import { cuttingPresetSchema, cuttingPresetCoolantSchema } from './mill-presets';

const text = z.string().trim().min(1).max(512);
const positive = z.number().finite().positive();
const optional = z.number().finite().optional();
const schemas = {
  material: z.object({ group: text, grade: text.optional() }),
  machine: z.object({
    minRpm: z.number().finite().nonnegative().optional(), maxRpm: positive,
    maxFeed: positive, powerKw: positive.optional(), coolant: z.array(cuttingPresetCoolantSchema),
  }).refine(m => (m.minRpm ?? 0) <= m.maxRpm, 'Minimum RPM exceeds maximum'),
  recipe: cuttingPresetSchema.omit({ id: true, name: true }).extend({ feedRate: positive, toolDiameter: positive,
    plungeFeed: positive, spindleSpeed: z.number().finite().nonnegative() }),
  tool: z.object({
    number: positive.int(), type: z.enum(['flat','ball','bullnose','vbit','drill','laser','custom','tslot','dovetail']),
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

export function canUseJobTool(op: CamOperation, tool: IgmTool) {
  if (op.kind === 'move') return false;
  if (op.kind === 'surface3d') return op.surface3d?.toolShape === tool.type;
  if (op.kind === 'drill') return tool.type === 'drill';
  return tool.type === 'flat' || tool.type === 'ball' || tool.type === 'bullnose';
}

export function withJobTool(op: CamOperation, tool?: IgmTool): CamOperation {
  if (!op.useJobTool || !tool || !canUseJobTool(op, tool) || op.kind === 'move') return op;
  return { ...op, [op.kind]: { ...op[op.kind], toolNumber: tool.number, toolDiameter: tool.diameter,
    ...(op.kind === 'surface3d' ? { cornerRadius: tool.cornerRadius } : { toolType: tool.type }) } };
}

export function jobWarnings(job: IgmProjectJobDefaults) {
  const { machine, tool, recipe, material } = job.setup ?? {};
  const t = tool?.data, r = recipe?.data, m = machine?.data;
  const warnings: string[] = [];
  if (r && material && r.material !== material.name) warnings.push(`Recipe material: ${r.material}. Check workpiece.`);
  if (r && (!t || r.toolDiameter !== t.diameter ||
      ['cutterMaterial','coating','flutes'].some(key => {
        const k = key as 'cutterMaterial' | 'coating' | 'flutes';
        return r[k] !== undefined && r[k] !== t[k];
      }))) warnings.push('Check recipe against tool diameter, material, coating and flutes.');
  if (m) {
    const rpm = job.spindleSpeed ?? 0;
    if (rpm > m.maxRpm || (rpm && rpm < (m.minRpm ?? 0))) warnings.push('RPM outside machine range.');
    if (Math.max(job.feedRate ?? 0, job.plungeFeedRate ?? 0) > m.maxFeed) warnings.push('Feed exceeds machine limit.');
    if (job.coolant && job.coolant !== 'off' && !m.coolant.includes(job.coolant)) warnings.push('Unsupported coolant.');
  }
  return warnings;
}

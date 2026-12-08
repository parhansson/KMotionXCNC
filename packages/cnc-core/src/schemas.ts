import { z } from 'zod';
import { AXIS_NAMES } from '@kmxcnc/kmx-protocol';

/**
 * Accepts both JSON numbers and numeric strings (legacy `machine.json` files store some numbers as strings).
 */
export const NumericValueSchema = z
  .union([
    z.number(),
    z
      .string()
      .trim()
      .min(1)
      .transform((s, ctx) => {
        const parsed = Number(s);
        if (!Number.isFinite(parsed)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Invalid numeric string: "${s}"`,
          });
          return z.NEVER;
        }
        return parsed;
      }),
  ])
  .pipe(z.number().finite());

export const OptionalNumericSchema = NumericValueSchema.optional();

export const AxisNameSchema = z.enum(AXIS_NAMES);

export const AxisConfigSchema = z
  .object({
    name: AxisNameSchema,
    countsPerUnit: OptionalNumericSchema,
    maxAccel: OptionalNumericSchema,
    maxVel: OptionalNumericSchema,
    jogVel: OptionalNumericSchema,
    /** Extended MOTION_PARAMS fields */
    softLimitNeg: OptionalNumericSchema,
    softLimitPos: OptionalNumericSchema,
    /** Maps to DegreesA/B/C in KMotionX MOTION_PARAMS */
    degrees: z.boolean().optional(),
    /** Maps to RadiusA/B/C in KMotionX MOTION_PARAMS */
    radius: OptionalNumericSchema,
    /** Maps to MaxJerkX..V in 3rd-order trajectory planner */
    maxJerk: OptionalNumericSchema,
    enabled: z.boolean().optional(),
    diameterMode: z.boolean().optional(),
  })
  .passthrough();

export type AxisConfig = z.infer<typeof AxisConfigSchema>;

export const ActuatorLimitSchema = z.object({
  scale: OptionalNumericSchema,
  maxVel: OptionalNumericSchema,
  maxAccel: OptionalNumericSchema,
  maxJerk: OptionalNumericSchema,
  degrees: z.boolean().optional(),
});

export type ActuatorLimitConfig = z.infer<typeof ActuatorLimitSchema>;

export const TrajectoryPlannerSchema = z
  .object({
    breakangle: NumericValueSchema.default(5),
    cornertolerance: NumericValueSchema.default(0.003),
    lookahead: NumericValueSchema.default(3),
    collineartolerance: NumericValueSchema.default(0.0005),
    facetangle: NumericValueSchema.default(0.5),
    /** Extended 3rd-order & planner options */
    thirdOrderTP: z.boolean().optional(),
    cubicKnots: z.boolean().optional(),
    logSegments: z.boolean().optional(),
    arcsToSegs: z.boolean().optional(),
    useOnlyLinearSegments: z.boolean().optional(),
    doRapidsAsFeeds: z.boolean().optional(),
    maxRapidFRO: OptionalNumericSchema,
    maxLinearLength: OptionalNumericSchema,
    maxAngularChange: OptionalNumericSchema,
    /** Actuator-space constraints (slots 0..7) */
    actuatorLimits: z.boolean().optional(),
    actuators: z.array(ActuatorLimitSchema).max(8).optional(),
    tcpActive: z.boolean().optional(),
    tcpX: OptionalNumericSchema,
    tcpY: OptionalNumericSchema,
    tcpZ: OptionalNumericSchema,
  })
  .passthrough();

export type TrajectoryPlannerConfig = z.infer<typeof TrajectoryPlannerSchema>;

export const MachineActionSchema = z
  .object({
    action: NumericValueSchema.default(0),
    name: z.string().optional(),
    file: z.string().optional(),
    dParam0: OptionalNumericSchema,
    dParam1: OptionalNumericSchema,
    dParam2: OptionalNumericSchema,
    dParam3: OptionalNumericSchema,
    dParam4: OptionalNumericSchema,
    /** Optional UI metadata for custom operator buttons */
    hotkey: z.string().optional(),
    icon: z.string().optional(),
    color: z.string().optional(),
    tooltip: z.string().optional(),
    /** Execution timing relative to motion in the same block */
    timing: z.enum(['before', 'during', 'after']).optional(),
  })
  .passthrough();

export type MachineActionConfig = z.infer<typeof MachineActionSchema>;

export const CoordinateSystemPresetSchema = z.enum([
  'mill-xy',
  'laser-top-left',
  'lathe-xz',
  'custom',
]);

export type CoordinateSystemPreset = z.infer<typeof CoordinateSystemPresetSchema>;

export const AxisDirectionSchema = z.union([z.literal(1), z.literal(-1)]);
export type AxisDirection = z.infer<typeof AxisDirectionSchema>;

export const OriginCornerSchema = z.enum([
  'front-left',
  'rear-left',
  'rear-right',
  'front-right',
  'center',
]);
export type OriginCorner = z.infer<typeof OriginCornerSchema>;

export const CoordinateSystemSchema = z
  .object({
    preset: CoordinateSystemPresetSchema.default('mill-xy'),
    /** +1 = +X moves right (operator view), -1 = +X moves left */
    xDir: AxisDirectionSchema.default(1),
    /** +1 = +Y moves away from operator (back), -1 = +Y moves toward operator (front) */
    yDir: AxisDirectionSchema.default(1),
    /** +1 = +Z moves up, -1 = +Z moves down */
    zDir: AxisDirectionSchema.default(1),
    /** Primary working plane: XY for mills/routers/lasers, XZ for lathes */
    primaryPlane: z.enum(['XY', 'XZ']).default('XY'),
    /** Where Machine Zero (G53 0,0) sits relative to the XY work table */
    originCorner: OriginCornerSchema.default('front-left'),
    /** Where Machine Z=0 sits relative to Z travel ('top' => Z goes negative downward) */
    zOrigin: z.enum(['top', 'bottom']).default('top'),
  })
  .passthrough();

export type CoordinateSystemConfig = z.infer<typeof CoordinateSystemSchema>;

export const COORDINATE_SYSTEM_PRESETS: Record<
  Exclude<CoordinateSystemPreset, 'custom'>,
  CoordinateSystemConfig
> = {
  'mill-xy': {
    preset: 'mill-xy',
    xDir: 1,
    yDir: 1,
    zDir: 1,
    primaryPlane: 'XY',
    originCorner: 'front-left',
    zOrigin: 'top',
  },
  'laser-top-left': {
    preset: 'laser-top-left',
    xDir: 1,
    yDir: -1,
    zDir: 1,
    primaryPlane: 'XY',
    originCorner: 'rear-left',
    zOrigin: 'bottom',
  },
  'lathe-xz': {
    preset: 'lathe-xz',
    xDir: 1,
    yDir: 1,
    zDir: 1,
    primaryPlane: 'XZ',
    originCorner: 'front-left',
    zOrigin: 'bottom',
  },
};

export function resolveCoordinateSystem(
  cs?: Partial<CoordinateSystemConfig> | null,
): CoordinateSystemConfig {
  const base =
    cs?.preset && cs.preset !== 'custom'
      ? COORDINATE_SYSTEM_PRESETS[cs.preset]
      : COORDINATE_SYSTEM_PRESETS['mill-xy'];
  return {
    preset: cs?.preset ?? base.preset,
    xDir: cs?.xDir ?? base.xDir,
    yDir: cs?.yDir ?? base.yDir,
    zDir: cs?.zDir ?? base.zDir,
    primaryPlane: cs?.primaryPlane ?? base.primaryPlane,
    originCorner: cs?.originCorner ?? base.originCorner,
    zOrigin: cs?.zOrigin ?? base.zOrigin,
  };
}

export interface MachineEnvelopeBoundsMm {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
}

/**
 * Computes the physical machine work envelope in mm (in Machine G53 coordinates)
 * from soft limits when configured, or from dimX/dimY/dimZ + coordinateSystem.
 */
export function computeMachineBoundsMm(
  machineConfig?: Pick<MachineConfig, 'dimX' | 'dimY' | 'dimZ' | 'axes' | 'coordinateSystem'> | null,
): MachineEnvelopeBoundsMm {
  const dimX = machineConfig ? machineConfig.dimX * 25.4 : 300;
  const dimY = machineConfig ? machineConfig.dimY * 25.4 : 210;
  const dimZ = machineConfig ? machineConfig.dimZ * 25.4 : 60;
  const cs = resolveCoordinateSystem(machineConfig?.coordinateSystem);

  const findSoftRange = (name: 'X' | 'Y' | 'Z'): [number, number] | null => {
    const ax = machineConfig?.axes.find((a) => a.name === name);
    if (
      ax?.softLimitNeg !== undefined &&
      ax?.softLimitPos !== undefined &&
      Math.abs(ax.softLimitNeg) < 1e6 &&
      Math.abs(ax.softLimitPos) < 1e6 &&
      ax.softLimitPos > ax.softLimitNeg
    ) {
      return [ax.softLimitNeg * 25.4, ax.softLimitPos * 25.4];
    }
    return null;
  };

  let minX: number;
  let maxX: number;
  const softX = findSoftRange('X');
  if (softX) {
    [minX, maxX] = softX;
  } else if (cs.originCorner === 'center') {
    minX = -dimX / 2;
    maxX = dimX / 2;
  } else {
    const originOnLeft = cs.originCorner === 'front-left' || cs.originCorner === 'rear-left';
    const goesPositive = originOnLeft ? cs.xDir === 1 : cs.xDir === -1;
    minX = goesPositive ? 0 : -dimX;
    maxX = goesPositive ? dimX : 0;
  }

  let minY: number;
  let maxY: number;
  const softY = findSoftRange('Y');
  if (softY) {
    [minY, maxY] = softY;
  } else if (cs.originCorner === 'center') {
    minY = -dimY / 2;
    maxY = dimY / 2;
  } else {
    const originOnFront = cs.originCorner === 'front-left' || cs.originCorner === 'front-right';
    const goesPositive = originOnFront ? cs.yDir === 1 : cs.yDir === -1;
    minY = goesPositive ? 0 : -dimY;
    maxY = goesPositive ? dimY : 0;
  }

  let minZ: number;
  let maxZ: number;
  const softZ = findSoftRange('Z');
  if (softZ) {
    [minZ, maxZ] = softZ;
  } else {
    const goesPositive = cs.zOrigin === 'bottom' ? cs.zDir === 1 : cs.zDir === -1;
    minZ = goesPositive ? 0 : -dimZ;
    maxZ = goesPositive ? dimZ : 0;
  }

  return { minX, maxX, minY, maxY, minZ, maxZ };
}

export const MachineConfigSchema = z
  .object({
    name: z.string().min(1),
    description: z.string().default(''),
    dimX: NumericValueSchema,
    dimY: NumericValueSchema,
    dimZ: NumericValueSchema,
    defaultUnit: z.enum(['mm', 'in']).default('mm'),
    axes: z.array(AxisConfigSchema).min(1).max(8),
    tplanner: TrajectoryPlannerSchema,
    actions: z.array(MachineActionSchema).default([]),
    specialActions: z.array(MachineActionSchema).default([]),
    extendedActions: z.array(MachineActionSchema).default([]),
    userActions: z.array(MachineActionSchema).default([]),
    /** Machine coordinate system orientation & home origin */
    coordinateSystem: CoordinateSystemSchema.optional(),
    /** Extensible KMXCNC fields */
    uiProfile: z.string().optional(),
    enabledPlugins: z.array(z.string()).optional(),
    /** Optional top-level KMotionX MOTION_PARAMS aliases for backwards/forwards compatibility */
    DegreesA: z.boolean().optional(),
    DegreesB: z.boolean().optional(),
    DegreesC: z.boolean().optional(),
    RadiusA: OptionalNumericSchema,
    RadiusB: OptionalNumericSchema,
    RadiusC: OptionalNumericSchema,
    ThirdOrderTP: z.boolean().optional(),
  })
  .passthrough();

export type MachineConfig = z.infer<typeof MachineConfigSchema>;

export const CustomControlSchema = z
  .object({
    id: z.string().min(1),
    kind: z.enum(['button', 'toggle', 'input', 'dropdown', 'indicator']),
    label: z.string(),
    actionIndex: z.number().int().optional(),
    gcode: z.string().optional(),
    ioBit: z.number().int().optional(),
    persistVar: z.number().int().optional(),
    hotkey: z.string().optional(),
    icon: z.string().optional(),
    color: z.string().optional(),
    tooltip: z.string().optional(),
    options: z.array(z.object({ label: z.string(), value: z.string() })).optional(),
  })
  .passthrough();

export type CustomControlConfig = z.infer<typeof CustomControlSchema>;

export const UiLayoutSchema = z
  .object({
    version: z.number().int().default(1),
    profileId: z.string().default('mill-3axis'),
    theme: z.enum(['dark', 'light']).default('dark'),
    density: z.enum(['desktop', 'touch']).default('desktop'),
    visibleAxes: z.array(AxisNameSchema).optional(),
    diameterMode: z.boolean().optional(),
    /** Serialized Dockview JSON layout or Grid panel placement */
    dockviewLayout: z.record(z.string(), z.unknown()).optional(),
    hiddenWidgets: z.array(z.string()).optional(),
    customControls: z.array(CustomControlSchema).optional(),
  })
  .passthrough();

export type UiLayoutConfig = z.infer<typeof UiLayoutSchema>;

export function parseMachineConfig(input: unknown): MachineConfig {
  return MachineConfigSchema.parse(input);
}

export function safeParseMachineConfig(input: unknown) {
  return MachineConfigSchema.safeParse(input);
}

export function parseUiLayout(input: unknown): UiLayoutConfig {
  return UiLayoutSchema.parse(input);
}

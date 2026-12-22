import { z } from 'zod';
import type { PostCapabilities } from '@kmxcnc/igm';

const arcPlaneSchema = z.enum(['XY', 'ZX', 'YZ']);
const cycleKindSchema = z.enum([
  'drill',
  'peck_drill',
  'tap',
  'bore',
  'slot',
  'hole_grid',
  'bolt_circle',
  'rect_pocket',
  'circ_pocket',
  'frame',
]);

export const flavourCapabilitiesOverrideSchema = z.object({
  subroutines: z.boolean().optional(),
  namedSubroutines: z.boolean().optional(),
  params: z.boolean().optional(),
  zeroParamMapsTo: z.number().int().positive().optional(),
  conditionals: z.boolean().optional(),
  mixedAbsIncPerBlock: z.boolean().optional(),
  polar: z.boolean().optional(),
  transforms: z.boolean().optional(),
  incrementalArcs: z.boolean().optional(),
  cycles: z.array(cycleKindSchema).optional(),
  arcs: z
    .object({
      planes: z.array(arcPlaneSchema).min(1).optional(),
      fullCircle: z.boolean().optional(),
      radiusFormat: z.boolean().optional(),
      helical: z.boolean().optional(),
      multiTurnHelix: z.boolean().optional(),
      maxHelixSweepDeg: z.number().finite().positive().optional(),
      endpointToleranceMm: z.number().positive().optional(),
    })
    .optional(),
  nativeCorners: z
    .object({
      fillet: z.boolean().optional(),
      chamfer: z.boolean().optional(),
    })
    .optional(),
  radiusComp: z
    .object({
      modes: z.array(z.enum(['left', 'right'])).optional(),
      requireToolSmallerThanInnerArc: z.boolean().optional(),
    })
    .optional(),
  maxAxes: z.number().int().min(2).max(8).optional(),
  coolant: z.array(z.enum(['flood', 'mist'])).optional(),
});

export type FlavourCapabilitiesOverride = z.infer<typeof flavourCapabilitiesOverrideSchema>;

export const flavourStockSupportSchema = z.object({
  shapes: z.array(z.enum(['box', 'cylinder'])).min(1),
  label: z.string().trim().min(1),
  description: z.string().optional(),
});

/**
 * Declarative JSON schema for external `*.flavour.json` dialect profiles.
 * Pure data — zero executable code — safe to load from machine storage or user import.
 */
export const flavourManifestSchema = z.object({
  version: z.literal(1),
  /** Base dialect family ID (e.g. `'rs274'`). */
  base: z.string().trim().min(1),
  /** Unique flavour/dialect ID (e.g. `'haas-ngc'`, `'linuxcnc'`). */
  id: z
    .string()
    .trim()
    .min(1)
    .regex(/^[a-z0-9][a-z0-9-_]*$/i, 'id must start with alphanumeric and contain only a-z, 0-9, -, _'),
  /** Display name shown in dialect/postprocessor pickers. */
  name: z.string().trim().min(1),
  badge: z.string().trim().min(1).optional(),
  description: z.string().optional(),
  extensions: z.array(z.string().trim().min(1)).min(1).optional(),
  fileExtension: z.string().trim().min(1).optional(),
  capabilities: flavourCapabilitiesOverrideSchema.optional(),
  radiusCompStrategy: z.enum(['emc', 'fanuc']).optional(),
  stockSupport: flavourStockSupportSchema.optional(),
  commentDirectives: z.array(z.string().trim().min(1)).optional(),
  header: z.array(z.string()).optional(),
  footer: z.array(z.string()).optional(),
});

export type FlavourManifest = z.infer<typeof flavourManifestSchema>;

/**
 * Parses and validates a `*.flavour.json` string or plain object into a typed `FlavourManifest`.
 */
export function parseFlavourManifest(input: string | unknown): FlavourManifest {
  let raw: unknown = input;
  if (typeof input === 'string') {
    try {
      raw = JSON.parse(input);
    } catch (err) {
      throw new Error(
        `Invalid flavour JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  const result = flavourManifestSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
      .join('; ');
    throw new Error(`Invalid flavour manifest: ${issues}`);
  }
  return result.data;
}

/**
 * Deep-merges partial capability overrides from a `FlavourManifest` onto a base `PostCapabilities`.
 */
export function mergeFlavourCapabilities(
  base: PostCapabilities,
  override?: FlavourCapabilitiesOverride,
): PostCapabilities {
  if (!override) return { ...base };
  return {
    ...base,
    ...(override.subroutines !== undefined ? { subroutines: override.subroutines } : {}),
    ...(override.namedSubroutines !== undefined
      ? { namedSubroutines: override.namedSubroutines }
      : {}),
    ...(override.params !== undefined ? { params: override.params } : {}),
    ...(override.zeroParamMapsTo !== undefined
      ? { zeroParamMapsTo: override.zeroParamMapsTo }
      : {}),
    ...(override.conditionals !== undefined ? { conditionals: override.conditionals } : {}),
    ...(override.mixedAbsIncPerBlock !== undefined
      ? { mixedAbsIncPerBlock: override.mixedAbsIncPerBlock }
      : {}),
    ...(override.polar !== undefined ? { polar: override.polar } : {}),
    ...(override.transforms !== undefined ? { transforms: override.transforms } : {}),
    ...(override.incrementalArcs !== undefined
      ? { incrementalArcs: override.incrementalArcs }
      : {}),
    ...(override.cycles !== undefined ? { cycles: [...override.cycles] } : {}),
    ...(override.maxAxes !== undefined ? { maxAxes: override.maxAxes } : {}),
    ...(override.coolant !== undefined ? { coolant: [...override.coolant] } : {}),
    ...(base.arcs || override.arcs
      ? {
          arcs: {
            planes: override.arcs?.planes ?? base.arcs?.planes ?? ['XY'],
            fullCircle: override.arcs?.fullCircle ?? base.arcs?.fullCircle ?? true,
            radiusFormat: override.arcs?.radiusFormat ?? base.arcs?.radiusFormat ?? true,
            helical: override.arcs?.helical ?? base.arcs?.helical ?? true,
            multiTurnHelix: override.arcs?.multiTurnHelix ?? base.arcs?.multiTurnHelix,
            maxHelixSweepDeg: override.arcs?.maxHelixSweepDeg ?? base.arcs?.maxHelixSweepDeg,
            endpointToleranceMm:
              override.arcs?.endpointToleranceMm ?? base.arcs?.endpointToleranceMm ?? 0.01,
          },
        }
      : {}),
    ...(base.nativeCorners || override.nativeCorners
      ? {
          nativeCorners: {
            fillet: override.nativeCorners?.fillet ?? base.nativeCorners?.fillet ?? false,
            chamfer: override.nativeCorners?.chamfer ?? base.nativeCorners?.chamfer ?? false,
          },
        }
      : {}),
    ...(base.radiusComp || override.radiusComp
      ? {
          radiusComp: {
            modes: override.radiusComp?.modes ?? base.radiusComp?.modes ?? [],
            ...(override.radiusComp?.requireToolSmallerThanInnerArc !== undefined
              ? {
                  requireToolSmallerThanInnerArc:
                    override.radiusComp.requireToolSmallerThanInnerArc,
                }
              : base.radiusComp?.requireToolSmallerThanInnerArc !== undefined
                ? {
                    requireToolSmallerThanInnerArc:
                      base.radiusComp.requireToolSmallerThanInnerArc,
                  }
                : {}),
          },
        }
      : {}),
  };
}

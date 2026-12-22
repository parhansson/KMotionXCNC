import { z } from 'zod';
import { EXAMPLE_RECIPES } from './example-recipes';

export const recipeToolType = z.enum(['flat','ball','bullnose','vbit','drill','laser','custom','tslot','dovetail']);

export const cuttingPresetProcessTypeSchema = z.enum(['mill', 'laser', 'lathe', 'plasma']);
export type CuttingPresetProcessType = z.infer<typeof cuttingPresetProcessTypeSchema>;

export const cuttingPresetCoolantSchema = z.enum(['off', 'mist', 'flood']);
export type CuttingPresetCoolant = z.infer<typeof cuttingPresetCoolantSchema>;

export const cuttingPresetEntrySchema = z.enum(['plunge', 'ramp', 'helix']);
export type CuttingPresetEntry = z.infer<typeof cuttingPresetEntrySchema>;

/**
 * Reusable material & cutting data preset for CAM operations (milling, laser, lathe, plasma).
 */
export const cuttingPresetSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  material: z.string().min(1),
  machineName: z.string().trim().min(1).optional(),
  toolType: recipeToolType.optional(),
  operation: z.enum(['contour','pocket','helix','drill','surface3d']).optional(),
  processType: cuttingPresetProcessTypeSchema.default('mill'),
  toolDiameter: z.number().positive().default(6),
  toolNumber: z.number().int().positive().optional(),
  cutterMaterial: z.enum(['hss', 'carbide', 'ceramic', 'pcd', 'other']).optional(),
  flutes: z.number().int().positive().optional(),
  coating: z.string().trim().min(1).max(128).optional(),
  /** Feed rate in mm/min. */
  feedRate: z.number().positive(),
  /** Optional coolant / air-assist mode (`'off'` M9, `'mist'` M7, `'flood'` M8). */
  coolant: cuttingPresetCoolantSchema.optional(),
  // --- Milling fields ---
  spindleSpeed: z.number().nonnegative().default(0),
  plungeFeed: z.number().positive().default(120),
  stepDown: z.number().positive().default(2),
  stepOverPct: z.number().min(5).max(95).default(50),
  /** Milling direction: false = Climb (CCW), true = Conventional (CW). */
  clockwise: z.boolean().optional(),
  /** Optional wall stock left for a final finish pass (mm). */
  finishAllowance: z.number().nonnegative().optional(),
  /** Optional pocket Z-entry strategy (`'plunge'`, `'ramp'`, `'helix'`). */
  entry: cuttingPresetEntrySchema.optional(),
  /** Optional peck depth in mm for drilling operations (falls back to `stepDown`). */
  peckDepth: z.number().positive().optional(),
  // --- Laser / thermal fields ---
  /** Laser pulses per inch (e.g. KMotionX `M100 P<ppi>`). */
  laserPpi: z.number().nonnegative().optional(),
  /** Laser duty / power percentage 0–100 (e.g. KMotionX `M100 Q<power%>`). */
  laserPowerPct: z.number().min(0).max(100).optional(),
  /** Number of passes (e.g. multi-pass laser cutting). */
  passes: z.number().int().positive().optional(),
  /** Material thickness in mm (informational / stock reference). */
  thickness: z.number().nonnegative().optional(),
  notes: z.string().optional(),
});

export type CuttingPreset = z.infer<typeof cuttingPresetSchema>;
export const cuttingPresetListSchema = z.array(cuttingPresetSchema);

/** Backward-compatible aliases. */
export const millCuttingPresetSchema = cuttingPresetSchema;
export type MillCuttingPreset = CuttingPreset;
export const millCuttingPresetListSchema = cuttingPresetListSchema;

export const DEFAULT_MILL_PRESETS: readonly CuttingPreset[] = [
  {
    id: 'plywood-mdf-6mm',
    name: 'Plywood / MDF — Ø6 mm',
    material: 'Plywood / MDF',
    processType: 'mill',
    toolDiameter: 6,
    spindleSpeed: 16000,
    feedRate: 1200,
    plungeFeed: 300,
    stepDown: 3,
    stepOverPct: 50,
    clockwise: false,
    finishAllowance: 0,
    coolant: 'off',
    entry: 'plunge',
    peckDepth: 4,
    notes: '2-flute carbide end mill',
  },
  {
    id: 'hardwood-6mm',
    name: 'Hardwood — Ø6 mm',
    material: 'Hardwood',
    processType: 'mill',
    toolDiameter: 6,
    spindleSpeed: 14000,
    feedRate: 900,
    plungeFeed: 250,
    stepDown: 2,
    stepOverPct: 45,
    clockwise: false,
    finishAllowance: 0,
    coolant: 'off',
    entry: 'ramp',
    peckDepth: 3,
    notes: 'Oak / birch, 2-flute carbide',
  },
  {
    id: 'aluminum-6061-6mm',
    name: 'Aluminum 6061 — Ø6 mm',
    material: 'Aluminum 6061',
    processType: 'mill',
    toolDiameter: 6,
    spindleSpeed: 12000,
    feedRate: 600,
    plungeFeed: 120,
    stepDown: 1,
    stepOverPct: 40,
    clockwise: false,
    finishAllowance: 0.1,
    coolant: 'mist',
    entry: 'helix',
    peckDepth: 2,
    notes: '2-flute uncoated/ZrN, mist coolant',
  },
  {
    id: 'aluminum-6061-3mm',
    name: 'Aluminum 6061 — Ø3 mm',
    material: 'Aluminum 6061',
    processType: 'mill',
    toolDiameter: 3,
    spindleSpeed: 16000,
    feedRate: 400,
    plungeFeed: 80,
    stepDown: 0.5,
    stepOverPct: 35,
    clockwise: false,
    finishAllowance: 0.1,
    coolant: 'mist',
    entry: 'helix',
    peckDepth: 1.5,
    notes: '2-flute small end mill, light DOC',
  },
  {
    id: 'acrylic-3mm',
    name: 'Acrylic / PMMA — Ø3 mm',
    material: 'Acrylic',
    processType: 'mill',
    toolDiameter: 3,
    spindleSpeed: 14000,
    feedRate: 700,
    plungeFeed: 150,
    stepDown: 1.5,
    stepOverPct: 45,
    clockwise: false,
    finishAllowance: 0,
    coolant: 'off',
    entry: 'ramp',
    peckDepth: 2,
    notes: 'Single-flute O-flute to prevent melting',
  },
  {
    id: 'mild-steel-6mm',
    name: 'Mild Steel — Ø6 mm',
    material: 'Mild Steel',
    processType: 'mill',
    toolDiameter: 6,
    spindleSpeed: 4000,
    feedRate: 220,
    plungeFeed: 50,
    stepDown: 0.4,
    stepOverPct: 30,
    clockwise: false,
    finishAllowance: 0.1,
    coolant: 'flood',
    entry: 'helix',
    peckDepth: 1,
    notes: '4-flute TiAlN carbide, flood/mist coolant',
  },
  ...EXAMPLE_RECIPES,
];

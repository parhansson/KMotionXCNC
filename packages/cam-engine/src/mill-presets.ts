import { z } from 'zod';

/**
 * Reusable cutting data preset for milling operations (contours and 2.5D pockets).
 * Mirrors `LaserMaterialPreset` for consistent material/tool workflow across CAM.
 */
export const millCuttingPresetSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  material: z.string().min(1),
  toolDiameter: z.number().positive(),
  toolNumber: z.number().int().positive().optional(),
  spindleSpeed: z.number().nonnegative(),
  feedRate: z.number().positive(),
  plungeFeed: z.number().positive(),
  stepDown: z.number().positive(),
  stepOverPct: z.number().min(5).max(95),
  /** Milling direction: false = Climb (CCW), true = Conventional (CW). */
  clockwise: z.boolean().optional(),
  /** Optional wall stock left for a final finish pass (mm). */
  finishAllowance: z.number().nonnegative().optional(),
  notes: z.string().optional(),
});

export type MillCuttingPreset = z.infer<typeof millCuttingPresetSchema>;

export const millCuttingPresetListSchema = z.array(millCuttingPresetSchema);

export const DEFAULT_MILL_PRESETS: readonly MillCuttingPreset[] = [
  {
    id: 'plywood-mdf-6mm',
    name: 'Plywood / MDF — Ø6 mm',
    material: 'Plywood / MDF',
    toolDiameter: 6,
    spindleSpeed: 16000,
    feedRate: 1200,
    plungeFeed: 300,
    stepDown: 3,
    stepOverPct: 50,
    clockwise: false,
    finishAllowance: 0,
    notes: '2-flute carbide end mill',
  },
  {
    id: 'hardwood-6mm',
    name: 'Hardwood — Ø6 mm',
    material: 'Hardwood',
    toolDiameter: 6,
    spindleSpeed: 14000,
    feedRate: 900,
    plungeFeed: 250,
    stepDown: 2,
    stepOverPct: 45,
    clockwise: false,
    finishAllowance: 0,
    notes: 'Oak / birch, 2-flute carbide',
  },
  {
    id: 'aluminum-6061-6mm',
    name: 'Aluminum 6061 — Ø6 mm',
    material: 'Aluminum 6061',
    toolDiameter: 6,
    spindleSpeed: 12000,
    feedRate: 600,
    plungeFeed: 120,
    stepDown: 1,
    stepOverPct: 40,
    clockwise: false,
    finishAllowance: 0.1,
    notes: '2-flute uncoated/ZrN, mist coolant',
  },
  {
    id: 'aluminum-6061-3mm',
    name: 'Aluminum 6061 — Ø3 mm',
    material: 'Aluminum 6061',
    toolDiameter: 3,
    spindleSpeed: 16000,
    feedRate: 400,
    plungeFeed: 80,
    stepDown: 0.5,
    stepOverPct: 35,
    clockwise: false,
    finishAllowance: 0.1,
    notes: '2-flute small end mill, light DOC',
  },
  {
    id: 'acrylic-3mm',
    name: 'Acrylic / PMMA — Ø3 mm',
    material: 'Acrylic',
    toolDiameter: 3,
    spindleSpeed: 14000,
    feedRate: 700,
    plungeFeed: 150,
    stepDown: 1.5,
    stepOverPct: 45,
    clockwise: false,
    finishAllowance: 0,
    notes: 'Single-flute O-flute to prevent melting',
  },
  {
    id: 'mild-steel-6mm',
    name: 'Mild Steel — Ø6 mm',
    material: 'Mild Steel',
    toolDiameter: 6,
    spindleSpeed: 4000,
    feedRate: 220,
    plungeFeed: 50,
    stepDown: 0.4,
    stepOverPct: 30,
    clockwise: false,
    finishAllowance: 0.1,
    notes: '4-flute TiAlN carbide, flood/mist coolant',
  },
];

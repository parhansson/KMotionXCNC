import type {
  IgmExtrudedFixture,
  IgmToolHolder,
  IgmToolHolderSegment,
  IgmViseFixture,
} from './types';

export type ToolHolderPresetId = 'none' | 'er16' | 'er20' | 'er25' | 'er32' | 'shrink-fit';

export interface ToolHolderPresetSpec {
  id: ToolHolderPresetId;
  label: string;
  description: string;
  segments: readonly IgmToolHolderSegment[];
}

/**
 * Standard workshop tool holder presets (collet chucks & shrink-fit)
 * modeled as stacked conical/cylindrical sections from nut bottom to spindle flange.
 */
export const TOOL_HOLDER_PRESETS: readonly ToolHolderPresetSpec[] = [
  {
    id: 'none',
    label: 'None',
    description: 'Tool & shank only (no holder)',
    segments: [],
  },
  {
    id: 'er16',
    label: 'ER16',
    description: 'Ø28 mm ER16 nut → Ø46 mm flange',
    segments: [
      { height: 18, bottomDiameter: 28, topDiameter: 28 },
      { height: 22, bottomDiameter: 28, topDiameter: 40 },
      { height: 14, bottomDiameter: 46, topDiameter: 46 },
    ],
  },
  {
    id: 'er20',
    label: 'ER20',
    description: 'Ø34 mm ER20 nut → Ø50 mm flange',
    segments: [
      { height: 19, bottomDiameter: 34, topDiameter: 34 },
      { height: 24, bottomDiameter: 34, topDiameter: 44 },
      { height: 15, bottomDiameter: 50, topDiameter: 50 },
    ],
  },
  {
    id: 'er25',
    label: 'ER25',
    description: 'Ø42 mm ER25 nut → Ø63 mm flange',
    segments: [
      { height: 20, bottomDiameter: 42, topDiameter: 42 },
      { height: 26, bottomDiameter: 42, topDiameter: 52 },
      { height: 16, bottomDiameter: 63, topDiameter: 63 },
    ],
  },
  {
    id: 'er32',
    label: 'ER32',
    description: 'Ø50 mm ER32 nut → Ø63 mm flange',
    segments: [
      { height: 22, bottomDiameter: 50, topDiameter: 50 },
      { height: 28, bottomDiameter: 50, topDiameter: 58 },
      { height: 16, bottomDiameter: 63, topDiameter: 63 },
    ],
  },
  {
    id: 'shrink-fit',
    label: 'Shrink-fit',
    description: 'Slim Ø18 → Ø32 mm nose for deep pockets',
    segments: [
      { height: 26, bottomDiameter: 18, topDiameter: 26 },
      { height: 24, bottomDiameter: 26, topDiameter: 42 },
      { height: 16, bottomDiameter: 50, topDiameter: 50 },
    ],
  },
];

export function createToolHolderFromPreset(
  presetId: ToolHolderPresetId,
  stickoutMm?: number,
): IgmToolHolder | undefined {
  if (presetId === 'none') return undefined;
  const spec = TOOL_HOLDER_PRESETS.find((p) => p.id === presetId);
  if (!spec || spec.segments.length === 0) return undefined;
  return {
    preset: spec.id,
    ...(stickoutMm !== undefined && Number.isFinite(stickoutMm) && stickoutMm > 0
      ? { stickoutMm }
      : {}),
    segments: spec.segments.map((s) => ({ ...s })),
  };
}

export function createDefaultViseFixture(overrides?: Partial<IgmViseFixture>): IgmViseFixture {
  return {
    id: 'vise-1',
    name: 'Machine Vise 125mm',
    kind: 'vise',
    enabled: true,
    clampAxis: 'Y',
    jawWidthMm: 125,
    jawHeightMm: 40,
    jawThicknessMm: 16,
    stickOutMm: 6,
    stepDepthMm: 0,
    stepWidthMm: 0,
    baseHeightMm: 24,
    clearanceMm: 0.5,
    ...overrides,
  };
}

export function createExtrudedFixture(
  layerId: string,
  name: string,
  overrides?: Partial<Omit<IgmExtrudedFixture, 'kind' | 'layerId'>>,
): IgmExtrudedFixture {
  return {
    id: `fix-${layerId}`,
    name: name || '2D Fixture',
    kind: 'extrude',
    enabled: true,
    layerId,
    heightMm: 12,
    clearanceMm: 0.5,
    ...overrides,
  };
}

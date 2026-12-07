import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MILL_PRESETS,
  millCuttingPresetListSchema,
  millCuttingPresetSchema,
} from './mill-presets';

describe('MillCuttingPreset', () => {
  it('validates all DEFAULT_MILL_PRESETS against the Zod schema', () => {
    const parsed = millCuttingPresetListSchema.safeParse(DEFAULT_MILL_PRESETS);
    expect(parsed.success).toBe(true);
    expect(DEFAULT_MILL_PRESETS.length).toBeGreaterThanOrEqual(4);
    const ids = new Set(DEFAULT_MILL_PRESETS.map((p) => p.id));
    expect(ids.size).toBe(DEFAULT_MILL_PRESETS.length);
  });

  it('rejects invalid presets (non-positive feedRate or out-of-range stepOverPct)', () => {
    const bad = millCuttingPresetSchema.safeParse({
      ...DEFAULT_MILL_PRESETS[0],
      feedRate: -10,
      stepOverPct: 120,
    });
    expect(bad.success).toBe(false);
  });
});

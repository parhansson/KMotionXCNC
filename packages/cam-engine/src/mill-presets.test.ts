import { describe, expect, it } from 'vitest';
import type { CamOperation } from '@kmxcnc/igm';
import {
  DEFAULT_MILL_PRESETS,
  millCuttingPresetListSchema,
  millCuttingPresetSchema,
} from './mill-presets';
import { applyPresetToCamOperation } from './cam-operations';
import { resolveOperationCutting } from './cutting-conditions';

describe('CuttingPreset', () => {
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

  it('applies coolant, entry, peckDepth, plungeFeed, and finishAllowance across pocket, contour, and drill', () => {
    const aluPreset = DEFAULT_MILL_PRESETS.find((p) => p.id === 'aluminum-6061-6mm')!;
    const fallbackPocket = { toolDiameter: 6, depth: 4 };

    const contourOp: CamOperation = {
      id: 'c1',
      name: 'Contour',
      enabled: true,
      kind: 'contour',
      target: { type: 'layer', layerId: 'l1' },
      contour: {},
    };
    const nextContour = applyPresetToCamOperation(contourOp, aluPreset, fallbackPocket);
    expect(resolveOperationCutting(nextContour).coolant).toBe('mist');
    expect(resolveOperationCutting(nextContour).values.plungeFeedRate).toBe(aluPreset.plungeFeed);
    expect(nextContour.contour?.finishAllowance).toBe(aluPreset.finishAllowance);

    const pocketOp: CamOperation = {
      id: 'p1',
      name: 'Pocket',
      enabled: true,
      kind: 'pocket',
      target: { type: 'layer', layerId: 'l1' },
      pocket: { toolDiameter: 6, depth: 4 },
    };
    const nextPocket = applyPresetToCamOperation(pocketOp, aluPreset, fallbackPocket);
    expect(resolveOperationCutting(nextPocket).coolant).toBe('mist');
    expect(nextPocket.pocket?.entry).toBe('helix');

    const drillOp: CamOperation = {
      id: 'd1',
      name: 'Drill',
      enabled: true,
      kind: 'drill',
      target: { type: 'layer', layerId: 'l1' },
      drill: { depth: 10 },
    };
    const nextDrill = applyPresetToCamOperation(drillOp, aluPreset, fallbackPocket);
    const drillCutting = resolveOperationCutting(nextDrill);
    expect(drillCutting.coolant).toBe('mist');
    expect(drillCutting.values.spindleSpeed).toBe(aluPreset.spindleSpeed);
    expect(drillCutting.values.plungeFeedRate).toBe(aluPreset.plungeFeed);
    expect(nextDrill.drill?.peckDepth).toBe(aluPreset.peckDepth);
  });
});

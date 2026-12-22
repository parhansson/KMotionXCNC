import { expect, it } from 'vitest';
import { EXAMPLE_RECIPES } from './example-recipes';
import { cuttingPresetListSchema } from './mill-presets';
import { recipeConflicts } from './machining-data';

it('filters by workpiece, machine, operation and cutter, without assuming missing metadata', () => {
  const recipe = { ...EXAMPLE_RECIPES[0]!, machineName: 'Router', operation: 'contour' as const };
  const material = { id: 'a', name: recipe.material, data: { group: 'Aluminum' },
    pluginId: 'p', providerId: 'db', revision: '2' };
  expect(recipeConflicts(recipe, { material }, { diameter: 6 }, 'contour')).toEqual([]);
  expect(recipeConflicts(recipe, { material: { ...material, name: 'Mild Steel' },
    machine: { ...material, name: 'Mill', data: { maxFeed: 500, maxRpm: 7000, coolant: [] } } },
    { diameter: 3, cutterMaterial: 'carbide', flutes: 4 }, 'drill'))
    .toEqual(['material', 'machine', 'operation', 'diameter', 'cutterMaterial', 'flutes']);
});

it('keeps six distinct, explicitly unverified Ø6 milling examples through preset validation', () => {
  expect(cuttingPresetListSchema.parse(EXAMPLE_RECIPES)).toEqual(EXAMPLE_RECIPES);
  expect(new Set(EXAMPLE_RECIPES.map(r => r.id)).size).toBe(6);
  for (const recipe of EXAMPLE_RECIPES) {
    expect(recipe).toMatchObject({
      id: expect.stringMatching(/^example-/),
      name: expect.stringMatching(/example.*unverified/i),
      processType: 'mill', toolType: 'flat', toolDiameter: 6,
    });
  }
});

it.each([
  ['Aluminum 6061', 2, 60, 0.03, 150, 0.04],
  ['Mild Steel', 4, 24, 0.02, 60, 0.025],
  ['Gray Cast Iron', 4, 20, 0.02, 50, 0.025],
] as const)('recovers the documented speeds and tooth loads for %s', (material, z, vh, fh, vc, fc) => {
  const pair = EXAMPLE_RECIPES.filter(r => r.material === material);
  expect(pair).toHaveLength(2);
  for (const [kind, speed, load] of [['hss', vh, fh], ['carbide', vc, fc]] as const) {
    const r = pair.find(item => item.cutterMaterial === kind)!;
    expect(r.flutes).toBe(z);
    expect(Math.abs(Math.PI * r.toolDiameter * r.spindleSpeed / 1000 - speed)).toBeLessThan(0.01);
    expect(r.feedRate / (z * r.spindleSpeed)).toBeCloseTo(load, 3);
  }
});

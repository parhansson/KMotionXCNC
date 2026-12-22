import type { CuttingPreset } from './mill-presets';

/** Light side milling only. Sources and assumptions: doc/machining-data-examples.md. */
function example(
  material: string,
  cutterMaterial: 'hss' | 'carbide',
  flutes: number,
  vc: number,
  fz: number,
) {
  return { material, cutterMaterial, flutes, vc, fz };
}

export const EXAMPLE_CUTTING_DATA = [
  example('Aluminum 6061', 'hss', 2, 60, 0.03),
  example('Aluminum 6061', 'carbide', 2, 150, 0.04),
  example('Mild Steel', 'hss', 4, 24, 0.02),
  example('Mild Steel', 'carbide', 4, 60, 0.025),
  example('Gray Cast Iron', 'hss', 4, 20, 0.02),
  example('Gray Cast Iron', 'carbide', 4, 50, 0.025),
] as const;

export const EXAMPLE_RECIPES: readonly CuttingPreset[] = EXAMPLE_CUTTING_DATA.map(({
  material, cutterMaterial, flutes, vc: surfaceSpeedMMin, fz: mmPerTooth,
}): CuttingPreset => {
  const toolDiameter = 6;
  const spindleSpeed = Math.round(1000 * surfaceSpeedMMin / (Math.PI * toolDiameter));
  const feedRate = Math.round(spindleSpeed * flutes * mmPerTooth);
  return {
    id: `example-${material.toLowerCase().replaceAll(' ', '-')}-${cutterMaterial}-6mm`,
    name: `Example (unverified) — ${material} Ø6 mm ${cutterMaterial === 'hss' ? 'HSS' : 'Carbide'} Z${flutes}`,
    processType: 'mill',
    material,
    toolType: 'flat',
    toolDiameter,
    cutterMaterial,
    flutes,
    spindleSpeed,
    feedRate,
    plungeFeed: Math.round(feedRate / 4),
    entry: 'ramp',
    stepDown: 0.5,
    stepOverPct: 25,
    notes: `Unverified side milling example: ${surfaceSpeedMMin} m/min, ${mmPerTooth} mm/tooth. Check tool data, entry, coolant and machine limits before use.`,
  };
});

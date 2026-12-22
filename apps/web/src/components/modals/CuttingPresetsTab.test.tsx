import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { cuttingPresetSchema } from '@kmxcnc/cam-engine';
import { CuttingPresetsTab, validateRecipe } from './CuttingPresetsTab';

vi.mock('../../context/CncContext', () => ({ useCncRuntime: () => ({ pluginRegistry: {} }) }));

function render(process: 'mill' | 'laser') {
  const base = { material: 'Legacy brass', feedRate: 300 };
  const presets = [
    cuttingPresetSchema.parse({ ...base, id: 'm', name: 'Rough', machineName: 'Old mill',
      coating: 'TiAlN', operation: 'pocket' }),
    cuttingPresetSchema.parse({ ...base, id: 'l', name: 'Mark', processType: 'laser',
      materialGroup: true, laserPpi: 437, laserPowerPct: 37, passes: 3 }),
  ];
  return renderToStaticMarkup(<CuttingPresetsTab presets={presets} postProcessType={process}
    onChangePresets={vi.fn()} onStatus={vi.fn()} onError={vi.fn()} />);
}

it('shows stored names and cutter constraints without requiring a live library match', () => {
  const html = render('mill');
  for (const value of ['Legacy brass', 'Old mill', 'TiAlN']) {
    expect(html).toContain(`value="${value}"`);
  }
  expect(html).toContain('Search library');
  expect(html).toContain('New entry');
  expect(html).toContain('Material grade');
  expect(html).not.toMatch(/Tool number|>(Edit|Save|Cancel)<|unsaved/i);
  expect(html).not.toContain('Laser PPI');
});

it('selects a laser recipe without hiding milling recipes, and vice versa', () => {
  expect(render('mill')).toContain('>Mark<');
  const html = render('laser');
  expect(html).toContain('>Rough<');
  expect(html).toContain('Laser PPI');
  expect(html).toContain('value="437"');
  expect(html).toContain('value="37"');
  expect(html).toContain('Material group');
  expect(html).not.toContain('Tool number');
  expect(html).not.toContain('Spindle (RPM)');
});

it('rejects invalid inline edits and normalizes optional fields without losing laser settings', () => {
  const recipe = cuttingPresetSchema.parse({ id: 'l', name: 'Mark', material: 'Wood',
    materialGroup: true, processType: 'laser', feedRate: 300, laserPowerPct: 0, passes: 3 });
  for (const patch of [{ name: ' ' }, { material: '\t' }, { feedRate: 0 }, { passes: 1.5 }]) {
    expect(validateRecipe({ ...recipe, ...patch }).success).toBe(false);
  }
  expect(validateRecipe({ ...recipe, name: ' Fine mark ', machineName: ' ', coating: '' }))
    .toMatchObject({ success: true, data: { ...recipe, name: 'Fine mark', machineName: undefined, coating: undefined } });
});

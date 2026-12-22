import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { cuttingPresetSchema } from '@kmxcnc/cam-engine';
import { CuttingPresetsTab } from './CuttingPresetsTab';

vi.mock('../../context/CncContext', () => ({ useCncRuntime: () => ({ pluginRegistry: {} }) }));

function render(process: 'mill' | 'laser') {
  const base = { material: 'Legacy brass', feedRate: 300 };
  const presets = [
    cuttingPresetSchema.parse({ ...base, id: 'm', name: 'Rough', machineName: 'Old mill',
      toolNumber: 23, coating: 'TiAlN', operation: 'pocket' }),
    cuttingPresetSchema.parse({ ...base, id: 'l', name: 'Mark', processType: 'laser',
      laserPpi: 437, laserPowerPct: 37, passes: 3 }),
  ];
  return renderToStaticMarkup(<CuttingPresetsTab presets={presets} postProcessType={process}
    onChangePresets={vi.fn()} onStatus={vi.fn()} onError={vi.fn()} />);
}

it('shows stored names and cutter constraints without requiring a live library match', () => {
  const html = render('mill');
  for (const value of ['Legacy brass', 'Old mill', '23', 'TiAlN']) {
    expect(html).toContain(`value="${value}"`);
  }
  expect(html).toContain('Search library');
  expect(html).not.toContain('Laser PPI');
});

it('selects the filtered laser recipe and leaves its generic tool unassigned', () => {
  const html = render('laser');
  expect(html).toContain('Laser PPI');
  expect(html).toContain('value="437"');
  expect(html).toContain('value="37"');
  expect(html).not.toContain('value="23"');
  expect(html).not.toContain('Spindle (RPM)');
});

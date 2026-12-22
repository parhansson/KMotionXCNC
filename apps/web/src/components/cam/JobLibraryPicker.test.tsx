import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { PluginRegistry, type PluginMachiningDataProvider } from '@kmxcnc/plugin-sdk';
import { DEFAULT_MILL_PRESETS } from '@kmxcnc/cam-engine';
import { JobLibraryPicker, loadJobLibrary } from './JobLibraryPicker';
import { changeSetup, JobSetupDialog } from './JobSetupDialog';

function library(list: PluginMachiningDataProvider['list'], save?: PluginMachiningDataProvider['save']) {
  const registry = new PluginRegistry();
  registry.register({
    id: 'shop', name: 'Shop', version: '1',
    machiningDataProviders: [{
      id: 'db', name: 'Library', offline: false, kinds: ['material', 'machine', 'recipe'],
      writable: save ? ['machine'] : [], list, save,
    }],
  });
  return { registry, source: registry.getMachiningDataManifests()[0]! };
}

it('keeps offline snapshots, hides technical details and offers the library instead of inline CRUD', () => {
  const list = vi.fn(async () => []);
  const { registry } = library(list, vi.fn());
  const html = renderToStaticMarkup(<JobLibraryPicker registry={registry} paused={false} manage={vi.fn()} projectTools={[]} onChange={vi.fn()}
    setup={{ material: { pluginId: 'offline', providerId: 'old', name: 'Al', id: 'a', revision: '7', data: { group: 'N' } } }} />);
  expect(html).toContain('Al · offline/old/a · rev 7');
  expect(html).toContain('<details');
  expect(html).toContain('Manage Machine profile');
  expect(html).toContain('Add from library');
  expect(html).not.toContain('>List<');
  expect(html).not.toContain('New machine');
  expect(list).not.toHaveBeenCalled();
});

it('shows the current project T and name, without treating a number as a snapshot', () => {
  const { registry } = library(async () => []);
  const render = (number: number) => renderToStaticMarkup(<JobLibraryPicker registry={registry}
    paused={false} manage={vi.fn()} onChange={vi.fn()} setup={{ toolNumber: 7 }}
    projectTools={[{ number, name: 'Rougher', type: 'flat', diameter: 6, length: 30 }]} />);
  const html = render(7);
  expect(html).toContain('value="T7 · Rougher · Ø6');
  expect(html).toContain('>None<');
  expect(html).not.toContain('Source details');
  expect(html).not.toContain('Add from library');
  expect(render(8)).toContain('value="T7 · Missing"');
});

it('qualifies only milling recipes with the actual provider', async () => {
  const record = { id: 'a', name: 'A', revision: '4', pluginId: 'wrong', data: DEFAULT_MILL_PRESETS[0] };
  const { registry, source } = library(async () => [
    record, { ...record, id: 'b', data: { ...record.data, processType: 'laser' } },
  ]);
  expect(await loadJobLibrary(registry, source, 'recipe', new AbortController().signal))
    .toMatchObject([{ id: 'a', pluginId: 'shop', providerId: 'db' }]);
});

it('uses inline settings without a second save or cancel step', () => {
  const { registry } = library(async () => []);
  const apply = vi.fn();
  const job = { feedRate: 123, clearanceZ: 10 };
  const html = renderToStaticMarkup(<JobSetupDialog registry={registry} manage={vi.fn()} paused={false}
    projectTools={[]} onChange={apply} close={vi.fn()} value={{ job, workOrigin: 'cad', joinAdjacent: false,
      shortestPath: false, mirrorX: false, mirrorY: false }} />);
  expect(html).not.toContain('>Apply<');
  expect(html).not.toContain('>Cancel<');
  expect(html).toContain('Close Job Setup');
  expect(html).toContain('value="123"');
  const next = changeSetup(job, { recipe: { id: 'a', name: 'A', revision: '1', pluginId: 'p',
    providerId: 'lib', data: DEFAULT_MILL_PRESETS[0]! } });
  expect(next.feedRate).toBeUndefined();
  expect(next.clearanceZ).toBe(10);
  expect(job.feedRate).toBe(123);
  expect(apply).not.toHaveBeenCalled();
});

it('discards late results even if the provider ignores cancellation', async () => {
  const controller = new AbortController();
  const { registry, source } = library(async () => {
    controller.abort();
    return [];
  });
  await expect(loadJobLibrary(registry, source, 'material', controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
});

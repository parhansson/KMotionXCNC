import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { PluginRegistry, type PluginMachiningDataProvider } from '@kmxcnc/plugin-sdk';
import { DEFAULT_MILL_PRESETS } from '@kmxcnc/cam-engine';
import { JobLibraryPicker, loadJobLibrary } from './JobLibraryPicker';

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

it('shows disconnected snapshots without listing and respects per-kind write support', () => {
  const list = vi.fn(async () => []);
  const { registry } = library(list, vi.fn());
  const html = renderToStaticMarkup(<JobLibraryPicker registry={registry} revision={1} onChange={vi.fn()}
    setup={{ material: { pluginId: 'offline', providerId: 'old', name: 'Al', id: 'a', revision: '7', data: { group: 'N' } } }} />);
  expect(html).toContain('Al · offline/old/a · rev 7');
  expect(html).toContain('Clear material');
  expect(html).toContain('New machine');
  expect(html).not.toContain('New material');
  expect(list).not.toHaveBeenCalled();
});

it('qualifies only milling recipes with the actual provider', async () => {
  const record = { id: 'a', name: 'A', revision: '4', pluginId: 'wrong', data: DEFAULT_MILL_PRESETS[0] };
  const { registry, source } = library(async () => [
    record, { ...record, id: 'b', data: { ...record.data, processType: 'laser' } },
  ]);
  expect(await loadJobLibrary(registry, source, 'recipe', new AbortController().signal))
    .toMatchObject([{ id: 'a', pluginId: 'shop', providerId: 'db' }]);
});

it('validates limits before writing and reloads the provider revision', async () => {
  const save = vi.fn(async (_kind: string, _record: unknown) => {});
  const { registry, source } = library(async () => [{ ...(save.mock.calls[0]![1] as object), revision: 'server' }], save);
  const draft = new FormData();
  for (const [key, value] of Object.entries({ name: 'Router', minRpm: '500', maxRpm: '400', maxFeed: '800', coolant: 'mist' })) {
    draft.set(key, value);
  }
  const load = () => loadJobLibrary(registry, source, 'machine', new AbortController().signal, draft);
  await expect(load()).rejects.toThrow();
  expect(save).not.toHaveBeenCalled();
  draft.set('maxRpm', '6000');
  expect(await load()).toMatchObject([{ revision: 'server', data: { maxRpm: 6000, coolant: ['mist'] } }]);
});

it('discards late results even if the provider ignores cancellation', async () => {
  const controller = new AbortController();
  const { registry, source } = library(async () => {
    controller.abort();
    return [];
  });
  await expect(loadJobLibrary(registry, source, 'material', controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
});

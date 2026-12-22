import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { ExternalPluginsPanel } from './ExternalPluginsModal';

vi.mock('../../context/CncContext', () => ({
  useCncRuntime: () => ({
    pluginRegistry: { isPluginLoaded: () => true },
    builtinPlugins: [{ id: 'shop', name: 'Offline library', source: 'builtin',
      kinds: ['machiningData'], url: 'builtin:shop' }],
    discoveredExternalPlugins: [], externalPlugins: [],
  }),
}));

it('lists built-in machining data in settings without an external URL or removal action', () => {
  const html = renderToStaticMarkup(<ExternalPluginsPanel />);
  expect(html).toContain('Machining Data');
  expect(html).toContain('Offline library');
  expect(html).toContain('Built-in');
  expect(html).not.toContain('lucide-trash');
});

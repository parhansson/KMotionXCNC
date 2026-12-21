import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { PluginKinematicsManifest, WithPluginId } from '@kmxcnc/plugin-sdk';
import { KinematicsSelector } from './KinematicsSelector';

const model: WithPluginId<PluginKinematicsManifest> = {
  pluginId: 'offline', id: 'test', label: 'Offline model', shortLabel: 'Test',
  category: 'custom', description: 'Offline geometry',
  parameterDefs: [{ key: 'reach', label: 'Reach', defaultValue: 125, unit: 'mm', description: 'Arm length' }],
  capabilities: {
    toolPose: true, links: true, input: 'workpiece-tip', simultaneousAxes: 2,
    axes: [{ name: 'x', kind: 'linear', target: 'tool' }, { name: 'b', kind: 'rotary', target: 'head' }],
  },
};

describe('offline kinematics selection', () => {
  it('renders without a machine provider and keeps provider-qualified selection after reorder', () => {
    const other = { ...model, pluginId: 'other', label: 'Other model', description: 'Wrong provider' };
    for (const models of [[other, model], [model, other]]) {
      const html = renderToStaticMarkup(
        <KinematicsSelector label="Preview" models={models} value={model} onChange={vi.fn()} />,
      );
      expect(html).toContain('Offline geometry');
      expect(html).not.toContain('Wrong provider');
      expect(html).toContain('B (rotary, head)');
      expect(html).toContain('2 simultaneous axes');
      expect(html).toContain('Reach: 125 mm');
    }
  });

  it('reports an absent provider rather than picking a same-named model', () => {
    const onChange = vi.fn();
    const html = renderToStaticMarkup(
      <KinematicsSelector label="Preview" models={[model]} value={{ pluginId: 'gone', id: 'test' }} onChange={onChange} />,
    );
    expect(html).toContain('Model unavailable: gone/test');
    expect(html).not.toContain('Offline geometry');
    expect(onChange).not.toHaveBeenCalled();
  });
});

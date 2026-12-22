import { expect, it } from 'vitest';
import { toolScope, toolTarget, withoutDeletedTool } from './library-target';

it.each(['project', 'global'] as const)('only clears a deleted %s job tool by source and number', scope => {
  const tool = { ...toolTarget(scope, 7), name: 'Cutter', revision: '1',
    data: { number: 7, type: 'flat' as const, diameter: 6, length: 30 } };
  const setup = { tool };
  expect(toolScope(tool)).toBe(scope);
  expect(withoutDeletedTool(setup, scope, 8)).toBe(setup);
  expect(withoutDeletedTool(setup, scope === 'project' ? 'global' : 'project', 7)).toBe(setup);
  expect(withoutDeletedTool(setup, scope, 7)).toEqual({});
  const remote = { tool: { ...tool, pluginId: 'remote' } };
  expect(withoutDeletedTool(remote, scope, 7)).toBe(remote);
});

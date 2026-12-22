import type { MachiningSetup } from '@kmxcnc/igm';

export type LibraryTarget = { pluginId: string; providerId: string; id: string };
export type LibraryScope = 'project' | 'global';

export function toolTarget(scope: LibraryScope, number: number): LibraryTarget {
  return scope === 'project'
    ? { pluginId: 'project', providerId: 'tools', id: String(number) }
    : { pluginId: 'local-machining-data', providerId: 'local', id: String(number) };
}

export function toolScope(target: LibraryTarget): LibraryScope | undefined {
  return (['project', 'global'] as const).find(scope => {
    const source = toolTarget(scope, 0);
    return target.pluginId === source.pluginId && target.providerId === source.providerId;
  });
}

export function withoutDeletedTool(setup: MachiningSetup | undefined, scope: LibraryScope, number: number) {
  if (!setup?.tool || toolScope(setup.tool) !== scope || setup.tool.id !== String(number)) return setup;
  const { tool, ...rest } = setup;
  return rest;
}

import type { IgmTool, PendingTool, ToolDefinition } from '@kmxcnc/igm';

export type LibraryTarget = { pluginId: string; providerId: string; id: string };
export type LibraryScope = 'project' | 'global';

export function projectToolTarget(number: number): LibraryTarget {
  return { pluginId: 'project', providerId: 'tools', id: String(number) };
}

export function definitionOf(tool: ToolDefinition & { number?: number }): ToolDefinition {
  const { number, id, definedInProgram, xOffset, yOffset, feedTime, feedDist, ...definition } = tool;
  return structuredClone(definition);
}

export function assignDefinition(number: number, definition: ToolDefinition): IgmTool {
  if (!Number.isSafeInteger(number) || number < 1) throw new Error('Invalid project tool number');
  return { ...definitionOf(definition), number };
}

export function mismatches(slot: PendingTool, def: ToolDefinition) {
  return (['type', 'diameter', 'length'] as const).filter(key =>
    slot[key] !== undefined && slot[key] !== def[key]);
}

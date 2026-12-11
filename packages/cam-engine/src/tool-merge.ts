import type { IgmTool } from '@kmxcnc/igm';

export interface MergeToolTablesOptions {
  /** Tools parsed from the NC program (both inferred placeholders and explicit `TOOL DEF`). */
  parsedTools?: readonly IgmTool[];
  /** Machine tool table (e.g. `Default.tbl`). */
  machineTools?: readonly IgmTool[];
  /** Per-operation tools resolved by CAM compilation (e.g. auto-assigned `T1`/`T2`). */
  compiledTools?: readonly IgmTool[];
}

/**
 * Merges tool definitions using a deterministic 4-level priority (lowest -> highest):
 * 1. Inferred placeholders from parsed NC code (`!tool.definedInProgram`, e.g. guessed Ø6 on bare `TOOL CALL` / `T<n>`)
 * 2. Machine tool table (`Default.tbl`)
 * 3. Per-operation resolved tools compiled by CAM (`optimizedIgm.tools`)
 * 4. Explicit program declarations (`tool.definedInProgram`, e.g. Heidenhain `TOOL DEF <n> L... R...`)
 */
export function mergeToolTables(options: MergeToolTablesOptions): IgmTool[] {
  const { parsedTools = [], machineTools = [], compiledTools = [] } = options;
  const merged = new Map<number, IgmTool>();

  for (const tool of parsedTools) {
    if (!tool.definedInProgram) {
      merged.set(tool.number, { ...tool });
    }
  }
  for (const tool of machineTools) {
    merged.set(tool.number, { ...tool });
  }
  for (const tool of compiledTools) {
    merged.set(tool.number, { ...tool });
  }
  for (const tool of parsedTools) {
    if (tool.definedInProgram) {
      merged.set(tool.number, { ...tool });
    }
  }

  return Array.from(merged.values()).sort((a, b) => a.number - b.number);
}

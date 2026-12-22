import type { IgmDocument, IgmTool } from '@kmxcnc/igm';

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
      const prev = merged.get(tool.number);
      merged.set(tool.number, {
        ...(prev?.shapeFile ? { shapeFile: prev.shapeFile } : {}),
        ...(prev?.shapeTransform ? { shapeTransform: prev.shapeTransform } : {}),
        ...(prev?.holder ? { holder: prev.holder } : {}),
        ...(prev?.cornerRadius !== undefined ? { cornerRadius: prev.cornerRadius } : {}),
        ...(prev?.tipAngleDeg !== undefined ? { tipAngleDeg: prev.tipAngleDeg } : {}),
        ...(prev?.headHeight !== undefined ? { headHeight: prev.headHeight } : {}),
        ...(prev?.neckDiameter !== undefined ? { neckDiameter: prev.neckDiameter } : {}),
        ...(prev?.neckLength !== undefined ? { neckLength: prev.neckLength } : {}),
        ...(prev?.shankDiameter !== undefined ? { shankDiameter: prev.shankDiameter } : {}),
        ...(prev?.centerCutting !== undefined ? { centerCutting: prev.centerCutting } : {}),
        ...tool,
        // Heidenhain TOOL DEF only specifies L & R (never cutter shape), so keep non-flat
        // cutter type from compiled/machine tool when the parsed TOOL DEF defaulted to 'flat'.
        ...(tool.type === 'flat' && prev?.type && prev.type !== 'flat' ? { type: prev.type } : {}),
      });
    }
  }

  return Array.from(merged.values()).sort((a, b) => a.number - b.number);
}

/**
 * Extracts all tools referenced by an imported `IgmDocument` (both `doc.tools` and any
 * `seg.toolNumber` referenced on segments, even when the source dialect only provides tool
 * numbers without diameter/length). For tools lacking explicit program geometry, optionally
 * enriches dimensions/metadata from `fallbackMachineTools` when a matching slot exists.
 */
export function extractDocumentTools(
  doc: IgmDocument,
  fallbackMachineTools: readonly IgmTool[] = [],
): IgmTool[] {
  const fallbackByNum = new Map<number, IgmTool>();
  for (const t of fallbackMachineTools) {
    fallbackByNum.set(t.number, t);
  }

  const byNum = new Map<number, IgmTool>();

  for (const tool of doc.tools ?? []) {
    const num = Math.trunc(tool.number);
    if (!Number.isFinite(num) || num <= 0) continue;
    const machineMatch = fallbackByNum.get(num);
    if (!tool.definedInProgram && machineMatch) {
      byNum.set(num, { ...machineMatch, number: num });
    } else {
      byNum.set(num, {
        ...(machineMatch?.shapeFile ? { shapeFile: machineMatch.shapeFile } : {}),
        ...(machineMatch?.shapeTransform ? { shapeTransform: machineMatch.shapeTransform } : {}),
        ...(machineMatch?.holder ? { holder: machineMatch.holder } : {}),
        ...tool,
        ...(tool.type === 'flat' && (machineMatch?.type === 'tslot' || machineMatch?.type === 'dovetail')
          ? { type: machineMatch.type, neckDiameter: machineMatch.neckDiameter, headHeight: machineMatch.headHeight,
              neckLength: machineMatch.neckLength, shankDiameter: machineMatch.shankDiameter,
              centerCutting: machineMatch.centerCutting } : {}),
        number: num,
        diameter: tool.diameter > 0 ? tool.diameter : (machineMatch?.diameter ?? 6),
        length: tool.length > 0 ? tool.length : (machineMatch?.length ?? 40),
      });
    }
  }

  for (const layer of doc.layers) {
    for (const seg of layer.segments) {
      const rawNum = seg.toolNumber;
      if (rawNum === undefined || !Number.isFinite(rawNum)) continue;
      const num = Math.trunc(rawNum);
      if (num <= 0 || byNum.has(num)) continue;
      const machineMatch = fallbackByNum.get(num);
      if (machineMatch) {
        byNum.set(num, { ...machineMatch, number: num });
      } else {
        byNum.set(num, {
          number: num,
          type: 'flat',
          diameter: 6,
          length: 40,
          name: `Tool T${num}`,
        });
      }
    }
  }

  return Array.from(byNum.values()).sort((a, b) => a.number - b.number);
}

export interface ToolSyncMismatch {
  toolNumber: number;
  programTool: IgmTool;
  machineTool: IgmTool;
  diameterDiffMm: number;
}

export interface ToolTableSyncReport {
  missingInMachine: IgmTool[];
  mismatches: ToolSyncMismatch[];
}

/**
 * Compares tools required by a program against the machine's `Default.tbl`.
 */
export function compareToolTables(
  programTools: readonly IgmTool[],
  machineTools: readonly IgmTool[],
  diameterToleranceMm = 0.05,
): ToolTableSyncReport {
  const machineByNum = new Map<number, IgmTool>();
  for (const t of machineTools) {
    machineByNum.set(t.number, t);
  }

  const missingInMachine: IgmTool[] = [];
  const mismatches: ToolSyncMismatch[] = [];

  for (const pt of programTools) {
    const mt = machineByNum.get(pt.number);
    if (!mt) {
      missingInMachine.push(pt);
      continue;
    }
    const diff = Math.abs((pt.diameter ?? 0) - (mt.diameter ?? 0));
    if (pt.diameter > 0 && mt.diameter > 0 && diff > diameterToleranceMm) {
      mismatches.push({
        toolNumber: pt.number,
        programTool: pt,
        machineTool: mt,
        diameterDiffMm: diff,
      });
    }
  }

  return { missingInMachine, mismatches };
}

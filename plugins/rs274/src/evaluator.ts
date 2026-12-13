import type { ArcPlane, IgmDocument } from '@kmxcnc/igm';
import { evaluateIgmProgram } from '@kmxcnc/cam-engine';
import { formatStockGcodeComment } from './parser';
import { parseGcodeToProgram } from './to-program';

export { formatStockGcodeComment };

export interface GcodeParseOptions {
  /** Initial unit mode before G20/G21 is seen (default: 'mm'). */
  defaultUnits?: 'mm' | 'in';
  /** Initial arc plane before G17/G18/G19 is seen (default: 'XY'). */
  defaultPlane?: ArcPlane;
  /** Skip lines starting with '/' (block delete). Default: false. */
  blockDelete?: boolean;
  /** Layer id/name for generated segments (default: 'gcode'). */
  layerId?: string;
  /** Maximum total executed blocks/cycle iterations to guard against infinite loops (default: 10_000). */
  maxIterations?: number;
  /** Maximum subroutine M98 call stack depth (default: 32). */
  maxCallDepth?: number;
  /** Optional initial RS274 `#`-parameter values. */
  initialParams?: Record<number, number>;
}

/**
 * Evaluates RS274NGC G-code into a canonical `mm` `IgmDocument` via the unified
 * `parseRs274ToAst -> rs274AstToProgram -> evaluateIgmProgram` pipeline.
 */
export function parseGcodeToIgm(
  gcodeText: string,
  options: GcodeParseOptions = {},
): IgmDocument {
  const program = parseGcodeToProgram(gcodeText, {
    defaultUnits: options.defaultUnits,
    defaultPlane: options.defaultPlane,
    blockDelete: options.blockDelete,
  });

  const initialParams = options.initialParams
    ? Object.fromEntries(
        Object.entries(options.initialParams).map(([k, v]) => [String(k), v]),
      )
    : undefined;

  const evaluated = evaluateIgmProgram(program, {
    layerId: options.layerId ?? 'gcode',
    maxIterations: options.maxIterations,
    maxCallDepth: options.maxCallDepth,
    initialParams,
  });

  if (evaluated.warnings.length > 0) {
    evaluated.document.metadata = {
      ...(evaluated.document.metadata ?? {}),
      warnings: evaluated.warnings,
    };
  }

  return evaluated.document;
}

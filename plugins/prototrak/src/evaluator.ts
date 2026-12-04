import type { IgmDocument } from '@kmxcnc/igm';
import { evaluateIgmProgram } from '@kmxcnc/cam-engine';
import type { PrototrakProgram } from './ast.js';
import { prototrakAstToProgram } from './program-bridge.js';

export interface PrototrakEvaluateResult {
  document: IgmDocument;
  warnings: string[];
}

/**
 * Evaluates a parsed ProtoTRAK MX3 AST into a canonical flat 3D `IgmDocument` (in mm)
 * via the shared `IgmProgram` evaluator, preserving bidirectional `sourceRef` line numbers.
 */
export function evaluatePrototrakToIgm(ast: PrototrakProgram): PrototrakEvaluateResult {
  const program = prototrakAstToProgram(ast);
  const evalRes = evaluateIgmProgram(program, { layerId: 'prototrak' });
  const warnings = Array.from(
    new Set([...(program.warnings ?? []), ...evalRes.warnings]),
  );
  return {
    document: evalRes.document,
    warnings,
  };
}

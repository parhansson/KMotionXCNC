import type { IgmDocument } from '@kmxcnc/igm';
import { evaluateIgmProgram } from '@kmxcnc/cam-engine';
import type { PrototrakProgram } from './ast.js';
import { prototrakAstToProgram } from './program-bridge.js';

export interface PrototrakEvaluateResult {
  document: IgmDocument;
  warnings: string[];
}

function validatePrototrakAst(ast: PrototrakProgram): string[] {
  const warnings: string[] = [];
  let hasFeed = false;
  let warnedMissingFeed = false;

  for (const stmt of ast.statements) {
    if (stmt.type === 'mill') {
      if (stmt.feed !== undefined) {
        if (stmt.feed <= 0) {
          warnings.push(`Line ${stmt.line}: ProtoTRAK invalid feed rate (F <= 0).`);
        } else {
          hasFeed = true;
        }
      } else if (!stmt.rapid && !hasFeed && !warnedMissingFeed) {
        warnedMissingFeed = true;
        warnings.push(`Line ${stmt.line}: ProtoTRAK missing feed rate (F) on cutting move.`);
      }
    } else if (stmt.type === 'arc') {
      if (stmt.feed !== undefined) {
        if (stmt.feed <= 0) {
          warnings.push(`Line ${stmt.line}: ProtoTRAK invalid feed rate (F <= 0).`);
        } else {
          hasFeed = true;
        }
      } else if (!hasFeed && !warnedMissingFeed) {
        warnedMissingFeed = true;
        warnings.push(`Line ${stmt.line}: ProtoTRAK missing feed rate (F) on arc move.`);
      }

      if (
        stmt.radius === undefined &&
        stmt.xCenter === undefined &&
        stmt.yCenter === undefined
      ) {
        warnings.push(`Line ${stmt.line}: ProtoTRAK arc missing center (XC/YC or I/J) or radius.`);
      } else if (stmt.radius !== undefined && Math.abs(stmt.radius) < 1e-6) {
        warnings.push(`Line ${stmt.line}: ProtoTRAK zero radius arc.`);
      }
    }
  }

  return warnings;
}

/**
 * Evaluates a parsed ProtoTRAK MX3 AST into a canonical flat 3D `IgmDocument` (in mm)
 * via the shared `IgmProgram` evaluator, preserving bidirectional `sourceRef` line numbers.
 */
export function evaluatePrototrakToIgm(ast: PrototrakProgram): PrototrakEvaluateResult {
  const program = prototrakAstToProgram(ast);
  const evalRes = evaluateIgmProgram(program, { layerId: 'prototrak' });
  const astWarnings = validatePrototrakAst(ast);
  const warnings = Array.from(
    new Set([...(program.warnings ?? []), ...astWarnings, ...evalRes.warnings]),
  );
  return {
    document: evalRes.document,
    warnings,
  };
}

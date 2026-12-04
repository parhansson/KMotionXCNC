import { documentToFlatProgram } from '@kmxcnc/igm';
import { emitRs274FromProgram } from '@kmxcnc/plugin-rs274';
import type { PrototrakProgram } from './ast.js';
import { evaluatePrototrakToIgm } from './evaluator.js';
import { prototrakAstToProgram } from './program-bridge.js';

export type PrototrakTranspileMode = 'structured' | 'flattened';

export interface PrototrakTranspileOptions {
  mode?: PrototrakTranspileMode;
  fractionalDigits?: number;
}

export interface PrototrakTranspileResult {
  gcode: string;
  lineMap: Record<number, number>;
  requestedMode: PrototrakTranspileMode;
  usedMode: PrototrakTranspileMode;
  fellBack: boolean;
  warnings: string[];
}

/**
 * Compiles a parsed ProtoTRAK MX3 AST to KMotionX RS274 G-code with bidirectional line mapping.
 * - `'structured'` (default): preserves drilling cycles (`G81`/`G83`), tool changes, radius comp, and arcs.
 * - `'flattened'`: evaluates to canonical IGM first and emits flat linear/arc RS274 G-code.
 */
export function transpilePrototrakToGcode(
  ast: PrototrakProgram,
  options: PrototrakTranspileOptions = {},
): PrototrakTranspileResult {
  const requestedMode: PrototrakTranspileMode =
    options.mode === 'flattened' ? 'flattened' : 'structured';

  if (requestedMode === 'flattened') {
    const evaluated = evaluatePrototrakToIgm(ast);
    const flatProg = documentToFlatProgram(evaluated.document, ast.name);
    const emitted = emitRs274FromProgram(flatProg, {
      ...(options.fractionalDigits !== undefined
        ? { fractionalDigits: options.fractionalDigits }
        : {}),
    });
    return {
      gcode: emitted.code,
      lineMap: emitted.lineMap,
      requestedMode,
      usedMode: 'flattened',
      fellBack: false,
      warnings: Array.from(new Set([...evaluated.warnings, ...emitted.warnings])),
    };
  }

  const program = prototrakAstToProgram(ast);
  const emitted = emitRs274FromProgram(program, {
    ...(options.fractionalDigits !== undefined
      ? { fractionalDigits: options.fractionalDigits }
      : {}),
  });
  return {
    gcode: emitted.code,
    lineMap: emitted.lineMap,
    requestedMode,
    usedMode: 'structured',
    fellBack: false,
    warnings: Array.from(new Set([...(program.warnings ?? []), ...emitted.warnings])),
  };
}

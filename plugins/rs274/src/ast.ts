import type { IgmExpr } from '@kmxcnc/igm';

/** A single RS274NGC address word (e.g. `G1`, `X10`, `Y[#100+5]`, `F300`). */
export interface Rs274Word {
  /** Uppercase address letter (`G`, `M`, `X`, `Y`, `Z`, `A`, `B`, `C`, `U`, `V`, `I`, `J`, `K`, `R`, `F`, `S`, `T`, `P`, `Q`, `L`, `D`, `H`, ...). */
  letter: string;
  /** Parsed expression value (literal number, `#param`, or arithmetic/trig expression). */
  expr: IgmExpr;
}

/**
 * Typed AST block representing a single meaningful line of an RS274NGC G-code program.
 */
export type Rs274Block =
  | {
      type: 'sub_header';
      /** Subroutine number (from `O<n>`). */
      id: number;
      /** 1-based source line number. */
      line: number;
      lineNumber?: number;
      blockDelete?: boolean;
    }
  | {
      type: 'param_assign';
      /** Parameter index (from `#<n> = <expr>`). */
      target: number;
      expr: IgmExpr;
      /** 1-based source line number. */
      line: number;
      lineNumber?: number;
      blockDelete?: boolean;
    }
  | {
      type: 'words';
      words: Rs274Word[];
      /** 1-based source line number. */
      line: number;
      lineNumber?: number;
      blockDelete?: boolean;
    };

/**
 * Parsed RS274NGC program AST.
 * Produced by `parseRs274ToAst(...)` and consumed by `rs274AstToProgram(...)`.
 */
export interface Rs274Program {
  name?: string;
  blocks: Rs274Block[];
  /** Raw `(STOCK/...)` comment lines preserved for unit-aware stock resolution during lowering. */
  rawStockLines: Array<{ line: number; rawLine: string }>;
  warnings: string[];
}

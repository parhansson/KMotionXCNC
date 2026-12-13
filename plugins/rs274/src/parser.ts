import {
  type IgmExpr,
  type IgmMathFn,
  type IgmStock,
  numExpr,
} from '@kmxcnc/igm';
import type { Rs274Block, Rs274Program, Rs274Word } from './ast';

const MM_PER_INCH = 25.4;
const NUMBER_RE = /^(?:\d+\.?\d*|\.\d+)(?:E[+-]?\d+)?/i;
const INT_RE = /^\d+/;

export interface Rs274AstParseOptions {
  /** Skip lines starting with '/' (block delete). Default: false. */
  blockDelete?: boolean;
  /** Optional program name stored on the AST root. */
  programName?: string;
}

/** Strips parenthesized `( ... )` and semicolon `; ...` comments from a G-code line. */
export function stripComments(line: string): string {
  let out = '';
  let depth = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line.charAt(i);
    if (ch === ';') break;
    if (ch === '(') {
      depth += 1;
      continue;
    }
    if (ch === ')') {
      if (depth > 0) depth -= 1;
      continue;
    }
    if (depth === 0) out += ch;
  }
  return out;
}

/**
 * Parses a KMotionX / CAM `(STOCK/BLOCK, ...)` or `(STOCK/CYLINDER, ...)` comment
 * into canonical `mm` `IgmStock` using the given `unitScale` (`1` for mm, `25.4` for inches).
 */
export function parseStockComment(rawLine: string, unitScale: number): IgmStock | null {
  const mBlock = rawLine.match(
    /\(\s*STOCK\/BLOCK\s*,\s*([+-]?\d*\.?\d+)\s*,\s*([+-]?\d*\.?\d+)\s*,\s*([+-]?\d*\.?\d+)\s*,\s*([+-]?\d*\.?\d+)\s*,\s*([+-]?\d*\.?\d+)\s*,\s*([+-]?\d*\.?\d+)\s*\)/i,
  );
  if (mBlock) {
    const nz = (v: number): number => (Object.is(v, -0) ? 0 : v);
    const dx = Number(mBlock[1]) * unitScale;
    const dy = Number(mBlock[2]) * unitScale;
    const dz = Number(mBlock[3]) * unitScale;
    const ox = Number(mBlock[4]) * unitScale;
    const oy = Number(mBlock[5]) * unitScale;
    const oz = Number(mBlock[6]) * unitScale;
    return {
      type: 'box',
      min: { x: nz(-ox), y: nz(-oy), z: nz(-oz) },
      max: { x: nz(dx - ox), y: nz(dy - oy), z: nz(dz - oz) },
    };
  }
  const mCyl = rawLine.match(
    /\(\s*STOCK\/CYLINDER\s*,\s*([+-]?\d*\.?\d+)\s*,\s*([+-]?\d*\.?\d+)\s*,\s*([+-]?\d*\.?\d+)\s*,\s*([+-]?\d*\.?\d+)\s*,\s*([+-]?\d*\.?\d+)\s*(?:,\s*([XYZ]))?\s*\)/i,
  );
  if (mCyl) {
    const dia = Number(mCyl[1]) * unitScale;
    const height = Number(mCyl[2]) * unitScale;
    const cx = Number(mCyl[3]) * unitScale;
    const cy = Number(mCyl[4]) * unitScale;
    const cz = Number(mCyl[5]) * unitScale;
    const axis = ((mCyl[6] ?? 'Z').toUpperCase() as 'X' | 'Y' | 'Z');
    return {
      type: 'cylinder',
      center: { x: cx, y: cy, z: cz },
      radius: Math.abs(dia) / 2,
      height: Math.abs(height),
      axis,
    };
  }
  return null;
}

function fmtStockNum(v: number): string {
  const rounded = Math.round(v * 1000) / 1000;
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

/**
 * Formats an `IgmStock` (`box` or `cylinder`) into a KMotionX-safe RS274
 * `(STOCK/BLOCK, ...)` or `(STOCK/CYLINDER, ...)` comment line.
 */
export function formatStockGcodeComment(
  stock: Extract<IgmStock, { type: 'box' | 'cylinder' }>,
  unit: 'mm' | 'in' = 'mm',
): string {
  const scale = unit === 'in' ? 1 / MM_PER_INCH : 1;
  if (stock.type === 'box') {
    const w = (stock.max.x - stock.min.x) * scale;
    const d = (stock.max.y - stock.min.y) * scale;
    const h = (stock.max.z - stock.min.z) * scale;
    const ox = -stock.min.x * scale;
    const oy = -stock.min.y * scale;
    const oz = -stock.min.z * scale;
    return `(STOCK/BLOCK, ${fmtStockNum(w)}, ${fmtStockNum(d)}, ${fmtStockNum(h)}, ${fmtStockNum(ox)}, ${fmtStockNum(oy)}, ${fmtStockNum(oz)})`;
  }
  const dia = stock.radius * 2 * scale;
  const h = stock.height * scale;
  const cx = stock.center.x * scale;
  const cy = stock.center.y * scale;
  const zTop = (stock.center.z + (stock.axis === 'Z' ? stock.height / 2 : 0)) * scale;
  const axisSuffix = stock.axis !== 'Z' ? `, ${stock.axis}` : '';
  return `(STOCK/CYLINDER, ${fmtStockNum(dia)}, ${fmtStockNum(h)}, ${fmtStockNum(cx)}, ${fmtStockNum(cy)}, ${fmtStockNum(zTop)}${axisSuffix})`;
}

/**
 * Recursive-descent RS274NGC expression parser returning an `IgmExpr` AST.
 */
export class Rs274ExprParser {
  private pos = 0;

  constructor(private readonly src: string) {}

  get position(): number {
    return this.pos;
  }

  private skipWs(): void {
    while (this.pos < this.src.length && /\s/.test(this.src.charAt(this.pos))) {
      this.pos += 1;
    }
  }

  private peek(): string {
    this.skipWs();
    return this.src.charAt(this.pos);
  }

  parseValue(): IgmExpr | null {
    this.skipWs();
    const ch = this.peek();
    if (!ch) return null;

    if (ch === '[') {
      this.pos += 1;
      const expr = this.parseAddSub();
      if (this.peek() === ']') this.pos += 1;
      return expr;
    }
    if (ch === '+') {
      this.pos += 1;
      const inner = this.parseValue();
      return inner ? { type: 'unary', op: '+', operand: inner } : null;
    }
    if (ch === '-') {
      this.pos += 1;
      const inner = this.parseValue();
      if (!inner) return null;
      return inner.type === 'number'
        ? numExpr(-inner.value)
        : { type: 'unary', op: '-', operand: inner };
    }
    if (ch === '#') {
      this.pos += 1;
      this.skipWs();
      const m = this.src.slice(this.pos).match(INT_RE);
      if (m) {
        this.pos += m[0].length;
        return { type: 'param', id: Number(m[0]) };
      }
      return null;
    }
    const numMatch = this.src.slice(this.pos).match(NUMBER_RE);
    if (numMatch) {
      this.pos += numMatch[0].length;
      return numExpr(Number(numMatch[0]));
    }
    return null;
  }

  parseAddSub(): IgmExpr {
    let left = this.parseMulDiv();
    while (true) {
      const ch = this.peek();
      if (ch === '+' || ch === '-') {
        this.pos += 1;
        const right = this.parseMulDiv();
        left = { type: 'binary', op: ch, left, right };
      } else {
        break;
      }
    }
    return left;
  }

  private parseMulDiv(): IgmExpr {
    let left = this.parsePow();
    while (true) {
      this.skipWs();
      const rest = this.src.slice(this.pos);
      if (rest.startsWith('MOD')) {
        this.pos += 3;
        const right = this.parsePow();
        left = { type: 'binary', op: 'mod', left, right };
      } else {
        const ch = this.peek();
        if (ch === '*' || ch === '/') {
          this.pos += 1;
          const right = this.parsePow();
          left = { type: 'binary', op: ch, left, right };
        } else {
          break;
        }
      }
    }
    return left;
  }

  private parsePow(): IgmExpr {
    let left = this.parseUnary();
    this.skipWs();
    if (this.src.slice(this.pos, this.pos + 2) === '**') {
      this.pos += 2;
      const right = this.parseUnary();
      left = { type: 'binary', op: 'pow', left, right };
    }
    return left;
  }

  private parseUnary(): IgmExpr {
    const ch = this.peek();
    if (ch === '+') {
      this.pos += 1;
      return this.parseUnary();
    }
    if (ch === '-') {
      this.pos += 1;
      const operand = this.parseUnary();
      return operand.type === 'number'
        ? numExpr(-operand.value)
        : { type: 'unary', op: '-', operand };
    }
    return this.parsePrimary();
  }

  private parsePrimary(): IgmExpr {
    this.skipWs();
    const ch = this.peek();
    if (ch === '[') {
      this.pos += 1;
      const inner = this.parseAddSub();
      if (this.peek() === ']') this.pos += 1;
      return inner;
    }
    if (ch === '#') {
      this.pos += 1;
      const m = this.src.slice(this.pos).match(INT_RE);
      if (m) {
        this.pos += m[0].length;
        return { type: 'param', id: Number(m[0]) };
      }
      return numExpr(0);
    }

    const fnMatch = this.src
      .slice(this.pos)
      .match(/^(ASIN|ACOS|ATAN|SQRT|ROUND|SIN|COS|TAN|ABS|FIX|FUP)\s*\[/i);
    if (fnMatch) {
      const fnName = fnMatch[1]!.toUpperCase();
      this.pos += fnMatch[0].length;
      const arg1 = this.parseAddSub();
      if (this.peek() === ']') this.pos += 1;

      if (fnName === 'ATAN' && this.peek() === '/') {
        this.pos += 1;
        if (this.peek() === '[') {
          this.pos += 1;
          const arg2 = this.parseAddSub();
          if (this.peek() === ']') this.pos += 1;
          return { type: 'call', fn: 'atan', args: [arg1, arg2] };
        }
      }

      const fnMap: Record<string, IgmMathFn> = {
        SIN: 'sin',
        COS: 'cos',
        TAN: 'tan',
        ASIN: 'asin',
        ACOS: 'acos',
        ATAN: 'atan',
        SQRT: 'sqrt',
        ABS: 'abs',
        ROUND: 'round',
        FIX: 'floor',
        FUP: 'ceil',
      };
      return { type: 'call', fn: fnMap[fnName] ?? 'abs', args: [arg1] };
    }

    const numMatch = this.src.slice(this.pos).match(NUMBER_RE);
    if (numMatch) {
      this.pos += numMatch[0].length;
      return numExpr(Number(numMatch[0]));
    }

    return numExpr(0);
  }
}

export function parseWordsWithExpr(line: string): Rs274Word[] {
  const words: Rs274Word[] = [];
  let i = 0;
  while (i < line.length) {
    while (i < line.length && /\s/.test(line.charAt(i))) i += 1;
    if (i >= line.length) break;

    const ch = line.charAt(i);
    if (ch >= 'A' && ch <= 'Z') {
      i += 1;
      const sub = line.slice(i);
      const parser = new Rs274ExprParser(sub);
      const expr = parser.parseValue();
      if (expr) {
        words.push({ letter: ch, expr });
        i += parser.position;
      }
    } else {
      i += 1;
    }
  }
  return words;
}

/**
 * Parses RS274NGC G-code text into a structured `Rs274Program` AST.
 */
export function parseRs274ToAst(
  gcodeText: string,
  options: Rs274AstParseOptions = {},
): Rs274Program {
  const skipBlockDelete = options.blockDelete ?? false;
  const lines = gcodeText.split(/\r?\n/);
  const blocks: Rs274Block[] = [];
  const rawStockLines: Array<{ line: number; rawLine: string }> = [];
  const warnings: string[] = [];

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx] ?? '';
    const lineNum = idx + 1;

    if (/STOCK\//i.test(rawLine)) {
      rawStockLines.push({ line: lineNum, rawLine });
    }

    const trimmed = rawLine.trim();
    if (!trimmed || trimmed === '%') continue;

    const isBlockDelete = trimmed.startsWith('/');
    if (isBlockDelete && skipBlockDelete) continue;

    const cleaned = stripComments(isBlockDelete ? trimmed.slice(1) : trimmed)
      .toUpperCase()
      .trim();
    if (!cleaned) continue;

    let lineNumber: number | undefined;
    let body = cleaned;
    const nMatch = body.match(/^N(\d+)\s*/);
    if (nMatch) {
      lineNumber = Number(nMatch[1]);
      body = body.slice(nMatch[0].length);
    }
    if (!body) continue;

    // Subroutine header: O<n>
    const subMatch = body.match(/^O\s*(\d+)\b/);
    if (subMatch) {
      blocks.push({
        type: 'sub_header',
        id: Number(subMatch[1]),
        line: lineNum,
        ...(lineNumber !== undefined ? { lineNumber } : {}),
        ...(isBlockDelete ? { blockDelete: true } : {}),
      });
      continue;
    }

    // Parameter assignment: #<n> = <expr>
    const assignMatch = body.match(/^#(\d+)\s*=\s*(.+)$/);
    if (assignMatch) {
      const target = Number(assignMatch[1]);
      const parser = new Rs274ExprParser(assignMatch[2]!);
      const expr = parser.parseAddSub();
      blocks.push({
        type: 'param_assign',
        target,
        expr,
        line: lineNum,
        ...(lineNumber !== undefined ? { lineNumber } : {}),
        ...(isBlockDelete ? { blockDelete: true } : {}),
      });
      continue;
    }

    const words = parseWordsWithExpr(body);
    if (words.length === 0) continue;

    blocks.push({
      type: 'words',
      words,
      line: lineNum,
      ...(lineNumber !== undefined ? { lineNumber } : {}),
      ...(isBlockDelete ? { blockDelete: true } : {}),
    });
  }

  return {
    ...(options.programName ? { name: options.programName } : {}),
    blocks,
    rawStockLines,
    warnings,
  };
}

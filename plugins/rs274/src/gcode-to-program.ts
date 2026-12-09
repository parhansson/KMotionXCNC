import {
  type ArcPlane,
  type AxisName,
  type IgmAxisExpr,
  type IgmCycleSpec,
  type IgmExpr,
  type IgmMathFn,
  type IgmOp,
  type IgmProgram,
  type IgmStock,
  type IgmSubroutine,
  type RadiusCompMode,
  type SourceRef,
  getMCodeTiming,
  numExpr,
} from '@kmxcnc/igm';

export interface GcodeProgramParseOptions {
  defaultUnits?: 'mm' | 'in';
  defaultPlane?: ArcPlane;
  blockDelete?: boolean;
  programName?: string;
}

const NUMBER_RE = /^(?:\d+\.?\d*|\.\d+)(?:E[+-]?\d+)?/i;
const INT_RE = /^\d+/;

function stripComments(line: string): string {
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

function parseStockComment(rawLine: string, unitScale: number): IgmStock | null {
  const mBlock = rawLine.match(
    /\(\s*STOCK\/BLOCK\s*,\s*([+-]?\d*\.?\d+)\s*,\s*([+-]?\d*\.?\d+)\s*,\s*([+-]?\d*\.?\d+)\s*,\s*([+-]?\d*\.?\d+)\s*,\s*([+-]?\d*\.?\d+)\s*,\s*([+-]?\d*\.?\d+)\s*\)/i,
  );
  if (mBlock) {
    const dx = Number(mBlock[1]) * unitScale;
    const dy = Number(mBlock[2]) * unitScale;
    const dz = Number(mBlock[3]) * unitScale;
    const ox = Number(mBlock[4]) * unitScale;
    const oy = Number(mBlock[5]) * unitScale;
    const oz = Number(mBlock[6]) * unitScale;
    return {
      type: 'box',
      min: { x: -ox, y: -oy, z: -oz },
      max: { x: dx - ox, y: dy - oy, z: dz - oz },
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

/**
 * Recursive-descent RS274NGC expression parser returning an `IgmExpr` AST.
 */
class Rs274ExprParser {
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

    // RS274 math functions: SIN[...], COS[...], TAN[...], ASIN[...], ACOS[...], ATAN[...]/[...], SQRT[...], ABS[...], ROUND[...], FIX[...], FUP[...]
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

interface ParsedExprWord {
  letter: string;
  expr: IgmExpr;
}

function parseWordsWithExpr(line: string): ParsedExprWord[] {
  const words: ParsedExprWord[] = [];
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

function staticNumber(expr: IgmExpr | undefined): number | undefined {
  return expr?.type === 'number' ? expr.value : undefined;
}

/**
 * Parses RS274NGC G-code into a structured `IgmProgram`, preserving subroutines (`O<n>` / `M98` / `M99`),
 * `#`-parameter assignments and expressions, drilling cycles (`G81`/`G82`/`G83`/`G73`),
 * tool changes (`T<n> M6`), spindle (`S`/`M3`/`M4`/`M5`), and cutter radius compensation (`G40`/`G41`/`G42`).
 */
export function parseGcodeToProgram(
  gcodeText: string,
  options: GcodeProgramParseOptions = {},
): IgmProgram {
  const blockDelete = options.blockDelete ?? false;
  const defaultUnits = options.defaultUnits ?? 'mm';
  const lines = gcodeText.split(/\r?\n/);

  const main: IgmOp[] = [];
  const subroutines: IgmSubroutine[] = [];
  let currentSub: IgmSubroutine | null = null;
  let detectedUnits: 'mm' | 'in' = defaultUnits;
  let unitsSeen = false;
  let stock: IgmStock | undefined;

  let motionMode: 'G0' | 'G1' | 'G2' | 'G3' = 'G0';
  let activePlane: ArcPlane = options.defaultPlane ?? 'XY';
  let distanceMode: 'absolute' | 'incremental' = 'absolute';
  type Rs274CycleCode =
    | 'G81'
    | 'G82'
    | 'G83'
    | 'G73'
    | 'G84'
    | 'G85'
    | 'G86'
    | 'G87'
    | 'G88'
    | 'G89';
  let activeCycleKind: Rs274CycleCode | null = null;
  let cycleZ: IgmExpr = numExpr(0);
  let cycleR: IgmExpr = numExpr(2);
  let cycleQ: IgmExpr = numExpr(0);
  let cycleP: IgmExpr = numExpr(0);
  let cycleHasP = false;
  let cycleRetractMode: 'initial' | 'r_plane' | undefined;
  let activeFeed: IgmExpr = numExpr(200);
  let pendingTool: number | undefined;

  const pushOp = (op: IgmOp) => {
    if (currentSub) currentSub.body.push(op);
    else main.push(op);
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx] ?? '';
    const lineNum = idx + 1;
    const sourceRef: SourceRef = { kind: 'gcode', line: lineNum };

    // Stock comments
    if (!stock && /STOCK\//i.test(rawLine)) {
      const parsedStock = parseStockComment(rawLine, detectedUnits === 'in' ? 25.4 : 1);
      if (parsedStock) stock = parsedStock;
    }

    const trimmed = rawLine.trim();
    if (!trimmed || trimmed === '%') continue;
    if (trimmed.startsWith('/') && blockDelete) continue;

    const cleaned = stripComments(trimmed.startsWith('/') ? trimmed.slice(1) : trimmed)
      .toUpperCase()
      .trim();
    if (!cleaned) continue;

    // Strip optional line number N<n>
    const withoutN = cleaned.replace(/^N\d+\s*/, '');
    if (!withoutN) continue;

    // Subroutine header: O<n>
    const subMatch = withoutN.match(/^O(\d+)\b/);
    if (subMatch) {
      const subId = Number(subMatch[1]);
      currentSub = { id: subId, body: [], sourceRef };
      subroutines.push(currentSub);
      continue;
    }

    // Parameter assignment: #<n> = <expr>
    const assignMatch = withoutN.match(/^#(\d+)\s*=\s*(.+)$/);
    if (assignMatch) {
      const target = Number(assignMatch[1]);
      const parser = new Rs274ExprParser(assignMatch[2]!);
      const expr = parser.parseAddSub();
      pushOp({ type: 'param_assign', target, expr, sourceRef });
      continue;
    }

    const words = parseWordsWithExpr(withoutN);
    if (words.length === 0) continue;

    const gCodes: number[] = [];
    const mCodes: number[] = [];
    const axisWords: Partial<Record<AxisName, IgmExpr>> = {};
    const centerWords: Partial<Record<'x' | 'y' | 'z', IgmExpr>> = {};
    let rWord: IgmExpr | undefined;
    let fWord: IgmExpr | undefined;
    let sWord: IgmExpr | undefined;
    let tWord: number | undefined;
    let pWord: IgmExpr | undefined;
    let qWord: IgmExpr | undefined;
    let lWord: IgmExpr | undefined;
    let dWord: number | undefined;
    let hWord: number | undefined;

    for (const w of words) {
      const n = staticNumber(w.expr);
      switch (w.letter) {
        case 'G':
          if (n !== undefined) gCodes.push(Math.round(n * 10) / 10);
          break;
        case 'M':
          if (n !== undefined) mCodes.push(Math.round(n));
          break;
        case 'X':
          axisWords.x = w.expr;
          break;
        case 'Y':
          axisWords.y = w.expr;
          break;
        case 'Z':
          axisWords.z = w.expr;
          break;
        case 'A':
          axisWords.a = w.expr;
          break;
        case 'B':
          axisWords.b = w.expr;
          break;
        case 'C':
          axisWords.c = w.expr;
          break;
        case 'U':
          axisWords.u = w.expr;
          break;
        case 'V':
          axisWords.v = w.expr;
          break;
        case 'I':
          centerWords.x = w.expr;
          break;
        case 'J':
          centerWords.y = w.expr;
          break;
        case 'K':
          centerWords.z = w.expr;
          break;
        case 'R':
          rWord = w.expr;
          break;
        case 'F':
          fWord = w.expr;
          activeFeed = w.expr;
          break;
        case 'S':
          sWord = w.expr;
          break;
        case 'T':
          if (n !== undefined) {
            tWord = Math.round(n);
            pendingTool = tWord;
          }
          break;
        case 'P':
          pWord = w.expr;
          break;
        case 'Q':
          qWord = w.expr;
          break;
        case 'L':
          lWord = w.expr;
          break;
        case 'D':
          if (n !== undefined) dWord = Math.round(n);
          break;
        case 'H':
          if (n !== undefined) hWord = Math.round(n);
          break;
      }
    }

    // M99 ends current subroutine
    if (mCodes.includes(99)) {
      if (currentSub) {
        currentSub = null;
      }
      continue;
    }

    // M98 P<subId> [L<repeat>]
    if (mCodes.includes(98)) {
      const targetNum = staticNumber(pWord);
      if (targetNum !== undefined) {
        pushOp({
          type: 'sub_call',
          target: Math.round(targetNum),
          ...(lWord ? { repeat: lWord } : {}),
          sourceRef,
        });
      }
      continue;
    }

    // Modal G-codes
    let blockComp: RadiusCompMode | undefined;
    for (const g of gCodes) {
      if (g === 20) {
        if (!unitsSeen) {
          detectedUnits = 'in';
          unitsSeen = true;
        }
        pushOp({ type: 'units', unit: 'in', sourceRef });
      } else if (g === 21) {
        if (!unitsSeen) {
          detectedUnits = 'mm';
          unitsSeen = true;
        }
        pushOp({ type: 'units', unit: 'mm', sourceRef });
      } else if (g === 17 || g === 18 || g === 19) {
        activePlane = g === 17 ? 'XY' : g === 18 ? 'ZX' : 'YZ';
        pushOp({ type: 'plane', plane: activePlane, sourceRef });
      } else if (g === 90) {
        distanceMode = 'absolute';
        pushOp({ type: 'distance_mode', mode: 'absolute', sourceRef });
      } else if (g === 91) {
        distanceMode = 'incremental';
        pushOp({ type: 'distance_mode', mode: 'incremental', sourceRef });
      } else if (g === 40) {
        blockComp = 'none';
        pushOp({ type: 'radius_comp', mode: 'none', sourceRef });
      } else if (g === 41) {
        blockComp = 'left';
        pushOp({
          type: 'radius_comp',
          mode: 'left',
          ...(dWord !== undefined ? { toolOffset: dWord } : {}),
          sourceRef,
        });
      } else if (g === 42) {
        blockComp = 'right';
        pushOp({
          type: 'radius_comp',
          mode: 'right',
          ...(dWord !== undefined ? { toolOffset: dWord } : {}),
          sourceRef,
        });
      } else if (g === 43) {
        pushOp({
          type: 'tool_length_comp',
          active: true,
          ...(hWord !== undefined ? { offsetIndex: hWord } : {}),
          sourceRef,
        });
      } else if (g === 49) {
        pushOp({ type: 'tool_length_comp', active: false, sourceRef });
      } else if (
        g === 53 ||
        (g >= 54 && g <= 59) ||
        g === 59.1 ||
        g === 59.2 ||
        g === 59.3
      ) {
        pushOp({ type: 'work_offset', system: `G${g}`, sourceRef });
      } else if (g === 98) {
        cycleRetractMode = 'initial';
      } else if (g === 99) {
        cycleRetractMode = 'r_plane';
      } else if (g === 0) {
        motionMode = 'G0';
        activeCycleKind = null;
        cycleHasP = false;
      } else if (g === 1) {
        motionMode = 'G1';
        activeCycleKind = null;
        cycleHasP = false;
      } else if (g === 2) {
        motionMode = 'G2';
        activeCycleKind = null;
        cycleHasP = false;
      } else if (g === 3) {
        motionMode = 'G3';
        activeCycleKind = null;
        cycleHasP = false;
      } else if (g === 80) {
        activeCycleKind = null;
        cycleHasP = false;
      } else if (
        g === 73 ||
        g === 81 ||
        g === 82 ||
        g === 83 ||
        g === 84 ||
        g === 85 ||
        g === 86 ||
        g === 87 ||
        g === 88 ||
        g === 89
      ) {
        const nextCycle = `G${g}` as Rs274CycleCode;
        if (nextCycle !== activeCycleKind) {
          cycleHasP = false;
        }
        activeCycleKind = nextCycle;
      }
    }

    // Non-modal G-codes that depend on modal distance mode or consume axis words
    let consumedAxes = false;
    if (gCodes.includes(4)) {
      pushOp({ type: 'dwell', seconds: pWord ?? numExpr(0), sourceRef });
    }
    if (gCodes.includes(92.1) || gCodes.includes(92.2)) {
      pushOp({ type: 'transform', kind: 'datum_shift', reset: true, sourceRef });
      consumedAxes = true;
    } else if (gCodes.includes(52) || gCodes.includes(92)) {
      const hasAnyDatumAxis = Boolean(axisWords.x || axisWords.y || axisWords.z);
      pushOp({
        type: 'transform',
        kind: 'datum_shift',
        ...(axisWords.x ? { x: axisWords.x } : {}),
        ...(axisWords.y ? { y: axisWords.y } : {}),
        ...(axisWords.z ? { z: axisWords.z } : {}),
        ...(!hasAnyDatumAxis ? { reset: true } : {}),
        sourceRef,
      });
      consumedAxes = true;
    }
    const homeCode = gCodes.includes(28) ? 28 : gCodes.includes(30) ? 30 : null;
    if (homeCode !== null) {
      const isInc = distanceMode === 'incremental';
      const axes: Partial<Record<AxisName, IgmAxisExpr>> = {};
      for (const [k, expr] of Object.entries(axisWords)) {
        if (expr) axes[k as AxisName] = { value: expr, incremental: isInc };
      }
      pushOp({
        type: 'home',
        reference: homeCode,
        ...(Object.keys(axes).length > 0 ? { axes } : {}),
        sourceRef,
      });
      consumedAxes = true;
    }

    // Tool change (T<n> M6 or standalone M6 with pending tool)
    if (mCodes.includes(6)) {
      const toolNum = tWord ?? pendingTool ?? 0;
      pushOp({
        type: 'tool_change',
        tool: toolNum,
        ...(sWord ? { spindleSpeed: sWord } : {}),
        ...(fWord ? { feed: fWord } : {}),
        sourceRef,
      });
    }

    const hasMotionAxes = Object.keys(axisWords).length > 0;
    const hasCycleGCode = gCodes.some((g) => g === 73 || (g >= 81 && g <= 89));
    const isCycleBlock = !consumedAxes && Boolean(activeCycleKind) && (hasCycleGCode || hasMotionAxes);
    const hasArcParams = Object.keys(centerWords).length > 0 || rWord !== undefined;
    const isRegularMotionBlock = !consumedAxes && !isCycleBlock && (hasMotionAxes || hasArcParams);

    // On a regular motion block, preserve block M-codes on the motion op (rapid/linear/arc) so
    // before/during/after timing is respected (except M6/M98/M99, and M3/M4 when paired with S<speed>).
    let motionMCodes: number[] | undefined;
    if (isRegularMotionBlock) {
      if (sWord && mCodes.includes(3)) {
        pushOp({ type: 'spindle', state: 'cw', speed: sWord, sourceRef });
      } else if (sWord && mCodes.includes(4)) {
        pushOp({ type: 'spindle', state: 'ccw', speed: sWord, sourceRef });
      }
      const attached = mCodes.filter((m) => {
        if (m === 6 || m === 98 || m === 99) return false;
        if (sWord && (m === 3 || m === 4)) return false;
        return true;
      });
      if (attached.length > 0) {
        motionMCodes = attached;
      }
    } else {
      // Spindle control
      if (mCodes.includes(3)) {
        pushOp({ type: 'spindle', state: 'cw', ...(sWord ? { speed: sWord } : {}), sourceRef });
      } else if (mCodes.includes(4)) {
        pushOp({ type: 'spindle', state: 'ccw', ...(sWord ? { speed: sWord } : {}), sourceRef });
      } else if (mCodes.includes(5)) {
        pushOp({ type: 'spindle', state: 'off', sourceRef });
      }

      // Coolant control
      if (mCodes.includes(7)) {
        pushOp({ type: 'coolant', mode: 'mist', sourceRef });
      }
      if (mCodes.includes(8)) {
        pushOp({ type: 'coolant', mode: 'flood', sourceRef });
      }
      if (mCodes.includes(9)) {
        pushOp({ type: 'coolant', mode: 'off', sourceRef });
      }
    }

    // Canned drilling/tapping/boring cycle execution
    if (isCycleBlock && activeCycleKind) {
      if (axisWords.z) cycleZ = axisWords.z;
      if (rWord) cycleR = rWord;
      if (qWord) cycleQ = qWord;
      if (pWord) {
        cycleP = pWord;
        cycleHasP = true;
      }

      const cycleFeed = fWord ?? activeFeed;
      const retractModePart = cycleRetractMode ? { retractMode: cycleRetractMode } : {};
      let cycle: IgmCycleSpec;
      if (activeCycleKind === 'G83' || activeCycleKind === 'G73') {
        cycle = {
          kind: 'peck_drill',
          surfaceZ: numExpr(0),
          depth: cycleZ,
          retractZ: cycleR,
          peckDepth: cycleQ,
          feed: cycleFeed,
          ...(activeCycleKind === 'G73' ? { chipBreakOnly: true } : {}),
          ...retractModePart,
        };
      } else if (activeCycleKind === 'G84') {
        cycle = {
          kind: 'tap',
          surfaceZ: numExpr(0),
          depth: cycleZ,
          retractZ: cycleR,
          feed: cycleFeed,
          ...(cycleHasP ? { pitch: cycleP } : {}),
          ...retractModePart,
        };
      } else if (
        activeCycleKind === 'G85' ||
        activeCycleKind === 'G86' ||
        activeCycleKind === 'G87' ||
        activeCycleKind === 'G88' ||
        activeCycleKind === 'G89'
      ) {
        cycle = {
          kind: 'bore',
          surfaceZ: numExpr(0),
          depth: cycleZ,
          retractZ: cycleR,
          feed: cycleFeed,
          ...(activeCycleKind === 'G85' || activeCycleKind === 'G89'
            ? { retractFeed: cycleFeed }
            : {}),
          ...(activeCycleKind === 'G86' || activeCycleKind === 'G88'
            ? { stopSpindleAtBottom: true }
            : {}),
          ...(activeCycleKind === 'G88' || activeCycleKind === 'G89'
            ? { dwellSec: cycleP }
            : {}),
          ...retractModePart,
        };
      } else {
        cycle = {
          kind: 'drill',
          surfaceZ: numExpr(0),
          depth: cycleZ,
          retractZ: cycleR,
          feed: cycleFeed,
          ...(activeCycleKind === 'G82' ? { dwellSec: cycleP } : {}),
          ...retractModePart,
        };
      }

      const at: Partial<Record<'x' | 'y', IgmAxisExpr>> = {};
      if (axisWords.x) at.x = { value: axisWords.x, incremental: distanceMode === 'incremental' };
      if (axisWords.y) at.y = { value: axisWords.y, incremental: distanceMode === 'incremental' };

      pushOp({
        type: 'cycle',
        cycle,
        ...(Object.keys(at).length > 0 ? { at } : {}),
        sourceRef,
      });
      continue;
    }

    // Regular motion (G0 / G1 / G2 / G3)
    if (isRegularMotionBlock) {
      const isInc = distanceMode === 'incremental';
      if (motionMode === 'G2' || motionMode === 'G3') {
        const axes: Partial<Record<'x' | 'y' | 'z', IgmAxisExpr>> = {};
        if (axisWords.x) axes.x = { value: axisWords.x, incremental: isInc };
        if (axisWords.y) axes.y = { value: axisWords.y, incremental: isInc };
        if (axisWords.z) axes.z = { value: axisWords.z, incremental: isInc };

        const useRadius = rWord !== undefined && Object.keys(centerWords).length === 0;
        pushOp({
          type: 'arc',
          axes,
          centerMode: useRadius ? 'radius' : 'offset',
          ...(useRadius ? { radius: rWord } : { center: centerWords }),
          clockwise: motionMode === 'G2',
          plane: activePlane,
          ...(fWord ? { feed: fWord } : {}),
          ...(blockComp !== undefined ? { comp: blockComp } : {}),
          ...(motionMCodes ? { mCodes: motionMCodes } : {}),
          sourceRef,
        });
      } else {
        const axes: Partial<Record<AxisName, IgmAxisExpr>> = {};
        for (const [k, expr] of Object.entries(axisWords)) {
          if (expr) axes[k as AxisName] = { value: expr, incremental: isInc };
        }
        pushOp({
          type: motionMode === 'G0' ? 'rapid' : 'linear',
          axes,
          ...(motionMode === 'G1' && fWord ? { feed: fWord } : {}),
          ...(blockComp !== undefined ? { comp: blockComp } : {}),
          ...(motionMCodes ? { mCodes: motionMCodes } : {}),
          sourceRef,
        });
      }
    }

    // Pass through standalone M-codes (M0, M1, M2, M30, M100..) when not attached to a motion op
    if (!isRegularMotionBlock) {
      for (const m of mCodes) {
        if (
          m === 3 ||
          m === 4 ||
          m === 5 ||
          m === 6 ||
          m === 7 ||
          m === 8 ||
          m === 9 ||
          m === 98 ||
          m === 99
        ) {
          continue;
        }
        pushOp({ type: 'm_code', code: m, timing: getMCodeTiming(m, 'rs274'), sourceRef });
      }
    }
  }

  return {
    version: 1,
    ...(options.programName ? { name: options.programName } : {}),
    units: detectedUnits,
    sourceDialect: 'rs274',
    ...(stock ? { stock } : {}),
    main,
    subroutines,
  };
}

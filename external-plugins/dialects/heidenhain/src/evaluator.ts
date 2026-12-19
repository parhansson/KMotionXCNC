import type {
  IgmDocument,
  IgmOp,
  IgmProgram,
  IgmTool,
  KmxExternalPluginSdk,
  StockBounds,
} from '@kmxcnc/plugin-sdk';
import type { HeidenhainExpr, HeidenhainProgram } from './ast.js';
import { parseHeidenhainToAst } from './parser.js';
import { heidenhainAstToProgram } from './to-program.js';

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const EPS = 1e-9;

export interface HeidenhainEvalOptions {
  /** Hard upper bound on executed instructions to guard against infinite loops. Default: 10_000. */
  maxIterations?: number;
  /** Hard upper bound on nested CALL LBL depth. Default: 32. */
  maxCallDepth?: number;
  /** Default cutting feed rate in mm/min when not specified. Default: 500. */
  defaultFeedRate?: number;
  /** Assumed tool diameter in mm for pocket cycle stepover calculations. Default: 6. */
  toolDiameter?: number;
  /** Target IGM layer id. Default: 'heidenhain'. */
  layerId?: string;
  /** Optional initial Q-parameter values. */
  initialQParams?: Record<number, number>;
}

export interface HeidenhainEvalResult {
  document: IgmDocument;
  warnings: string[];
  qParams: Record<number, number>;
  stockBounds?: StockBounds;
  iterations: number;
  truncated: boolean;
}

export function evalHeidenhainExpr(
  expr: HeidenhainExpr,
  qParams: Record<number, number>,
): number {
  switch (expr.type) {
    case 'number':
      return expr.value;
    case 'qparam':
      return qParams[expr.index] ?? 0;
    case 'unary': {
      const v = evalHeidenhainExpr(expr.operand, qParams);
      return expr.op === '-' ? -v : v;
    }
    case 'binary': {
      const l = evalHeidenhainExpr(expr.left, qParams);
      const r = evalHeidenhainExpr(expr.right, qParams);
      switch (expr.op) {
        case '+':
          return l + r;
        case '-':
          return l - r;
        case '*':
          return l * r;
        case '/':
          return Math.abs(r) < EPS ? 0 : l / r;
      }
    }
    case 'call': {
      const args = expr.args.map((a) => evalHeidenhainExpr(a, qParams));
      const a0 = args[0] ?? 0;
      const a1 = args[1] ?? 0;
      switch (expr.fn) {
        case 'sin':
          return Math.sin(a0 * DEG_TO_RAD);
        case 'cos':
          return Math.cos(a0 * DEG_TO_RAD);
        case 'tan':
          return Math.tan(a0 * DEG_TO_RAD);
        case 'asin':
          return Math.asin(Math.max(-1, Math.min(1, a0))) * RAD_TO_DEG;
        case 'acos':
          return Math.acos(Math.max(-1, Math.min(1, a0))) * RAD_TO_DEG;
        case 'atan':
          return args.length >= 2
            ? Math.atan2(a0, a1) * RAD_TO_DEG
            : Math.atan(a0) * RAD_TO_DEG;
        case 'sqrt':
          return a0 >= 0 ? Math.sqrt(a0) : 0;
        case 'abs':
          return Math.abs(a0);
      }
    }
  }
}

function collectProgramTools(ast: HeidenhainProgram, toolDiameterMm: number): IgmTool[] {
  const toolsMap = new Map<number, IgmTool>();
  const namedToolNumbers = new Map<string, number>();

  // 1. Explicit TOOL DEF <n> L... R... declarations carry authoritative tool radius/length
  for (const stmt of ast.statements) {
    if (stmt.type !== 'tool_def') continue;
    if (stmt.tool > 0) {
      const diameter =
        stmt.radius !== undefined && stmt.radius > 0 ? stmt.radius * 2 : toolDiameterMm;
      const length = stmt.length !== undefined && stmt.length > 0 ? stmt.length : 40;
      toolsMap.set(stmt.tool, {
        number: stmt.tool,
        type: 'flat',
        diameter,
        length,
        name: `T${stmt.tool}`,
        definedInProgram: true,
      });
    }
  }

  // 2. Fallback placeholder tools for TOOL CALL statements without a TOOL DEF
  for (const stmt of ast.statements) {
    if (stmt.type !== 'tool_call') continue;
    if (typeof stmt.tool === 'number') {
      if (stmt.tool > 0 && !toolsMap.has(stmt.tool)) {
        toolsMap.set(stmt.tool, {
          number: stmt.tool,
          type: 'flat',
          diameter: toolDiameterMm,
          length: 40,
          name: `T${stmt.tool}`,
        });
      }
    } else if (!namedToolNumbers.has(stmt.tool)) {
      let num = 1;
      while (toolsMap.has(num)) num++;
      namedToolNumbers.set(stmt.tool, num);
      toolsMap.set(num, {
        number: num,
        type: 'flat',
        diameter: toolDiameterMm,
        length: 40,
        name: stmt.tool,
      });
    }
  }

  return Array.from(toolsMap.values()).sort((a, b) => a.number - b.number);
}

/**
 * Lightweight Q-parameter trace over a structured `IgmProgram` so `HeidenhainEvalResult`
 * exposes final Q-parameter values and iteration count without duplicating geometry evaluation.
 */
function traceQParams(
  program: IgmProgram,
  initialQParams: Record<number, number> | undefined,
  maxIterations: number,
  maxCallDepth: number,
  evalIgmExpr: KmxExternalPluginSdk['cam']['evalIgmExpr'],
): { qParams: Record<number, number>; iterations: number; truncated: boolean } {
  const params: Record<string, number> = {};
  if (initialQParams) {
    for (const [k, v] of Object.entries(initialQParams)) {
      params[k] = v;
    }
  }
  const subMap = new Map(program.subroutines.map((s) => [String(s.id), s]));
  let iterations = 0;
  let truncated = false;

  const exec = (ops: IgmOp[], depth: number): void => {
    if (depth > maxCallDepth) {
      truncated = true;
      return;
    }
    const labelMap = new Map<string, number>();
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i]!;
      if (op.type === 'label') labelMap.set(String(op.id), i);
    }
    const sectionRem = new Map<number, number>();
    let ip = 0;
    while (ip < ops.length) {
      iterations++;
      if (iterations > maxIterations) {
        truncated = true;
        return;
      }
      const op = ops[ip]!;
      let nextIp = ip + 1;
      if (op.type === 'param_assign') {
        params[String(op.target)] = evalIgmExpr(op.expr, params);
      } else if (op.type === 'if_goto') {
        const l = evalIgmExpr(op.left, params);
        const r = evalIgmExpr(op.right, params);
        const cond =
          op.op === '=='
            ? Math.abs(l - r) < EPS
            : op.op === '!='
              ? Math.abs(l - r) >= EPS
              : op.op === '<'
                ? l < r - EPS
                : op.op === '<='
                  ? l <= r + EPS
                  : op.op === '>'
                    ? l > r + EPS
                    : l >= r - EPS;
        if (cond) {
          const targetIp = labelMap.get(String(op.targetLabel));
          if (targetIp !== undefined) nextIp = targetIp + 1;
        }
      } else if (op.type === 'sub_call') {
        const key = String(op.target);
        const labelIp = labelMap.get(key);
        const isSection = op.sectionRepeat === true || (!subMap.has(key) && labelIp !== undefined && labelIp < ip);
        if (isSection && labelIp !== undefined) {
          let rem = sectionRem.get(ip);
          if (rem === undefined) {
            const total = op.repeat ? Math.max(1, Math.floor(evalIgmExpr(op.repeat, params))) : 1;
            rem = Math.max(0, total - 1);
          }
          if (rem > 0) {
            sectionRem.set(ip, rem - 1);
            nextIp = labelIp + 1;
          } else {
            sectionRem.delete(ip);
          }
        } else {
          const sub = subMap.get(key);
          if (sub) {
            const reps = op.repeat ? Math.max(0, Math.floor(evalIgmExpr(op.repeat, params))) : 1;
            for (let r = 0; r < reps; r++) {
              exec(sub.body, depth + 1);
              if (truncated) return;
            }
          }
        }
      } else if (op.type === 'm_code' && (op.code === 2 || op.code === 30)) {
        return;
      }
      ip = nextIp;
    }
  };

  exec(program.main, 0);

  const qParams: Record<number, number> = {};
  for (const [k, v] of Object.entries(params)) {
    const idx = Number.parseInt(k, 10);
    if (!Number.isNaN(idx)) qParams[idx] = v;
  }
  return { qParams, iterations, truncated };
}

/**
 * Evaluates a Heidenhain Klartext AST into a flat canonical (mm) `IgmDocument`
 * via the shared `IgmProgram` evaluator (`heidenhainAstToProgram` → `evaluateIgmProgram`).
 */
function validateHeidenhainAst(ast: HeidenhainProgram): string[] {
  const warnings: string[] = [];
  const definedLabels = new Set<string>();
  for (const stmt of ast.statements) {
    if (stmt.type === 'label_def') {
      definedLabels.add(String(stmt.label));
    }
  }

  let hasFeed = false;
  let warnedMissingFeed = false;
  let hasCircleCenter = false;
  let hasCyclDef = false;
  let activeComp: 'R0' | 'RL' | 'RR' = 'R0';

  for (const stmt of ast.statements) {
    switch (stmt.type) {
      case 'tool_call':
        if (stmt.feedRate) hasFeed = true;
        break;
      case 'circle_center':
        hasCircleCenter = true;
        break;
      case 'cycl_def':
        hasCyclDef = true;
        break;
      case 'cycl_call':
        if (!hasCyclDef) {
          warnings.push(`Line ${stmt.line}: CYCL CALL without active CYCL DEF.`);
        }
        break;
      case 'call_label':
        if (!definedLabels.has(String(stmt.label))) {
          warnings.push(`Line ${stmt.line}: LABEL NUMBER NOT FOUND (LBL ${stmt.label}).`);
        }
        break;
      case 'linear':
      case 'polar_linear':
        if (stmt.comp) activeComp = stmt.comp;
        if (stmt.feedRate) {
          if (stmt.feedRate.type === 'number' && stmt.feedRate.value <= 0) {
            warnings.push(`Line ${stmt.line}: FEED RATE MISSING (F <= 0).`);
          } else {
            hasFeed = true;
          }
        } else if (!stmt.fMax && !stmt.fAuto && !hasFeed && !warnedMissingFeed) {
          warnedMissingFeed = true;
          warnings.push(`Line ${stmt.line}: FEED RATE MISSING.`);
        }
        break;
      case 'arc':
      case 'polar_arc':
        if (stmt.comp) activeComp = stmt.comp;
        if (!hasCircleCenter) {
          warnings.push(`Line ${stmt.line}: CIRCLE DATA INCORRECT — circle move without prior CC.`);
        }
        if (stmt.feedRate) {
          if (stmt.feedRate.type === 'number' && stmt.feedRate.value <= 0) {
            warnings.push(`Line ${stmt.line}: FEED RATE MISSING (F <= 0).`);
          } else {
            hasFeed = true;
          }
        } else if (!stmt.fMax && !stmt.fAuto && !hasFeed && !warnedMissingFeed) {
          warnedMissingFeed = true;
          warnings.push(`Line ${stmt.line}: FEED RATE MISSING.`);
        }
        break;
      case 'arc_radius':
        if (stmt.comp) activeComp = stmt.comp;
        if (stmt.radius.type === 'number' && Math.abs(stmt.radius.value) < 1e-6) {
          warnings.push(`Line ${stmt.line}: CIRCLE DATA INCORRECT — CR radius is zero.`);
        }
        if (stmt.feedRate) {
          if (stmt.feedRate.type === 'number' && stmt.feedRate.value <= 0) {
            warnings.push(`Line ${stmt.line}: FEED RATE MISSING (F <= 0).`);
          } else {
            hasFeed = true;
          }
        } else if (!stmt.fMax && !stmt.fAuto && !hasFeed && !warnedMissingFeed) {
          warnedMissingFeed = true;
          warnings.push(`Line ${stmt.line}: FEED RATE MISSING.`);
        }
        break;
      default:
        break;
    }
  }

  if (activeComp !== 'R0') {
    warnings.push('Radius compensation (RL/RR) not cancelled with R0 before END PGM.');
  }

  return warnings;
}

export function evaluateHeidenhainToIgm(
  ast: HeidenhainProgram,
  options: HeidenhainEvalOptions = {},
  sdk?: KmxExternalPluginSdk,
): HeidenhainEvalResult {
  if (!sdk) {
    throw new Error('evaluateHeidenhainToIgm requires KmxExternalPluginSdk');
  }
  const maxIterations = options.maxIterations ?? 10_000;
  const maxCallDepth = options.maxCallDepth ?? 32;
  const toolDiameterMm = options.toolDiameter ?? 6;
  const layerId = options.layerId ?? 'heidenhain';

  const program = heidenhainAstToProgram(ast, sdk);
  const tools = collectProgramTools(ast, toolDiameterMm);
  if (tools.length > 0) {
    program.tools = tools;
  }

  let stockBounds: StockBounds | undefined;
  if (program.stock?.type === 'box') {
    stockBounds = {
      min: { ...program.stock.min },
      max: { ...program.stock.max },
    };
  }

  program.metadata = {
    ...(program.metadata ?? {}),
    sourceFormat: 'heidenhain',
    programName: ast.name,
    sourceUnits: ast.units,
    ...(stockBounds ? { stockBounds } : {}),
  };

  const evalRes = sdk.cam.evaluateIgmProgram(program, {
    layerId,
    maxIterations,
    maxCallDepth,
    toolDiameter: toolDiameterMm,
    ...(options.initialQParams ? { initialParams: options.initialQParams } : {}),
  });

  const trace = traceQParams(
    program,
    options.initialQParams,
    maxIterations,
    maxCallDepth,
    sdk.cam.evalIgmExpr,
  );
  const hitLimitWarning = evalRes.warnings.some((w) => /max iteration limit|call depth/i.test(w));
  const truncated = trace.truncated || hitLimitWarning;

  const astWarnings = validateHeidenhainAst(ast);
  const warnings = Array.from(
    new Set([...(program.warnings ?? []), ...astWarnings, ...evalRes.warnings]),
  );
  if (truncated && !warnings.some((w) => w.includes('maxIterations'))) {
    warnings.push(
      `Execution halted: exceeded maxIterations (${maxIterations}) — possible infinite loop`,
    );
  }

  return {
    document: evalRes.document,
    warnings,
    qParams: trace.qParams,
    ...(stockBounds ? { stockBounds } : {}),
    iterations: trace.iterations,
    truncated,
  };
}

/**
 * Convenience helper: parses Heidenhain Klartext source text and evaluates it directly
 * into a canonical (mm) IGM document.
 */
export function parseHeidenhainToIgm(
  source: string,
  options?: HeidenhainEvalOptions,
  sdk?: KmxExternalPluginSdk,
): HeidenhainEvalResult {
  const ast = parseHeidenhainToAst(source);
  return evaluateHeidenhainToIgm(ast, options, sdk);
}

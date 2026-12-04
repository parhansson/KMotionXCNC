import {
  type AxisName,
  type IgmExpr,
  type IgmOp,
  type IgmProgram,
  type PostCapabilities,
} from '@kmxcnc/igm';

export const RS274_KMOTIONX_CAPABILITIES: PostCapabilities = {
  subroutines: true,
  namedSubroutines: false,
  params: true,
  zeroParamMapsTo: 4900,
  conditionals: false,
  mixedAbsIncPerBlock: false,
  cycles: ['drill', 'peck_drill'],
};
import {
  PostWriter,
  type PostProcessorParams,
  type PostProcessorResult,
  createFormat,
  evalIgmExpr,
  getSourceLine,
  lowerIgmProgram,
} from '@kmxcnc/cam-engine';

function mapParamId(id: number | string, zeroMapsTo = 4900): string {
  const num = typeof id === 'number' ? id : Number(id);
  if (Number.isFinite(num)) {
    const mapped = num === 0 ? zeroMapsTo : Math.max(1, Math.floor(num));
    return `#${mapped}`;
  }
  return `#${zeroMapsTo}`;
}

function formatExprRs274(expr: IgmExpr, numFmt: (v: number) => string): string {
  switch (expr.type) {
    case 'number':
      return numFmt(expr.value);
    case 'param':
      return mapParamId(expr.id, RS274_KMOTIONX_CAPABILITIES.zeroParamMapsTo);
    case 'unary': {
      const inner = formatExprRs274(expr.operand, numFmt);
      return expr.op === '-' ? `[-${inner}]` : inner;
    }
    case 'binary': {
      const l = formatExprRs274(expr.left, numFmt);
      const r = formatExprRs274(expr.right, numFmt);
      if (expr.op === 'mod') return `[${l} MOD ${r}]`;
      if (expr.op === 'pow') return `[${l} ** ${r}]`;
      return `[${l} ${expr.op} ${r}]`;
    }
    case 'call': {
      const a0 = expr.args[0] ? formatExprRs274(expr.args[0], numFmt) : '0';
      const a1 = expr.args[1] ? formatExprRs274(expr.args[1], numFmt) : '0';
      switch (expr.fn) {
        case 'sin':
          return `SIN[${a0}]`;
        case 'cos':
          return `COS[${a0}]`;
        case 'tan':
          return `TAN[${a0}]`;
        case 'asin':
          return `ASIN[${a0}]`;
        case 'acos':
          return `ACOS[${a0}]`;
        case 'atan':
          return expr.args.length >= 2 ? `ATAN[${a0}]/[${a1}]` : `ATAN[${a0}]/[1]`;
        case 'sqrt':
          return `SQRT[${a0}]`;
        case 'abs':
          return `ABS[${a0}]`;
        case 'round':
          return `ROUND[${a0}]`;
        case 'floor':
          return `FIX[${a0}]`;
        case 'ceil':
          return `FUP[${a0}]`;
        case 'hypot':
          return `SQRT[[${a0} * ${a0}] + [${a1} * ${a1}]]`;
      }
    }
  }
}

function formatWordVal(expr: IgmExpr, numFmt: (v: number) => string): string {
  if (expr.type === 'number') return numFmt(expr.value);
  if (expr.type === 'param') return mapParamId(expr.id, RS274_KMOTIONX_CAPABILITIES.zeroParamMapsTo);
  const rendered = formatExprRs274(expr, numFmt);
  return rendered.startsWith('[') || /^[A-Z]+\[/.test(rendered) ? rendered : `[${rendered}]`;
}

const AXIS_ORDER: readonly AxisName[] = ['x', 'y', 'z', 'a', 'b', 'c', 'u', 'v'];

/**
 * Emits structured KMotionX RS274 G-code from an `IgmProgram`, automatically lowering
 * any unsupported constructs according to `RS274_KMOTIONX_CAPABILITIES`.
 */
export function emitRs274FromProgram(
  inputProgram: IgmProgram,
  params: PostProcessorParams = {},
): PostProcessorResult {
  const digits = params.fractionalDigits ?? 3;
  const numFmtObj = createFormat({ decimals: digits, scale: 1 });
  const fmt = (v: number) => numFmtObj.format(v);

  const lowered = lowerIgmProgram(inputProgram, RS274_KMOTIONX_CAPABILITIES);
  const program = lowered.program;

  const writer = new PostWriter();
  for (const w of lowered.warnings) {
    writer.warn(w);
  }

  if (program.name) {
    const safe = program.name.replace(/[()]/g, ' ').trim();
    if (safe) writer.writeLine(`(${safe})`);
  }

  // Emit stock comment if present
  if (program.stock?.type === 'box') {
    const { min, max } = program.stock;
    const dx = max.x - min.x;
    const dy = max.y - min.y;
    const dz = max.z - min.z;
    writer.writeLine(
      `(STOCK/BLOCK, ${fmt(dx)}, ${fmt(dy)}, ${fmt(dz)}, ${fmt(-min.x)}, ${fmt(-min.y)}, ${fmt(-min.z)})`,
    );
  } else if (program.stock?.type === 'cylinder') {
    const { center, radius, height, axis } = program.stock;
    writer.writeLine(
      `(STOCK/CYLINDER, ${fmt(radius * 2)}, ${fmt(height)}, ${fmt(center.x)}, ${fmt(center.y)}, ${fmt(center.z)}, ${axis})`,
    );
  }

  writer.writeLine(program.units === 'in' ? 'G20' : 'G21');
  writer.writeLine('G90');
  writer.writeLine('G17');

  let currentDistMode: 'absolute' | 'incremental' = 'absolute';
  let curX = 0;
  let curY = 0;
  let curZ = 0;
  let mainEnded = false;
  const staticParams: Record<string, number> = {};

  const emitOpList = (ops: IgmOp[], isSub: boolean) => {
    for (const op of ops) {
      const srcLine = getSourceLine(op.sourceRef);

      switch (op.type) {
        case 'units':
          writer.writeLine(op.unit === 'in' ? 'G20' : 'G21', srcLine);
          break;
        case 'plane':
          writer.writeLine(op.plane, srcLine);
          break;
        case 'distance_mode':
          if (op.mode !== currentDistMode) {
            writer.writeLine(op.mode === 'incremental' ? 'G91' : 'G90', srcLine);
            currentDistMode = op.mode;
          }
          break;
        case 'radius_comp':
          if (op.mode === 'left') {
            writer.writeBlock(['G41', op.toolOffset !== undefined ? `D${op.toolOffset}` : null], srcLine);
          } else if (op.mode === 'right') {
            writer.writeBlock(['G42', op.toolOffset !== undefined ? `D${op.toolOffset}` : null], srcLine);
          } else {
            writer.writeLine('G40', srcLine);
          }
          break;
        case 'tool_change':
          if (typeof op.tool === 'number') {
            writer.writeLine(`T${op.tool} M6`, srcLine);
          } else {
            writer.writeLine(`(TOOL: ${op.tool.replace(/[()]/g, ' ')})`, srcLine);
          }
          if (op.spindleSpeed) {
            writer.writeLine(`S${formatWordVal(op.spindleSpeed, fmt)} M3`, srcLine);
          }
          if (op.feed) {
            writer.writeLine(`F${formatWordVal(op.feed, fmt)}`, srcLine);
          }
          break;
        case 'spindle':
          if (op.state === 'off') {
            writer.writeLine('M5', srcLine);
          } else {
            const m = op.state === 'cw' ? 'M3' : 'M4';
            writer.writeBlock(
              [op.speed ? `S${formatWordVal(op.speed, fmt)}` : null, m],
              srcLine,
            );
          }
          break;
        case 'param_assign': {
          const target = mapParamId(op.target, RS274_KMOTIONX_CAPABILITIES.zeroParamMapsTo);
          writer.writeLine(`${target} = ${formatExprRs274(op.expr, fmt)}`, srcLine);
          staticParams[String(op.target)] = evalIgmExpr(op.expr, staticParams);
          break;
        }
        case 'rapid':
        case 'linear': {
          const entries = AXIS_ORDER.map((ax) => ({ ax, spec: op.axes[ax] })).filter(
            (e) => e.spec !== undefined,
          );
          const wantsInc = entries.some((e) => e.spec?.incremental === true);
          const wantsAbs = entries.some((e) => e.spec?.incremental === false);
          let switchedMode = false;
          if (wantsInc && currentDistMode !== 'incremental') {
            writer.writeLine('G91', srcLine);
            currentDistMode = 'incremental';
            switchedMode = true;
          } else if (wantsAbs && !wantsInc && currentDistMode !== 'absolute') {
            writer.writeLine('G90', srcLine);
            currentDistMode = 'absolute';
            switchedMode = true;
          }

          const parts: Array<string | null> = [op.type === 'rapid' ? 'G0' : 'G1'];
          for (const { ax, spec } of entries) {
            if (!spec) continue;
            parts.push(`${ax.toUpperCase()}${formatWordVal(spec.value, fmt)}`);
            const numVal = evalIgmExpr(spec.value, staticParams);
            const isInc = spec.incremental ?? currentDistMode === 'incremental';
            if (ax === 'x') curX = isInc ? curX + numVal : numVal;
            if (ax === 'y') curY = isInc ? curY + numVal : numVal;
            if (ax === 'z') curZ = isInc ? curZ + numVal : numVal;
          }
          if (op.type === 'linear' && op.feed) {
            parts.push(`F${formatWordVal(op.feed, fmt)}`);
          }
          if (op.mCodes) {
            for (const m of op.mCodes) {
              if (!isSub && (m === 2 || m === 30)) mainEnded = true;
              parts.push(`M${m}`);
            }
          }
          writer.writeBlock(parts, srcLine);

          if (switchedMode && currentDistMode === 'incremental') {
            writer.writeLine('G90', srcLine);
            currentDistMode = 'absolute';
          }
          break;
        }
        case 'arc': {
          const cmd = op.clockwise ? 'G2' : 'G3';
          const parts: Array<string | null> = [cmd];
          for (const ax of ['x', 'y', 'z'] as const) {
            const spec = op.axes[ax];
            if (!spec) continue;
            parts.push(`${ax.toUpperCase()}${formatWordVal(spec.value, fmt)}`);
          }
          if (op.centerMode === 'radius' && op.radius) {
            parts.push(`R${formatWordVal(op.radius, fmt)}`);
          } else if (op.centerMode === 'absolute' && op.center) {
            const cx = op.center.x ? evalIgmExpr(op.center.x, staticParams) : curX;
            const cy = op.center.y ? evalIgmExpr(op.center.y, staticParams) : curY;
            const cz = op.center.z ? evalIgmExpr(op.center.z, staticParams) : curZ;
            const plane = op.plane ?? 'G17';
            if (plane === 'G17') {
              parts.push(`I${fmt(cx - curX)}`, `J${fmt(cy - curY)}`);
            } else if (plane === 'G18') {
              parts.push(`I${fmt(cx - curX)}`, `K${fmt(cz - curZ)}`);
            } else {
              parts.push(`J${fmt(cy - curY)}`, `K${fmt(cz - curZ)}`);
            }
          } else if (op.center) {
            if (op.center.x) parts.push(`I${formatWordVal(op.center.x, fmt)}`);
            if (op.center.y) parts.push(`J${formatWordVal(op.center.y, fmt)}`);
            if (op.center.z) parts.push(`K${formatWordVal(op.center.z, fmt)}`);
          }
          if (op.feed) parts.push(`F${formatWordVal(op.feed, fmt)}`);
          writer.writeBlock(parts, srcLine);

          for (const ax of ['x', 'y', 'z'] as const) {
            const spec = op.axes[ax];
            if (!spec) continue;
            const numVal = evalIgmExpr(spec.value, staticParams);
            const isInc = spec.incremental ?? currentDistMode === 'incremental';
            if (ax === 'x') curX = isInc ? curX + numVal : numVal;
            if (ax === 'y') curY = isInc ? curY + numVal : numVal;
            if (ax === 'z') curZ = isInc ? curZ + numVal : numVal;
          }
          break;
        }
        case 'cycle': {
          const c = op.cycle;
          const parts: Array<string | null> = [];
          if (c.kind === 'peck_drill') {
            parts.push(c.chipBreakOnly ? 'G73' : 'G83');
          } else {
            parts.push(c.dwellSec ? 'G82' : 'G81');
          }
          if (op.at?.x) parts.push(`X${formatWordVal(op.at.x.value, fmt)}`);
          if (op.at?.y) parts.push(`Y${formatWordVal(op.at.y.value, fmt)}`);
          const zExpr: IgmExpr =
            c.surfaceZ.type === 'number' && c.surfaceZ.value === 0
              ? c.depth
              : { type: 'binary', op: '+', left: c.surfaceZ, right: c.depth };
          parts.push(`Z${formatWordVal(zExpr, fmt)}`);
          parts.push(`R${formatWordVal(c.retractZ, fmt)}`);
          if (c.kind === 'peck_drill') {
            parts.push(`Q${formatWordVal(c.peckDepth, fmt)}`);
          } else if (c.dwellSec) {
            parts.push(`P${formatWordVal(c.dwellSec, fmt)}`);
          }
          parts.push(`F${formatWordVal(c.feed, fmt)}`);
          writer.writeBlock(parts, srcLine);
          writer.writeLine('G80', srcLine);
          break;
        }
        case 'sub_call': {
          const parts: Array<string | null> = ['M98', `P${op.target}`];
          if (op.repeat) {
            const staticRep = op.repeat.type === 'number' ? Math.max(1, Math.floor(op.repeat.value)) : null;
            if (staticRep === null || staticRep > 1) {
              parts.push(`L${formatWordVal(op.repeat, fmt)}`);
            }
          }
          writer.writeBlock(parts, srcLine);
          break;
        }
        case 'm_code':
          if (!isSub && (op.code === 2 || op.code === 30)) mainEnded = true;
          writer.writeLine(`M${op.code}`, srcLine);
          break;
        case 'comment':
          writer.writeLine(`(${op.text.replace(/[()]/g, ' ').trim()})`, srcLine);
          break;
        case 'label':
        case 'if_goto':
          break;
      }
    }
  };

  emitOpList(program.main, false);

  if (!mainEnded) {
    writer.writeLine('M30');
  }

  if (program.subroutines.length > 0) {
    for (const sub of program.subroutines) {
      writer.writeLine('');
      writer.writeLine(`O${sub.id}`, getSourceLine(sub.sourceRef));
      emitOpList(sub.body, true);
      writer.writeLine('M99');
    }
  }

  return writer.build();
}

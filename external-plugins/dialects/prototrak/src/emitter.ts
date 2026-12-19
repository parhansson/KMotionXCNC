import type {
  IgmOp,
  IgmProgram,
  KmxExternalPluginSdk,
  PostCapabilities,
  PostProcessorResult,
  RadiusCompMode,
} from '@kmxcnc/plugin-sdk';

export const PROTOTRAK_MX3_CAPABILITIES: PostCapabilities = {
  subroutines: false,
  namedSubroutines: false,
  params: false,
  conditionals: false,
  mixedAbsIncPerBlock: false,
  cycles: ['drill', 'peck_drill', 'bolt_circle', 'rect_pocket', 'circ_pocket', 'frame', 'hole_grid'],
  arcs: {
    planes: ['XY'],
    fullCircle: true,
    radiusFormat: false,
    helical: false,
    endpointToleranceMm: 0.02,
  },
  nativeCorners: { fillet: false, chamfer: false },
  radiusComp: { modes: ['left', 'right'], requireToolSmallerThanInnerArc: false },
  maxAxes: 3,
  coolant: [],
};

const EPS = 1e-4;
const DEG_TO_RAD = Math.PI / 180;


function sanitizeProgramName(raw: string | undefined): string {
  if (!raw) return '100';
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '')
    .slice(0, 16);
  return cleaned || '100';
}

function compToTc(comp: RadiusCompMode): string {
  if (comp === 'left') return 'TC1';
  if (comp === 'right') return 'TC2';
  return 'TC0';
}

function computeArcCenterFromRadius(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  radius: number,
  clockwise: boolean,
): { cx: number; cy: number } {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const dist = Math.hypot(dx, dy);
  const absR = Math.abs(radius);
  if (dist < 1e-9 || absR < dist / 2) {
    return { cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 };
  }
  const h = Math.sqrt(Math.max(0, absR * absR - (dist / 2) * (dist / 2)));
  const mx = (x0 + x1) / 2;
  const my = (y0 + y1) / 2;
  // Normal vector to chord
  const nx = -dy / dist;
  const ny = dx / dist;
  // Positive radius: smaller arc; negative radius: larger arc
  const sign = (clockwise ? -1 : 1) * (radius < 0 ? -1 : 1);
  return {
    cx: mx + sign * h * nx,
    cy: my + sign * h * ny,
  };
}

/**
 * Emits a ProtoTRAK MX3 conversational ASCII program (`.mx3`) from a structured `IgmProgram`.
 * Automatically lowers unsupported features (subroutines, parameters, conditionals) while
 * preserving `drill`/`peck_drill` (`G100`), `bolt_circle` (`G104`), `rect_pocket` (`G105`),
 * and `circ_pocket` (`G106`) cycles natively.
 */
export function emitPrototrakFromProgram(
  program: IgmProgram,
  options: { fractionalDigits?: number; unit?: 'mm' | 'in' } = {},
  sdk?: KmxExternalPluginSdk,
): PostProcessorResult {
  if (!sdk) {
    throw new Error('emitPrototrakFromProgram requires KmxExternalPluginSdk');
  }
  const { PostWriter, createFormat, evalIgmExpr, getSourceLine, lowerIgmProgram } = sdk.cam;
  const lowered = lowerIgmProgram(program, PROTOTRAK_MX3_CAPABILITIES);
  const prog = lowered.program;
  const warnings = [...lowered.warnings];

  const outUnits: 'mm' | 'in' = options.unit ?? prog.units;
  const scale =
    prog.units === outUnits ? 1 : outUnits === 'in' ? 1 / 25.4 : 25.4;

  const digits = options.fractionalDigits ?? (outUnits === 'in' ? 4 : 3);
  const coordFmt = createFormat({ decimals: digits, trimZeros: false });
  const feedFormat = createFormat({ decimals: 1, trimZeros: true });
  const angleFormat = createFormat({ decimals: 3, trimZeros: true });
  const fmt = (v: number) => coordFmt.format(v);
  const feedFmt = (v: number) => feedFormat.format(v);
  const angleFmt = (v: number) => angleFormat.format(v);

  const writer = new PostWriter();
  const progName = sanitizeProgramName(prog.name);
  const unitG = outUnits === 'in' ? 'G20' : 'G21';
  writer.writeLine(`PN${progName} ${unitG};`);

  let eventNum = 1;
  let curX = 0;
  let curY = 0;
  let curZ = outUnits === 'in' ? 0.2 : 5;
  let rapidZ = curZ;
  let curFeed = outUnits === 'in' ? 15 : 400;
  let curTool = 1;
  let curComp: RadiusCompMode = 'none';
  let distanceMode: 'absolute' | 'incremental' = 'absolute';
  const emptyParams: Record<string, number> = {};

  const evalAxis = (
    axis: { value: import('@kmxcnc/igm').IgmExpr; incremental?: boolean } | undefined,
    current: number,
  ): number => {
    if (!axis) return current;
    const v = evalIgmExpr(axis.value, emptyParams) * scale;
    const isInc = axis.incremental ?? distanceMode === 'incremental';
    return isInc ? current + v : v;
  };

  for (let opIdx = 0; opIdx < prog.main.length; opIdx++) {
    const op = prog.main[opIdx]!;
    const srcLine = getSourceLine(op.sourceRef);

    switch (op.type) {
      case 'units':
        // Handled in PN header (units are already scaled to outUnits)
        break;

      case 'distance_mode':
        distanceMode = op.mode;
        break;

      case 'plane':
        if (op.plane !== 'XY') {
          warnings.push(`ProtoTRAK MX3 only supports XY (G17) arcs; ignoring ${op.plane}.`);
        }
        break;

      case 'tool_change': {
        const t = typeof op.tool === 'number' ? Math.max(1, Math.floor(op.tool)) : 1;
        curTool = t;
        break;
      }

      case 'spindle': {
        const mCode = op.state === 'cw' ? 'M03' : op.state === 'ccw' ? 'M04' : 'M05';
        const speedPart =
          op.speed && op.state !== 'off'
            ? ` S${Math.round(Math.abs(evalIgmExpr(op.speed, emptyParams)))}`
            : '';
        writer.writeLine(`N${eventNum++} ${mCode}${speedPart};`, srcLine);
        break;
      }

      case 'coolant': {
        const mCode = op.mode === 'flood' ? 'M08' : op.mode === 'mist' ? 'M07' : 'M09';
        writer.writeLine(`N${eventNum++} ${mCode};`, srcLine);
        break;
      }

      case 'dwell': {
        const sec = Math.max(0, evalIgmExpr(op.seconds, emptyParams));
        if (sec > EPS) {
          writer.writeLine(`N${eventNum++} G04 P${feedFmt(sec)};`, srcLine);
        }
        break;
      }

      case 'radius_comp':
        curComp = op.mode;
        break;

      case 'comment':
        writer.writeLine(`(${op.text})`, srcLine);
        break;

      case 'operation_marker':
        break;

      case 'rapid': {
        const nextX = evalAxis(op.axes.x, curX);
        const nextY = evalAxis(op.axes.y, curY);
        const nextZ = evalAxis(op.axes.z, curZ);
        if (op.axes.z && nextZ > curZ) {
          rapidZ = nextZ;
        }
        curX = nextX;
        curY = nextY;
        curZ = nextZ;
        break;
      }

      case 'linear': {
        const nextX = evalAxis(op.axes.x, curX);
        const nextY = evalAxis(op.axes.y, curY);
        const nextZ = evalAxis(op.axes.z, curZ);
        if (op.feed) {
          curFeed = Math.max(0.1, evalIgmExpr(op.feed, emptyParams) * scale);
        }
        if (op.comp) curComp = op.comp;

        const xyChanged = Math.abs(nextX - curX) > EPS || Math.abs(nextY - curY) > EPS;
        const zChanged = Math.abs(nextZ - curZ) > EPS;

        if (!xyChanged && zChanged) {
          if (nextZ < curZ - EPS) {
            // Check if this Z plunge leads directly into an XY contour cut;
            // if not, emit it as a G100 drill event so flattened drilling is never dropped.
            let nextMotion: IgmOp | undefined;
            for (let k = opIdx + 1; k < prog.main.length; k++) {
              const cand = prog.main[k]!;
              if (
                cand.type === 'rapid' ||
                cand.type === 'linear' ||
                cand.type === 'arc' ||
                cand.type === 'cycle'
              ) {
                nextMotion = cand;
                break;
              }
            }
            const feedsIntoContour =
              nextMotion !== undefined &&
              (nextMotion.type === 'arc' ||
                (nextMotion.type === 'linear' &&
                  (nextMotion.axes.x !== undefined || nextMotion.axes.y !== undefined)));
            if (!feedsIntoContour) {
              writer.writeLine(
                `N${eventNum++} G100 XA${fmt(curX)} YA${fmt(curY)} ZR${fmt(rapidZ)} ZE${fmt(nextZ)} FZ${feedFmt(curFeed)} T${curTool};`,
                srcLine,
              );
            }
          }
          curZ = nextZ;
          break;
        }

        if (xyChanged) {
          const parts: string[] = [
            `N${eventNum++}`,
            'G101',
            `XB${fmt(curX)}`,
            `YB${fmt(curY)}`,
            `ZB${fmt(curZ)}`,
            `XE${fmt(nextX)}`,
            `YE${fmt(nextY)}`,
            `ZE${fmt(nextZ)}`,
            `ZR${fmt(rapidZ)}`,
            compToTc(curComp),
            `F${feedFmt(curFeed)}`,
            `T${curTool}`,
          ];
          writer.writeLine(`${parts.join(' ')};`, srcLine);
          curX = nextX;
          curY = nextY;
          curZ = nextZ;
        }
        break;
      }

      case 'arc': {
        const nextX = evalAxis(op.axes.x, curX);
        const nextY = evalAxis(op.axes.y, curY);
        const nextZ = evalAxis(op.axes.z, curZ);
        if (op.feed) {
          curFeed = Math.max(0.1, evalIgmExpr(op.feed, emptyParams) * scale);
        }
        if (op.comp) curComp = op.comp;

        let cx = curX;
        let cy = curY;
        if (op.centerMode === 'absolute' && op.center) {
          cx = op.center.x ? evalIgmExpr(op.center.x, emptyParams) * scale : curX;
          cy = op.center.y ? evalIgmExpr(op.center.y, emptyParams) * scale : curY;
        } else if (op.centerMode === 'offset' && op.center) {
          const i = op.center.x ? evalIgmExpr(op.center.x, emptyParams) * scale : 0;
          const j = op.center.y ? evalIgmExpr(op.center.y, emptyParams) * scale : 0;
          cx = curX + i;
          cy = curY + j;
        } else if (op.centerMode === 'radius' && op.radius) {
          const r = evalIgmExpr(op.radius, emptyParams) * scale;
          const computed = computeArcCenterFromRadius(curX, curY, nextX, nextY, r, op.clockwise);
          cx = computed.cx;
          cy = computed.cy;
        }

        const gCode = op.clockwise ? 'G102' : 'G103';
        const parts: string[] = [
          `N${eventNum++}`,
          gCode,
          `XB${fmt(curX)}`,
          `YB${fmt(curY)}`,
          `XE${fmt(nextX)}`,
          `YE${fmt(nextY)}`,
          `XC${fmt(cx)}`,
          `YC${fmt(cy)}`,
          `ZE${fmt(nextZ)}`,
          `ZR${fmt(rapidZ)}`,
          compToTc(curComp),
          `F${feedFmt(curFeed)}`,
          `T${curTool}`,
        ];
        writer.writeLine(`${parts.join(' ')};`, srcLine);
        curX = nextX;
        curY = nextY;
        curZ = nextZ;
        break;
      }

      case 'cycle': {
        const c = op.cycle;
        if (c.kind === 'bolt_circle') {
          const cx = evalIgmExpr(c.centerX, emptyParams) * scale;
          const cy = evalIgmExpr(c.centerY, emptyParams) * scale;
          const radius = Math.abs(evalIgmExpr(c.radius, emptyParams) * scale);
          const startAngle = evalIgmExpr(c.startAngleDeg, emptyParams);
          const holeCount = Math.max(1, Math.round(evalIgmExpr(c.holeCount, emptyParams)));
          const surfaceZ = evalIgmExpr(c.drill.surfaceZ, emptyParams) * scale;
          const depthRaw = evalIgmExpr(c.drill.depth, emptyParams) * scale;
          const depth = depthRaw <= 0 ? depthRaw : -depthRaw;
          const zEnd = surfaceZ + depth;
          const zRetract = evalIgmExpr(c.drill.retractZ, emptyParams) * scale;
          const fz = Math.max(0.1, evalIgmExpr(c.drill.feed, emptyParams) * scale);
          rapidZ = zRetract;

          const parts: string[] = [
            `N${eventNum++}`,
            'G104',
            `XC${fmt(cx)}`,
            `YC${fmt(cy)}`,
            `R${fmt(radius)}`,
            `A${angleFmt(startAngle)}`,
            `H${holeCount}`,
            `ZR${fmt(zRetract)}`,
            `ZE${fmt(zEnd)}`,
          ];
          if (c.drill.kind === 'peck_drill') {
            const peck = Math.abs(evalIgmExpr(c.drill.peckDepth, emptyParams) * scale);
            if (peck > EPS) parts.push(`ZC${fmt(peck)}`);
          }
          parts.push(`FZ${feedFmt(fz)}`, `T${curTool}`);
          writer.writeLine(`${parts.join(' ')};`, srcLine);
          curX = cx;
          curY = cy;
          curZ = zRetract;
          break;
        }

        if (c.kind === 'rect_pocket') {
          const cx = evalIgmExpr(c.centerX, emptyParams) * scale;
          const cy = evalIgmExpr(c.centerY, emptyParams) * scale;
          const halfX = Math.abs(evalIgmExpr(c.lengthX, emptyParams) * scale) / 2;
          const halfY = Math.abs(evalIgmExpr(c.widthY, emptyParams) * scale) / 2;
          const x1 = cx - halfX;
          const y1 = cy - halfY;
          const x2 = cx + halfX;
          const y2 = cy + halfY;
          const surfaceZ = evalIgmExpr(c.surfaceZ, emptyParams) * scale;
          const depthRaw = evalIgmExpr(c.depth, emptyParams) * scale;
          const depth = depthRaw <= 0 ? depthRaw : -depthRaw;
          const zEnd = surfaceZ + depth;
          const zRetract = evalIgmExpr(c.retractZ, emptyParams) * scale;
          const feed = Math.max(0.1, evalIgmExpr(c.feed, emptyParams) * scale);
          const fz = c.plungeFeed
            ? Math.max(0.1, evalIgmExpr(c.plungeFeed, emptyParams) * scale)
            : feed;
          rapidZ = zRetract;
          curFeed = feed;

          const parts: string[] = [
            `N${eventNum++}`,
            'G105',
            `XB${fmt(x1)}`,
            `YB${fmt(y1)}`,
            `XE${fmt(x2)}`,
            `YE${fmt(y2)}`,
            `ZR${fmt(zRetract)}`,
            `ZE${fmt(zEnd)}`,
          ];
          if (c.stepDown) {
            const zc = Math.abs(evalIgmExpr(c.stepDown, emptyParams) * scale);
            if (zc > EPS) parts.push(`ZC${fmt(zc)}`);
          }
          if (c.cornerRadius) {
            const cr = Math.abs(evalIgmExpr(c.cornerRadius, emptyParams) * scale);
            if (cr > EPS) parts.push(`CR${fmt(cr)}`);
          }
          if (c.finishAllowance) {
            const fc = Math.abs(evalIgmExpr(c.finishAllowance, emptyParams) * scale);
            if (fc > EPS) parts.push(`FC${fmt(fc)}`);
          }
          parts.push(c.clockwise ? 'D1' : 'D2', `F${feedFmt(feed)}`, `FZ${feedFmt(fz)}`, `T${curTool}`);
          writer.writeLine(`${parts.join(' ')};`, srcLine);
          curX = cx;
          curY = cy;
          curZ = zRetract;
          break;
        }

        if (c.kind === 'circ_pocket') {
          const cx = evalIgmExpr(c.centerX, emptyParams) * scale;
          const cy = evalIgmExpr(c.centerY, emptyParams) * scale;
          const radius = Math.abs(evalIgmExpr(c.radius, emptyParams) * scale);
          const surfaceZ = evalIgmExpr(c.surfaceZ, emptyParams) * scale;
          const depthRaw = evalIgmExpr(c.depth, emptyParams) * scale;
          const depth = depthRaw <= 0 ? depthRaw : -depthRaw;
          const zEnd = surfaceZ + depth;
          const zRetract = evalIgmExpr(c.retractZ, emptyParams) * scale;
          const feed = Math.max(0.1, evalIgmExpr(c.feed, emptyParams) * scale);
          const fz = c.plungeFeed
            ? Math.max(0.1, evalIgmExpr(c.plungeFeed, emptyParams) * scale)
            : feed;
          rapidZ = zRetract;
          curFeed = feed;

          const parts: string[] = [
            `N${eventNum++}`,
            'G106',
            `XC${fmt(cx)}`,
            `YC${fmt(cy)}`,
            `R${fmt(radius)}`,
            `ZR${fmt(zRetract)}`,
            `ZE${fmt(zEnd)}`,
          ];
          if (c.stepDown) {
            const zc = Math.abs(evalIgmExpr(c.stepDown, emptyParams) * scale);
            if (zc > EPS) parts.push(`ZC${fmt(zc)}`);
          }
          if (c.finishAllowance) {
            const fc = Math.abs(evalIgmExpr(c.finishAllowance, emptyParams) * scale);
            if (fc > EPS) parts.push(`FC${fmt(fc)}`);
          }
          parts.push(c.clockwise ? 'D1' : 'D2', `F${feedFmt(feed)}`, `FZ${feedFmt(fz)}`, `T${curTool}`);
          writer.writeLine(`${parts.join(' ')};`, srcLine);
          curX = cx;
          curY = cy;
          curZ = zRetract;
          break;
        }

        if (c.kind === 'frame') {
          const cx = evalIgmExpr(c.centerX, emptyParams) * scale;
          const cy = evalIgmExpr(c.centerY, emptyParams) * scale;
          const surfaceZ = evalIgmExpr(c.surfaceZ, emptyParams) * scale;
          const depthRaw = evalIgmExpr(c.depth, emptyParams) * scale;
          const depth = depthRaw <= 0 ? depthRaw : -depthRaw;
          const zEnd = surfaceZ + depth;
          const zRetract = evalIgmExpr(c.retractZ, emptyParams) * scale;
          const feed = Math.max(0.1, evalIgmExpr(c.feed, emptyParams) * scale);
          const fz = c.plungeFeed
            ? Math.max(0.1, evalIgmExpr(c.plungeFeed, emptyParams) * scale)
            : feed;
          rapidZ = zRetract;
          curFeed = feed;

          const parts: string[] = [`N${eventNum++}`, 'G107'];
          if (c.shape === 'circle') {
            const radius = Math.abs(
              (c.radius ? evalIgmExpr(c.radius, emptyParams) : 10) * scale,
            );
            parts.push(`XC${fmt(cx)}`, `YC${fmt(cy)}`, `R${fmt(radius)}`);
          } else {
            const halfX =
              Math.abs((c.lengthX ? evalIgmExpr(c.lengthX, emptyParams) : 10) * scale) / 2;
            const halfY =
              Math.abs((c.widthY ? evalIgmExpr(c.widthY, emptyParams) : 10) * scale) / 2;
            parts.push(
              `XB${fmt(cx - halfX)}`,
              `YB${fmt(cy - halfY)}`,
              `XE${fmt(cx + halfX)}`,
              `YE${fmt(cy + halfY)}`,
            );
          }
          parts.push(`ZR${fmt(zRetract)}`, `ZE${fmt(zEnd)}`);
          if (c.stepDown) {
            const zc = Math.abs(evalIgmExpr(c.stepDown, emptyParams) * scale);
            if (zc > EPS) parts.push(`ZC${fmt(zc)}`);
          }
          if (c.shape === 'rect' && c.cornerRadius) {
            const cr = Math.abs(evalIgmExpr(c.cornerRadius, emptyParams) * scale);
            if (cr > EPS) parts.push(`CR${fmt(cr)}`);
          }
          parts.push(c.clockwise ? 'D1' : 'D2');
          if (c.comp !== undefined) {
            parts.push(compToTc(c.comp));
          }
          parts.push(`F${feedFmt(feed)}`, `FZ${feedFmt(fz)}`, `T${curTool}`);
          writer.writeLine(`${parts.join(' ')};`, srcLine);
          curX = cx;
          curY = cy;
          curZ = zRetract;
          break;
        }

        if (c.kind === 'hole_grid') {
          const startX = evalIgmExpr(c.startX, emptyParams) * scale;
          const startY = evalIgmExpr(c.startY, emptyParams) * scale;
          const spacingX = evalIgmExpr(c.spacingX, emptyParams) * scale;
          const spacingY = evalIgmExpr(c.spacingY, emptyParams) * scale;
          const countX = Math.max(1, Math.min(200, Math.round(evalIgmExpr(c.countX, emptyParams))));
          const countY = Math.max(1, Math.min(200, Math.round(evalIgmExpr(c.countY, emptyParams))));
          const angleDeg = c.angleDeg ? evalIgmExpr(c.angleDeg, emptyParams) : 0;
          const rad = angleDeg * DEG_TO_RAD;
          const cos = Math.cos(rad);
          const sin = Math.sin(rad);
          const surfaceZ = evalIgmExpr(c.drill.surfaceZ, emptyParams) * scale;
          const depthRaw = evalIgmExpr(c.drill.depth, emptyParams) * scale;
          const depth = depthRaw <= 0 ? depthRaw : -depthRaw;
          const zEnd = surfaceZ + depth;
          const zRetract = evalIgmExpr(c.drill.retractZ, emptyParams) * scale;
          const fz = Math.max(0.1, evalIgmExpr(c.drill.feed, emptyParams) * scale);
          const peck =
            c.drill.kind === 'peck_drill'
              ? Math.abs(evalIgmExpr(c.drill.peckDepth, emptyParams) * scale)
              : 0;
          const dwell =
            c.drill.kind === 'drill' && c.drill.dwellSec
              ? evalIgmExpr(c.drill.dwellSec, emptyParams)
              : 0;
          rapidZ = zRetract;

          for (let iy = 0; iy < countY; iy++) {
            for (let ix = 0; ix < countX; ix++) {
              const dx = ix * spacingX;
              const dy = iy * spacingY;
              const hx = startX + dx * cos - dy * sin;
              const hy = startY + dx * sin + dy * cos;
              const parts: string[] = [
                `N${eventNum++}`,
                'G100',
                `XA${fmt(hx)}`,
                `YA${fmt(hy)}`,
                `ZR${fmt(zRetract)}`,
                `ZE${fmt(zEnd)}`,
              ];
              if (c.drill.kind === 'peck_drill' && peck > EPS) {
                parts.push(`ZC${fmt(peck)}`);
              } else if (dwell > EPS) {
                parts.push(`P${feedFmt(dwell)}`);
              }
              parts.push(`FZ${feedFmt(fz)}`, `T${curTool}`);
              writer.writeLine(`${parts.join(' ')};`, srcLine);
              curX = hx;
              curY = hy;
              curZ = zRetract;
            }
          }
          break;
        }

        if (c.kind !== 'drill' && c.kind !== 'peck_drill') {
          break;
        }
        const hx = evalAxis(op.at?.x, curX);
        const hy = evalAxis(op.at?.y, curY);
        const surfaceZ = evalIgmExpr(c.surfaceZ, emptyParams) * scale;
        const depthRaw = evalIgmExpr(c.depth, emptyParams) * scale;
        const depth = depthRaw <= 0 ? depthRaw : -depthRaw;
        const zEnd = surfaceZ + depth;
        const zRetract = evalIgmExpr(c.retractZ, emptyParams) * scale;
        const fz = Math.max(0.1, evalIgmExpr(c.feed, emptyParams) * scale);
        rapidZ = zRetract;

        const parts: string[] = [
          `N${eventNum++}`,
          'G100',
          `XA${fmt(hx)}`,
          `YA${fmt(hy)}`,
          `ZR${fmt(zRetract)}`,
          `ZE${fmt(zEnd)}`,
        ];
        if (c.kind === 'peck_drill') {
          const peck = Math.abs(evalIgmExpr(c.peckDepth, emptyParams) * scale);
          if (peck > EPS) parts.push(`ZC${fmt(peck)}`);
        } else if (c.dwellSec) {
          const dwell = evalIgmExpr(c.dwellSec, emptyParams);
          if (dwell > EPS) parts.push(`P${feedFmt(dwell)}`);
        }
        parts.push(`FZ${feedFmt(fz)}`, `T${curTool}`);
        writer.writeLine(`${parts.join(' ')};`, srcLine);
        curX = hx;
        curY = hy;
        curZ = zRetract;
        break;
      }

      case 'm_code':
        if (op.code === 2 || op.code === 30) {
          // Emitted at footer
        }
        break;

      default:
        break;
    }
  }

  writer.writeLine(`N${eventNum} M02;`);
  writer.writeLine('%');

  const built = writer.build();
  return {
    code: built.code,
    lineMap: built.lineMap,
    warnings: [...built.warnings, ...warnings],
  };
}

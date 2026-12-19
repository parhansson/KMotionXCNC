import type { RadiusCompMode } from '@kmxcnc/plugin-sdk';
import type {
  PrototrakProgram,
  PrototrakStatement,
  PrototrakUnits,
} from './ast.js';

interface ParsedWords {
  words: Map<string, number>;
  gCodes: number[];
  mCodes: number[];
  programName?: string;
  eventNumber?: number;
  comment?: string;
}

const WORD_REGEX =
  /\b(PN[A-Za-z0-9_.-]+|CONRAD|FINISH|FIN|XA|YA|ZA|XI|YI|ZI|XB|YB|ZB|XE|YE|ZE|XC|YC|ZR|ZF|ZC|Z1|Z2|CR|CD|TC|FZ|FC|FE|LE|NH|XO|YO|ZO|MX|MY|A1|[A-Z])([-+]?(?:\d+\.?\d*|\.\d+))?/gi;

function stripParenComments(line: string): { code: string; comments: string[] } {
  const comments: string[] = [];
  const code = line.replace(/\(([^)]*)\)/g, (_m, inner: string) => {
    const trimmed = inner.trim();
    if (trimmed) comments.push(trimmed);
    return ' ';
  });
  return { code, comments };
}

function parseLineWords(rawLine: string): ParsedWords {
  const { code: noParens, comments } = stripParenComments(rawLine);
  // Remove trailing semicolon (ProtoTRAK end-of-block delimiter) and // comments
  const slashIdx = noParens.indexOf('//');
  let clean = noParens;
  if (slashIdx >= 0) {
    const c = noParens.slice(slashIdx + 2).trim();
    if (c) comments.push(c);
    clean = noParens.slice(0, slashIdx);
  }
  clean = clean.replace(/;+\s*$/, '').trim();

  const words = new Map<string, number>();
  const gCodes: number[] = [];
  const mCodes: number[] = [];
  let programName: string | undefined;
  let eventNumber: number | undefined;

  // Handle header like `%:100` or `%`
  if (/^%[:\s]*(\d+)?$/.test(clean)) {
    const m = clean.match(/^%[:\s]*(\d+)$/);
    if (m?.[1]) programName = m[1];
    return {
      words,
      gCodes,
      mCodes,
      ...(programName ? { programName } : {}),
      ...(comments.length > 0 ? { comment: comments.join(' ') } : {}),
    };
  }

  // Handle `PN <name>` (with space) or `PN<name>` (without space)
  const pnSpaced = clean.match(/\bPN\s+([A-Za-z0-9_.-]+)/i);
  if (pnSpaced?.[1]) {
    programName = pnSpaced[1];
    clean = clean.replace(/\bPN\s+[A-Za-z0-9_.-]+/i, ' ');
  }

  let match: RegExpExecArray | null;
  WORD_REGEX.lastIndex = 0;
  let isFirstToken = true;

  while ((match = WORD_REGEX.exec(clean)) !== null) {
    const key = match[1]!.toUpperCase();
    const valStr = match[2];

    if (key.startsWith('PN') && key.length > 2) {
      programName = key.slice(2);
      isFirstToken = false;
      continue;
    }

    const val = valStr !== undefined ? Number(valStr) : NaN;
    if (!Number.isFinite(val)) {
      if (key === 'MX') words.set('MX', 1);
      else if (key === 'MY') words.set('MY', 1);
      isFirstToken = false;
      continue;
    }

    if (key === 'N' && isFirstToken) {
      eventNumber = Math.floor(val);
    } else if (key === 'G') {
      gCodes.push(val);
    } else if (key === 'M') {
      mCodes.push(Math.floor(val));
    } else {
      words.set(key, val);
    }
    isFirstToken = false;
  }

  return {
    words,
    gCodes,
    mCodes,
    ...(programName ? { programName } : {}),
    ...(eventNumber !== undefined ? { eventNumber } : {}),
    ...(comments.length > 0 ? { comment: comments.join(' ') } : {}),
  };
}

function getFirst(words: Map<string, number>, keys: readonly string[]): number | undefined {
  for (const k of keys) {
    const v = words.get(k);
    if (v !== undefined) return v;
  }
  return undefined;
}

function parseComp(words: Map<string, number>, allowDAsComp: boolean): RadiusCompMode | undefined {
  const tc = words.get('TC');
  if (tc !== undefined) {
    if (tc === 1) return 'left';
    if (tc === 2) return 'right';
    return 'none';
  }
  if (allowDAsComp) {
    const d = words.get('D');
    if (d !== undefined) {
      if (d === 1) return 'left';
      if (d === 2) return 'right';
      return 'none';
    }
  }
  return undefined;
}

/**
 * Parses a ProtoTRAK MX3 conversational ASCII program (`.mx3` / `.cam`) into a structured AST.
 * Supports `PN` headers, `G20`/`G21` units, `G100`–`G109` event blocks, and standard
 * `G00`–`G03`/`M02`/`M30`/`T` helper blocks.
 */
export function parsePrototrakToAst(source: string): PrototrakProgram {
  const lines = source.split(/\r?\n/);
  const statements: PrototrakStatement[] = [];
  const warnings: string[] = [];
  let programName: string | undefined;
  let units: PrototrakUnits = 'mm';
  let unitsSeen = false;
  let modalIncremental = false;

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const raw = lines[i] ?? '';
    const trimmed = raw.trim();
    if (!trimmed) continue;

    // Pure `%` bookend
    if (/^%;?$/.test(trimmed)) continue;

    const parsed = parseLineWords(raw);
    const { words, gCodes, mCodes, eventNumber, comment } = parsed;
    const base = {
      line: lineNum,
      ...(eventNumber !== undefined ? { eventNumber } : {}),
      raw,
    };

    // Header line with PN and/or %:100
    if (parsed.programName !== undefined) {
      if (!programName) programName = parsed.programName;
      let headerUnits: PrototrakUnits | undefined;
      if (gCodes.includes(20)) {
        headerUnits = 'in';
        if (!unitsSeen) {
          units = 'in';
          unitsSeen = true;
        }
      } else if (gCodes.includes(21)) {
        headerUnits = 'mm';
        if (!unitsSeen) {
          units = 'mm';
          unitsSeen = true;
        }
      }
      statements.push({
        ...base,
        type: 'header',
        programName: parsed.programName,
        ...(headerUnits ? { units: headerUnits } : {}),
      });
      // If no other event G-code is on this line, continue
      if (!gCodes.some((g) => g >= 100 && g <= 109)) continue;
    }

    // Pure comment line
    if (gCodes.length === 0 && mCodes.length === 0 && words.size === 0) {
      if (comment) {
        statements.push({ ...base, type: 'comment', text: comment });
      }
      continue;
    }

    // Modal distance mode G90 / G91
    if (gCodes.includes(90)) modalIncremental = false;
    if (gCodes.includes(91)) modalIncremental = true;

    // Units G20 / G21
    if (gCodes.includes(20) || gCodes.includes(21)) {
      const nextUnits: PrototrakUnits = gCodes.includes(20) ? 'in' : 'mm';
      if (!unitsSeen) {
        units = nextUnits;
        unitsSeen = true;
      }
      statements.push({ ...base, type: 'units', units: nextUnits });
      if (gCodes.every((g) => g === 20 || g === 21 || g === 90 || g === 91 || g === 40 || g === 80)) {
        continue;
      }
    }

    // Program end M02 / M30
    if (mCodes.includes(2) || mCodes.includes(30)) {
      const endCode = mCodes.includes(30) ? 30 : 2;
      statements.push({ ...base, type: 'program_end', code: endCode });
      continue;
    }

    const tool = words.get('T');
    const spindleSpeed = words.get('S');
    const zRapid = getFirst(words, ['ZR', 'Z1']);
    const feed = words.get('F');
    const feedZ = getFirst(words, ['FZ', 'F']);

    // Primary ProtoTRAK event G-codes (G100..G109)
    const eventG = gCodes.find((g) => g >= 100 && g <= 109);
    if (eventG !== undefined) {
      switch (eventG) {
        case 100: {
          // G100: Position / Drill
          const xAbs = getFirst(words, ['XA', 'X', 'XE', 'XB']);
          const yAbs = getFirst(words, ['YA', 'Y', 'YE', 'YB']);
          const xInc = words.get('XI');
          const yInc = words.get('YI');
          const x = xAbs ?? xInc;
          const y = yAbs ?? yInc;
          const zEnd = getFirst(words, ['ZE', 'ZF', 'ZA', 'Z2', 'Z']);
          const zPeck = words.get('ZC');
          const dwellSec = words.get('P');
          statements.push({
            ...base,
            type: 'position_drill',
            ...(x !== undefined ? { x } : {}),
            ...(y !== undefined ? { y } : {}),
            ...(xAbs === undefined && xInc !== undefined ? { xIncremental: true } : {}),
            ...(yAbs === undefined && yInc !== undefined ? { yIncremental: true } : {}),
            ...(zRapid !== undefined ? { zRapid } : {}),
            ...(zEnd !== undefined ? { zEnd } : {}),
            ...(zPeck !== undefined ? { zPeck } : {}),
            ...(feedZ !== undefined ? { feedZ } : {}),
            ...(dwellSec !== undefined ? { dwellSec } : {}),
            ...(tool !== undefined ? { tool: Math.floor(tool) } : {}),
            ...(spindleSpeed !== undefined ? { spindleSpeed } : {}),
          });
          continue;
        }

        case 101: {
          // G101: Mill (Straight Line)
          const xBegin = words.get('XB');
          const yBegin = words.get('YB');
          const zBegin = words.get('ZB');
          const xEnd = getFirst(words, ['XE', 'XA', 'X', 'XI']);
          const yEnd = getFirst(words, ['YE', 'YA', 'Y', 'YI']);
          const zEnd = getFirst(words, ['ZE', 'ZF', 'ZA', 'Z2', 'Z', 'ZI']);
          const comp = parseComp(words, true);
          const cornerRadius = getFirst(words, ['CR', 'CONRAD']);
          const incremental =
            modalIncremental ||
            (words.has('XI') || words.has('YI') || words.has('ZI'));
          statements.push({
            ...base,
            type: 'mill',
            ...(xBegin !== undefined ? { xBegin } : {}),
            ...(yBegin !== undefined ? { yBegin } : {}),
            ...(zBegin !== undefined ? { zBegin } : {}),
            ...(xEnd !== undefined ? { xEnd } : {}),
            ...(yEnd !== undefined ? { yEnd } : {}),
            ...(zEnd !== undefined ? { zEnd } : {}),
            ...(zRapid !== undefined ? { zRapid } : {}),
            ...(comp !== undefined ? { comp } : {}),
            ...(cornerRadius !== undefined ? { cornerRadius } : {}),
            ...(feed !== undefined ? { feed } : {}),
            ...(feedZ !== undefined ? { feedZ } : {}),
            ...(tool !== undefined ? { tool: Math.floor(tool) } : {}),
            ...(spindleSpeed !== undefined ? { spindleSpeed } : {}),
            ...(incremental ? { incremental: true } : {}),
          });
          continue;
        }

        case 102:
        case 103: {
          // G102: Arc (CW by default, or D2 = CCW); G103: Arc (CCW)
          const dirWord = words.get('D');
          const clockwise =
            eventG === 103 ? false : dirWord === 2 ? false : true;
          const xBegin = words.get('XB');
          const yBegin = words.get('YB');
          const zBegin = words.get('ZB');
          const xEnd = getFirst(words, ['XE', 'XA', 'X']);
          const yEnd = getFirst(words, ['YE', 'YA', 'Y']);
          const zEnd = getFirst(words, ['ZE', 'ZF', 'ZA', 'Z2', 'Z']);
          const xc = words.get('XC');
          const yc = words.get('YC');
          const iOff = words.get('I');
          const jOff = words.get('J');
          const centerIsOffset = xc === undefined && yc === undefined && (iOff !== undefined || jOff !== undefined);
          const xCenter = centerIsOffset ? iOff : xc;
          const yCenter = centerIsOffset ? jOff : yc;
          const radius = getFirst(words, ['R', 'CR', 'CONRAD', 'CD']);
          const comp = parseComp(words, false);
          statements.push({
            ...base,
            type: 'arc',
            clockwise,
            ...(xBegin !== undefined ? { xBegin } : {}),
            ...(yBegin !== undefined ? { yBegin } : {}),
            ...(zBegin !== undefined ? { zBegin } : {}),
            ...(xEnd !== undefined ? { xEnd } : {}),
            ...(yEnd !== undefined ? { yEnd } : {}),
            ...(zEnd !== undefined ? { zEnd } : {}),
            ...(zRapid !== undefined ? { zRapid } : {}),
            ...(xCenter !== undefined ? { xCenter } : {}),
            ...(yCenter !== undefined ? { yCenter } : {}),
            ...(centerIsOffset ? { centerIsOffset: true } : {}),
            ...(radius !== undefined ? { radius } : {}),
            ...(comp !== undefined ? { comp } : {}),
            ...(feed !== undefined ? { feed } : {}),
            ...(feedZ !== undefined ? { feedZ } : {}),
            ...(tool !== undefined ? { tool: Math.floor(tool) } : {}),
            ...(spindleSpeed !== undefined ? { spindleSpeed } : {}),
          });
          continue;
        }

        case 104: {
          // G104: Bolt Hole Circle
          const xCenter = getFirst(words, ['XC', 'XA', 'X']) ?? 0;
          const yCenter = getFirst(words, ['YC', 'YA', 'Y']) ?? 0;
          const radius = getFirst(words, ['R', 'CR']) ?? 10;
          const startAngleDeg = getFirst(words, ['A', 'A1']) ?? 0;
          const holeCount = Math.max(
            1,
            Math.floor(getFirst(words, ['NH', 'H', 'K', 'P', 'N']) ?? 4),
          );
          const zEnd = getFirst(words, ['ZE', 'ZF', 'ZA', 'Z2', 'Z']) ?? -5;
          const zPeck = words.get('ZC');
          statements.push({
            ...base,
            type: 'bolt_hole',
            xCenter,
            yCenter,
            radius,
            startAngleDeg,
            holeCount,
            ...(zRapid !== undefined ? { zRapid } : {}),
            zEnd,
            ...(zPeck !== undefined ? { zPeck } : {}),
            ...(feedZ !== undefined ? { feedZ } : {}),
            ...(tool !== undefined ? { tool: Math.floor(tool) } : {}),
            ...(spindleSpeed !== undefined ? { spindleSpeed } : {}),
          });
          continue;
        }

        case 105: {
          // G105: Rectangular Pocket
          const hasCorners = words.has('XB') || words.has('XE');
          let x1: number;
          let y1: number;
          let x2: number;
          let y2: number;
          if (hasCorners) {
            x1 = getFirst(words, ['XB', 'XA', 'X']) ?? 0;
            y1 = getFirst(words, ['YB', 'YA', 'Y']) ?? 0;
            x2 = getFirst(words, ['XE']) ?? x1 + (words.get('I') ?? 10);
            y2 = getFirst(words, ['YE']) ?? y1 + (words.get('J') ?? 10);
          } else {
            const cx = getFirst(words, ['XC', 'XA', 'X']) ?? 0;
            const cy = getFirst(words, ['YC', 'YA', 'Y']) ?? 0;
            const w = Math.abs(words.get('I') ?? 10);
            const h = Math.abs(words.get('J') ?? 10);
            x1 = cx - w / 2;
            y1 = cy - h / 2;
            x2 = cx + w / 2;
            y2 = cy + h / 2;
          }
          const zEnd = getFirst(words, ['ZE', 'ZF', 'ZA', 'Z2', 'Z']) ?? -2;
          const zStep = words.get('ZC');
          const cornerRadius = getFirst(words, ['CR', 'R']);
          const finishAllowance = getFirst(words, ['FC', 'FIN', 'FINISH']);
          const clockwise = words.get('D') !== 2;
          statements.push({
            ...base,
            type: 'rect_pocket',
            x1,
            y1,
            x2,
            y2,
            ...(zRapid !== undefined ? { zRapid } : {}),
            zEnd,
            ...(zStep !== undefined ? { zStep } : {}),
            ...(cornerRadius !== undefined ? { cornerRadius } : {}),
            ...(finishAllowance !== undefined ? { finishAllowance } : {}),
            clockwise,
            ...(feed !== undefined ? { feed } : {}),
            ...(feedZ !== undefined ? { feedZ } : {}),
            ...(tool !== undefined ? { tool: Math.floor(tool) } : {}),
            ...(spindleSpeed !== undefined ? { spindleSpeed } : {}),
          });
          continue;
        }

        case 106: {
          // G106: Circular Pocket
          const xCenter = getFirst(words, ['XC', 'XA', 'X']) ?? 0;
          const yCenter = getFirst(words, ['YC', 'YA', 'Y']) ?? 0;
          const radius = Math.abs(getFirst(words, ['R', 'CR']) ?? 10);
          const zEnd = getFirst(words, ['ZE', 'ZF', 'ZA', 'Z2', 'Z']) ?? -2;
          const zStep = words.get('ZC');
          const finishAllowance = getFirst(words, ['FC', 'FIN', 'FINISH']);
          const clockwise = words.get('D') !== 2;
          statements.push({
            ...base,
            type: 'circ_pocket',
            xCenter,
            yCenter,
            radius,
            ...(zRapid !== undefined ? { zRapid } : {}),
            zEnd,
            ...(zStep !== undefined ? { zStep } : {}),
            ...(finishAllowance !== undefined ? { finishAllowance } : {}),
            clockwise,
            ...(feed !== undefined ? { feed } : {}),
            ...(feedZ !== undefined ? { feedZ } : {}),
            ...(tool !== undefined ? { tool: Math.floor(tool) } : {}),
            ...(spindleSpeed !== undefined ? { spindleSpeed } : {}),
          });
          continue;
        }

        case 107: {
          // G107: Rectangular or Circular Frame (Profile)
          const hasCircleCenter = (words.has('XC') || words.has('YC')) && words.has('R') && !words.has('XE');
          const zEnd = getFirst(words, ['ZE', 'ZF', 'ZA', 'Z2', 'Z']) ?? -2;
          const zStep = words.get('ZC');
          const clockwise = words.get('D') !== 2;
          const comp = parseComp(words, false);
          if (hasCircleCenter) {
            statements.push({
              ...base,
              type: 'frame',
              shape: 'circle',
              xCenter: getFirst(words, ['XC', 'XA', 'X']) ?? 0,
              yCenter: getFirst(words, ['YC', 'YA', 'Y']) ?? 0,
              radius: Math.abs(words.get('R') ?? 10),
              ...(zRapid !== undefined ? { zRapid } : {}),
              zEnd,
              ...(zStep !== undefined ? { zStep } : {}),
              clockwise,
              ...(comp !== undefined ? { comp } : {}),
              ...(feed !== undefined ? { feed } : {}),
              ...(feedZ !== undefined ? { feedZ } : {}),
              ...(tool !== undefined ? { tool: Math.floor(tool) } : {}),
              ...(spindleSpeed !== undefined ? { spindleSpeed } : {}),
            });
          } else {
            const x1 = getFirst(words, ['XB', 'XA', 'X']) ?? 0;
            const y1 = getFirst(words, ['YB', 'YA', 'Y']) ?? 0;
            const x2 = getFirst(words, ['XE']) ?? x1 + (words.get('I') ?? 10);
            const y2 = getFirst(words, ['YE']) ?? y1 + (words.get('J') ?? 10);
            const cornerRadius = getFirst(words, ['CR', 'R']);
            statements.push({
              ...base,
              type: 'frame',
              shape: 'rect',
              x1,
              y1,
              x2,
              y2,
              ...(cornerRadius !== undefined ? { cornerRadius } : {}),
              ...(zRapid !== undefined ? { zRapid } : {}),
              zEnd,
              ...(zStep !== undefined ? { zStep } : {}),
              clockwise,
              ...(comp !== undefined ? { comp } : {}),
              ...(feed !== undefined ? { feed } : {}),
              ...(feedZ !== undefined ? { feedZ } : {}),
              ...(tool !== undefined ? { tool: Math.floor(tool) } : {}),
              ...(spindleSpeed !== undefined ? { spindleSpeed } : {}),
            });
          }
          continue;
        }

        case 108: {
          // G108: Repeat Event Range
          const firstEvent = Math.floor(getFirst(words, ['FE', 'B', 'P']) ?? 1);
          const lastEvent = Math.floor(getFirst(words, ['LE', 'E', 'Q']) ?? firstEvent);
          const count = Math.max(1, Math.floor(getFirst(words, ['K', 'N', 'H']) ?? 1));
          const xOffset = getFirst(words, ['XO', 'XI', 'X']) ?? 0;
          const yOffset = getFirst(words, ['YO', 'YI', 'Y']) ?? 0;
          const zOffset = getFirst(words, ['ZO', 'ZI', 'Z']) ?? 0;
          statements.push({
            ...base,
            type: 'repeat',
            firstEvent,
            lastEvent,
            count,
            xOffset,
            yOffset,
            zOffset,
          });
          continue;
        }

        case 109: {
          // G109: Mirror Event Range
          const firstEvent = Math.floor(getFirst(words, ['FE', 'B', 'P']) ?? 1);
          const lastEvent = Math.floor(getFirst(words, ['LE', 'E', 'Q']) ?? firstEvent);
          const mirrorX = words.has('MX') || words.has('X') || words.has('XA');
          const mirrorY = words.has('MY') || words.has('Y') || words.has('YA');
          const xAxis = getFirst(words, ['XA', 'X']);
          const yAxis = getFirst(words, ['YA', 'Y']);
          statements.push({
            ...base,
            type: 'mirror',
            firstEvent,
            lastEvent,
            mirrorX: mirrorX || !mirrorY,
            mirrorY,
            ...(xAxis !== undefined ? { xAxis } : {}),
            ...(yAxis !== undefined ? { yAxis } : {}),
          });
          continue;
        }
      }
    }

    // Dwell G04 P<sec>
    if (gCodes.includes(4)) {
      const seconds = getFirst(words, ['P', 'X']) ?? 0;
      statements.push({
        ...base,
        type: 'dwell',
        seconds,
      });
      continue;
    }

    // Standard G00 / G01 / G02 / G03 fallbacks (sometimes mixed into .CAM files)
    const stdG = gCodes.find((g) => g === 0 || g === 1 || g === 2 || g === 3);
    if (stdG !== undefined) {
      const xEnd = getFirst(words, ['X', 'XA', 'XE', 'XI']);
      const yEnd = getFirst(words, ['Y', 'YA', 'YE', 'YI']);
      const zEnd = getFirst(words, ['Z', 'ZA', 'ZE', 'ZI']);
      if (stdG === 0 || stdG === 1) {
        statements.push({
          ...base,
          type: 'mill',
          rapid: stdG === 0,
          ...(xEnd !== undefined ? { xEnd } : {}),
          ...(yEnd !== undefined ? { yEnd } : {}),
          ...(zEnd !== undefined ? { zEnd } : {}),
          ...(feed !== undefined ? { feed } : {}),
          ...(tool !== undefined ? { tool: Math.floor(tool) } : {}),
          ...(spindleSpeed !== undefined ? { spindleSpeed } : {}),
          ...(modalIncremental ? { incremental: true } : {}),
        });
        continue;
      } else {
        const iOff = words.get('I');
        const jOff = words.get('J');
        const xc = words.get('XC');
        const yc = words.get('YC');
        const centerIsOffset = xc === undefined && yc === undefined && (iOff !== undefined || jOff !== undefined);
        const radius = getFirst(words, ['R', 'CR']);
        statements.push({
          ...base,
          type: 'arc',
          clockwise: stdG === 2,
          ...(xEnd !== undefined ? { xEnd } : {}),
          ...(yEnd !== undefined ? { yEnd } : {}),
          ...(zEnd !== undefined ? { zEnd } : {}),
          ...(centerIsOffset
            ? { ...(iOff !== undefined ? { xCenter: iOff } : {}), ...(jOff !== undefined ? { yCenter: jOff } : {}), centerIsOffset: true }
            : { ...(xc !== undefined ? { xCenter: xc } : {}), ...(yc !== undefined ? { yCenter: yc } : {}) }),
          ...(radius !== undefined ? { radius } : {}),
          ...(feed !== undefined ? { feed } : {}),
          ...(tool !== undefined ? { tool: Math.floor(tool) } : {}),
          ...(spindleSpeed !== undefined ? { spindleSpeed } : {}),
        });
        continue;
      }
    }

    // Tool change T<n> [M06]
    if (tool !== undefined && (mCodes.includes(6) || gCodes.length === 0)) {
      statements.push({
        ...base,
        type: 'tool_change',
        tool: Math.floor(tool),
        ...(spindleSpeed !== undefined ? { spindleSpeed } : {}),
      });
      continue;
    }

    // Spindle M03 / M04 / M05
    if (mCodes.includes(3) || mCodes.includes(4) || mCodes.includes(5)) {
      const state = mCodes.includes(3) ? 'cw' : mCodes.includes(4) ? 'ccw' : 'off';
      statements.push({
        ...base,
        type: 'spindle',
        state,
        ...(spindleSpeed !== undefined ? { speed: spindleSpeed } : {}),
      });
      continue;
    }

    // Coolant M07 / M08 / M09
    if (mCodes.includes(7) || mCodes.includes(8) || mCodes.includes(9)) {
      const mode = mCodes.includes(8) ? 'flood' : mCodes.includes(7) ? 'mist' : 'off';
      statements.push({
        ...base,
        type: 'coolant',
        mode,
      });
      continue;
    }

    // Modal setup lines like G40 / G80 / G90 / G91 with nothing else
    if (gCodes.every((g) => g === 40 || g === 80 || g === 90 || g === 91)) {
      continue;
    }

    warnings.push(`Line ${lineNum}: unrecognized ProtoTRAK MX3 block "${trimmed}"`);
    statements.push({
      ...base,
      type: 'unknown',
      reason: `Unrecognized block: ${trimmed}`,
    });
  }

  return {
    ...(programName ? { name: programName } : {}),
    units,
    statements,
    warnings,
  };
}

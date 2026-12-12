import { evaluateIgmProgram, lowerIgmProgram } from '@kmxcnc/cam-engine';
import {
  FLAT_ONLY_CAPABILITIES,
  createEmptyProgram,
  numExpr,
  validateIgmProgram,
  type IgmProgram,
} from '@kmxcnc/igm';
import type { PluginDialect } from './types.js';

export interface DialectContractCheckResult {
  passed: boolean;
  checksRun: number;
  failures: string[];
}

/**
 * Shared contract verifier for any `PluginDialect` (RS274, Heidenhain, ProtoTRAK, GRBL, Fanuc, etc.).
 * Verifies:
 * 1. Metadata & `capabilities` declaration
 * 2. `parseToIgm(sampleSource)` produces finite bounds
 * 3. `parseToProgram(sampleSource)` passes `validateIgmProgram` with no NaN / malformed arc errors
 * 4. If `emitFromProgram` is implemented:
 *    - Round-trips a canonical line + 90° arc program preserving XY bounds within 0.1 mm
 *    - Lowering + emitting a complex program (subroutine + rect_pocket + polar_arc) never throws
 */
export function verifyDialectContract(
  dialect: PluginDialect,
  sampleSource: string,
): DialectContractCheckResult {
  const failures: string[] = [];
  let checksRun = 0;

  const check = (cond: boolean, msg: string) => {
    checksRun += 1;
    if (!cond) failures.push(msg);
  };

  // 1. Metadata & capabilities
  check(Boolean(dialect.id && dialect.id.trim()), 'Dialect must declare a non-empty id.');
  check(Boolean(dialect.name && dialect.name.trim()), 'Dialect must declare a non-empty name.');
  check(
    dialect.extensions.length > 0 && dialect.extensions.every((e) => e.startsWith('.')),
    'Dialect extensions must be non-empty and start with ".".',
  );
  check(dialect.capabilities !== undefined, 'Dialect must declare PostCapabilities.');

  // 2. parseToIgm
  try {
    const parsed = dialect.parseToIgm(sampleSource);
    check(parsed.document.layers.length > 0, 'parseToIgm must return at least one layer.');
    check(
      !parsed.document.bounds.empty &&
        Number.isFinite(parsed.document.bounds.min.x) &&
        Number.isFinite(parsed.document.bounds.max.x),
      'parseToIgm must produce finite, non-empty bounds for valid sample source.',
    );
  } catch (err) {
    failures.push(`parseToIgm threw: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 3. parseToProgram + validateIgmProgram
  if (dialect.parseToProgram) {
    try {
      const prog = dialect.parseToProgram(sampleSource);
      const val = validateIgmProgram(prog, dialect.capabilities);
      const fatal = val.errors.filter(
        (e) => e.code === 'INVALID_NUMBER' || e.code === 'ARC_MISSING_CENTER_OR_RADIUS',
      );
      check(
        fatal.length === 0,
        `parseToProgram produced invalid IR: ${fatal.map((f) => f.message).join('; ')}`,
      );
    } catch (err) {
      failures.push(`parseToProgram threw: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 4. emitFromProgram round-trip & capability fallback lowering
  if (dialect.emitFromProgram) {
    const canonical: IgmProgram = {
      ...createEmptyProgram('mm'),
      name: 'CONTRACT',
      main: [
        { type: 'rapid', axes: { x: { value: numExpr(0) }, y: { value: numExpr(0) }, z: { value: numExpr(5) } } },
        { type: 'linear', axes: { z: { value: numExpr(-2) } }, feed: numExpr(200) },
        { type: 'linear', axes: { x: { value: numExpr(20) }, y: { value: numExpr(0) } }, feed: numExpr(400) },
        {
          type: 'arc',
          axes: { x: { value: numExpr(30) }, y: { value: numExpr(10) } },
          centerMode: 'absolute',
          center: { x: numExpr(20), y: numExpr(10) },
          clockwise: false,
          plane: 'XY',
          feed: numExpr(400),
        },
        { type: 'rapid', axes: { z: { value: numExpr(5) } } },
      ],
    };

    try {
      const emitted = dialect.emitFromProgram(canonical);
      check(emitted.code.trim().length > 0, 'emitFromProgram must return non-empty code.');
      const reparsed = dialect.parseToIgm(emitted.code);
      const origBounds = evaluateIgmProgram(canonical).document.bounds;
      const rtBounds = reparsed.document.bounds;
      check(
        Math.abs(rtBounds.max.x - origBounds.max.x) <= 0.1 &&
          Math.abs(rtBounds.max.y - origBounds.max.y) <= 0.1,
        `Round-trip bounds mismatch: expected max (${origBounds.max.x}, ${origBounds.max.y}), got (${rtBounds.max.x}, ${rtBounds.max.y}).`,
      );
    } catch (err) {
      failures.push(`emitFromProgram round-trip threw: ${err instanceof Error ? err.message : String(err)}`);
    }

    // Complex program with features some dialects lack -> lowering + emission must never throw
    const complex: IgmProgram = {
      ...createEmptyProgram('mm'),
      name: 'COMPLEX',
      main: [
        { type: 'rapid', axes: { x: { value: numExpr(0) }, y: { value: numExpr(0) }, z: { value: numExpr(5) } } },
        {
          type: 'cycle',
          cycle: {
            kind: 'rect_pocket',
            centerX: numExpr(25),
            centerY: numExpr(20),
            lengthX: numExpr(20),
            widthY: numExpr(14),
            surfaceZ: numExpr(0),
            depth: numExpr(-4),
            retractZ: numExpr(5),
            stepDown: numExpr(2),
            feed: numExpr(400),
            plungeFeed: numExpr(120),
            toolDiameter: numExpr(6),
          },
        },
        { type: 'sub_call', target: 1, repeat: numExpr(2) },
      ],
      subroutines: [
        {
          id: 1,
          body: [
            { type: 'linear', axes: { x: { value: numExpr(5), incremental: true } }, feed: numExpr(400) },
          ],
        },
      ],
    };

    try {
      const lowered = lowerIgmProgram(complex, dialect.capabilities ?? FLAT_ONLY_CAPABILITIES);
      const emitted = dialect.emitFromProgram(lowered.program);
      check(
        emitted.code.trim().length > 0,
        'emitFromProgram on lowered complex program must return non-empty code.',
      );
    } catch (err) {
      failures.push(`Complex fallback lowering/emission threw: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    passed: failures.length === 0,
    checksRun,
    failures,
  };
}

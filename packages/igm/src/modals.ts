import type { ArcPlane, RadiusCompMode } from './types';

export type MCodeTiming = 'before' | 'during' | 'after';

export type MCodeModalGroup = 'spindle' | 'coolant' | 'program' | 'cycle' | 'custom';

export type MCodeDialect = 'rs274' | 'heidenhain';

export interface MCodeSpec {
  code: number;
  timing: MCodeTiming;
  modalGroup?: MCodeModalGroup;
  description: string;
  dialectOverrides?: Partial<Record<MCodeDialect, MCodeTiming>>;
}

export const STANDARD_MCODE_SPECS: Readonly<Record<number, MCodeSpec>> = Object.freeze({
  // Before motion
  3: {
    code: 3,
    timing: 'before',
    modalGroup: 'spindle',
    description: 'Spindle on clockwise',
  },
  4: {
    code: 4,
    timing: 'before',
    modalGroup: 'spindle',
    description: 'Spindle on counter-clockwise',
  },
  6: {
    code: 6,
    timing: 'before',
    description: 'Tool change',
  },
  7: {
    code: 7,
    timing: 'before',
    modalGroup: 'coolant',
    description: 'Mist coolant on',
  },
  8: {
    code: 8,
    timing: 'before',
    modalGroup: 'coolant',
    description: 'Flood coolant on',
  },
  13: {
    code: 13,
    timing: 'before',
    modalGroup: 'spindle',
    description: 'Spindle on clockwise and flood coolant on (Heidenhain)',
  },
  14: {
    code: 14,
    timing: 'before',
    modalGroup: 'spindle',
    description: 'Spindle on counter-clockwise and flood coolant on (Heidenhain)',
  },

  // During motion
  62: {
    code: 62,
    timing: 'during',
    modalGroup: 'custom',
    description: 'Turn on digital output synchronized with motion',
  },
  63: {
    code: 63,
    timing: 'during',
    modalGroup: 'custom',
    description: 'Turn off digital output synchronized with motion',
  },
  64: {
    code: 64,
    timing: 'during',
    modalGroup: 'custom',
    description: 'Turn on digital output immediately',
  },
  65: {
    code: 65,
    timing: 'during',
    modalGroup: 'custom',
    description: 'Turn off digital output immediately',
  },
  67: {
    code: 67,
    timing: 'during',
    modalGroup: 'custom',
    description: 'Set analog output synchronized with motion',
  },
  90: {
    code: 90,
    timing: 'during',
    modalGroup: 'custom',
    description: 'Constant contouring speed at corners (Heidenhain)',
  },
  91: {
    code: 91,
    timing: 'during',
    modalGroup: 'custom',
    description: 'Machine coordinate system for current block (Heidenhain)',
  },
  92: {
    code: 92,
    timing: 'during',
    modalGroup: 'custom',
    description: 'Machine datum coordinate system for current block (Heidenhain)',
  },
  126: {
    code: 126,
    timing: 'during',
    modalGroup: 'custom',
    description: 'Shortest-path traverse of rotary axes (Heidenhain)',
  },
  128: {
    code: 128,
    timing: 'during',
    modalGroup: 'custom',
    description: 'Maintain tool tip position during rotary axis movement / TCPM on (Heidenhain)',
  },
  129: {
    code: 129,
    timing: 'during',
    modalGroup: 'custom',
    description: 'Reset M128 / TCPM off (Heidenhain)',
  },

  // After motion
  0: {
    code: 0,
    timing: 'after',
    modalGroup: 'program',
    description: 'Program stop',
  },
  1: {
    code: 1,
    timing: 'after',
    modalGroup: 'program',
    description: 'Optional program stop',
  },
  2: {
    code: 2,
    timing: 'after',
    modalGroup: 'program',
    description: 'Program end',
  },
  5: {
    code: 5,
    timing: 'after',
    modalGroup: 'spindle',
    description: 'Spindle stop',
  },
  9: {
    code: 9,
    timing: 'after',
    modalGroup: 'coolant',
    description: 'Coolant off',
  },
  30: {
    code: 30,
    timing: 'after',
    modalGroup: 'program',
    description: 'Program end and rewind',
  },
  89: {
    code: 89,
    timing: 'after',
    modalGroup: 'cycle',
    description: 'Modal cycle call after positioning move (Heidenhain)',
  },
  99: {
    code: 99,
    timing: 'after',
    modalGroup: 'cycle',
    description: 'Cycle call after move (Heidenhain) / subroutine return (RS274)',
  },
});

/**
 * Looks up the specification for an M-code, applying optional custom timing overrides.
 * Returns a synthetic custom spec if the code is present in `customTimings` but not in `STANDARD_MCODE_SPECS`.
 */
export function getMCodeSpec(
  code: number,
  customTimings?: Readonly<Record<number, MCodeTiming>>,
): MCodeSpec | undefined {
  const customTiming = customTimings?.[code];
  const standard = STANDARD_MCODE_SPECS[code];

  if (standard) {
    if (customTiming !== undefined && customTiming !== standard.timing) {
      return { ...standard, timing: customTiming };
    }
    return standard;
  }

  if (customTiming !== undefined) {
    return {
      code,
      timing: customTiming,
      modalGroup: 'custom',
      description: `Custom M${code}`,
    };
  }

  return undefined;
}

/**
 * Resolves the execution timing (`before` | `during` | `after`) for an M-code.
 * Precedence: `customTimings` > `spec.dialectOverrides[dialect]` > `spec.timing` > `'before'`.
 */
export function getMCodeTiming(
  code: number,
  dialect?: MCodeDialect,
  customTimings?: Readonly<Record<number, MCodeTiming>>,
): MCodeTiming {
  const customTiming = customTimings?.[code];
  if (customTiming !== undefined) {
    return customTiming;
  }

  const spec = STANDARD_MCODE_SPECS[code];
  if (spec) {
    if (dialect && spec.dialectOverrides?.[dialect] !== undefined) {
      return spec.dialectOverrides[dialect]!;
    }
    return spec.timing;
  }

  return 'before';
}

export interface PartitionedMCodes {
  before: number[];
  during: number[];
  after: number[];
}

/**
 * Partitions a list of M-codes into `before`, `during`, and `after` buckets while preserving order within each bucket.
 */
export function partitionMCodesByTiming(
  codes: readonly number[],
  dialect?: MCodeDialect,
  customTimings?: Readonly<Record<number, MCodeTiming>>,
): PartitionedMCodes {
  const before: number[] = [];
  const during: number[] = [];
  const after: number[] = [];

  for (const code of codes) {
    const timing = getMCodeTiming(code, dialect, customTimings);
    if (timing === 'before') {
      before.push(code);
    } else if (timing === 'during') {
      during.push(code);
    } else {
      after.push(code);
    }
  }

  return { before, during, after };
}

export type IgmMotionMode = 'rapid' | 'linear' | 'arc_cw' | 'arc_ccw' | 'cycle';
export type IgmSpindleState = 'cw' | 'ccw' | 'off';
export type IgmCoolantMode = 'flood' | 'mist' | 'off';
export type IgmRetractMode = 'initial' | 'r_plane';

export interface IgmModalState {
  units?: 'mm' | 'in';
  plane?: ArcPlane;
  distanceMode?: 'absolute' | 'incremental';
  motion?: IgmMotionMode;
  radiusComp?: RadiusCompMode;
  radiusCompToolOffset?: number;
  toolLengthComp?: boolean;
  toolLengthOffset?: number;
  feed?: number | string;
  spindle?: IgmSpindleState;
  spindleSpeed?: number | string;
  coolant?: IgmCoolantMode;
  tool?: number | string;
  retractMode?: IgmRetractMode;
}

function valuesEqual(a: number | string | undefined, b: number | string | undefined): boolean {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number') {
    return Math.abs(a - b) < 1e-9;
  }
  return false;
}

/**
 * Tracks canonical CNC modal state across `IgmProgram` emission to suppress redundant modal commands.
 *
 * Conventions:
 * - `shouldEmit*` (except `shouldEmitMCode`) are pure predicates; pair with `commit*` or use `track*` (check + commit).
 * - `shouldEmitMCode(code)` returns `false` if an identical modal M-code (M3/M4/M5/M7/M8/M9/M13/M14) is already active,
 *   and updates tracked spindle/coolant modal state when returning `true`.
 */
export class IgmModalTracker {
  private state: IgmModalState = {};

  constructor(initialState?: Partial<IgmModalState>) {
    if (initialState) {
      this.state = { ...initialState };
    }
  }

  /** Returns a shallow snapshot of the current modal state. */
  getState(): Readonly<IgmModalState> {
    return { ...this.state };
  }

  /** Resets all tracked modal state to unknown (`undefined`). */
  reset(): void {
    this.state = {};
  }

  /**
   * Resets volatile modal state at subroutine boundaries (entry or return) while preserving program-wide `units`.
   */
  resetForSubroutine(): void {
    const units = this.state.units;
    this.state = units !== undefined ? { units } : {};
  }

  // Units (G20 / G21)
  shouldEmitUnits(unit: 'mm' | 'in'): boolean {
    return this.state.units !== unit;
  }

  commitUnits(unit: 'mm' | 'in'): void {
    this.state.units = unit;
  }

  trackUnits(unit: 'mm' | 'in'): boolean {
    if (!this.shouldEmitUnits(unit)) return false;
    this.commitUnits(unit);
    return true;
  }

  // Plane (G17 / G18 / G19)
  shouldEmitPlane(plane: ArcPlane): boolean {
    return this.state.plane !== plane;
  }

  commitPlane(plane: ArcPlane): void {
    this.state.plane = plane;
  }

  trackPlane(plane: ArcPlane): boolean {
    if (!this.shouldEmitPlane(plane)) return false;
    this.commitPlane(plane);
    return true;
  }

  // Distance mode (G90 / G91)
  shouldEmitDistanceMode(mode: 'absolute' | 'incremental'): boolean {
    return this.state.distanceMode !== mode;
  }

  commitDistanceMode(mode: 'absolute' | 'incremental'): void {
    this.state.distanceMode = mode;
  }

  trackDistanceMode(mode: 'absolute' | 'incremental'): boolean {
    if (!this.shouldEmitDistanceMode(mode)) return false;
    this.commitDistanceMode(mode);
    return true;
  }

  // Motion mode (G0 / G1 / G2 / G3 / canned cycle)
  shouldEmitMotion(motion: IgmMotionMode): boolean {
    return this.state.motion !== motion;
  }

  commitMotion(motion: IgmMotionMode): void {
    this.state.motion = motion;
  }

  trackMotion(motion: IgmMotionMode): boolean {
    if (!this.shouldEmitMotion(motion)) return false;
    this.commitMotion(motion);
    return true;
  }

  // Cutter radius compensation (G40 / G41 / G42)
  shouldEmitRadiusComp(mode: RadiusCompMode, toolOffset?: number): boolean {
    if (this.state.radiusComp !== mode) {
      return true;
    }
    if (mode === 'none') {
      return false;
    }
    if (toolOffset !== undefined && this.state.radiusCompToolOffset !== toolOffset) {
      return true;
    }
    return false;
  }

  commitRadiusComp(mode: RadiusCompMode, toolOffset?: number): void {
    this.state.radiusComp = mode;
    if (mode === 'none') {
      this.state.radiusCompToolOffset = undefined;
    } else if (toolOffset !== undefined) {
      this.state.radiusCompToolOffset = toolOffset;
    }
  }

  trackRadiusComp(mode: RadiusCompMode, toolOffset?: number): boolean {
    if (!this.shouldEmitRadiusComp(mode, toolOffset)) return false;
    this.commitRadiusComp(mode, toolOffset);
    return true;
  }

  // Tool length compensation (G43 / G49)
  shouldEmitToolLengthComp(active: boolean, offsetIndex?: number): boolean {
    if (this.state.toolLengthComp !== active) {
      return true;
    }
    if (!active) {
      return false;
    }
    if (offsetIndex !== undefined && this.state.toolLengthOffset !== offsetIndex) {
      return true;
    }
    return false;
  }

  commitToolLengthComp(active: boolean, offsetIndex?: number): void {
    this.state.toolLengthComp = active;
    if (!active) {
      this.state.toolLengthOffset = undefined;
    } else if (offsetIndex !== undefined) {
      this.state.toolLengthOffset = offsetIndex;
    }
  }

  trackToolLengthComp(active: boolean, offsetIndex?: number): boolean {
    if (!this.shouldEmitToolLengthComp(active, offsetIndex)) return false;
    this.commitToolLengthComp(active, offsetIndex);
    return true;
  }

  // Feed rate (F)
  shouldEmitFeed(feed: number | string): boolean {
    return !valuesEqual(this.state.feed, feed);
  }

  commitFeed(feed: number | string): void {
    this.state.feed = feed;
  }

  trackFeed(feed: number | string): boolean {
    if (!this.shouldEmitFeed(feed)) return false;
    this.commitFeed(feed);
    return true;
  }

  // Spindle state (M3 / M4 / M5) & speed (S)
  shouldEmitSpindle(spindle: IgmSpindleState, speed?: number | string): boolean {
    if (this.state.spindle !== spindle) {
      return true;
    }
    if (speed !== undefined && !valuesEqual(this.state.spindleSpeed, speed)) {
      return true;
    }
    return false;
  }

  commitSpindle(spindle: IgmSpindleState, speed?: number | string): void {
    this.state.spindle = spindle;
    if (speed !== undefined) {
      this.state.spindleSpeed = speed;
    }
  }

  trackSpindle(spindle: IgmSpindleState, speed?: number | string): boolean {
    if (!this.shouldEmitSpindle(spindle, speed)) return false;
    this.commitSpindle(spindle, speed);
    return true;
  }

  shouldEmitSpindleSpeed(speed: number | string): boolean {
    return !valuesEqual(this.state.spindleSpeed, speed);
  }

  commitSpindleSpeed(speed: number | string): void {
    this.state.spindleSpeed = speed;
  }

  trackSpindleSpeed(speed: number | string): boolean {
    if (!this.shouldEmitSpindleSpeed(speed)) return false;
    this.commitSpindleSpeed(speed);
    return true;
  }

  // Coolant (M7 / M8 / M9)
  shouldEmitCoolant(mode: IgmCoolantMode): boolean {
    return this.state.coolant !== mode;
  }

  commitCoolant(mode: IgmCoolantMode): void {
    this.state.coolant = mode;
  }

  trackCoolant(mode: IgmCoolantMode): boolean {
    if (!this.shouldEmitCoolant(mode)) return false;
    this.commitCoolant(mode);
    return true;
  }

  // Tool (T)
  shouldEmitTool(tool: number | string): boolean {
    return !valuesEqual(this.state.tool, tool);
  }

  commitTool(tool: number | string): void {
    this.state.tool = tool;
  }

  trackTool(tool: number | string): boolean {
    if (!this.shouldEmitTool(tool)) return false;
    this.commitTool(tool);
    return true;
  }

  // Canned cycle retract mode (G98 / G99)
  shouldEmitRetractMode(mode: IgmRetractMode): boolean {
    return this.state.retractMode !== mode;
  }

  commitRetractMode(mode: IgmRetractMode): void {
    this.state.retractMode = mode;
  }

  trackRetractMode(mode: IgmRetractMode): boolean {
    if (!this.shouldEmitRetractMode(mode)) return false;
    this.commitRetractMode(mode);
    return true;
  }

  /**
   * Unconditionally updates tracked spindle/coolant modal state for an emitted M-code.
   */
  commitMCode(code: number): void {
    switch (code) {
      case 3:
        this.state.spindle = 'cw';
        break;
      case 4:
        this.state.spindle = 'ccw';
        break;
      case 5:
        this.state.spindle = 'off';
        break;
      case 7:
        this.state.coolant = 'mist';
        break;
      case 8:
        this.state.coolant = 'flood';
        break;
      case 9:
        this.state.coolant = 'off';
        break;
      case 13:
        this.state.spindle = 'cw';
        this.state.coolant = 'flood';
        break;
      case 14:
        this.state.spindle = 'ccw';
        this.state.coolant = 'flood';
        break;
      default:
        break;
    }
  }

  /**
   * Returns `false` if an identical modal M-code (M3/M4/M5/M7/M8/M9/M13/M14) is already active.
   * Otherwise updates the tracked spindle/coolant modal state and returns `true`.
   * Non-modal and custom M-codes always return `true`.
   */
  shouldEmitMCode(code: number): boolean {
    switch (code) {
      case 3:
        if (this.state.spindle === 'cw') return false;
        this.state.spindle = 'cw';
        return true;
      case 4:
        if (this.state.spindle === 'ccw') return false;
        this.state.spindle = 'ccw';
        return true;
      case 5:
        if (this.state.spindle === 'off') return false;
        this.state.spindle = 'off';
        return true;
      case 7:
        if (this.state.coolant === 'mist') return false;
        this.state.coolant = 'mist';
        return true;
      case 8:
        if (this.state.coolant === 'flood') return false;
        this.state.coolant = 'flood';
        return true;
      case 9:
        if (this.state.coolant === 'off') return false;
        this.state.coolant = 'off';
        return true;
      case 13:
        if (this.state.spindle === 'cw' && this.state.coolant === 'flood') return false;
        this.state.spindle = 'cw';
        this.state.coolant = 'flood';
        return true;
      case 14:
        if (this.state.spindle === 'ccw' && this.state.coolant === 'flood') return false;
        this.state.spindle = 'ccw';
        this.state.coolant = 'flood';
        return true;
      default:
        return true;
    }
  }
}

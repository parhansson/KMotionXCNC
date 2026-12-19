import type { RadiusCompMode } from '@kmxcnc/plugin-sdk';

export type PrototrakUnits = 'mm' | 'in';

export type PrototrakDirection = 'cw' | 'ccw';

export interface PrototrakBaseNode {
  /** 1-based source line number. */
  line: number;
  /** Optional event/block number (`N1` -> `1`). */
  eventNumber?: number;
  /** Original source text of the line. */
  raw: string;
}

export interface PrototrakHeaderNode extends PrototrakBaseNode {
  type: 'header';
  programName?: string;
  units?: PrototrakUnits;
}

export interface PrototrakUnitsNode extends PrototrakBaseNode {
  type: 'units';
  units: PrototrakUnits;
}

export interface PrototrakPositionDrillNode extends PrototrakBaseNode {
  type: 'position_drill';
  x?: number;
  y?: number;
  xIncremental?: boolean;
  yIncremental?: boolean;
  /** Z rapid / clearance plane. */
  zRapid?: number;
  /** Z final depth (when present and below zRapid, treated as drill). */
  zEnd?: number;
  /** Optional peck depth increment (`ZC`). */
  zPeck?: number;
  /** Plunge feed rate (`FZ` or `F`). */
  feedZ?: number;
  /** Optional dwell in seconds (`P` when not peck count). */
  dwellSec?: number;
  tool?: number;
  spindleSpeed?: number;
}

export interface PrototrakMillNode extends PrototrakBaseNode {
  type: 'mill';
  xBegin?: number;
  yBegin?: number;
  zBegin?: number;
  xEnd?: number;
  yEnd?: number;
  zEnd?: number;
  zRapid?: number;
  comp?: RadiusCompMode;
  feed?: number;
  feedZ?: number;
  tool?: number;
  spindleSpeed?: number;
  /** True if this came from a standard G00 rapid line. */
  rapid?: boolean;
  /** True if coordinates were incremental (`XI`/`YI`/`ZI` or `G91`). */
  incremental?: boolean;
  /** Optional corner rounding radius (`CR` / `CONRAD`) to blend into next mill segment. */
  cornerRadius?: number;
}

export interface PrototrakArcNode extends PrototrakBaseNode {
  type: 'arc';
  clockwise: boolean;
  xBegin?: number;
  yBegin?: number;
  zBegin?: number;
  xEnd?: number;
  yEnd?: number;
  zEnd?: number;
  zRapid?: number;
  /** Absolute center X (`XC`) or relative offset (`I`). */
  xCenter?: number;
  yCenter?: number;
  centerIsOffset?: boolean;
  radius?: number;
  comp?: RadiusCompMode;
  feed?: number;
  feedZ?: number;
  tool?: number;
  spindleSpeed?: number;
}

export interface PrototrakBoltHoleNode extends PrototrakBaseNode {
  type: 'bolt_hole';
  xCenter: number;
  yCenter: number;
  radius: number;
  startAngleDeg: number;
  holeCount: number;
  zRapid?: number;
  zEnd: number;
  zPeck?: number;
  feedZ?: number;
  tool?: number;
  spindleSpeed?: number;
}

export interface PrototrakRectPocketNode extends PrototrakBaseNode {
  type: 'rect_pocket';
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  zRapid?: number;
  zEnd: number;
  zStep?: number;
  cornerRadius?: number;
  finishAllowance?: number;
  clockwise: boolean;
  feed?: number;
  feedZ?: number;
  tool?: number;
  spindleSpeed?: number;
}

export interface PrototrakCircPocketNode extends PrototrakBaseNode {
  type: 'circ_pocket';
  xCenter: number;
  yCenter: number;
  radius: number;
  zRapid?: number;
  zEnd: number;
  zStep?: number;
  finishAllowance?: number;
  clockwise: boolean;
  feed?: number;
  feedZ?: number;
  tool?: number;
  spindleSpeed?: number;
}

export interface PrototrakFrameNode extends PrototrakBaseNode {
  type: 'frame';
  shape: 'rect' | 'circle';
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
  xCenter?: number;
  yCenter?: number;
  radius?: number;
  cornerRadius?: number;
  zRapid?: number;
  zEnd: number;
  zStep?: number;
  finishAllowance?: number;
  clockwise: boolean;
  comp?: RadiusCompMode;
  feed?: number;
  feedZ?: number;
  tool?: number;
  spindleSpeed?: number;
}

export interface PrototrakRepeatNode extends PrototrakBaseNode {
  type: 'repeat';
  firstEvent: number;
  lastEvent: number;
  count: number;
  xOffset: number;
  yOffset: number;
  zOffset: number;
}

export interface PrototrakMirrorNode extends PrototrakBaseNode {
  type: 'mirror';
  firstEvent: number;
  lastEvent: number;
  mirrorX: boolean;
  mirrorY: boolean;
  xAxis?: number;
  yAxis?: number;
}

export interface PrototrakToolChangeNode extends PrototrakBaseNode {
  type: 'tool_change';
  tool: number;
  spindleSpeed?: number;
}

export interface PrototrakSpindleNode extends PrototrakBaseNode {
  type: 'spindle';
  state: 'cw' | 'ccw' | 'off';
  speed?: number;
}

export interface PrototrakCoolantNode extends PrototrakBaseNode {
  type: 'coolant';
  mode: 'flood' | 'mist' | 'off';
}

export interface PrototrakDwellNode extends PrototrakBaseNode {
  type: 'dwell';
  seconds: number;
}

export interface PrototrakProgramEndNode extends PrototrakBaseNode {
  type: 'program_end';
  code?: number;
}

export interface PrototrakCommentNode extends PrototrakBaseNode {
  type: 'comment';
  text: string;
}

export interface PrototrakUnknownNode extends PrototrakBaseNode {
  type: 'unknown';
  reason: string;
}

export type PrototrakStatement =
  | PrototrakHeaderNode
  | PrototrakUnitsNode
  | PrototrakPositionDrillNode
  | PrototrakMillNode
  | PrototrakArcNode
  | PrototrakBoltHoleNode
  | PrototrakRectPocketNode
  | PrototrakCircPocketNode
  | PrototrakFrameNode
  | PrototrakRepeatNode
  | PrototrakMirrorNode
  | PrototrakToolChangeNode
  | PrototrakSpindleNode
  | PrototrakCoolantNode
  | PrototrakDwellNode
  | PrototrakProgramEndNode
  | PrototrakCommentNode
  | PrototrakUnknownNode;

export interface PrototrakProgram {
  name?: string;
  units: PrototrakUnits;
  statements: PrototrakStatement[];
  warnings: string[];
}

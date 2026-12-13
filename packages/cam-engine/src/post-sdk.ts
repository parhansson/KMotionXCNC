import type { CompiledCamLayer } from './cam-to-program';
import {
  type ArcPlane,
  type ArcSegment,
  type IgmDocument,
  type IgmLayer,
  type IgmSegment,
  type IgmTool,
  type SourceRef,
  type Vec8,
  flattenCurves,
  getArcGeometry,
} from '@kmxcnc/igm';

export const MM_PER_INCH = 25.4;

export type PostDialect = 'rs274' | 'heidenhain' | (string & {});

export type PostParamFieldType = 'number' | 'string' | 'boolean' | 'select' | 'textarea';

export interface PostParamFieldOption {
  value: string;
  label: string;
}

export interface PostParamFieldVisibilityRule {
  field: string;
  values: readonly (string | number | boolean)[];
}

/**
 * Declarative parameter field schema for postprocessor UI forms.
 * Structurally compatible with `@kmxcnc/plugin-sdk`'s `FormFieldSchema`.
 */
export interface PostParamField {
  name: string;
  label: string;
  type: PostParamFieldType;
  defaultValue: number | string | boolean;
  description?: string;
  placeholder?: string;
  unit?: string;
  required?: boolean;
  min?: number;
  max?: number;
  step?: number;
  options?: PostParamFieldOption[];
  order?: number;
  /** Optional declarative rule controlling when this field is shown in generated forms. */
  visibleWhen?: PostParamFieldVisibilityRule;
}

export interface PostProcessorParams {
  /** Cutting feed rate in mm/min (default: 600). */
  feedRate?: number;
  /** Plunge feed rate in mm/min (defaults to feedRate). */
  plungeFeedRate?: number;
  /** Safe retract Z height in mm (default: 5). */
  clearanceZ?: number;
  /** Target cut Z depth in mm (default: -1). */
  cutZ?: number;
  /** Total material thickness in mm for multipass (positive number, optional). */
  materialThickness?: number;
  /** Number of depth passes (default: 1). */
  passCount?: number;
  /** Decimal digits for formatted coordinates (default: 3). */
  fractionalDigits?: number;
  /** G-code lines emitted at the start of the program. */
  initCode?: string[];
  /** G-code lines emitted at the end of the program. */
  endCode?: string[];
  /** Output unit mode: 'mm' (G21) or 'in' (G20). Default: 'mm'. */
  unit?: 'mm' | 'in';
  /** Emit native G2/G3 arcs (true) or linearize arcs into G1 segments (false). Default: true. */
  supportArcs?: boolean;
  /** Optional spindle speed (emits S<value> M3). */
  spindleSpeed?: number;
  /**
   * Explicitly preserve 3D Z levels on executable layers (e.g. 2.5D pockets or imported G-code)
   * while still allowing `clearanceZ`/`cutZ`/`passCount` to apply to any un-lowered 2D geometry layers.
   */
  preserveExecutableZ?: boolean;
  /** Arbitrary plugin-specific parameters (e.g., laser power/PPI). */
  custom?: Record<string, unknown>;
}

export interface PostProcessorResult {
  /** Generated NC / G-code / Klartext program text. */
  code: string;
  /** Maps 1-based output line numbers to 1-based source line numbers (from `sourceRef`). */
  lineMap: Record<number, number>;
  /** Non-fatal warnings emitted during postprocessing. */
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Formatting primitives (Fusion 360-inspired)
// ---------------------------------------------------------------------------

export interface FormatOptions {
  /** Number of fractional digits (default: 3). */
  decimals?: number;
  /** Scale factor applied before formatting (default: 1). E.g. `1 / 25.4` for mm to inches. */
  scale?: number;
  /** Prefix prepended to the formatted number (default: ''). */
  prefix?: string;
  /** Suffix appended to the formatted number (default: ''). */
  suffix?: string;
  /** Trim trailing fractional zeros and trailing decimal point (default: true). */
  trimZeros?: boolean;
  /** Force leading '+' sign for zero and positive numbers (default: false). */
  forceSign?: boolean;
}

export interface ResolvedFormatOptions {
  readonly decimals: number;
  readonly scale: number;
  readonly prefix: string;
  readonly suffix: string;
  readonly trimZeros: boolean;
  readonly forceSign: boolean;
}

export interface Format {
  readonly options: ResolvedFormatOptions;
  /** Formats a numeric value including prefix and suffix. Zero-safe (never emits '-0'). */
  format(value: number): string;
  /** Formats only the numeric part (without prefix or suffix). Zero-safe (never emits '-0'). */
  formatNumber(value: number): string;
  /** Returns the scaled, rounded numeric value (zero-safe, never -0). */
  round(value: number): number;
}

export function createFormat(opts: FormatOptions = {}): Format {
  const resolved: ResolvedFormatOptions = {
    decimals: Math.max(0, Math.floor(opts.decimals ?? 3)),
    scale: opts.scale ?? 1,
    prefix: opts.prefix ?? '',
    suffix: opts.suffix ?? '',
    trimZeros: opts.trimZeros ?? true,
    forceSign: opts.forceSign ?? false,
  };

  const formatNumber = (value: number): string => {
    const scaled = value * resolved.scale;
    if (!Number.isFinite(scaled)) {
      return String(scaled);
    }

    let fixed = scaled.toFixed(resolved.decimals);
    // Normalize negative zero (e.g. "-0", "-0.000") to positive zero
    if (/^-0(\.0+)?$/.test(fixed)) {
      fixed = (0).toFixed(resolved.decimals);
    }

    if (resolved.trimZeros && resolved.decimals > 0) {
      fixed = fixed.replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
    }

    if (resolved.forceSign && !fixed.startsWith('-')) {
      fixed = `+${fixed}`;
    }

    return fixed;
  };

  const round = (value: number): number => {
    const scaled = value * resolved.scale;
    if (!Number.isFinite(scaled)) {
      return scaled;
    }
    const n = Number(scaled.toFixed(resolved.decimals));
    return Object.is(n, -0) ? 0 : n;
  };

  const format = (value: number): string => {
    return `${resolved.prefix}${formatNumber(value)}${resolved.suffix}`;
  };

  return {
    options: resolved,
    format,
    formatNumber,
    round,
  };
}

// ---------------------------------------------------------------------------
// Modal variables & modal groups
// ---------------------------------------------------------------------------

export interface ModalVariableOptions {
  /** Prefix prepended before the formatted value (e.g. 'X', 'Y', 'Z', 'F'). */
  prefix?: string;
  /** Suffix appended after the formatted value. */
  suffix?: string;
  /** Always emit on every call even if unchanged (default: false). */
  force?: boolean;
  /** Optional initial value already active on the controller. */
  initial?: number;
}

export interface ModalVariable {
  /**
   * Formats `value` if it changed from the last emitted value (or if `force` is true).
   * Returns `''` when suppressed by modal state.
   */
  format(value: number, force?: boolean): string;
  /** Returns the last emitted numeric value, or `undefined` if never emitted / reset. */
  getCurrent(): number | undefined;
  /** Clears modal state so the next `format()` call will emit. */
  reset(): void;
  /** Forces the next single `format()` call to emit even if unchanged. */
  forceNext(): void;
}

export function createModalVariable(
  opts: ModalVariableOptions = {},
  format: Format = createFormat(),
): ModalVariable {
  const prefix = opts.prefix ?? '';
  const suffix = opts.suffix ?? '';
  const alwaysForce = opts.force ?? false;

  const render = (value: number): string => `${prefix}${format.format(value)}${suffix}`;

  let lastValue: number | undefined = opts.initial;
  let lastFormatted: string | undefined =
    opts.initial !== undefined ? render(opts.initial) : undefined;
  let nextForced = false;

  return {
    format(value: number, force = false): string {
      const rendered = render(value);
      if (force || alwaysForce || nextForced || rendered !== lastFormatted) {
        lastValue = value;
        lastFormatted = rendered;
        nextForced = false;
        return rendered;
      }
      return '';
    },
    getCurrent(): number | undefined {
      return lastValue;
    },
    reset(): void {
      lastValue = undefined;
      lastFormatted = undefined;
      nextForced = false;
    },
    forceNext(): void {
      nextForced = true;
    },
  };
}

export interface ModalGroupOptions {
  /** Prefix prepended before the formatted modal code (e.g. 'G', 'M'). */
  prefix?: string;
  /** Suffix appended after the formatted modal code. */
  suffix?: string;
  /** Always emit on every call even if unchanged (default: false). */
  force?: boolean;
  /** Optional initial modal code already active on the controller (e.g. 17 or 'XY'). */
  initial?: number | string;
}

export interface ModalGroup {
  /**
   * Formats a modal group code (e.g. 0/1/2/3 for G0/G1/G2/G3, or 'XY'/'ZX'/'YZ')
   * only when it differs from the last emitted value (unless `force` is true).
   * Returns `''` when suppressed by modal state.
   */
  format(value: number | string, force?: boolean): string;
  /** Returns the last emitted modal value, or `undefined` if never emitted / reset. */
  getCurrent(): number | string | undefined;
  /** Clears modal state so the next `format()` call will emit. */
  reset(): void;
  /** Forces the next single `format()` call to emit even if unchanged. */
  forceNext(): void;
}

export function createModalGroup(
  opts: ModalGroupOptions = {},
  format: Format = createFormat({ decimals: 0 }),
): ModalGroup {
  const prefix = opts.prefix ?? '';
  const suffix = opts.suffix ?? '';
  const alwaysForce = opts.force ?? false;

  const render = (value: number | string): string => {
    const core = typeof value === 'number' ? format.format(value) : value;
    return `${prefix}${core}${suffix}`;
  };

  let lastValue: number | string | undefined = opts.initial;
  let lastFormatted: string | undefined =
    opts.initial !== undefined ? render(opts.initial) : undefined;
  let nextForced = false;

  return {
    format(value: number | string, force = false): string {
      const rendered = render(value);
      if (force || alwaysForce || nextForced || rendered !== lastFormatted) {
        lastValue = value;
        lastFormatted = rendered;
        nextForced = false;
        return rendered;
      }
      return '';
    },
    getCurrent(): number | string | undefined {
      return lastValue;
    },
    reset(): void {
      lastValue = undefined;
      lastFormatted = undefined;
      nextForced = false;
    },
    forceNext(): void {
      nextForced = true;
    },
  };
}

// ---------------------------------------------------------------------------
// PostWriter
// ---------------------------------------------------------------------------

export interface PostWriterOptions {
  /** Line ending used when joining lines in `build()` (default: '\n'). */
  eol?: string;
  /** Separator used between words in `writeBlock()` (default: ' '). */
  wordSeparator?: string;
  /** Optional line transformer invoked with `(line, oneBasedLineNumber)` on each written line. */
  formatLine?: (line: string, lineNumber: number) => string;
}

export class PostWriter {
  private readonly lines: string[] = [];
  private readonly lineMap: Record<number, number> = {};
  private readonly warnings: string[] = [];
  private readonly eol: string;
  private readonly wordSeparator: string;
  private readonly formatLine?: (line: string, lineNumber: number) => string;

  constructor(options: PostWriterOptions = {}) {
    this.eol = options.eol ?? '\n';
    this.wordSeparator = options.wordSeparator ?? ' ';
    this.formatLine = options.formatLine;
  }

  /**
   * Appends a single output line and optionally records a 1-based `sourceLine` mapping.
   * Returns the 1-based output line number.
   */
  writeLine(text: string, sourceLine?: number): number {
    const lineNumber = this.lines.length + 1;
    const formatted = this.formatLine ? this.formatLine(text, lineNumber) : text;
    this.lines.push(formatted);
    if (sourceLine !== undefined && sourceLine > 0) {
      this.lineMap[lineNumber] = sourceLine;
    }
    return lineNumber;
  }

  /**
   * Joins non-empty parts with `wordSeparator` and writes a line if at least one part is non-empty.
   * Returns the 1-based output line number, or `0` if all parts were empty/falsy.
   */
  writeBlock(
    parts: readonly (string | undefined | null | false)[],
    sourceLine?: number,
  ): number {
    const filtered: string[] = [];
    for (const part of parts) {
      if (typeof part === 'string') {
        const trimmed = part.trim();
        if (trimmed.length > 0) {
          filtered.push(trimmed);
        }
      }
    }
    if (filtered.length === 0) {
      return 0;
    }
    return this.writeLine(filtered.join(this.wordSeparator), sourceLine);
  }

  /** Records a non-fatal warning in the result. */
  warn(message: string): void {
    this.warnings.push(message);
  }

  /** Current number of emitted lines. */
  getLineCount(): number {
    return this.lines.length;
  }

  /** Builds the final `PostProcessorResult`. */
  build(): PostProcessorResult {
    return {
      code: this.lines.length > 0 ? this.lines.join(this.eol) + this.eol : '',
      lineMap: { ...this.lineMap },
      warnings: [...this.warnings],
    };
  }
}

// ---------------------------------------------------------------------------
// Geometry & sourceRef helpers
// ---------------------------------------------------------------------------

/**
 * Extracts a 1-based source line number from a segment's `sourceRef` when the source
 * is line-oriented (`gcode` or `heidenhain`).
 */
export function getSourceLine(sourceRef?: SourceRef): number | undefined {
  if (!sourceRef) return undefined;
  if (
    sourceRef.kind === 'gcode' ||
    sourceRef.kind === 'heidenhain' ||
    sourceRef.kind === 'dialect'
  ) {
    return sourceRef.line;
  }
  return undefined;
}

/**
 * Linearizes an arc segment into intermediate points along the arc (excluding `start`, including `end`).
 */
export function linearizeArc(
  seg: ArcSegment,
  stepsPerQuadrant = 8,
): Array<{ x: number; y: number; z: number }> {
  const { cu, cv, radius, startAngle, sweep, axes } = getArcGeometry(seg);
  const steps = Math.max(4, Math.ceil((Math.abs(sweep) / (Math.PI / 2)) * stepsPerQuadrant));
  const wStart = seg.start[axes.w];
  const wEnd = seg.end[axes.w];
  const pts: Array<{ x: number; y: number; z: number }> = [];

  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const angle = startAngle + sweep * t;
    const pt = { x: 0, y: 0, z: 0 };
    pt[axes.u] = cu + radius * Math.cos(angle);
    pt[axes.v] = cv + radius * Math.sin(angle);
    pt[axes.w] = wStart + (wEnd - wStart) * t;
    pts.push(pt);
  }
  return pts;
}

/**
 * Computes Z depth per pass in mm for CAD/CAM geometry mode.
 */
export function computePassDepths(params: PostProcessorParams): number[] {
  const passCount = Math.max(1, Math.floor(params.passCount ?? 1));
  if (params.materialThickness !== undefined && params.materialThickness > 0) {
    const totalDepth = -Math.abs(params.materialThickness);
    const depths: number[] = [];
    for (let i = 1; i <= passCount; i++) {
      depths.push((totalDepth * i) / passCount);
    }
    return depths;
  }
  const cutZ = params.cutZ ?? -1;
  if (passCount <= 1) return [cutZ];
  const depths: number[] = [];
  for (let i = 1; i <= passCount; i++) {
    depths.push((cutZ * i) / passCount);
  }
  return depths;
}

/**
 * Determines whether a document should be walked in `executable` mode (preserving
 * segment Z, rapids, 8-axis coordinates, and tool changes) versus CAD/CAM `geometry` mode.
 */
export function isPreserveExecutable(
  doc: IgmDocument,
  params: PostProcessorParams = {},
): boolean {
  if (!doc.executable) return false;
  if (params.preserveExecutableZ === true) return true;
  if (params.preserveExecutableZ === false) return false;
  return (
    params.cutZ === undefined &&
    params.materialThickness === undefined &&
    (params.passCount === undefined || params.passCount <= 1)
  );
}

// ---------------------------------------------------------------------------
// IGM Document Walker
// ---------------------------------------------------------------------------

export type WalkMode = 'executable' | 'geometry';

export type SyntheticMoveKind = 'retract' | 'approach' | 'plunge' | 'final-retract';

export interface WalkContext {
  readonly doc: IgmDocument;
  readonly params: PostProcessorParams;
  readonly mode: WalkMode;
  readonly preserveExecutable: boolean;
  readonly supportArcs: boolean;
  readonly clearanceZ: number;
  readonly feedRate: number;
  readonly plungeFeedRate: number;
  readonly passDepths: readonly number[];
  readonly visibleLayers: readonly IgmLayer[];
  readonly totalSegments: number;
}

export interface WalkPassEvent {
  readonly passIndex: number;
  readonly passCount: number;
  readonly passZ: number;
}

export interface WalkLayerEvent {
  readonly layer: IgmLayer;
  readonly layerIndex: number;
  readonly passIndex: number;
  readonly passZ: number;
}

export interface WalkToolChangeEvent {
  readonly toolNumber: number;
  readonly previousToolNumber?: number;
  readonly tool?: IgmTool;
  readonly sourceLine?: number;
}

export interface WalkMoveEvent {
  readonly from: Vec8;
  readonly to: Vec8;
  readonly feedRate?: number;
  readonly segment?: IgmSegment;
  readonly layer?: IgmLayer;
  readonly sourceLine?: number;
  /** True for synthesized moves in geometry mode (clearanceZ retract, rapid approach, plunge). */
  readonly synthetic: boolean;
  /** Kind of synthesized move when `synthetic === true`. */
  readonly syntheticKind?: SyntheticMoveKind;
}

export interface WalkCircularEvent {
  readonly segment: ArcSegment;
  readonly from: Vec8;
  readonly to: Vec8;
  readonly center: { x: number; y: number; z?: number };
  readonly clockwise: boolean;
  readonly plane: ArcPlane;
  readonly feedRate?: number;
  readonly layer?: IgmLayer;
  readonly sourceLine?: number;
}

export interface IgmPostHooks {
  onOpen?(ctx: WalkContext): void;
  onPassStart?(event: WalkPassEvent, ctx: WalkContext): void;
  /** Return `false` to handle this layer natively (e.g. CYCL DEF / G105) and skip walking its segments. */
  onLayerStart?(event: WalkLayerEvent, ctx: WalkContext): boolean | void;
  onToolChange?(event: WalkToolChangeEvent, ctx: WalkContext): void;
  onRapid?(event: WalkMoveEvent, ctx: WalkContext): void;
  onLinear?(event: WalkMoveEvent, ctx: WalkContext): void;
  onCircular?(event: WalkCircularEvent, ctx: WalkContext): void;
  onLayerEnd?(event: WalkLayerEvent, ctx: WalkContext): void;
  onPassEnd?(event: WalkPassEvent, ctx: WalkContext): void;
  onClose?(ctx: WalkContext): void;
}

export interface WalkOptions {
  /** Override auto-detected walk mode (`executable` vs `geometry`). */
  mode?: WalkMode;
  /** Emit synthetic clearanceZ retracts and Z plunges in geometry mode (default: true). Set false for 2D laser/plasma. */
  emitZPlunge?: boolean;
  /** XY distance tolerance in mm for treating consecutive segments as connected in geometry mode (default: 1e-3). */
  connectedTolerance?: number;
  /** Steps per 90-degree quadrant when linearizing arcs (default: 8). */
  arcStepsPerQuadrant?: number;
  /** Override `params.supportArcs`. */
  supportArcs?: boolean;
}

export function walkIgmDocument(
  doc: IgmDocument,
  params: PostProcessorParams = {},
  hooks: IgmPostHooks = {},
  options: WalkOptions = {},
): WalkContext {
  const preserveExecutable =
    options.mode !== undefined
      ? options.mode === 'executable'
      : isPreserveExecutable(doc, params);
  const mode: WalkMode = preserveExecutable ? 'executable' : 'geometry';
  const supportArcs = options.supportArcs ?? params.supportArcs ?? true;
  const clearanceZ = params.clearanceZ ?? 5;
  const feedRate = params.feedRate ?? 600;
  const plungeFeedRate = params.plungeFeedRate ?? feedRate;
  const emitZPlunge = options.emitZPlunge ?? true;
  const connectedTolerance = options.connectedTolerance ?? 1e-3;
  const arcStepsPerQuadrant = options.arcStepsPerQuadrant ?? 8;

  const effectiveDoc = flattenCurves(doc, { toleranceMm: 0.02 });
  const visibleLayers = effectiveDoc.layers.filter((layer) => layer.visible);
  const totalSegments = visibleLayers.reduce((sum, l) => sum + l.segments.length, 0);
  const passDepths = preserveExecutable ? [0] : computePassDepths(params);

  const toolMap = new Map<number, IgmTool>();
  if (effectiveDoc.tools) {
    for (const tool of effectiveDoc.tools) {
      toolMap.set(tool.number, tool);
    }
  }

  const ctx: WalkContext = {
    doc: effectiveDoc,
    params,
    mode,
    preserveExecutable,
    supportArcs,
    clearanceZ,
    feedRate,
    plungeFeedRate,
    passDepths,
    visibleLayers,
    totalSegments,
  };

  hooks.onOpen?.(ctx);

  if (totalSegments === 0 && !visibleLayers.some((l) => (l as CompiledCamLayer).semanticCycle !== undefined)) {
    hooks.onClose?.(ctx);
    return ctx;
  }

  let currentTool: number | undefined;

  const maybeEmitToolChange = (seg: IgmSegment, sourceLine?: number): void => {
    if (seg.toolNumber !== undefined && seg.toolNumber !== currentTool) {
      const previousToolNumber = currentTool;
      currentTool = seg.toolNumber;
      hooks.onToolChange?.(
        {
          toolNumber: seg.toolNumber,
          previousToolNumber,
          tool: toolMap.get(seg.toolNumber),
          sourceLine,
        },
        ctx,
      );
    }
  };

  const walkGeometryLayerPass = (
    layer: IgmLayer,
    passZ: number,
    state: { curX: number; curY: number; curZ?: number; isDown: boolean },
  ): void => {
    for (const seg of layer.segments) {
      const sourceLine = getSourceLine(seg.sourceRef);
      maybeEmitToolChange(seg, sourceLine);

      // Never treat explicit rapid moves from a compiled 3D layer as cuts in geometry mode
      if (seg.kind === 'rapid') {
        if (state.isDown && emitZPlunge) {
          hooks.onRapid?.(
            {
              from: { x: state.curX, y: state.curY, z: passZ },
              to: { x: state.curX, y: state.curY, z: clearanceZ },
              layer,
              synthetic: true,
              syntheticKind: 'retract',
            },
            ctx,
          );
          state.isDown = false;
        }
        state.curX = seg.end.x;
        state.curY = seg.end.y;
        continue;
      }

      // Skip pure vertical Z-only moves in 2D geometry mode (preserve zero-length XY corner markers for native RND/CHF)
      if (
        seg.type === 'line' &&
        Math.hypot(seg.end.x - seg.start.x, seg.end.y - seg.start.y) <= 1e-6 &&
        Math.abs(seg.end.z - seg.start.z) > 1e-6
      ) {
        continue;
      }

      const connected =
        state.isDown &&
        Math.hypot(seg.start.x - state.curX, seg.start.y - state.curY) <= connectedTolerance;

      if (!connected) {
        if (state.isDown && emitZPlunge) {
          hooks.onRapid?.(
            {
              from: { x: state.curX, y: state.curY, z: passZ },
              to: { x: state.curX, y: state.curY, z: clearanceZ },
              layer,
              synthetic: true,
              syntheticKind: 'retract',
            },
            ctx,
          );
        }
        const approachFrom: Vec8 = {
          x: Number.isNaN(state.curX) ? 0 : state.curX,
          y: Number.isNaN(state.curY) ? 0 : state.curY,
          z: emitZPlunge ? (state.curZ ?? clearanceZ) : passZ,
        };
        if (emitZPlunge && state.curZ !== undefined && state.curZ > clearanceZ + 1e-6) {
          const travelZ = state.curZ;
          if (
            Number.isNaN(state.curX) ||
            Number.isNaN(state.curY) ||
            Math.hypot(seg.start.x - state.curX, seg.start.y - state.curY) > 1e-6
          ) {
            hooks.onRapid?.(
              {
                from: approachFrom,
                to: { x: seg.start.x, y: seg.start.y, z: travelZ },
                segment: seg,
                layer,
                sourceLine,
                synthetic: true,
                syntheticKind: 'approach',
              },
              ctx,
            );
          }
          hooks.onRapid?.(
            {
              from: { x: seg.start.x, y: seg.start.y, z: travelZ },
              to: { x: seg.start.x, y: seg.start.y, z: clearanceZ },
              segment: seg,
              layer,
              sourceLine,
              synthetic: true,
              syntheticKind: 'approach',
            },
            ctx,
          );
          state.curZ = clearanceZ;
        } else {
          const approachTo: Vec8 = {
            x: seg.start.x,
            y: seg.start.y,
            z: emitZPlunge ? clearanceZ : passZ,
          };
          hooks.onRapid?.(
            {
              from: approachFrom,
              to: approachTo,
              segment: seg,
              layer,
              sourceLine,
              synthetic: true,
              syntheticKind: 'approach',
            },
            ctx,
          );
        }
        if (emitZPlunge) {
          hooks.onLinear?.(
            {
              from: { x: seg.start.x, y: seg.start.y, z: clearanceZ },
              to: { x: seg.start.x, y: seg.start.y, z: passZ },
              feedRate: plungeFeedRate,
              segment: seg,
              layer,
              sourceLine,
              synthetic: true,
              syntheticKind: 'plunge',
            },
            ctx,
          );
        }
        state.isDown = true;
      }

      const segFeed = seg.feedRate ?? feedRate;
      const fromPt: Vec8 = { x: seg.start.x, y: seg.start.y, z: passZ };
      const toPt: Vec8 = { x: seg.end.x, y: seg.end.y, z: passZ };

      if (seg.type === 'line') {
        hooks.onLinear?.(
          {
            from: fromPt,
            to: toPt,
            feedRate: segFeed,
            segment: seg,
            layer,
            sourceLine,
            synthetic: false,
          },
          ctx,
        );
      } else if (seg.type === 'arc') {
        if (!supportArcs || !hooks.onCircular) {
          const pts = linearizeArc(seg, arcStepsPerQuadrant);
          let prev: Vec8 = fromPt;
          for (const p of pts) {
            const next: Vec8 = { x: p.x, y: p.y, z: passZ };
            hooks.onLinear?.(
              {
                from: prev,
                to: next,
                feedRate: segFeed,
                segment: seg,
                layer,
                sourceLine,
                synthetic: false,
              },
              ctx,
            );
            prev = next;
          }
        } else {
          hooks.onCircular(
            {
              segment: seg,
              from: fromPt,
              to: toPt,
              center: { x: seg.center.x, y: seg.center.y, z: passZ },
              clockwise: seg.clockwise,
              plane: seg.plane,
              feedRate: segFeed,
              layer,
              sourceLine,
            },
            ctx,
          );
        }
      }

      state.curX = seg.end.x;
      state.curY = seg.end.y;
    }
  };

  const resolveLayerPassDepths = (rawLayer: IgmLayer): number[] => {
    const layer = rawLayer as CompiledCamLayer;
    if (layer.cutZ === undefined && layer.passCount === undefined) {
      return computePassDepths(params);
    }
    return computePassDepths({
      ...params,
      ...(layer.cutZ !== undefined ? { cutZ: layer.cutZ, materialThickness: undefined } : {}),
      ...(layer.passCount !== undefined ? { passCount: layer.passCount } : {}),
    });
  };

  if (preserveExecutable) {
    const passEvent: WalkPassEvent = { passIndex: 0, passCount: 1, passZ: 0 };
    hooks.onPassStart?.(passEvent, ctx);

    let lastPos: { x: number; y: number; z: number } | null = null;

    for (let layerIndex = 0; layerIndex < visibleLayers.length; layerIndex++) {
      const layer = visibleLayers[layerIndex]!;
      const layerEvent: WalkLayerEvent = { layer, layerIndex, passIndex: 0, passZ: 0 };
      if (hooks.onLayerStart?.(layerEvent, ctx) === false) {
        const lastSeg = layer.segments[layer.segments.length - 1];
        if (lastSeg) {
          lastPos = { x: lastSeg.end.x, y: lastSeg.end.y, z: lastSeg.end.z };
        }
        const skippedTool = layer.segments.find((s) => s.toolNumber !== undefined)?.toolNumber;
        if (skippedTool !== undefined) {
          currentTool = skippedTool;
        }
        hooks.onLayerEnd?.(layerEvent, ctx);
        continue;
      }

      const isGeometryOnlyLayer =
        layer.segments.length > 0 && layer.segments.every((s) => s.kind === 'geometry');

      if (isGeometryOnlyLayer) {
        if (emitZPlunge && lastPos && lastPos.z < clearanceZ - 1e-6) {
          hooks.onRapid?.(
            {
              from: { x: lastPos.x, y: lastPos.y, z: lastPos.z },
              to: { x: lastPos.x, y: lastPos.y, z: clearanceZ },
              layer,
              synthetic: true,
              syntheticKind: 'retract',
            },
            ctx,
          );
          lastPos = { x: lastPos.x, y: lastPos.y, z: clearanceZ };
        }

        const layerPassDepths = resolveLayerPassDepths(layer);
        for (const passZ of layerPassDepths) {
          const state = {
            curX: lastPos ? lastPos.x : Number.NaN,
            curY: lastPos ? lastPos.y : Number.NaN,
            curZ: lastPos ? lastPos.z : clearanceZ,
            isDown: false,
          };
          walkGeometryLayerPass(layer, passZ, state);
          if (state.isDown && emitZPlunge) {
            hooks.onRapid?.(
              {
                from: { x: state.curX, y: state.curY, z: passZ },
                to: { x: state.curX, y: state.curY, z: clearanceZ },
                layer,
                synthetic: true,
                syntheticKind: 'final-retract',
              },
              ctx,
            );
            state.isDown = false;
          }
          if (!Number.isNaN(state.curX) && !Number.isNaN(state.curY)) {
            lastPos = { x: state.curX, y: state.curY, z: emitZPlunge ? clearanceZ : passZ };
          }
        }
      } else {
        for (const seg of layer.segments) {
          const sourceLine = getSourceLine(seg.sourceRef);
          maybeEmitToolChange(seg, sourceLine);

          if (seg.type === 'line') {
            if (seg.kind === 'rapid') {
              hooks.onRapid?.(
                {
                  from: seg.start,
                  to: seg.end,
                  segment: seg,
                  layer,
                  sourceLine,
                  synthetic: false,
                },
                ctx,
              );
            } else {
              const isVerticalPlunge =
                Math.hypot(seg.end.x - seg.start.x, seg.end.y - seg.start.y) <= 1e-6 &&
                seg.end.z < seg.start.z - 1e-6;
              hooks.onLinear?.(
                {
                  from: seg.start,
                  to: seg.end,
                  feedRate: seg.feedRate ?? (isVerticalPlunge ? plungeFeedRate : feedRate),
                  segment: seg,
                  layer,
                  sourceLine,
                  synthetic: false,
                },
                ctx,
              );
            }
          } else if (seg.type === 'arc') {
            const segFeed = seg.feedRate ?? feedRate;
            if (!supportArcs || !hooks.onCircular) {
              const pts = linearizeArc(seg, arcStepsPerQuadrant);
              let prev: Vec8 = seg.start;
              for (const p of pts) {
                const next: Vec8 = { x: p.x, y: p.y, z: p.z };
                hooks.onLinear?.(
                  {
                    from: prev,
                    to: next,
                    feedRate: segFeed,
                    segment: seg,
                    layer,
                    sourceLine,
                    synthetic: false,
                  },
                  ctx,
                );
                prev = next;
              }
            } else {
              hooks.onCircular(
                {
                  segment: seg,
                  from: seg.start,
                  to: seg.end,
                  center: seg.center,
                  clockwise: seg.clockwise,
                  plane: seg.plane,
                  feedRate: segFeed,
                  layer,
                  sourceLine,
                },
                ctx,
              );
            }
          }
          lastPos = { x: seg.end.x, y: seg.end.y, z: seg.end.z };
        }
      }

      hooks.onLayerEnd?.(layerEvent, ctx);
    }

    hooks.onPassEnd?.(passEvent, ctx);
  } else {
    // CAD / CAM geometry mode with clearanceZ, plunge, and multipass Z
    if (emitZPlunge) {
      hooks.onRapid?.(
        {
          from: { x: 0, y: 0, z: clearanceZ },
          to: { x: 0, y: 0, z: clearanceZ },
          synthetic: true,
          syntheticKind: 'retract',
        },
        ctx,
      );
    }

    const hasPerLayerDepths = visibleLayers.some(
      (l) => (l as CompiledCamLayer).cutZ !== undefined || (l as CompiledCamLayer).passCount !== undefined,
    );

    if (hasPerLayerDepths) {
      for (let layerIndex = 0; layerIndex < visibleLayers.length; layerIndex++) {
        const layer = visibleLayers[layerIndex]!;
        const layerPassDepths = resolveLayerPassDepths(layer);
        for (let passIndex = 0; passIndex < layerPassDepths.length; passIndex++) {
          const passZ = layerPassDepths[passIndex]!;
          const passEvent: WalkPassEvent = {
            passIndex,
            passCount: layerPassDepths.length,
            passZ,
          };
          hooks.onPassStart?.(passEvent, ctx);
          const layerEvent: WalkLayerEvent = { layer, layerIndex, passIndex, passZ };
          const state = { curX: Number.NaN, curY: Number.NaN, isDown: false };
          if (hooks.onLayerStart?.(layerEvent, ctx) !== false) {
            walkGeometryLayerPass(layer, passZ, state);
          } else {
            const skippedTool = layer.segments.find((s) => s.toolNumber !== undefined)?.toolNumber;
            if (skippedTool !== undefined) {
              currentTool = skippedTool;
            }
          }
          hooks.onLayerEnd?.(layerEvent, ctx);
          if (state.isDown && emitZPlunge) {
            hooks.onRapid?.(
              {
                from: { x: state.curX, y: state.curY, z: passZ },
                to: { x: state.curX, y: state.curY, z: clearanceZ },
                layer,
                synthetic: true,
                syntheticKind: 'final-retract',
              },
              ctx,
            );
          }
          hooks.onPassEnd?.(passEvent, ctx);
        }
      }
    } else {
      for (let passIndex = 0; passIndex < passDepths.length; passIndex++) {
        const passZ = passDepths[passIndex]!;
        const passEvent: WalkPassEvent = {
          passIndex,
          passCount: passDepths.length,
          passZ,
        };
        hooks.onPassStart?.(passEvent, ctx);

        const state = { curX: Number.NaN, curY: Number.NaN, isDown: false };

        for (let layerIndex = 0; layerIndex < visibleLayers.length; layerIndex++) {
          const layer = visibleLayers[layerIndex]!;
          const layerEvent: WalkLayerEvent = { layer, layerIndex, passIndex, passZ };
          if (hooks.onLayerStart?.(layerEvent, ctx) !== false) {
            walkGeometryLayerPass(layer, passZ, state);
          } else {
            const skippedTool = layer.segments.find((s) => s.toolNumber !== undefined)?.toolNumber;
            if (skippedTool !== undefined) {
              currentTool = skippedTool;
            }
          }
          hooks.onLayerEnd?.(layerEvent, ctx);
        }

        if (state.isDown && emitZPlunge) {
          hooks.onRapid?.(
            {
              from: { x: state.curX, y: state.curY, z: passZ },
              to: { x: state.curX, y: state.curY, z: clearanceZ },
              synthetic: true,
              syntheticKind: 'final-retract',
            },
            ctx,
          );
        }

        hooks.onPassEnd?.(passEvent, ctx);
      }
    }
  }

  hooks.onClose?.(ctx);
  return ctx;
}

export class IgmPostWalker {
  constructor(
    private readonly hooks: IgmPostHooks,
    private readonly options?: WalkOptions,
  ) {}

  walk(doc: IgmDocument, params: PostProcessorParams = {}): WalkContext {
    return walkIgmDocument(doc, params, this.hooks, this.options);
  }
}

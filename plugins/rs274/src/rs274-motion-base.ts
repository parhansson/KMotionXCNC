import {
  getArcGeometry,
  type ArcPlane,
  type ArcSegment,
  type Vec8,
} from '@kmxcnc/igm';
import {
  MM_PER_INCH,
  PostWriter,
  createFormat,
  createModalGroup,
  createModalVariable,
  type Format,
  type PostProcessorResult,
} from '@kmxcnc/cam-engine';

export interface Rs274MotionBaseOptions {
  /** Output unit mode: 'mm' (G21) or 'in' (G20). Default: 'mm'. */
  unit?: 'mm' | 'in';
  /** Decimal digits for formatted coordinates (default: 3). */
  fractionalDigits?: number;
  /** Arc center format: incremental I/J/K ('ijk', default) or radius ('r'). */
  arcFormat?: 'ijk' | 'r';
  /** Optional existing PostWriter to write into. */
  writer?: PostWriter;
}

export interface Rs274HeaderOptions {
  /** Emit G17 XY plane selection in the header (default: true). */
  includePlane?: boolean;
  /** Emit unit code (G20/G21) before G90 (default: true). */
  unitFirst?: boolean;
  /** Optional extra lines emitted after the unit/mode codes. */
  initCode?: string | readonly string[];
}

export interface Rs274RapidOptions {
  /** Include Z coordinate when present on `to` (default: false). */
  includeZ?: boolean;
  /** Include A/B/C/U/V auxiliary axes when present on `to` (default: false). */
  includeAuxAxes?: boolean;
  /** Optional 1-based source line for line-map tracking. */
  sourceLine?: number;
}

export interface Rs274LinearOptions {
  /** Optional prefix words emitted before G1 (e.g. G41/G42/G40). */
  prefix?: readonly (string | false)[];
  /** Include Z coordinate when present on `to` (default: false). */
  includeZ?: boolean;
  /** Include A/B/C/U/V auxiliary axes when present on `to` (default: false). */
  includeAuxAxes?: boolean;
  /** Feed rate in mm/min (scaled automatically when unit === 'in'). */
  feed?: number;
  /** Force emitting F even if unchanged from previous modal value. */
  forceFeed?: boolean;
  /** Optional 1-based source line for line-map tracking. */
  sourceLine?: number;
}

export interface Rs274ArcOptions {
  /** Optional source ArcSegment (used for R-format sweep/radius calculation). */
  segment?: ArcSegment;
  from: Vec8;
  to: Vec8;
  center: { x: number; y: number; z?: number };
  clockwise: boolean;
  plane?: ArcPlane;
  /** Include Z coordinate (for helical/3D arcs). Default: false. */
  includeZ?: boolean;
  /** Emit modal G17/G18/G19 plane switch if plane changed. Default: false. */
  emitPlaneSwitch?: boolean;
  /** Feed rate in mm/min (omitted when undefined). */
  feed?: number;
  /** Force emitting F even if unchanged from previous modal value. */
  forceFeed?: boolean;
  /** Optional 1-based source line for line-map tracking. */
  sourceLine?: number;
}

export interface Rs274FooterOptions {
  /** Custom end-of-program lines (e.g. M30). */
  endCode?: string | readonly string[];
  /** Fallback end-of-program line when `endCode` is empty (default: 'M2'). */
  defaultEndCode?: string;
}

export interface Rs274MotionBase {
  readonly writer: PostWriter;
  readonly unit: 'mm' | 'in';
  readonly linearFmt: Format;
  readonly rawFmt: Format;
  readonly intFmt: Format;
  emitHeader(options?: Rs274HeaderOptions): void;
  emitInitLines(initCode?: string | readonly string[]): void;
  emitFeed(feed: number, force?: boolean, sourceLine?: number): void;
  emitRapid(to: Partial<Vec8>, options?: Rs274RapidOptions): void;
  emitLinear(to: Partial<Vec8>, options?: Rs274LinearOptions): void;
  emitArc(options: Rs274ArcOptions): void;
  emitComment(text: string, sourceLine?: number): void;
  emitFooter(options?: Rs274FooterOptions): void;
  build(): PostProcessorResult;
}

function normalizeCodeLines(code?: string | readonly string[]): string[] {
  if (!code) return [];
  const raw: readonly string[] = typeof code === 'string' ? code.split(/\r?\n/) : code;
  return raw.map((line) => line.trim()).filter((line) => line.length > 0);
}

/**
 * Shared RS274 motion & formatting base used by controller/process postprocessors
 * (e.g. KFLOP Mill, KFLOP Laser PPI, GRBL Laser, Lathe, Plasma) so all RS274
 * G0/G1/G2/G3, I/J/K vs R arc formatting, unit scaling, and line-map handling
 * live in one place.
 */
export function createRs274MotionBase(
  options: Rs274MotionBaseOptions = {},
): Rs274MotionBase {
  const unit = options.unit ?? 'mm';
  const useRadiusArc = options.arcFormat === 'r';
  const scale = unit === 'in' ? 1 / MM_PER_INCH : 1;
  const decimals = options.fractionalDigits ?? 3;

  const linearFmt = createFormat({ decimals, scale });
  const rawFmt = createFormat({ decimals, scale: 1 });
  const intFmt = createFormat({ decimals: 0 });

  const feedModal = createModalVariable({ prefix: 'F' }, linearFmt);
  const planeModal = createModalGroup({ initial: 'G17' });
  const writer = options.writer ?? new PostWriter();

  const emitInitLines = (initCode?: string | readonly string[]): void => {
    for (const line of normalizeCodeLines(initCode)) {
      writer.writeLine(line);
    }
  };

  const formatAuxAxes = (to: Partial<Vec8>): (string | false)[] => [
    to.a !== undefined && `A${rawFmt.format(to.a)}`,
    to.b !== undefined && `B${rawFmt.format(to.b)}`,
    to.c !== undefined && `C${rawFmt.format(to.c)}`,
    to.u !== undefined && `U${linearFmt.format(to.u)}`,
    to.v !== undefined && `V${linearFmt.format(to.v)}`,
  ];

  return {
    writer,
    unit,
    linearFmt,
    rawFmt,
    intFmt,

    emitHeader(headerOpts: Rs274HeaderOptions = {}): void {
      const unitCode = unit === 'in' ? 'G20' : 'G21';
      if (headerOpts.unitFirst !== false) {
        writer.writeLine(unitCode);
        writer.writeLine('G90');
      } else {
        writer.writeLine('G90');
        writer.writeLine(unitCode);
      }
      if (headerOpts.includePlane !== false) {
        writer.writeLine('G17');
      }
      emitInitLines(headerOpts.initCode);
    },

    emitInitLines,

    emitFeed(feed: number, force = true, sourceLine?: number): void {
      const word = feedModal.format(feed, force);
      if (word) {
        writer.writeLine(word, sourceLine);
      }
    },

    emitRapid(to: Partial<Vec8>, rapidOpts: Rs274RapidOptions = {}): void {
      const parts: (string | false)[] = [
        'G0',
        to.x !== undefined && `X${linearFmt.format(to.x)}`,
        to.y !== undefined && `Y${linearFmt.format(to.y)}`,
        (rapidOpts.includeZ || (to.x === undefined && to.y === undefined)) &&
          to.z !== undefined &&
          `Z${linearFmt.format(to.z)}`,
        ...(rapidOpts.includeAuxAxes ? formatAuxAxes(to) : []),
      ];
      writer.writeBlock(parts, rapidOpts.sourceLine);
    },

    emitLinear(to: Partial<Vec8>, linearOpts: Rs274LinearOptions = {}): void {
      const parts: (string | false)[] = [
        ...(linearOpts.prefix ?? []),
        'G1',
        to.x !== undefined && `X${linearFmt.format(to.x)}`,
        to.y !== undefined && `Y${linearFmt.format(to.y)}`,
        (linearOpts.includeZ || (to.x === undefined && to.y === undefined)) &&
          to.z !== undefined &&
          `Z${linearFmt.format(to.z)}`,
        ...(linearOpts.includeAuxAxes ? formatAuxAxes(to) : []),
        linearOpts.feed !== undefined && feedModal.format(linearOpts.feed, linearOpts.forceFeed),
      ];
      writer.writeBlock(parts, linearOpts.sourceLine);
    },

    emitArc(arcOpts: Rs274ArcOptions): void {
      const plane = arcOpts.plane ?? 'XY';
      if (arcOpts.emitPlaneSwitch) {
        const gPlane = plane === 'XY' ? 'G17' : plane === 'ZX' ? 'G18' : 'G19';
        const planeWord = planeModal.format(gPlane);
        if (planeWord) {
          writer.writeLine(planeWord, arcOpts.sourceLine);
        }
      }

      const cmd = arcOpts.clockwise ? 'G2' : 'G3';
      const iOff = arcOpts.center.x - arcOpts.from.x;
      const jOff = arcOpts.center.y - arcOpts.from.y;
      const kOff = (arcOpts.center.z ?? arcOpts.from.z) - arcOpts.from.z;

      const arcGeom = useRadiusArc && arcOpts.segment ? getArcGeometry(arcOpts.segment) : null;
      const isFullCircle = arcGeom
        ? Math.abs(Math.abs(arcGeom.sweep) - Math.PI * 2) <= 1e-3
        : false;
      const rWord =
        useRadiusArc && arcGeom && !isFullCircle && arcGeom.radius > 1e-6
          ? `R${linearFmt.format(Math.abs(arcGeom.sweep) > Math.PI + 1e-5 ? -arcGeom.radius : arcGeom.radius)}`
          : null;

      const parts: (string | false)[] = [
        cmd,
        `X${linearFmt.format(arcOpts.to.x)}`,
        `Y${linearFmt.format(arcOpts.to.y)}`,
        Boolean(arcOpts.includeZ) && `Z${linearFmt.format(arcOpts.to.z)}`,
      ];

      if (rWord) {
        parts.push(rWord);
      } else if (plane === 'XY') {
        parts.push(`I${linearFmt.format(iOff)}`, `J${linearFmt.format(jOff)}`);
      } else if (plane === 'ZX') {
        parts.push(`I${linearFmt.format(iOff)}`, `K${linearFmt.format(kOff)}`);
      } else {
        parts.push(`J${linearFmt.format(jOff)}`, `K${linearFmt.format(kOff)}`);
      }

      if (arcOpts.feed !== undefined) {
        parts.push(feedModal.format(arcOpts.feed, arcOpts.forceFeed));
      }

      writer.writeBlock(parts, arcOpts.sourceLine);
    },

    emitComment(text: string, sourceLine?: number): void {
      writer.writeLine(`(${text})`, sourceLine);
    },

    emitFooter(footerOpts: Rs274FooterOptions = {}): void {
      const lines = normalizeCodeLines(footerOpts.endCode);
      if (lines.length > 0) {
        for (const line of lines) {
          writer.writeLine(line);
        }
      } else {
        writer.writeLine(footerOpts.defaultEndCode ?? 'M2');
      }
    },

    build(): PostProcessorResult {
      return writer.build();
    },
  };
}

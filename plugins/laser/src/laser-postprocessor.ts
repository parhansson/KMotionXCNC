import type { ArcSegment, IgmDocument, Vec8 } from '@kmxcnc/igm';
import {
  MM_PER_INCH,
  PostWriter,
  createFormat,
  getSourceLine,
  type Format,
  type PostProcessor,
  type PostProcessorParams,
  type PostProcessorResult,
} from '@kmxcnc/cam-engine';
import type { FormFieldSchema, PluginPostProcessor } from '@kmxcnc/plugin-sdk';

export interface LaserLayerOverride {
  /** Optional preset display name (emitted in layer comment). */
  presetName?: string;
  /** Override Laser PPI M-code for this layer, e.g. 'M100 P400 Q40'. */
  ppiMcode?: string;
  /** Override feed rate in mm/min for this layer. */
  feedRate?: number;
  /** Override number of passes for this layer. */
  passes?: number;
  /** Override Z focus step-down per pass in mm for this layer. */
  zStepPerPassMm?: number;
  /** Override starting Z focus height in mm for this layer. */
  cutZ?: number;
}

export interface LaserPostProcessorOptions {
  /** Feed rate in mm/min (converted to in/min when unit === 'in'). */
  feedRate?: number;
  /** Laser PPI M-code emitted at program start, e.g. 'M100 P1000 Q100'. */
  ppiMcode?: string;
  /** M-code to fire laser at the start of a cut segment (default 'M3'). */
  laserOnCode?: string;
  /** M-code to extinguish laser before rapid moves and at program end (default 'M5'). */
  laserOffCode?: string;
  /** Output G-code unit ('mm' -> G21, 'in' -> G20). */
  unit?: 'mm' | 'in';
  /** Number of fractional digits for coordinates. */
  fractionalDigits?: number;
  /** Enable multipass cutting. */
  multipass?: boolean;
  /** Total number of passes (used when multipass is true or passes > 1). */
  passes?: number;
  /** Alias for `passes` matching cam-engine PostProcessorParams. */
  passCount?: number;
  /** Optional Z step-down per pass in mm (0 keeps Z fixed). */
  zStepPerPassMm?: number;
  /** Optional starting Z focus height in mm. */
  cutZ?: number;
  /** Optional safe Z height in mm. */
  safeZ?: number;
  /** Optional extra header G-code lines. */
  initCode?: string | string[];
  /** End-of-program M-code (default 'M2'). */
  endCode?: string | string[];
  /** Return to X0 Y0 at end of job (default true). */
  returnHome?: boolean;
  /** Optional per-layer preset overrides keyed by IGM layer ID. */
  layerOverrides?: Record<string, LaserLayerOverride>;
  /** Optional custom bag from PostProcessorParams. */
  custom?: Record<string, unknown>;
}

const CONTIGUOUS_EPSILON_MM = 1e-4;

function isSameXY(a: Vec8 | null, b: Vec8): boolean {
  if (!a) return false;
  return (
    Math.abs(a.x - b.x) <= CONTIGUOUS_EPSILON_MM &&
    Math.abs(a.y - b.y) <= CONTIGUOUS_EPSILON_MM
  );
}

function emitArcCommand(seg: ArcSegment, linearFmt: Format): string {
  const code = seg.clockwise ? 'G2' : 'G3';
  const x = linearFmt.format(seg.end.x);
  const y = linearFmt.format(seg.end.y);
  const i = linearFmt.format(seg.center.x - seg.start.x);
  const j = linearFmt.format(seg.center.y - seg.start.y);
  return `${code} X${x} Y${y} I${i} J${j}`;
}

export const LASER_POSTPROCESSOR_FIELDS: readonly FormFieldSchema[] = [
  {
    name: 'ppiMcode',
    label: 'Laser PPI M-Code',
    type: 'string',
    defaultValue: 'M100 P1000 Q100',
    placeholder: 'M100 P1000 Q100',
    order: 1,
  },
  {
    name: 'feedRate',
    label: 'Feed Rate',
    type: 'number',
    defaultValue: 250,
    unit: 'mm/min',
    min: 1,
    order: 2,
  },
  {
    name: 'passes',
    label: 'Passes',
    type: 'number',
    defaultValue: 1,
    min: 1,
    max: 50,
    step: 1,
    order: 3,
  },
  {
    name: 'zStepPerPassMm',
    label: 'Z Focus Step per Pass',
    type: 'number',
    defaultValue: 0,
    unit: 'mm',
    step: 0.5,
    order: 4,
  },
  {
    name: 'laserOnCode',
    label: 'Laser On Code',
    type: 'string',
    defaultValue: 'M3',
    order: 5,
  },
  {
    name: 'laserOffCode',
    label: 'Laser Off Code',
    type: 'string',
    defaultValue: 'M5',
    order: 6,
  },
];

/**
 * Converts an IGM document into KMotionX laser G-code with `M100 P... Q...`,
 * per-segment laser on/off (`M3`/`M5`), multipass support, and source line mapping.
 */
export function laserIgmToResult(
  doc: IgmDocument,
  options: LaserPostProcessorOptions = {},
): PostProcessorResult {
  const custom = options.custom ?? {};
  const unit = options.unit ?? 'mm';
  const scale = unit === 'in' ? 1 / MM_PER_INCH : 1;
  const digits = options.fractionalDigits ?? 3;
  const linearFmt = createFormat({ decimals: digits, scale });
  const feedRate = options.feedRate ?? 250;
  const ppiMcode = String(
    options.ppiMcode ?? custom['ppiMcode'] ?? 'M100 P1000 Q100',
  ).trim();
  const laserOn = String(
    options.laserOnCode ?? custom['laserOnCode'] ?? 'M3',
  ).trim();
  const laserOff = String(
    options.laserOffCode ?? custom['laserOffCode'] ?? 'M5',
  ).trim();
  const endLines = Array.isArray(options.endCode)
    ? options.endCode
    : [options.endCode ?? 'M2'];
  const returnHome = options.returnHome ?? true;
  const requestedPasses = options.passes ?? options.passCount ?? 1;
  const passCount =
    options.multipass === false ? 1 : Math.max(1, Math.floor(requestedPasses));
  const zStepPerPassMm = Number(
    options.zStepPerPassMm ?? custom['zStepPerPassMm'] ?? 0,
  );
  const baseCutZ = options.cutZ ?? 0;

  const writer = new PostWriter();
  writer.writeLine('G90');
  writer.writeLine(unit === 'in' ? 'G20' : 'G21');
  if (ppiMcode.length > 0) {
    writer.writeLine(ppiMcode);
  }
  const initLines = Array.isArray(options.initCode)
    ? options.initCode
    : options.initCode
      ? options.initCode.split(/\r?\n/)
      : [];
  for (const extra of initLines) {
    const trimmed = extra.trim();
    if (trimmed.length > 0) writer.writeLine(trimmed);
  }
  writer.writeLine(`F${linearFmt.format(feedRate)}`);
  writer.writeLine(laserOff);

  const visibleLayers = doc.layers.filter((layer) => layer.visible);
  const rawOverrides =
    options.layerOverrides ??
    (custom['layerOverrides'] as Record<string, LaserLayerOverride> | undefined);
  const hasLayerOverrides = Boolean(
    rawOverrides && visibleLayers.some((l) => rawOverrides[l.id] !== undefined),
  );

  let laserActive = false;
  let currentPos: Vec8 | null = null;
  let activePpiMcode = ppiMcode;
  let activeFeedRate = feedRate;

  const ensureLaserOff = () => {
    if (laserActive) {
      writer.writeLine(laserOff);
      laserActive = false;
    }
  };

  const ensureLaserOn = () => {
    if (!laserActive) {
      writer.writeLine(laserOn);
      laserActive = true;
    }
  };

  const emitLayerSegments = (segments: IgmDocument['layers'][number]['segments']) => {
    for (const seg of segments) {
      const sourceLine = getSourceLine(seg.sourceRef);

      if (seg.kind === 'rapid') {
        ensureLaserOff();
        writer.writeBlock(
          ['G0', `X${linearFmt.format(seg.end.x)}`, `Y${linearFmt.format(seg.end.y)}`],
          sourceLine,
        );
        currentPos = seg.end;
        continue;
      }

      // If disconnected from previous cut endpoint, turn laser off and rapid to segment start
      if (!isSameXY(currentPos, seg.start)) {
        ensureLaserOff();
        writer.writeBlock(
          ['G0', `X${linearFmt.format(seg.start.x)}`, `Y${linearFmt.format(seg.start.y)}`],
          sourceLine,
        );
        currentPos = seg.start;
      }

      ensureLaserOn();

      if (seg.type === 'arc') {
        writer.writeLine(emitArcCommand(seg, linearFmt), sourceLine);
      } else {
        writer.writeBlock(
          ['G1', `X${linearFmt.format(seg.end.x)}`, `Y${linearFmt.format(seg.end.y)}`],
          sourceLine,
        );
      }
      currentPos = seg.end;
    }
  };

  if (hasLayerOverrides && rawOverrides) {
    // Process layer-by-layer so each layer can use its own PPI M-code, feed rate, passes, and Z step
    for (const layer of visibleLayers) {
      if (layer.segments.length === 0) continue;
      const ov = rawOverrides[layer.id];
      const layerPpi = (ov?.ppiMcode ?? ppiMcode).trim();
      const layerFeed = ov?.feedRate !== undefined && ov.feedRate > 0 ? ov.feedRate : feedRate;
      const layerPasses =
        options.multipass === false
          ? 1
          : Math.max(1, Math.floor(ov?.passes ?? passCount));
      const layerZStep = ov?.zStepPerPassMm ?? zStepPerPassMm;
      const layerBaseZ = ov?.cutZ ?? baseCutZ;

      ensureLaserOff();
      const presetSuffix = ov?.presetName ? ` [${ov.presetName}]` : '';
      writer.writeLine(`(Layer: ${layer.name || layer.id}${presetSuffix})`);

      if (layerPpi.length > 0 && layerPpi !== activePpiMcode) {
        writer.writeLine(layerPpi);
        activePpiMcode = layerPpi;
      }
      if (Math.abs(layerFeed - activeFeedRate) > 1e-6) {
        writer.writeLine(`F${linearFmt.format(layerFeed)}`);
        activeFeedRate = layerFeed;
      }

      for (let pass = 0; pass < layerPasses; pass++) {
        if (layerPasses > 1) {
          writer.writeLine(`(Pass ${pass + 1} of ${layerPasses})`);
        }
        const passZ = layerBaseZ - pass * layerZStep;
        if (pass > 0 && layerZStep !== 0) {
          ensureLaserOff();
          writer.writeBlock(['G0', `Z${linearFmt.format(passZ)}`]);
        } else if (pass === 0 && (ov?.cutZ !== undefined || options.cutZ !== undefined)) {
          writer.writeBlock(['G0', `Z${linearFmt.format(passZ)}`]);
        }
        emitLayerSegments(layer.segments);
      }
    }
  } else {
    for (let pass = 0; pass < passCount; pass++) {
      if (passCount > 1) {
        writer.writeLine(`(Pass ${pass + 1} of ${passCount})`);
      }
      const passZ = baseCutZ - pass * zStepPerPassMm;
      if (pass > 0 && zStepPerPassMm !== 0) {
        ensureLaserOff();
        writer.writeBlock(['G0', `Z${linearFmt.format(passZ)}`]);
      } else if (pass === 0 && options.cutZ !== undefined) {
        writer.writeBlock(['G0', `Z${linearFmt.format(passZ)}`]);
      }

      for (const layer of visibleLayers) {
        if (layer.segments.length === 0) continue;
        writer.writeLine(`(Layer: ${layer.name || layer.id})`);
        emitLayerSegments(layer.segments);
      }
    }
  }

  ensureLaserOff();
  if (returnHome) {
    writer.writeLine('G0 X0 Y0');
  }
  for (const endLine of endLines) {
    const trimmed = endLine.trim();
    if (trimmed.length > 0) writer.writeLine(trimmed);
  }

  return writer.build();
}

/**
 * Converts an IGM document into KMotionX laser G-code with `M100 P... Q...`,
 * per-segment laser on/off (`M3`/`M5`), and multipass support.
 */
export function laserIgmToGcode(
  doc: IgmDocument,
  options: LaserPostProcessorOptions = {},
): string {
  return laserIgmToResult(doc, options).code;
}

export class LaserPostProcessor implements PostProcessor, PluginPostProcessor {
  readonly id = 'laser-ppi';
  readonly name = 'Laser PPI (M100)';
  readonly description =
    'Generates KMotionX laser G-code with M100 PPI control, M3/M5 per cut segment, and multipass support.';
  readonly dialect = 'rs274' as const;
  readonly fileExtension = '.ngc';
  readonly paramsSchema: FormFieldSchema[] = [...LASER_POSTPROCESSOR_FIELDS];

  process(doc: IgmDocument, params?: Record<string, unknown>): string {
    return this.generateResult(doc, (params ?? {}) as LaserPostProcessorOptions).code;
  }

  generate(
    doc: IgmDocument,
    params?: PostProcessorParams | LaserPostProcessorOptions,
  ): string {
    return this.generateResult(doc, params).code;
  }

  generateResult(
    doc: IgmDocument,
    params?: PostProcessorParams | LaserPostProcessorOptions,
  ): PostProcessorResult {
    return laserIgmToResult(doc, params as LaserPostProcessorOptions | undefined);
  }
}

export const laserPostProcessor = new LaserPostProcessor();

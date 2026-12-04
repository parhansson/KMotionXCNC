import type { IgmDocument } from '@kmxcnc/igm';
import {
  MM_PER_INCH,
  type PostDialect,
  type PostParamField,
  type PostParamFieldOption,
  type PostParamFieldType,
  type PostParamFieldVisibilityRule,
  type PostProcessorParams,
  type PostProcessorResult,
  PostWriter,
  createFormat,
  createModalGroup,
  createModalVariable,
  walkIgmDocument,
} from './post-sdk';

export type {
  PostDialect,
  PostParamField,
  PostParamFieldOption,
  PostParamFieldType,
  PostParamFieldVisibilityRule,
  PostProcessorParams,
  PostProcessorResult,
};

export interface PostProcessor {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly dialect?: PostDialect;
  readonly fileExtension?: string;
  readonly paramsSchema?: readonly PostParamField[];
  generate(doc: IgmDocument, params?: PostProcessorParams): string;
  generateResult?(doc: IgmDocument, params?: PostProcessorParams): PostProcessorResult;
}

export const MILL_POSTPROCESSOR_FIELDS: readonly PostParamField[] = [
  {
    name: 'feedRate',
    label: 'Feed Rate',
    type: 'number',
    defaultValue: 600,
    unit: 'mm/min',
    min: 1,
    step: 50,
    order: 1,
  },
  {
    name: 'safeZ',
    label: 'Safe Z',
    type: 'number',
    defaultValue: 5,
    unit: 'mm',
    step: 0.5,
    order: 2,
  },
  {
    name: 'cutZ',
    label: 'Cut Z',
    type: 'number',
    defaultValue: -1,
    unit: 'mm',
    step: 0.5,
    order: 3,
  },
  {
    name: 'passCount',
    label: 'Passes',
    type: 'number',
    defaultValue: 1,
    min: 1,
    max: 100,
    step: 1,
    order: 4,
  },
  {
    name: 'spindleSpeed',
    label: 'Spindle Speed',
    type: 'number',
    defaultValue: 0,
    unit: 'RPM',
    min: 0,
    step: 500,
    description: 'Set > 0 to emit S<rpm> M3 at start and M5 at end.',
    order: 5,
  },
  {
    name: 'supportArcs',
    label: 'Native Arcs (G2/G3)',
    type: 'boolean',
    defaultValue: true,
    description: 'Emit G2/G3 arc blocks; disable to linearize arcs into G1 segments.',
    order: 6,
  },
  {
    name: 'unit',
    label: 'Output Units',
    type: 'select',
    defaultValue: 'mm',
    options: [
      { value: 'mm', label: 'Millimeters (G21)' },
      { value: 'in', label: 'Inches (G20)' },
    ],
    order: 7,
  },
] as const;

export class MillPostProcessor implements PostProcessor {
  readonly id = 'mill';
  readonly name = 'Standard Mill';
  readonly description =
    '3–8 axis CNC mill/router postprocessor supporting arcs and multipass Z';
  readonly dialect: PostDialect = 'rs274';
  readonly fileExtension = '.ngc';
  readonly paramsSchema: readonly PostParamField[] = MILL_POSTPROCESSOR_FIELDS;

  generateResult(
    doc: IgmDocument,
    params: PostProcessorParams = {},
  ): PostProcessorResult {
    const unit = params.unit ?? 'mm';
    const scale = unit === 'in' ? 1 / MM_PER_INCH : 1;
    const decimals = params.fractionalDigits ?? 3;

    const linearFmt = createFormat({ decimals, scale });
    const rawFmt = createFormat({ decimals, scale: 1 });
    const intFmt = createFormat({ decimals: 0 });

    const feedModal = createModalVariable({ prefix: 'F' }, linearFmt);
    const planeModal = createModalGroup({ initial: 'G17' });

    const writer = new PostWriter();

    walkIgmDocument(doc, params, {
      onOpen(ctx) {
        writer.writeLine(unit === 'in' ? 'G20' : 'G21');
        writer.writeLine('G90');
        writer.writeLine('G17');

        if (params.initCode) {
          for (const line of params.initCode) {
            if (line.trim()) writer.writeLine(line);
          }
        }

        if (
          ctx.totalSegments > 0 &&
          params.spindleSpeed !== undefined &&
          params.spindleSpeed > 0
        ) {
          writer.writeLine(`S${rawFmt.format(params.spindleSpeed)} M3`);
        }
      },

      onToolChange(event, ctx) {
        if (ctx.preserveExecutable) {
          writer.writeBlock([`T${intFmt.format(event.toolNumber)}`, 'M6'], event.sourceLine);
        }
      },

      onRapid(event, ctx) {
        if (ctx.preserveExecutable) {
          const parts: (string | false)[] = [
            'G0',
            `X${linearFmt.format(event.to.x)}`,
            `Y${linearFmt.format(event.to.y)}`,
            `Z${linearFmt.format(event.to.z)}`,
            event.to.a !== undefined && `A${rawFmt.format(event.to.a)}`,
            event.to.b !== undefined && `B${rawFmt.format(event.to.b)}`,
            event.to.c !== undefined && `C${rawFmt.format(event.to.c)}`,
            event.to.u !== undefined && `U${linearFmt.format(event.to.u)}`,
            event.to.v !== undefined && `V${linearFmt.format(event.to.v)}`,
          ];
          writer.writeBlock(parts, event.sourceLine);
        } else if (
          event.syntheticKind === 'retract' ||
          event.syntheticKind === 'final-retract'
        ) {
          writer.writeBlock(['G0', `Z${linearFmt.format(event.to.z)}`], event.sourceLine);
        } else {
          writer.writeBlock(
            ['G0', `X${linearFmt.format(event.to.x)}`, `Y${linearFmt.format(event.to.y)}`],
            event.sourceLine,
          );
        }
      },

      onLinear(event, ctx) {
        const f = event.feedRate ?? ctx.feedRate;
        if (ctx.preserveExecutable) {
          const parts: (string | false)[] = [
            'G1',
            `X${linearFmt.format(event.to.x)}`,
            `Y${linearFmt.format(event.to.y)}`,
            `Z${linearFmt.format(event.to.z)}`,
            event.to.a !== undefined && `A${rawFmt.format(event.to.a)}`,
            event.to.b !== undefined && `B${rawFmt.format(event.to.b)}`,
            event.to.c !== undefined && `C${rawFmt.format(event.to.c)}`,
            event.to.u !== undefined && `U${linearFmt.format(event.to.u)}`,
            event.to.v !== undefined && `V${linearFmt.format(event.to.v)}`,
            feedModal.format(f),
          ];
          writer.writeBlock(parts, event.sourceLine);
        } else if (event.syntheticKind === 'plunge') {
          writer.writeBlock(
            ['G1', `Z${linearFmt.format(event.to.z)}`, feedModal.format(f, true)],
            event.sourceLine,
          );
        } else {
          writer.writeBlock(
            [
              'G1',
              `X${linearFmt.format(event.to.x)}`,
              `Y${linearFmt.format(event.to.y)}`,
              feedModal.format(f, true),
            ],
            event.sourceLine,
          );
        }
      },

      onCircular(event, ctx) {
        const f = event.feedRate ?? ctx.feedRate;
        const cmd = event.clockwise ? 'G2' : 'G3';
        const iOff = event.center.x - event.from.x;
        const jOff = event.center.y - event.from.y;
        const kOff = (event.center.z ?? event.from.z) - event.from.z;

        if (ctx.preserveExecutable) {
          const planeWord = planeModal.format(event.plane);
          if (planeWord) {
            writer.writeLine(planeWord, event.sourceLine);
          }

          const parts: string[] = [
            cmd,
            `X${linearFmt.format(event.to.x)}`,
            `Y${linearFmt.format(event.to.y)}`,
            `Z${linearFmt.format(event.to.z)}`,
          ];
          if (event.plane === 'G17') {
            parts.push(`I${linearFmt.format(iOff)}`, `J${linearFmt.format(jOff)}`);
          } else if (event.plane === 'G18') {
            parts.push(`I${linearFmt.format(iOff)}`, `K${linearFmt.format(kOff)}`);
          } else {
            parts.push(`J${linearFmt.format(jOff)}`, `K${linearFmt.format(kOff)}`);
          }
          const fWord = feedModal.format(f);
          if (fWord) parts.push(fWord);
          writer.writeBlock(parts, event.sourceLine);
        } else {
          writer.writeBlock(
            [
              cmd,
              `X${linearFmt.format(event.to.x)}`,
              `Y${linearFmt.format(event.to.y)}`,
              `I${linearFmt.format(iOff)}`,
              `J${linearFmt.format(jOff)}`,
              feedModal.format(f, true),
            ],
            event.sourceLine,
          );
        }
      },

      onClose(ctx) {
        if (
          ctx.totalSegments > 0 &&
          params.spindleSpeed !== undefined &&
          params.spindleSpeed > 0
        ) {
          writer.writeLine('M5');
        }

        if (params.endCode && params.endCode.length > 0) {
          for (const line of params.endCode) {
            if (line.trim()) writer.writeLine(line);
          }
        } else {
          writer.writeLine('M2');
        }
      },
    });

    return writer.build();
  }

  generate(doc: IgmDocument, params: PostProcessorParams = {}): string {
    return this.generateResult(doc, params).code;
  }
}

export class PostProcessorRegistry {
  private readonly processors = new Map<string, PostProcessor>();

  constructor(initial?: PostProcessor[]) {
    if (initial) {
      for (const p of initial) {
        this.register(p);
      }
    }
  }

  register(processor: PostProcessor): void {
    this.processors.set(processor.id, processor);
  }

  unregister(id: string): boolean {
    return this.processors.delete(id);
  }

  get(id: string): PostProcessor | undefined {
    return this.processors.get(id);
  }

  has(id: string): boolean {
    return this.processors.has(id);
  }

  list(): PostProcessor[] {
    return Array.from(this.processors.values());
  }
}

export const defaultPostProcessorRegistry = new PostProcessorRegistry([
  new MillPostProcessor(),
]);

/**
 * Runs the named postprocessor (default: 'mill') and returns the full `PostProcessorResult`
 * including `code`, `lineMap`, and `warnings`.
 */
export function runPostProcessor(
  doc: IgmDocument,
  params?: PostProcessorParams,
  postProcessorId = 'mill',
  registry: PostProcessorRegistry = defaultPostProcessorRegistry,
): PostProcessorResult {
  const pp = registry.get(postProcessorId);
  if (!pp) {
    throw new Error(`Unknown postprocessor: "${postProcessorId}"`);
  }
  if (pp.generateResult) {
    return pp.generateResult(doc, params);
  }
  return {
    code: pp.generate(doc, params),
    lineMap: {},
    warnings: [],
  };
}

/**
 * Generates G-code from an IGM document using the named postprocessor (default: 'mill').
 */
export function igmToGcode(
  doc: IgmDocument,
  params?: PostProcessorParams,
  postProcessorId = 'mill',
  registry: PostProcessorRegistry = defaultPostProcessorRegistry,
): string {
  const pp = registry.get(postProcessorId);
  if (!pp) {
    throw new Error(`Unknown postprocessor: "${postProcessorId}"`);
  }
  return pp.generate(doc, params);
}

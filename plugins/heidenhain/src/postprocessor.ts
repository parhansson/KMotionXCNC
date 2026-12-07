import type { IgmDocument, IgmLayer, IgmProgram } from '@kmxcnc/igm';
import {
  MM_PER_INCH,
  type PostParamField,
  type PostProcessorParams,
  type PostProcessorResult,
  PostWriter,
  createFormat,
  createModalVariable,
  linearizeArc,
  walkIgmDocument,
} from '@kmxcnc/cam-engine';
import {
  emitHeidenhainFromProgram,
  getHeidenhainCapabilities,
  resolveHeidenhainFlavour,
} from './program-bridge';

export const HEIDENHAIN_POSTPROCESSOR_FIELDS: readonly PostParamField[] = [
  {
    name: 'controllerFlavour',
    label: 'Controller Flavour',
    type: 'select',
    defaultValue: 'tnc640',
    options: [
      { value: 'tnc640', label: 'TNC 640 / iTNC 530 (CYCL DEF 200+)' },
      { value: 'tnc155', label: 'TNC 155 (CYCL DEF 1–5)' },
      { value: 'tnc145', label: 'TNC 145 (CYCL DEF 1, 4)' },
    ],
    description: 'Selects which native CYCL DEF cycles are emitted vs lowered to L/C moves.',
    order: 0,
  },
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
    description: 'Set > 0 to emit S<rpm> in TOOL CALL.',
    order: 5,
  },
  {
    name: 'toolNumber',
    label: 'Tool Number',
    type: 'number',
    defaultValue: 0,
    min: 0,
    step: 1,
    description: 'Set > 0 to emit initial TOOL CALL <n> Z.',
    order: 6,
  },
  {
    name: 'unit',
    label: 'Output Units',
    type: 'select',
    defaultValue: 'mm',
    options: [
      { value: 'mm', label: 'Millimeters (MM)' },
      { value: 'in', label: 'Inches (INCH)' },
    ],
    order: 7,
  },
] as const;

function sanitizeProgramName(raw: string | undefined): string {
  if (!raw) return 'PROGRAM';
  const base = raw.split(/[\\/]/).pop() ?? raw;
  const noExt = base.replace(/\.[^.]+$/, '');
  const cleaned = noExt
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || 'PROGRAM';
}

function resolveProgramName(doc: IgmDocument, params: PostProcessorParams): string {
  const fromCustom = params.custom?.programName;
  if (typeof fromCustom === 'string' && fromCustom.trim().length > 0) {
    return sanitizeProgramName(fromCustom);
  }
  const fromMetaName = doc.metadata?.programName;
  if (typeof fromMetaName === 'string' && fromMetaName.trim().length > 0) {
    return sanitizeProgramName(fromMetaName);
  }
  const fromSourceFile = doc.metadata?.sourceFile;
  if (typeof fromSourceFile === 'string' && fromSourceFile.trim().length > 0) {
    return sanitizeProgramName(fromSourceFile);
  }
  return 'PROGRAM';
}

function resolveToolNumber(params: PostProcessorParams): number | undefined {
  const fromCustom = params.custom?.toolNumber;
  if (typeof fromCustom === 'number' && Number.isFinite(fromCustom) && fromCustom > 0) {
    return Math.floor(fromCustom);
  }
  const fromTop = (params as Record<string, unknown>).toolNumber;
  if (typeof fromTop === 'number' && Number.isFinite(fromTop) && fromTop > 0) {
    return Math.floor(fromTop);
  }
  return undefined;
}

export class HeidenhainPostProcessor {
  readonly id = 'heidenhain';
  readonly name = 'Heidenhain Klartext (.h)';
  readonly description =
    'Heidenhain TNC Klartext (.h) postprocessor supporting arcs, tools, stock, and multipass Z';
  readonly dialect = 'heidenhain' as const;
  readonly fileExtension = '.h';
  readonly paramsSchema: readonly PostParamField[] = HEIDENHAIN_POSTPROCESSOR_FIELDS;

  generateResult(
    doc: IgmDocument,
    params: PostProcessorParams = {},
  ): PostProcessorResult {
    const unit = params.unit ?? 'mm';
    const unitKeyword = unit === 'in' ? 'INCH' : 'MM';
    const scale = unit === 'in' ? 1 / MM_PER_INCH : 1;
    const decimals = params.fractionalDigits ?? 3;

    const coordFmt = createFormat({ decimals, scale, forceSign: true });
    const rotFmt = createFormat({ decimals, scale: 1, forceSign: true });
    const feedFmt = createFormat({ decimals, scale });
    const intFmt = createFormat({ decimals: 0, scale: 1 });

    const feedModal = createModalVariable({ prefix: 'F' }, feedFmt);

    const programName = resolveProgramName(doc, params);
    const paramToolNumber = resolveToolNumber(params);
    const spindleSpeed =
      params.spindleSpeed !== undefined && params.spindleSpeed > 0
        ? params.spindleSpeed
        : undefined;

    const flavour = resolveHeidenhainFlavour(params);
    const caps = getHeidenhainCapabilities(flavour);

    // Partition layers that carry a semantic cycle supported natively by this controller flavour
    const nativeCycleLayers: IgmLayer[] = [];
    const walkedLayers: IgmLayer[] = [];
    for (const layer of doc.layers) {
      if (
        layer.visible &&
        layer.semanticCycle &&
        caps.cycles.includes(layer.semanticCycle.kind)
      ) {
        nativeCycleLayers.push(layer);
      } else {
        walkedLayers.push(layer);
      }
    }
    const geometryDoc: IgmDocument =
      nativeCycleLayers.length > 0 ? { ...doc, layers: walkedLayers } : doc;

    const writer = new PostWriter({
      formatLine: (line, lineNumber) => `${lineNumber - 1} ${line}`,
    });

    let lastEmittedTool: number | undefined;

    const emitToolCall = (toolNum: number, sourceLine?: number): void => {
      const parts: (string | false)[] = [
        'TOOL CALL',
        intFmt.format(toolNum),
        'Z',
        spindleSpeed !== undefined && `S${intFmt.format(spindleSpeed)}`,
      ];
      writer.writeBlock(parts, sourceLine);
      if (toolNum > 0) {
        lastEmittedTool = toolNum;
      }
    };

    walkIgmDocument(geometryDoc, params, {
      onOpen(ctx) {
        writer.writeLine(`BEGIN PGM ${programName} ${unitKeyword}`);

        if (doc.stock?.type === 'box') {
          const { min, max } = doc.stock;
          writer.writeBlock([
            'BLK FORM 0.1 Z',
            `X${coordFmt.format(min.x)}`,
            `Y${coordFmt.format(min.y)}`,
            `Z${coordFmt.format(min.z)}`,
          ]);
          writer.writeBlock([
            'BLK FORM 0.2',
            `X${coordFmt.format(max.x)}`,
            `Y${coordFmt.format(max.y)}`,
            `Z${coordFmt.format(max.z)}`,
          ]);
        }

        if (params.initCode) {
          for (const line of params.initCode) {
            if (line.trim()) writer.writeLine(line.trim());
          }
        }

        const hasWork = ctx.totalSegments > 0 || nativeCycleLayers.length > 0;
        if (hasWork && (paramToolNumber !== undefined || spindleSpeed !== undefined)) {
          emitToolCall(paramToolNumber ?? 0);
        }
      },

      onToolChange(event, ctx) {
        if (ctx.preserveExecutable && event.toolNumber !== lastEmittedTool) {
          emitToolCall(event.toolNumber, event.sourceLine);
        }
      },

      onRapid(event, ctx) {
        if (ctx.preserveExecutable) {
          const parts: (string | false)[] = [
            'L',
            `X${coordFmt.format(event.to.x)}`,
            `Y${coordFmt.format(event.to.y)}`,
            `Z${coordFmt.format(event.to.z)}`,
            event.to.a !== undefined && `A${rotFmt.format(event.to.a)}`,
            event.to.b !== undefined && `B${rotFmt.format(event.to.b)}`,
            event.to.c !== undefined && `C${rotFmt.format(event.to.c)}`,
            'R0',
            'FMAX',
          ];
          writer.writeBlock(parts, event.sourceLine);
        } else if (
          event.syntheticKind === 'retract' ||
          event.syntheticKind === 'final-retract'
        ) {
          writer.writeBlock(
            ['L', `Z${coordFmt.format(event.to.z)}`, 'R0', 'FMAX'],
            event.sourceLine,
          );
        } else {
          writer.writeBlock(
            [
              'L',
              `X${coordFmt.format(event.to.x)}`,
              `Y${coordFmt.format(event.to.y)}`,
              'R0',
              'FMAX',
            ],
            event.sourceLine,
          );
        }
      },

      onLinear(event, ctx) {
        const f = event.feedRate ?? ctx.feedRate;
        if (ctx.preserveExecutable) {
          const parts: (string | false)[] = [
            'L',
            `X${coordFmt.format(event.to.x)}`,
            `Y${coordFmt.format(event.to.y)}`,
            `Z${coordFmt.format(event.to.z)}`,
            event.to.a !== undefined && `A${rotFmt.format(event.to.a)}`,
            event.to.b !== undefined && `B${rotFmt.format(event.to.b)}`,
            event.to.c !== undefined && `C${rotFmt.format(event.to.c)}`,
            'R0',
            feedModal.format(f),
          ];
          writer.writeBlock(parts, event.sourceLine);
        } else if (event.syntheticKind === 'plunge') {
          writer.writeBlock(
            ['L', `Z${coordFmt.format(event.to.z)}`, 'R0', feedModal.format(f, true)],
            event.sourceLine,
          );
        } else {
          writer.writeBlock(
            [
              'L',
              `X${coordFmt.format(event.to.x)}`,
              `Y${coordFmt.format(event.to.y)}`,
              'R0',
              feedModal.format(f, true),
            ],
            event.sourceLine,
          );
        }
      },

      onCircular(event, ctx) {
        const f = event.feedRate ?? ctx.feedRate;
        if (event.plane !== 'G17') {
          writer.warn(
            `Non-G17 arc (${event.plane}) linearized to L blocks for Heidenhain Klartext`,
          );
          const pts = linearizeArc(event.segment);
          for (const p of pts) {
            writer.writeBlock(
              [
                'L',
                `X${coordFmt.format(p.x)}`,
                `Y${coordFmt.format(p.y)}`,
                `Z${coordFmt.format(p.z)}`,
                'R0',
                feedModal.format(f, !ctx.preserveExecutable),
              ],
              event.sourceLine,
            );
          }
          return;
        }

        const dr = event.clockwise ? 'DR-' : 'DR+';
        writer.writeBlock(
          [
            'CC',
            `X${coordFmt.format(event.center.x)}`,
            `Y${coordFmt.format(event.center.y)}`,
          ],
          event.sourceLine,
        );

        const isHelical =
          ctx.preserveExecutable && Math.abs(event.to.z - event.from.z) > 1e-6;
        const parts: (string | false)[] = [
          'C',
          `X${coordFmt.format(event.to.x)}`,
          `Y${coordFmt.format(event.to.y)}`,
          isHelical && `Z${coordFmt.format(event.to.z)}`,
          dr,
          'R0',
          feedModal.format(f, !ctx.preserveExecutable),
        ];
        writer.writeBlock(parts, event.sourceLine);
      },

      onClose() {
        // Emit native CYCL DEF blocks for any pocket/slot layers supported by this flavour
        if (nativeCycleLayers.length > 0) {
          const cycleProg: IgmProgram = {
            version: 1,
            units: unit,
            sourceDialect: 'cad-pocket',
            name: programName,
            main: nativeCycleLayers.map((l) => ({
              type: 'cycle' as const,
              cycle: l.semanticCycle!,
            })),
            subroutines: [],
          };
          const emitted = emitHeidenhainFromProgram(cycleProg, {
            ...params,
            custom: { ...params.custom, controllerFlavour: flavour },
          });
          for (const rawLine of emitted.code.split('\n')) {
            const stripped = rawLine.replace(/^\d+\s+/, '');
            if (!stripped || stripped.startsWith('BEGIN PGM') || stripped.startsWith('END PGM')) {
              continue;
            }
            writer.writeLine(stripped);
          }
        }
        if (params.endCode && params.endCode.length > 0) {
          for (const line of params.endCode) {
            if (line.trim()) writer.writeLine(line.trim());
          }
        }
        writer.writeLine(`END PGM ${programName} ${unitKeyword}`);
      },
    });

    return writer.build();
  }

  generate(doc: IgmDocument, params: PostProcessorParams = {}): string {
    return this.generateResult(doc, params).code;
  }
}

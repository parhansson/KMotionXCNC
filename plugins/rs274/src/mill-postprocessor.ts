import { getArcGeometry, type IgmDocument, type IgmProgram, type RadiusCompMode } from '@kmxcnc/igm';
import {
  MM_PER_INCH,
  type PostDialect,
  type PostParamField,
  type PostProcessor,
  type PostProcessorParams,
  type PostProcessorResult,
  PostWriter,
  createFormat,
  createModalGroup,
  createModalVariable,
  walkIgmDocument,
} from '@kmxcnc/cam-engine';
import type { PluginPostProcessor } from '@kmxcnc/plugin-sdk';
import { emitRs274FromProgram } from './rs274-emitter';

export const MILL_POSTPROCESSOR_FIELDS: readonly PostParamField[] = [
  {
    name: 'supportArcs',
    label: 'Native Arcs (G2/G3)',
    type: 'boolean',
    defaultValue: true,
    description: 'Emit G2/G3 arc blocks; disable to linearize arcs into G1 segments.',
    order: 1,
  },
  {
    name: 'arcFormat',
    label: 'Arc Format',
    type: 'select',
    defaultValue: 'ijk',
    options: [
      { value: 'ijk', label: 'Center Offset (I/J/K)' },
      { value: 'r', label: 'Radius (R)' },
    ],
    visibleWhen: { field: 'supportArcs', values: [true] },
    description:
      'Emit G2/G3 arcs using I/J/K center offsets or R radius (360° full circles automatically use I/J).',
    order: 2,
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
    order: 3,
  },
] as const;

export class MillPostProcessor implements PostProcessor, PluginPostProcessor {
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
    const arcFormatRaw =
      params.custom?.arcFormat ?? (params as Record<string, unknown>).arcFormat;
    const useRadiusArc = arcFormatRaw === 'r';
    const scale = unit === 'in' ? 1 / MM_PER_INCH : 1;
    const decimals = params.fractionalDigits ?? 3;

    const linearFmt = createFormat({ decimals, scale });
    const rawFmt = createFormat({ decimals, scale: 1 });
    const intFmt = createFormat({ decimals: 0 });

    const feedModal = createModalVariable({ prefix: 'F' }, linearFmt);
    const planeModal = createModalGroup({ initial: 'G17' });

    const writer = new PostWriter();
    let lastEmittedTool: number | undefined;
    let activeComp: RadiusCompMode = 'none';
    let activeSpindle: number | undefined;
    let activeCoolant: 'off' | 'flood' | 'mist' = 'off';

    const syncSpindleAndCoolant = (
      layerSpindle: number | undefined,
      layerCoolant: 'off' | 'flood' | 'mist' | undefined,
    ): void => {
      const targetSpindle =
        layerSpindle !== undefined && layerSpindle > 0
          ? layerSpindle
          : params.spindleSpeed !== undefined && params.spindleSpeed > 0
            ? params.spindleSpeed
            : undefined;
      if (targetSpindle !== undefined && targetSpindle !== activeSpindle) {
        writer.writeLine(`S${rawFmt.format(targetSpindle)} M3`);
        activeSpindle = targetSpindle;
      }
      if (layerCoolant !== undefined && layerCoolant !== activeCoolant) {
        if (layerCoolant === 'flood') writer.writeLine('M8');
        else if (layerCoolant === 'mist') writer.writeLine('M7');
        else writer.writeLine('M9');
        activeCoolant = layerCoolant;
      }
    };

    const consumeCompPrefix = (
      target: RadiusCompMode,
      toolNum?: number,
    ): (string | false)[] => {
      if (target === activeComp) return [];
      activeComp = target;
      if (target === 'none') {
        return ['G40'];
      }
      const gCode = target === 'left' ? 'G41' : 'G42';
      const dWord = toolNum !== undefined && toolNum > 0 ? `D${intFmt.format(toolNum)}` : false;
      return [gCode, dWord];
    };

    const syncComp = (
      target: RadiusCompMode,
      toolNum?: number,
      sourceLine?: number,
    ): void => {
      const prefix = consumeCompPrefix(target, toolNum);
      if (prefix.length > 0) {
        writer.writeBlock(prefix, sourceLine);
      }
    };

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
          const firstVisibleSpindle = ctx.visibleLayers.find((l) => l.segments.length > 0)?.spindleSpeed;
          const initialSpindle =
            firstVisibleSpindle !== undefined && firstVisibleSpindle > 0
              ? firstVisibleSpindle
              : params.spindleSpeed;
          writer.writeLine(`S${rawFmt.format(initialSpindle)} M3`);
          activeSpindle = initialSpindle;
        }
      },

      onLayerStart(event) {
        if (event.passIndex > 0) return;
        syncSpindleAndCoolant(event.layer.spindleSpeed, event.layer.coolant);
      },

      onToolChange(event, ctx) {
        if (
          event.toolNumber !== lastEmittedTool &&
          (ctx.preserveExecutable || event.toolNumber > 0)
        ) {
          writer.writeBlock([`T${intFmt.format(event.toolNumber)}`, 'M6'], event.sourceLine);
          lastEmittedTool = event.toolNumber;
        }
      },

      onRapid(event, ctx) {
        if (activeComp !== 'none') {
          syncComp('none', undefined, event.sourceLine);
        }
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
        const compPrefix =
          event.syntheticKind !== 'plunge'
            ? consumeCompPrefix(
                event.segment?.comp ?? 'none',
                event.segment?.toolNumber ?? lastEmittedTool,
              )
            : [];
        if (ctx.preserveExecutable) {
          const parts: (string | false)[] = [
            ...compPrefix,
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
              ...compPrefix,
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
        syncComp(
          event.segment.comp ?? 'none',
          event.segment.toolNumber ?? lastEmittedTool,
          event.sourceLine,
        );
        const cmd = event.clockwise ? 'G2' : 'G3';
        const iOff = event.center.x - event.from.x;
        const jOff = event.center.y - event.from.y;
        const kOff = (event.center.z ?? event.from.z) - event.from.z;

        const arcGeom = useRadiusArc ? getArcGeometry(event.segment) : null;
        const isFullCircle = arcGeom
          ? Math.abs(Math.abs(arcGeom.sweep) - Math.PI * 2) <= 1e-3
          : false;
        const rWord =
          useRadiusArc && arcGeom && !isFullCircle && arcGeom.radius > 1e-6
            ? `R${linearFmt.format(Math.abs(arcGeom.sweep) > Math.PI + 1e-5 ? -arcGeom.radius : arcGeom.radius)}`
            : null;

        if (ctx.preserveExecutable) {
          const gPlane = event.plane === 'XY' ? 'G17' : event.plane === 'ZX' ? 'G18' : 'G19';
          const planeWord = planeModal.format(gPlane);
          if (planeWord) {
            writer.writeLine(planeWord, event.sourceLine);
          }

          const parts: string[] = [
            cmd,
            `X${linearFmt.format(event.to.x)}`,
            `Y${linearFmt.format(event.to.y)}`,
            `Z${linearFmt.format(event.to.z)}`,
          ];
          if (rWord) {
            parts.push(rWord);
          } else if (event.plane === 'XY') {
            parts.push(`I${linearFmt.format(iOff)}`, `J${linearFmt.format(jOff)}`);
          } else if (event.plane === 'ZX') {
            parts.push(`I${linearFmt.format(iOff)}`, `K${linearFmt.format(kOff)}`);
          } else {
            parts.push(`J${linearFmt.format(jOff)}`, `K${linearFmt.format(kOff)}`);
          }
          const fWord = feedModal.format(f);
          if (fWord) parts.push(fWord);
          writer.writeBlock(parts, event.sourceLine);
        } else {
          writer.writeBlock(
            rWord
              ? [
                  cmd,
                  `X${linearFmt.format(event.to.x)}`,
                  `Y${linearFmt.format(event.to.y)}`,
                  rWord,
                  feedModal.format(f, true),
                ]
              : [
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
        if (activeComp !== 'none') {
          syncComp('none');
        }
        if (activeCoolant !== 'off') {
          writer.writeLine('M9');
          activeCoolant = 'off';
        }
        if (
          ctx.totalSegments > 0 &&
          (activeSpindle !== undefined ||
            (params.spindleSpeed !== undefined && params.spindleSpeed > 0))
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

  process(doc: IgmDocument, params?: Record<string, unknown>): string {
    return this.generate(doc, params as PostProcessorParams | undefined);
  }

  generateFromProgram(
    program: IgmProgram,
    params: PostProcessorParams = {},
  ): PostProcessorResult {
    return emitRs274FromProgram(program, params);
  }
}

export const millPostProcessor = new MillPostProcessor();

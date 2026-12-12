import type { IgmDocument, IgmProgram, RadiusCompMode } from '@kmxcnc/igm';
import {
  evalIgmExpr,
  type PostDialect,
  type PostParamField,
  type PostProcessor,
  type PostProcessorParams,
  type PostProcessorResult,
  walkIgmDocument,
} from '@kmxcnc/cam-engine';
import type { PluginPostProcessor } from '@kmxcnc/plugin-sdk';
import { emitRs274FromProgram } from './rs274-emitter';
import { createRs274MotionBase } from './rs274-motion-base';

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
  readonly processType = 'mill' as const;
  readonly fileExtension = '.ngc';
  readonly paramsSchema: readonly PostParamField[] = MILL_POSTPROCESSOR_FIELDS;

  generateResult(
    doc: IgmDocument,
    params: PostProcessorParams = {},
  ): PostProcessorResult {
    const arcFormatRaw =
      params.custom?.arcFormat ?? (params as Record<string, unknown>).arcFormat;
    const base = createRs274MotionBase({
      unit: params.unit ?? 'mm',
      fractionalDigits: params.fractionalDigits ?? 3,
      arcFormat: arcFormatRaw === 'r' ? 'r' : 'ijk',
    });
    const { writer, rawFmt, intFmt } = base;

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
        base.emitHeader({ includePlane: true, unitFirst: true, initCode: params.initCode });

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

        const cycle = event.layer.semanticCycle;
        const positions = event.layer.semanticCyclePositions;
        if (
          cycle &&
          (cycle.kind === 'drill' || cycle.kind === 'peck_drill') &&
          positions &&
          positions.length > 0
        ) {
          const layerTool = event.layer.segments.find(
            (s) => s.toolNumber !== undefined && s.toolNumber > 0,
          )?.toolNumber;
          if (layerTool !== undefined && layerTool !== lastEmittedTool) {
            writer.writeBlock([`T${intFmt.format(layerTool)}`, 'M6']);
            lastEmittedTool = layerTool;
          }
          if (activeComp !== 'none') {
            syncComp('none');
          }
          const surfZ = evalIgmExpr(cycle.surfaceZ, {});
          const depthVal = evalIgmExpr(cycle.depth, {});
          const finalZ = depthVal <= 0 ? surfZ + depthVal : surfZ - depthVal;
          const retZ = evalIgmExpr(cycle.retractZ, {});
          const feed = Math.abs(evalIgmExpr(cycle.feed, {})) || (params.plungeFeedRate ?? 120);
          const safeZ = Math.max(retZ, params.safeZ ?? retZ);
          base.emitRapid({ z: safeZ }, { includeZ: true });

          const first = positions[0]!;
          const gMode =
            cycle.kind === 'peck_drill'
              ? 'G83'
              : cycle.dwellSec && evalIgmExpr(cycle.dwellSec, {}) > 0
                ? 'G82'
                : 'G81';
          const qWord =
            cycle.kind === 'peck_drill'
              ? `Q${base.linearFmt.format(Math.abs(evalIgmExpr(cycle.peckDepth, {})))}`
              : false;
          const pWord =
            cycle.kind === 'drill' && cycle.dwellSec && evalIgmExpr(cycle.dwellSec, {}) > 0
              ? `P${rawFmt.format(Math.abs(evalIgmExpr(cycle.dwellSec, {})))}`
              : false;

          writer.writeBlock([
            'G98',
            gMode,
            `X${base.linearFmt.format(first.x)}`,
            `Y${base.linearFmt.format(first.y)}`,
            `Z${base.linearFmt.format(finalZ)}`,
            `R${base.linearFmt.format(retZ)}`,
            qWord,
            pWord,
            `F${base.linearFmt.format(feed)}`,
          ]);
          for (let hIdx = 1; hIdx < positions.length; hIdx++) {
            const h = positions[hIdx]!;
            writer.writeBlock([
              `X${base.linearFmt.format(h.x)}`,
              `Y${base.linearFmt.format(h.y)}`,
            ]);
          }
          writer.writeLine('G80');
          return false;
        }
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
          base.emitRapid(event.to, {
            includeZ: true,
            includeAuxAxes: true,
            sourceLine: event.sourceLine,
          });
        } else if (
          event.syntheticKind === 'retract' ||
          event.syntheticKind === 'final-retract'
        ) {
          base.emitRapid({ z: event.to.z }, { includeZ: true, sourceLine: event.sourceLine });
        } else {
          base.emitRapid({ x: event.to.x, y: event.to.y }, { sourceLine: event.sourceLine });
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
          base.emitLinear(event.to, {
            prefix: compPrefix,
            includeZ: true,
            includeAuxAxes: true,
            feed: f,
            sourceLine: event.sourceLine,
          });
        } else if (event.syntheticKind === 'plunge') {
          base.emitLinear(
            { z: event.to.z },
            { includeZ: true, feed: f, forceFeed: true, sourceLine: event.sourceLine },
          );
        } else {
          base.emitLinear(
            { x: event.to.x, y: event.to.y },
            { prefix: compPrefix, feed: f, forceFeed: true, sourceLine: event.sourceLine },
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
        base.emitArc({
          segment: event.segment,
          from: event.from,
          to: event.to,
          center: event.center,
          clockwise: event.clockwise,
          plane: event.plane,
          includeZ: ctx.preserveExecutable,
          emitPlaneSwitch: ctx.preserveExecutable,
          feed: f,
          forceFeed: !ctx.preserveExecutable,
          sourceLine: event.sourceLine,
        });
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
        base.emitFooter({ endCode: params.endCode, defaultEndCode: 'M2' });
      },
    });

    return base.build();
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

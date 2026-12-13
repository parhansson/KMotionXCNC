import type {
  IgmCornerFeature,
  IgmDocument,
  IgmLayer,
  IgmProgram,
  IgmSegment,
} from '@kmxcnc/igm';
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
    order: 1,
  },
  {
    name: 'toolNumber',
    label: 'Default Tool Number',
    type: 'number',
    defaultValue: 0,
    min: 0,
    step: 1,
    description: 'Set > 0 to emit initial TOOL CALL <n> Z.',
    order: 2,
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
    order: 3,
  },
  {
    name: 'nativeCorners',
    label: 'Native RND / CHF Corners',
    type: 'boolean',
    defaultValue: true,
    description: 'Emit native Heidenhain RND / CHF blocks for first-class fillet and chamfer features.',
    order: 4,
  },
  {
    name: 'nativeMirroring',
    label: 'Native CYCL DEF 8 Mirroring',
    type: 'boolean',
    defaultValue: true,
    description: 'Emit native Heidenhain CYCL DEF 8.0 MIRRORING when CAM mirroring is active.',
    order: 5,
  },
] as const;

function prepareNativeCornerLayers(
  layers: readonly IgmLayer[],
  enabled: boolean,
): { layers: IgmLayer[]; nativeCornerMap: WeakMap<IgmSegment, IgmCornerFeature> } {
  const nativeCornerMap = new WeakMap<IgmSegment, IgmCornerFeature>();
  if (!enabled) return { layers: [...layers], nativeCornerMap };

  const near = (a: { x: number; y: number }, b: { x: number; y: number }) =>
    Math.hypot(a.x - b.x, a.y - b.y) <= 0.05;

  const outLayers = layers.map((layer) => {
    const hasCorners = layer.segments.some(
      (s) => (s.type === 'line' || s.type === 'arc') && s.cornerFeature !== undefined,
    );
    if (!hasCorners) return layer;

    const segs: IgmSegment[] = layer.segments.map((s) => ({ ...s }));
    for (let i = 1; i < segs.length - 1; i++) {
      const seg = segs[i]!;
      if ((seg.type !== 'line' && seg.type !== 'arc') || !seg.cornerFeature) continue;

      const cf = seg.cornerFeature;
      const prev = segs[i - 1]!;
      const next = segs[i + 1]!;
      if (!near(prev.end, seg.start) || !near(seg.end, next.start)) continue;

      if (cf.kind === 'chamfer') {
        if (prev.type !== 'line' || next.type !== 'line') continue;
      } else {
        if (
          (prev.type !== 'line' && prev.type !== 'arc') ||
          (next.type !== 'line' && next.type !== 'arc')
        ) {
          continue;
        }
      }

      // Restore sharp corner on prev.end and next.start, and turn seg into a zero-gap corner marker
      segs[i - 1] = { ...prev, end: { ...prev.end, x: cf.cornerX, y: cf.cornerY } };
      segs[i + 1] = { ...next, start: { ...next.start, x: cf.cornerX, y: cf.cornerY } };
      const marker: IgmSegment = {
        ...seg,
        type: 'line',
        start: { ...seg.start, x: cf.cornerX, y: cf.cornerY },
        end: { ...seg.end, x: cf.cornerX, y: cf.cornerY },
      };
      segs[i] = marker;
      nativeCornerMap.set(marker, cf);
    }

    return { ...layer, segments: segs };
  });

  return { layers: outLayers, nativeCornerMap };
}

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
  readonly processType = 'mill' as const;
  readonly supportsNativeMirroring = true;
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

    const isNativeCycleLayer = (layer: IgmLayer): boolean =>
      Boolean(
        layer.visible &&
          layer.semanticCycle &&
          caps.cycles.includes(layer.semanticCycle.kind),
      );
    const hasNativeCycleLayers = doc.layers.some(isNativeCycleLayer);
    const nativeMirroringParam =
      params.custom?.nativeMirroring ?? (params as Record<string, unknown>).nativeMirroring;
    const nativeMirroringEnabled = nativeMirroringParam !== false;
    const mirrorX = Boolean(params.custom?.mirrorX ?? (params as Record<string, unknown>).mirrorX);
    const mirrorY = Boolean(params.custom?.mirrorY ?? (params as Record<string, unknown>).mirrorY);
    const mirrorAxes: string[] = [];
    if (nativeMirroringEnabled && mirrorX) mirrorAxes.push('X');
    if (nativeMirroringEnabled && mirrorY) mirrorAxes.push('Y');

    const nativeCornersParam =
      params.custom?.nativeCorners ?? (params as Record<string, unknown>).nativeCorners;
    const nativeCornersEnabled = nativeCornersParam !== false;
    const { layers: preparedWalkLayers, nativeCornerMap } = prepareNativeCornerLayers(
      doc.layers,
      nativeCornersEnabled,
    );
    const geometryDoc: IgmDocument = { ...doc, layers: preparedWalkLayers };

    const writer = new PostWriter({
      formatLine: (line, lineNumber) => `${lineNumber - 1} ${line}`,
    });

    let lastEmittedTool: number | undefined;
    let activeSpindle: number | undefined = spindleSpeed;
    let activeCoolant: 'off' | 'flood' | 'mist' = 'off';
    let hasMovedXY = false;
    let lastXY: { x: number; y: number } = { x: 0, y: 0 };

    const emitToolCall = (toolNum: number, sourceLine?: number, rpmOverride?: number): void => {
      const rpm = rpmOverride ?? activeSpindle;
      const parts: (string | false)[] = [
        'TOOL CALL',
        intFmt.format(toolNum),
        'Z',
        rpm !== undefined && rpm > 0 && `S${intFmt.format(rpm)}`,
      ];
      writer.writeBlock(parts, sourceLine);
      if (toolNum > 0) {
        lastEmittedTool = toolNum;
      }
      if (rpm !== undefined && rpm > 0) {
        activeSpindle = rpm;
      }
    };

    const syncCoolant = (target: 'off' | 'flood' | 'mist' | undefined): void => {
      if (target === undefined || target === activeCoolant) return;
      if (target === 'flood') writer.writeLine('M8');
      else if (target === 'mist') writer.writeLine('M7');
      else writer.writeLine('M9');
      activeCoolant = target;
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

        const hasWork = ctx.totalSegments > 0 || hasNativeCycleLayers;

        // Emit TNC-compatible TOOL DEF <n> L+... R+... declarations for tools defined on the document
        if (hasWork && doc.tools && doc.tools.length > 0) {
          const usedToolNums = new Set<number>();
          if (paramToolNumber !== undefined && paramToolNumber > 0) {
            usedToolNums.add(paramToolNumber);
          }
          for (const layer of doc.layers) {
            if (!layer.visible) continue;
            for (const seg of layer.segments) {
              if (seg.toolNumber !== undefined && seg.toolNumber > 0) {
                usedToolNums.add(seg.toolNumber);
              }
            }
          }
          const definedTools = doc.tools
            .filter((t) => t.number > 0 && t.diameter > 0 && usedToolNums.has(t.number))
            .sort((a, b) => a.number - b.number);
          for (const tool of definedTools) {
            const len = Number.isFinite(tool.length) && tool.length > 0 ? tool.length : 0;
            const rad = tool.diameter / 2;
            writer.writeBlock([
              'TOOL DEF',
              intFmt.format(tool.number),
              `L${coordFmt.format(len)}`,
              `R${coordFmt.format(rad)}`,
            ]);
          }
        }

        if (hasWork && (paramToolNumber !== undefined || spindleSpeed !== undefined)) {
          emitToolCall(paramToolNumber ?? 0);
        }
        if (hasWork && mirrorAxes.length > 0) {
          writer.writeLine('CYCL DEF 8.0 MIRRORING');
          writer.writeLine(`CYCL DEF 8.1 ${mirrorAxes.join(' ')}`);
        }
      },

      onLayerStart(event) {
        if (event.passIndex === 0) {
          const targetSpindle =
            event.layer.spindleSpeed !== undefined && event.layer.spindleSpeed > 0
              ? event.layer.spindleSpeed
              : spindleSpeed;
          const layerTool = event.layer.segments.find(
            (s) => s.toolNumber !== undefined && s.toolNumber > 0,
          )?.toolNumber;
          if (targetSpindle !== undefined && targetSpindle !== activeSpindle) {
            emitToolCall(layerTool ?? lastEmittedTool ?? paramToolNumber ?? 0, undefined, targetSpindle);
          }
          syncCoolant(event.layer.coolant);
        }

        if (!isNativeCycleLayer(event.layer)) return;
        if (event.passIndex > 0) return false;

        const cycle = event.layer.semanticCycle!;
        const mainOps: IgmProgram['main'] = [];
        const layerTool = event.layer.segments.find(
          (s) => s.toolNumber !== undefined && s.toolNumber > 0,
        )?.toolNumber;
        if (layerTool !== undefined && layerTool !== lastEmittedTool) {
          mainOps.push({ type: 'tool_change', tool: layerTool });
          lastEmittedTool = layerTool;
        }

        // If the cycle is centered at (0, 0) and a prior op moved away from origin,
        // explicitly rapid back to (0, 0) before the cycle because emitHeidenhainFromProgram starts at (0, 0).
        if (
          hasMovedXY &&
          Math.hypot(lastXY.x, lastXY.y) > 1e-6 &&
          'centerX' in cycle &&
          'centerY' in cycle &&
          cycle.centerX.type === 'number' &&
          cycle.centerY.type === 'number' &&
          Math.hypot(cycle.centerX.value, cycle.centerY.value) <= 1e-6
        ) {
          writer.writeBlock(['L', `X${coordFmt.format(0)}`, `Y${coordFmt.format(0)}`, 'R0', 'FMAX']);
          lastXY = { x: 0, y: 0 };
        }

        const positions = event.layer.semanticCyclePositions;
        if (
          (cycle.kind === 'drill' || cycle.kind === 'peck_drill') &&
          positions &&
          positions.length > 0
        ) {
          const retZ = cycle.retractZ.type === 'number' ? cycle.retractZ.value : params.safeZ ?? 5;
          writer.writeBlock(['L', `Z${coordFmt.format(retZ)}`, 'R0', 'FMAX']);
          for (const pos of positions) {
            mainOps.push({
              type: 'cycle',
              cycle,
              at: {
                x: { value: { type: 'number', value: pos.x } },
                y: { value: { type: 'number', value: pos.y } },
              },
            });
          }
          const lastPos = positions[positions.length - 1]!;
          hasMovedXY = true;
          lastXY = { x: lastPos.x, y: lastPos.y };
        } else {
          mainOps.push({ type: 'cycle', cycle });
        }
        const cycleProg: IgmProgram = {
          version: 1,
          units: unit,
          sourceDialect: 'cad-pocket',
          name: programName,
          main: mainOps,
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
        feedModal.reset();
        hasMovedXY = true;
        if (
          'centerX' in cycle &&
          'centerY' in cycle &&
          cycle.centerX.type === 'number' &&
          cycle.centerY.type === 'number'
        ) {
          lastXY = { x: cycle.centerX.value, y: cycle.centerY.value };
        }
        return false;
      },

      onToolChange(event, ctx) {
        if (
          event.toolNumber !== lastEmittedTool &&
          (ctx.preserveExecutable || event.toolNumber > 0)
        ) {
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
          hasMovedXY = true;
          lastXY = { x: event.to.x, y: event.to.y };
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
          hasMovedXY = true;
          lastXY = { x: event.to.x, y: event.to.y };
        }
      },

      onLinear(event, ctx) {
        const nativeCorner = event.segment ? nativeCornerMap.get(event.segment) : undefined;
        if (nativeCorner) {
          const f = event.feedRate ?? ctx.feedRate;
          if (nativeCorner.kind === 'fillet') {
            writer.writeBlock(
              ['RND', `R${feedFmt.format(nativeCorner.radius)}`, feedModal.format(f)],
              event.sourceLine,
            );
          } else {
            writer.writeBlock(
              ['CHF', `${feedFmt.format(nativeCorner.size)}`],
              event.sourceLine,
            );
          }
          return;
        }

        const f = event.feedRate ?? ctx.feedRate;
        const compCode =
          event.syntheticKind === 'plunge'
            ? 'R0'
            : event.segment?.comp === 'left'
              ? 'RL'
              : event.segment?.comp === 'right'
                ? 'RR'
                : 'R0';
        if (ctx.preserveExecutable) {
          const parts: (string | false)[] = [
            'L',
            `X${coordFmt.format(event.to.x)}`,
            `Y${coordFmt.format(event.to.y)}`,
            `Z${coordFmt.format(event.to.z)}`,
            event.to.a !== undefined && `A${rotFmt.format(event.to.a)}`,
            event.to.b !== undefined && `B${rotFmt.format(event.to.b)}`,
            event.to.c !== undefined && `C${rotFmt.format(event.to.c)}`,
            compCode,
            feedModal.format(f),
          ];
          writer.writeBlock(parts, event.sourceLine);
          hasMovedXY = true;
          lastXY = { x: event.to.x, y: event.to.y };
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
              compCode,
              feedModal.format(f, true),
            ],
            event.sourceLine,
          );
          hasMovedXY = true;
          lastXY = { x: event.to.x, y: event.to.y };
        }
      },

      onCircular(event, ctx) {
        const f = event.feedRate ?? ctx.feedRate;
        const compCode =
          event.segment.comp === 'left'
            ? 'RL'
            : event.segment.comp === 'right'
              ? 'RR'
              : 'R0';
        if (event.plane !== 'XY') {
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
                compCode,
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
          compCode,
          feedModal.format(f, !ctx.preserveExecutable),
        ];
        writer.writeBlock(parts, event.sourceLine);
        hasMovedXY = true;
        lastXY = { x: event.to.x, y: event.to.y };
      },

      onClose() {
        if (activeCoolant !== 'off') {
          writer.writeLine('M9');
          activeCoolant = 'off';
        }
        if (mirrorAxes.length > 0) {
          writer.writeLine('CYCL DEF 8.0 MIRRORING');
          writer.writeLine('CYCL DEF 8.1');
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

  generateFromProgram(
    program: IgmProgram,
    params: PostProcessorParams = {},
  ): PostProcessorResult {
    return emitHeidenhainFromProgram(program, params);
  }
}

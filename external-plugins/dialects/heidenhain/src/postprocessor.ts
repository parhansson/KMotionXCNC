import type {
  IgmDocument,
  IgmProgram,
} from '@kmxcnc/igm';
import {
  compiledDocumentToProgram,
  resolvePostJobDefaults,
  resolvePostProgramName,
  resolvePostToolNumber,
  type PostParamField,
  type PostProcessorParams,
  type PostProcessorResult,
} from '@kmxcnc/cam-engine';
import type { PluginPostProcessor } from '@kmxcnc/plugin-sdk';
import {
  emitHeidenhainFromProgram,
  getHeidenhainCapabilities,
  resolveHeidenhainFlavour,
} from './emitter.js';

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
    description:
      'Target Heidenhain TNC controller generation. Selects native cycle syntax (CYCL DEF 200/251/252/253 vs legacy CYCL DEF 1/4/5) and automatic lowering.',
    order: 1,
  },
  {
    name: 'toolNumber',
    label: 'Default Tool Number',
    type: 'number',
    defaultValue: 1,
    min: 1,
    step: 1,
    description: 'Default tool index emitted in TOOL CALL if segments do not specify a tool.',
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
    label: 'Native Corners (RND / CHF)',
    type: 'boolean',
    defaultValue: true,
    description:
      'Emit native RND R... / CHF ... blocks for CAD corner fillets and chamfers; disable to emit explicit arcs/lines.',
    order: 4,
  },
  {
    name: 'nativeMirroring',
    label: 'Native Mirroring (CYCL DEF 8)',
    type: 'boolean',
    defaultValue: true,
    description:
      'Emit CYCL DEF 8.0 MIRRORING when CAM mirroring is enabled; disable to mirror coordinates in CAM.',
    order: 5,
  },
  {
    name: 'arcFormat',
    label: 'Arc Format',
    type: 'select',
    defaultValue: 'auto',
    options: [
      { value: 'auto', label: 'Auto (preserve CP IPA, else C X/Y)' },
      { value: 'cartesian', label: 'Cartesian (CC + C X/Y)' },
      { value: 'polar', label: 'Polar (CC + CP IPA)' },
    ],
    description:
      'Choose how XY arcs are emitted in Klartext: Auto preserves imported/CAD polar arcs, Cartesian uses C X/Y, Polar uses CP IPA.',
    order: 6,
  },
] as const;

/**
 * Heidenhain Klartext (.h) postprocessor.
 * All code emission goes through the unified `IgmProgram -> emitHeidenhainFromProgram` pipeline.
 */
export class HeidenhainPostProcessor implements PluginPostProcessor {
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
    const flavour = resolveHeidenhainFlavour(params);
    const caps = getHeidenhainCapabilities(flavour);
    const programName = resolvePostProgramName(doc, params, 'PART', 16);
    const defaultToolNum = resolvePostToolNumber(params);

    const nativeMirroringParam =
      params.custom?.nativeMirroring ?? (params as Record<string, unknown>).nativeMirroring;
    const nativeMirroringEnabled = nativeMirroringParam !== false;
    const mirrorX =
      nativeMirroringEnabled &&
      Boolean(params.custom?.mirrorX ?? (params as Record<string, unknown>).mirrorX);
    const mirrorY =
      nativeMirroringEnabled &&
      Boolean(params.custom?.mirrorY ?? (params as Record<string, unknown>).mirrorY);

    const emitSemanticPocketCycles =
      caps.cycles.includes('rect_pocket') ||
      caps.cycles.includes('circ_pocket') ||
      caps.cycles.includes('slot');

    const rawArcFormat =
      params.custom?.arcFormat ?? (params as Record<string, unknown>).arcFormat;
    const arcFormat: 'auto' | 'cartesian' | 'polar' =
      rawArcFormat === 'polar' || rawArcFormat === 'cartesian' ? rawArcFormat : 'auto';

    const program = compiledDocumentToProgram(
      doc,
      resolvePostJobDefaults(params),
      {
        programName,
        preserveExecutableZ: params.preserveExecutableZ ?? true,
        mirrorX,
        mirrorY,
        emitSemanticDrillCycles: caps.cycles.includes('drill') || caps.cycles.includes('peck_drill'),
        emitSemanticPocketCycles,
        defaultToolNumber: defaultToolNum,
        arcFormat,
      },
    );

    return emitHeidenhainFromProgram(program, params);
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
    return emitHeidenhainFromProgram(program, params);
  }
}

export const heidenhainPostProcessor = new HeidenhainPostProcessor();

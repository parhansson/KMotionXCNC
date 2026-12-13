import type { IgmDocument, IgmProgram } from '@kmxcnc/igm';
import {
  compiledDocumentToProgram,
  type PostDialect,
  type PostParamField,
  type PostProcessor,
  type PostProcessorParams,
  type PostProcessorResult,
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

/**
 * Standard RS274 / KMotionX 3–8 axis Milling postprocessor.
 * All code emission goes through the unified `IgmProgram -> emitRs274FromProgram` pipeline.
 */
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
    const passCount =
      params.passCount !== undefined && params.passCount >= 1 ? Math.floor(params.passCount) : 1;
    const cutZ =
      params.cutZ !== undefined
        ? params.cutZ
        : params.materialThickness !== undefined && params.materialThickness > 0
          ? -Math.abs(params.materialThickness)
          : undefined;
    const program = compiledDocumentToProgram(
      doc,
      {
        safeZ: params.safeZ,
        cutZ,
        passCount,
        feedRate: params.feedRate,
        plungeFeedRate: params.plungeFeedRate,
        spindleSpeed: params.spindleSpeed,
      },
      {
        preserveExecutableZ: params.preserveExecutableZ ?? true,
        linearizeArcs: params.supportArcs === false,
      },
    );
    return emitRs274FromProgram(program, params);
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

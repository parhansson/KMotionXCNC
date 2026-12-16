import type { IgmDocument, IgmProgram } from '@kmxcnc/igm';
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
import { emitPrototrakFromProgram } from './emitter.js';

export const PROTOTRAK_POSTPROCESSOR_FIELDS: readonly PostParamField[] = [
  {
    name: 'toolNumber',
    label: 'Default Tool Number',
    type: 'number',
    defaultValue: 1,
    min: 1,
    step: 1,
    description: 'Default tool number (T<n>) emitted on ProtoTRAK MX3 events.',
    order: 1,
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
    order: 2,
  },
] as const;

/**
 * Southwestern Industries ProtoTRAK MX3 (.mx3) postprocessor.
 * All code emission goes through the unified `IgmProgram -> emitPrototrakFromProgram` pipeline.
 */
export class PrototrakPostProcessor implements PluginPostProcessor {
  readonly id = 'prototrak';
  readonly name = 'ProtoTRAK MX3 (.mx3)';
  readonly description =
    'Southwestern Industries ProtoTRAK MX3 (.mx3) postprocessor supporting G101 mill, G102/G103 arcs, tool numbers, and multipass Z';
  readonly dialect = 'prototrak' as const;
  readonly processType = 'mill' as const;
  readonly fileExtension = '.mx3';
  readonly paramsSchema: readonly PostParamField[] = PROTOTRAK_POSTPROCESSOR_FIELDS;

  generateResult(
    doc: IgmDocument,
    params: PostProcessorParams = {},
  ): PostProcessorResult {
    const programName = resolvePostProgramName(doc, params, '100', 12);
    const defaultToolNum = resolvePostToolNumber(params) ?? 1;

    const program = compiledDocumentToProgram(
      doc,
      resolvePostJobDefaults(params),
      {
        programName,
        preserveExecutableZ: params.preserveExecutableZ ?? true,
        emitSemanticDrillCycles: true,
        emitSemanticPocketCycles: true,
        defaultToolNumber: defaultToolNum,
      },
    );

    return emitPrototrakFromProgram(program, params);
  }

  generate(doc: IgmDocument, params?: PostProcessorParams): string {
    return this.generateResult(doc, params).code;
  }

  process(doc: IgmDocument, params?: Record<string, unknown>): string {
    return this.generate(doc, params as PostProcessorParams | undefined);
  }

  generateFromProgram(
    program: IgmProgram,
    params: PostProcessorParams = {},
  ): PostProcessorResult {
    return emitPrototrakFromProgram(program, params);
  }
}

export const prototrakPostProcessor = new PrototrakPostProcessor();

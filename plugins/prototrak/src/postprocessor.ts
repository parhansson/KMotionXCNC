import type { IgmDocument, IgmProgram } from '@kmxcnc/igm';
import {
  compiledDocumentToProgram,
  type PostParamField,
  type PostProcessorParams,
  type PostProcessorResult,
} from '@kmxcnc/cam-engine';
import { emitPrototrakFromProgram } from './program-bridge';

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

function resolveProgramName(doc: IgmDocument, params: PostProcessorParams): string {
  const raw =
    params.custom?.programName ??
    (params as Record<string, unknown>).programName ??
    doc.metadata?.programName ??
    doc.metadata?.sourceFile ??
    doc.metadata?.name ??
    '100';
  const stripped = String(raw)
    .replace(/^.*[\\/]/, '')
    .replace(/\.[^.]+$/, '');
  const cleaned = stripped.replace(/[^A-Za-z0-9_-]/g, '');
  return cleaned.length > 0 ? cleaned.slice(0, 12) : '100';
}

function resolveToolNumber(params: PostProcessorParams): number {
  const raw = params.custom?.toolNumber ?? (params as Record<string, unknown>).toolNumber;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.floor(raw);
  }
  return 1;
}

/**
 * Southwestern Industries ProtoTRAK MX3 (.mx3) postprocessor.
 * All code emission goes through the unified `IgmProgram -> emitPrototrakFromProgram` pipeline.
 */
export class PrototrakPostProcessor {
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
    const programName = resolveProgramName(doc, params);
    const defaultToolNum = resolveToolNumber(params);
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

  generateFromProgram(
    program: IgmProgram,
    params: PostProcessorParams = {},
  ): PostProcessorResult {
    return emitPrototrakFromProgram(program, params);
  }
}

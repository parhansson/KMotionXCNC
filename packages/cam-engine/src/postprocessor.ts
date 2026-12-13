import type { IgmDocument, IgmProgram } from '@kmxcnc/igm';
import type {
  PostDialect,
  PostParamField,
  PostParamFieldOption,
  PostParamFieldType,
  PostParamFieldVisibilityRule,
  PostProcessorParams,
  PostProcessorResult,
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

export type PostProcessType = 'mill' | 'laser' | 'lathe' | 'plasma';

export interface PostProcessor {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly dialect?: PostDialect;
  readonly processType?: PostProcessType;
  readonly supportsNativeMirroring?: boolean;
  readonly fileExtension?: string;
  readonly paramsSchema?: readonly PostParamField[];
  generate(doc: IgmDocument, params?: PostProcessorParams): string;
  generateResult?(doc: IgmDocument, params?: PostProcessorParams): PostProcessorResult;
  generateFromProgram?(program: IgmProgram, params?: PostProcessorParams): PostProcessorResult;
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

export const defaultPostProcessorRegistry = new PostProcessorRegistry();

/**
 * Runs the named postprocessor and returns the full `PostProcessorResult`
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
 * Generates target CNC code from an IGM document using the named postprocessor.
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

import type { IgmDocument } from '@kmxcnc/igm';
import type { PostProcessorParams } from '@kmxcnc/cam-engine';
import type {
  KmxPlugin,
  PluginDialect,
  PluginPostProcessor,
} from '@kmxcnc/plugin-sdk';
import { evaluatePrototrakToIgm } from './evaluator.js';
import { prototrakLanguageExtension } from './language.js';
import { parsePrototrakToAst } from './parser.js';
import { PrototrakPostProcessor } from './postprocessor.js';
import {
  PROTOTRAK_MX3_CAPABILITIES,
  emitPrototrakFromProgram,
  prototrakAstToProgram,
} from './program-bridge.js';
import {
  transpilePrototrakToGcode,
  type PrototrakTranspileMode,
} from './transpiler.js';

export class PrototrakPluginPostProcessor
  extends PrototrakPostProcessor
  implements PluginPostProcessor
{
  process(doc: IgmDocument, params?: Record<string, unknown>): string {
    return this.generate(doc, params as PostProcessorParams | undefined);
  }
}

export const prototrakPostProcessor = new PrototrakPluginPostProcessor();

export const prototrakDialect: PluginDialect = {
  id: 'prototrak',
  name: 'ProtoTRAK MX3',
  badge: 'PROTOTRAK .MX3',
  extensions: ['.mx3', '.cam'],
  defaultMode: 'structured',
  modes: [
    {
      id: 'structured',
      label: 'Structured',
      description: 'Structured KMotionX (G81/G83 cycles, arcs, tool comp)',
    },
    {
      id: 'flattened',
      label: 'Flattened',
      description: 'Flattened via IGM',
    },
  ],
  parseToIgm(source: string) {
    const ast = parsePrototrakToAst(source);
    const evalRes = evaluatePrototrakToIgm(ast);
    return {
      document: evalRes.document,
      warnings: evalRes.warnings,
    };
  },
  compileToRs274(source: string, mode?: string) {
    const ast = parsePrototrakToAst(source);
    const requested: PrototrakTranspileMode =
      mode === 'flattened' ? 'flattened' : 'structured';
    const res = transpilePrototrakToGcode(ast, { mode: requested });
    return {
      gcode: res.gcode,
      lineMap: res.lineMap,
      requestedMode: res.requestedMode,
      usedMode: res.usedMode,
      fellBack: res.fellBack,
      warnings: res.warnings,
    };
  },
  capabilities: PROTOTRAK_MX3_CAPABILITIES,
  parseToProgram(source: string) {
    return prototrakAstToProgram(parsePrototrakToAst(source));
  },
  emitFromProgram(program, options) {
    return emitPrototrakFromProgram(program, {
      ...(options?.fractionalDigits !== undefined
        ? { fractionalDigits: options.fractionalDigits }
        : {}),
    });
  },
  editorLanguage: (theme) => prototrakLanguageExtension(theme),
};

export const prototrakPlugin: KmxPlugin = {
  id: 'prototrak',
  name: 'ProtoTRAK MX3',
  version: '0.1.0',
  description:
    'Southwestern Industries ProtoTRAK MX3 (.mx3 / .cam) conversational program dialect (parser, evaluator, RS274 transpiler, IgmProgram bridge, syntax highlighting) and IGM-to-MX3 postprocessor.',
  dialects: [prototrakDialect],
  postProcessors: [prototrakPostProcessor],
};

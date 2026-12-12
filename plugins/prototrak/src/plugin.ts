import type { IgmDocument } from '@kmxcnc/igm';
import type { PostProcessorParams, RadiusCompStrategy } from '@kmxcnc/cam-engine';
import type {
  KmxPlugin,
  PluginDialect,
  PluginPostProcessor,
} from '@kmxcnc/plugin-sdk';
import { compileProgramToRs274 } from '@kmxcnc/plugin-rs274';
import { evaluatePrototrakToIgm } from './evaluator.js';
import { prototrakLanguageExtension } from './language.js';
import { parsePrototrakToAst } from './parser.js';
import { PrototrakPostProcessor } from './postprocessor.js';
import {
  PROTOTRAK_MX3_CAPABILITIES,
  emitPrototrakFromProgram,
  prototrakAstToProgram,
} from './program-bridge.js';

export class PrototrakPluginPostProcessor
  extends PrototrakPostProcessor
  implements PluginPostProcessor
{
  process(doc: IgmDocument, params?: Record<string, unknown>): string {
    return this.generate(doc, params as PostProcessorParams | undefined);
  }
}

export const prototrakPostProcessor = new PrototrakPluginPostProcessor();

/**
 * ProtoTRAK MX3 cutter radius compensation strategy (diagonal lead-in and MX3 messages).
 */
export const PROTOTRAK_COMP_STRATEGY: RadiusCompStrategy = {
  id: 'prototrak',
  entryStyle: 'diagonal',
  formatWarning(kind, info) {
    const prefix = info.line !== undefined ? `Line ${info.line}: ` : '';
    switch (kind) {
      case 'lead-in-too-short':
        return `${prefix}ProtoTRAK CRC: lead-in move (${(info.moveLengthMm ?? 0).toFixed(3)} mm) <= tool radius (${info.toolRadiusMm.toFixed(3)} mm).`;
      case 'lead-in-on-arc':
        return `${prefix}ProtoTRAK CRC: cutter compensation should start on a linear move (G101), not an arc.`;
      case 'comp-not-cancelled':
        return `${prefix}ProtoTRAK CRC: cutter compensation still active at end of program.`;
      case 'arc-radius-too-small':
        return `${prefix}ProtoTRAK CRC: tool radius (${info.toolRadiusMm.toFixed(2)} mm) exceeds inner arc radius (${(info.innerArcRadiusMm ?? 0).toFixed(2)} mm).`;
      case 'arc-endpoint-mismatch':
        return `${prefix}ProtoTRAK arc error: start radius (${(info.arcStartRadiusMm ?? 0).toFixed(3)} mm) differs from end radius (${(info.arcEndRadiusMm ?? 0).toFixed(3)} mm).`;
      case 'concave-gouge':
        return `${prefix}ProtoTRAK CRC: tool radius (${info.toolRadiusMm.toFixed(2)} mm) exceeds inside corner curvature — collapsed inverted segments.`;
    }
  },
};

export const prototrakDialect: PluginDialect = {
  id: 'prototrak',
  name: 'ProtoTRAK MX3',
  badge: 'PROTOTRAK .MX3',
  extensions: ['.mx3', '.cam'],
  defaultMode: 'structured',
  radiusCompStrategy: PROTOTRAK_COMP_STRATEGY,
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
    return compileProgramToRs274(
      prototrakAstToProgram(parsePrototrakToAst(source)),
      { mode: mode === 'flattened' ? 'flattened' : 'structured' },
    );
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

import type {
  ExternalStreamStringReader,
  KmxExternalPluginSdk,
  KmxPlugin,
  PluginDialect,
} from '@kmxcnc/plugin-sdk';
import { setExternalSdk } from './sdk-bridge.js';
import { parsePrototrakToAst } from './parser.js';
import { evaluatePrototrakToIgm } from './evaluator.js';
import { prototrakAstToProgram } from './to-program.js';
import {
  PROTOTRAK_MX3_CAPABILITIES,
  emitPrototrakFromProgram,
} from './emitter.js';
import { PrototrakPostProcessor, prototrakPostProcessor } from './postprocessor.js';

export {
  PROTOTRAK_MX3_CAPABILITIES,
  PrototrakPostProcessor,
  emitPrototrakFromProgram,
  evaluatePrototrakToIgm,
  parsePrototrakToAst,
  prototrakAstToProgram,
  prototrakPostProcessor,
};

function tokenizePrototrak(stream: ExternalStreamStringReader): string | null {
  if (stream.eatSpace()) return null;

  if (stream.peek() === '(') {
    stream.next();
    while (!stream.eol()) {
      if (stream.next() === ')') break;
    }
    return 'comment';
  }
  if (stream.match(/^\/\/.*/)) return 'comment';
  if (stream.match(/^(?:PN[A-Za-z0-9_.-]*|%:\d*|%)/i)) return 'keyword';
  if (stream.peek() === ';') {
    stream.next();
    return 'meta';
  }
  if (stream.match(/^N\d+\b/i)) return 'meta';
  if (stream.match(/^G\d+(?:\.\d+)?\b/i)) return 'typeName';
  if (stream.match(/^M\d+\b/i)) return 'atom';
  if (stream.match(/^(?:TC|T|D)[-+]?\d+(?:\.\d+)?\b/i)) return 'propertyName';
  if (
    stream.match(
      /^(?:CONRAD|XA|YA|ZA|XI|YI|ZI|XB|YB|ZB|XE|YE|ZE|XC|YC|ZR|ZF|ZC|Z1|Z2|XO|YO|ZO|CR|CD|MX|MY|[XYZIJRA])[-+]?(?:\d+\.?\d*|\.\d+)?\b/i,
    )
  ) {
    return 'variableName';
  }
  if (stream.match(/^(?:FZ|FC|FE|LE|NH|[FSKPH])[-+]?(?:\d+\.?\d*|\.\d+)\b/i)) {
    return 'number';
  }
  if (stream.match(/^[-+]?(?:\d+\.?\d*|\.\d+)/)) return 'number';

  stream.next();
  return null;
}

export default function createPlugin(sdk: KmxExternalPluginSdk): KmxPlugin {
  setExternalSdk(sdk);

  const dialect: PluginDialect = {
    id: 'prototrak',
    name: 'ProtoTRAK MX3',
    badge: 'PROTOTRAK .MX3',
    extensions: ['.mx3', '.cam'],
    defaultMode: 'structured',
    radiusCompStrategy: {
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
    },
    modes: [
      {
        id: 'structured',
        label: 'Structured',
        description: 'Structured RS274 (G81/G83 cycles, arcs, tool comp)',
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
    ...(sdk.editor
      ? {
          editorLanguage: (theme: 'dark' | 'light') =>
            sdk.editor!.createStreamLanguage(tokenizePrototrak, theme),
        }
      : {}),
  };

  return {
    id: 'prototrak',
    name: 'ProtoTRAK MX3',
    version: '1.0.0',
    description:
      'Standalone external ESM dialect & postprocessor plugin for ProtoTRAK MX3 (.mx3 / .cam).',
    dialects: [dialect],
    postProcessors: [prototrakPostProcessor],
  };
}

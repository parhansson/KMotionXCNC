import type { IgmStock } from '@kmxcnc/igm';
import type { RadiusCompStrategy } from '@kmxcnc/cam-engine';
import type {
  ExternalStreamStringReader,
  KmxExternalPluginSdk,
  KmxPlugin,
  PluginDialect,
} from '@kmxcnc/plugin-sdk';
import { setExternalSdk } from './sdk-bridge.js';
import { evaluateHeidenhainToIgm, parseHeidenhainToIgm } from './evaluator.js';
import { parseHeidenhainToAst } from './parser.js';
import { heidenhainPostProcessor } from './postprocessor.js';
import { heidenhainAstToProgram } from './to-program.js';
import {
  HEIDENHAIN_KLARTEXT_CAPABILITIES,
  emitHeidenhainFromProgram,
} from './emitter.js';

export * from './ast.js';
export * from './parser.js';
export * from './evaluator.js';
export * from './postprocessor.js';
export * from './to-program.js';
export * from './flavours/index.js';
export * from './emitter.js';

function applyBlkFormStock(
  source: string,
  stock: Extract<IgmStock, { type: 'box' | 'cylinder' }>,
): string | null {
  const fmt = (n: number) => {
    const r = Math.round(n * 1000) / 1000;
    return r >= 0 ? `+${r}` : String(r);
  };
  const uFmt = (n: number) => String(Math.round(Math.abs(n) * 1000) / 1000);
  const lines = source.split(/\r?\n/);
  const filtered = lines.filter((l) => !/^\s*\d*\s*BLK\s+FORM\b/i.test(l));
  const beginIdx = filtered.findIndex((l) => /\bBEGIN\s+PGM\b/i.test(l));
  const inserted =
    stock.type === 'box'
      ? [
          `1 BLK FORM 0.1 Z X${fmt(stock.min.x)} Y${fmt(stock.min.y)} Z${fmt(stock.min.z)}`,
          `2 BLK FORM 0.2 X${fmt(stock.max.x)} Y${fmt(stock.max.y)} Z${fmt(stock.max.z)}`,
        ]
      : [
          `1 BLK FORM CYLINDER ${stock.axis} R${uFmt(stock.radius)} L${uFmt(stock.height)} DIST${fmt(
            (stock.axis === 'X'
              ? stock.center.x
              : stock.axis === 'Y'
                ? stock.center.y
                : stock.center.z) +
              stock.height / 2,
          )}`,
        ];
  if (beginIdx >= 0) {
    filtered.splice(beginIdx + 1, 0, ...inserted);
  } else {
    filtered.unshift(...inserted);
  }
  return filtered.join('\n');
}

export const HEIDENHAIN_COMP_STRATEGY: RadiusCompStrategy = {
  id: 'heidenhain',
  entryStyle: 'diagonal',
  formatWarning(kind, info) {
    const prefix = info.line !== undefined ? `Line ${info.line}: ` : '';
    switch (kind) {
      case 'lead-in-too-short':
        return `${prefix}TOOL RADIUS TOO LARGE — approach block (${(info.moveLengthMm ?? 0).toFixed(3)} mm) <= tool radius (${info.toolRadiusMm.toFixed(3)} mm).`;
      case 'lead-in-on-arc':
        return `${prefix}TOOL RADIUS TOO LARGE — RL/RR approach must be a linear block (L), not a circle (C).`;
      case 'comp-not-cancelled':
        return `${prefix}Radius compensation (RL/RR) not cancelled with R0 before END PGM.`;
      case 'arc-radius-too-small':
        return `${prefix}TOOL RADIUS TOO LARGE — cutter radius (${info.toolRadiusMm.toFixed(2)} mm) exceeds inner arc radius (${(info.innerArcRadiusMm ?? 0).toFixed(2)} mm) — clamped to prevent gouge.`;
      case 'arc-endpoint-mismatch':
        return `${prefix}CIRCLE END POS. INCORRECT: Arc start radius (${(info.arcStartRadiusMm ?? 0).toFixed(3)} mm) differs from end radius (${(info.arcEndRadiusMm ?? 0).toFixed(3)} mm) — check arc center (CC).`;
      case 'concave-gouge':
        return `${prefix}TOOL RADIUS TOO LARGE — cutter radius (${info.toolRadiusMm.toFixed(2)} mm) exceeds tight inside corner curvature — collapsed inverted segments.`;
    }
  },
};

function tokenizeHeidenhain(stream: ExternalStreamStringReader): string | null {
  const atLineStart = stream.sol();
  if (stream.eatSpace()) {
    if (atLineStart && stream.match(/^\d+(?=\s|$)/)) {
      return 'meta';
    }
    return null;
  }

  if (atLineStart && stream.match(/^\d+(?=\s|$)/)) {
    return 'meta';
  }

  if (stream.peek() === ';') {
    stream.skipToEnd();
    return 'comment';
  }

  if (
    stream.match(
      /^(?:BEGIN\s+PGM|END\s+PGM|BLK\s+FORM|TOOL\s+CALL|TOOL\s+DEF|CYCL\s+DEF|CYCL\s+CALL|CALL\s+LBL|CALL\s+PGM|LBL\s+SET|LBL|FN|IF|GOTO|REP|FMAX|AUTO|STOP|MM|INCH|EQU|NE|LT|GT)\b/i,
    )
  ) {
    return 'keyword';
  }

  if (stream.match(/^M\d+\b/i)) return 'atom';
  if (stream.match(/^Q[LRS]?\d+\b/i)) return 'propertyName';
  if (stream.match(/^(?:DR[+-]|R[LR0])(?=\s|$)/i)) return 'variableName';
  if (stream.match(/^(?:CC|CR|CT|LP|CP|CHF|RND|APPR|DEP|L|C)(?=\s|$)/i)) return 'typeName';
  if (
    stream.match(
      /^(?:I[XYZABC]|IPA|PR|PA|[XYZABC])(?:[-+]?(?:\d+\.?\d*|\.\d+)|[-+]?Q\d+)?(?=\s|$)/i,
    )
  ) {
    return 'variableName';
  }
  if (stream.match(/^(?:D[LR]|[FSR])[-+]?(?:\d+\.?\d*|\.\d+)(?=\s|$)/i)) return 'number';
  if (stream.match(/^[-+]?(?:\d+\.?\d*|\.\d+)/)) return 'number';

  if (stream.peek() === '"') {
    stream.next();
    while (!stream.eol()) {
      if (stream.next() === '"') break;
    }
    return 'string';
  }

  stream.next();
  return null;
}

export default function createPlugin(sdk: KmxExternalPluginSdk): KmxPlugin {
  setExternalSdk(sdk);

  const dialect: PluginDialect = {
    id: 'heidenhain',
    name: 'Heidenhain Klartext',
    badge: 'KLARTEXT .H',
    extensions: ['.h'],
    defaultMode: 'structured',
    radiusCompStrategy: HEIDENHAIN_COMP_STRATEGY,
    modes: [
      {
        id: 'structured',
        label: 'Structured',
        description: 'Structured RS274 (M98/O/#/G81–G83)',
      },
      {
        id: 'flattened',
        label: 'Flattened',
        description: 'Flattened via IGM',
      },
    ],
    parseToIgm(source: string) {
      const ast = parseHeidenhainToAst(source);
      const evalRes = evaluateHeidenhainToIgm(ast);
      return {
        document: evalRes.document,
        warnings: evalRes.warnings,
        ...(evalRes.stockBounds ? { stockBounds: evalRes.stockBounds } : {}),
      };
    },
    capabilities: HEIDENHAIN_KLARTEXT_CAPABILITIES,
    parseToProgram(source: string) {
      return heidenhainAstToProgram(parseHeidenhainToAst(source));
    },
    emitFromProgram(program, options) {
      return emitHeidenhainFromProgram(program, {
        ...(options?.fractionalDigits !== undefined
          ? { fractionalDigits: options.fractionalDigits }
          : {}),
      });
    },
    applyStockToSource: applyBlkFormStock,
    stockSupport: {
      shapes: ['box', 'cylinder'],
      label: 'BLK FORM',
      description: 'Insert/update BLK FORM (Box 0.1/0.2 or TNC 640 CYLINDER) in Klartext program',
    },
    ...(sdk.editor
      ? {
          editorLanguage: (theme: 'dark' | 'light') =>
            sdk.editor!.createStreamLanguage(tokenizeHeidenhain, theme),
        }
      : {}),
  };

  return {
    id: 'heidenhain',
    name: 'Heidenhain Klartext',
    version: '1.0.0',
    description:
      'Standalone external ESM dialect & postprocessor plugin for Heidenhain TNC Klartext (.h).',
    dialects: [dialect],
    postProcessors: [heidenhainPostProcessor],
  };
}

export { parseHeidenhainToIgm };

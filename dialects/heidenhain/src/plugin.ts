import type { IgmStock } from '@kmxcnc/igm';
import type { RadiusCompStrategy } from '@kmxcnc/cam-engine';
import type { KmxPlugin, PluginDialect } from '@kmxcnc/plugin-sdk';
import { evaluateHeidenhainToIgm } from './evaluator.js';
import { heidenhainLanguageExtension } from './language.js';
import { parseHeidenhainToAst } from './parser.js';
import { heidenhainPostProcessor } from './postprocessor.js';
import {
  compileProgramToRs274,
  type CompileProgramToRs274Mode,
} from '@kmxcnc/dialect-rs274';
import { heidenhainAstToProgram, lowerStaticPolarOps } from './to-program.js';
import {
  HEIDENHAIN_KLARTEXT_CAPABILITIES,
  emitHeidenhainFromProgram,
} from './emitter.js';

export { heidenhainPostProcessor };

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

/**
 * Heidenhain TNC 155 / 640 cutter radius compensation strategy (diagonal R0 -> RL/RR lead-in
 * and authentic TNC diagnostic messages).
 */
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

export const heidenhainDialect: PluginDialect = {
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
      description: 'Structured KMotionX (M98/O/#/G81–G83)',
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
  compileToRs274(source: string, mode?: string) {
    const program = lowerStaticPolarOps(heidenhainAstToProgram(parseHeidenhainToAst(source)));
    const requested: CompileProgramToRs274Mode =
      mode === 'flattened' ? 'flattened' : 'structured';
    return compileProgramToRs274(program, { mode: requested });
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
  editorLanguage: (theme) => heidenhainLanguageExtension(theme),
};

export const heidenhainPlugin: KmxPlugin = {
  id: 'heidenhain',
  name: 'Heidenhain Klartext',
  version: '0.1.0',
  description:
    'Heidenhain TNC Klartext (.h) program dialect (parser, evaluator, RS274 transpiler, syntax highlighting) and IGM-to-Klartext postprocessor.',
  dialects: [heidenhainDialect],
  postProcessors: [heidenhainPostProcessor],
};

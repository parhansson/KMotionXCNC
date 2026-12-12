import type { IgmDocument, IgmStock } from '@kmxcnc/igm';
import type { PostProcessorParams, RadiusCompStrategy } from '@kmxcnc/cam-engine';
import type {
  KmxPlugin,
  PluginDialect,
  PluginPostProcessor,
} from '@kmxcnc/plugin-sdk';
import { evaluateHeidenhainToIgm } from './evaluator.js';
import { heidenhainLanguageExtension } from './language.js';
import { parseHeidenhainToAst } from './parser.js';
import { HeidenhainPostProcessor } from './postprocessor.js';
import {
  compileProgramToRs274,
  type CompileProgramToRs274Mode,
} from '@kmxcnc/plugin-rs274';
import {
  HEIDENHAIN_KLARTEXT_CAPABILITIES,
  emitHeidenhainFromProgram,
  heidenhainAstToProgram,
  lowerStaticPolarOps,
} from './program-bridge.js';

export class HeidenhainPluginPostProcessor
  extends HeidenhainPostProcessor
  implements PluginPostProcessor
{
  process(doc: IgmDocument, params?: Record<string, unknown>): string {
    return this.generate(doc, params as PostProcessorParams | undefined);
  }
}

export const heidenhainPostProcessor = new HeidenhainPluginPostProcessor();

function applyBlkFormStock(
  source: string,
  stock: Extract<IgmStock, { type: 'box' | 'cylinder' }>,
): string | null {
  if (stock.type !== 'box') return null;
  const fmt = (n: number) => {
    const r = Math.round(n * 1000) / 1000;
    return r >= 0 ? `+${r}` : String(r);
  };
  const lines = source.split(/\r?\n/);
  const blk1 = `1 BLK FORM 0.1 Z X${fmt(stock.min.x)} Y${fmt(stock.min.y)} Z${fmt(stock.min.z)}`;
  const blk2 = `2 BLK FORM 0.2 X${fmt(stock.max.x)} Y${fmt(stock.max.y)} Z${fmt(stock.max.z)}`;
  const filtered = lines.filter((l) => !/^\s*\d*\s*BLK\s+FORM\b/i.test(l));
  const beginIdx = filtered.findIndex((l) => /\bBEGIN\s+PGM\b/i.test(l));
  if (beginIdx >= 0) {
    filtered.splice(beginIdx + 1, 0, blk1, blk2);
  } else {
    filtered.unshift(blk1, blk2);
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

import type { IgmDocument, IgmProgram, PostCapabilities } from '@kmxcnc/igm';
import {
  compiledDocumentToProgram,
  resolvePostJobDefaults,
  type PostParamField,
  type PostProcessorParams,
  type PostProcessorResult,
  type RadiusCompStrategy,
} from '@kmxcnc/cam-engine';
import type {
  PluginDialect,
  PluginDialectStockSupport,
  PluginPostProcessor,
} from '@kmxcnc/plugin-sdk';
import { parseGcodeToIgm } from './evaluator';
import { parseGcodeToProgram } from './to-program';
import { gcodeLanguageExtension } from './language';
import { emitRs274FromProgram, type Rs274EmitterHooks } from './emitter';
import { MILL_POSTPROCESSOR_FIELDS } from './postprocessor';

export type Rs274RadiusCompPreset = 'emc' | 'fanuc';

export interface Rs274CommentDirective {
  /** Uppercase directive tag (e.g. `'MSG'`, `'USR'`, `'CMD'`, `'BUF'`). */
  tag: string;
  /** Trimmed payload after the comma. */
  payload: string;
}

/**
 * RS274NGC / EMC / KFLOP default cutter radius compensation strategy (`EMC_COMP_ENTRY_STYLE`).
 * Matches `GCodeInterpreter/rs274ngc.cpp` (`convert_straight_comp1`) and `rs274ngc_errors.h`.
 */
export const RS274_EMC_COMP_STRATEGY: RadiusCompStrategy = {
  id: 'rs274-emc',
  entryStyle: 'emc-tangent',
  formatWarning(kind, info) {
    const prefix = info.line !== undefined ? `Line ${info.line}: ` : '';
    switch (kind) {
      case 'lead-in-too-short':
        return `${prefix}Cutter gouging with cutter radius comp — lead-in move (${(info.moveLengthMm ?? 0).toFixed(3)} mm) <= tool radius (${info.toolRadiusMm.toFixed(3)} mm).`;
      case 'lead-in-on-arc':
        return `${prefix}Cutter gouging with cutter radius comp — cannot start G41/G42 on an arc move.`;
      case 'comp-not-cancelled':
        return `${prefix}Cutter radius compensation (G41/G42) still active at end of program — missing G40.`;
      case 'concave-gouge':
        return `${prefix}Concave corner with cutter radius comp — tool radius (${info.toolRadiusMm.toFixed(2)} mm) exceeds corner curvature; collapsed inverted segments.`;
      case 'arc-radius-too-small':
        return `${prefix}Tool radius not less than arc radius with comp (${info.toolRadiusMm.toFixed(2)} mm >= ${(info.innerArcRadiusMm ?? 0).toFixed(2)} mm) — clamped to prevent gouge.`;
      case 'arc-endpoint-mismatch':
        return `${prefix}Radius to end of arc (${(info.arcEndRadiusMm ?? 0).toFixed(3)} mm) differs from radius to start (${(info.arcStartRadiusMm ?? 0).toFixed(3)} mm) — check I/J/K.`;
    }
  },
};

/**
 * Fanuc / KFLOP `FANUC_COMP_ENTRY_STYLE` cutter radius compensation strategy (diagonal lead-in).
 */
export const RS274_FANUC_COMP_STRATEGY: RadiusCompStrategy = {
  id: 'rs274-fanuc',
  entryStyle: 'diagonal',
  formatWarning: RS274_EMC_COMP_STRATEGY.formatWarning,
};

export function resolveRs274CompStrategy(
  strategy?: Rs274RadiusCompPreset | RadiusCompStrategy,
): RadiusCompStrategy {
  if (!strategy || strategy === 'emc') return RS274_EMC_COMP_STRATEGY;
  if (strategy === 'fanuc') return RS274_FANUC_COMP_STRATEGY;
  return strategy;
}

/**
 * Parses a parenthetical RS274 comment directive such as `(USR, Probe Z)`, `(CMD, SetBit144)`,
 * `(BUF, ClearBit144)`, or `(MSG, Change tool)` against an allowlist of directive tags.
 * Matches KMotion `GCodeInterpreter` whitespace- and case-insensitive tag parsing.
 */
export function parseRs274CommentDirective(
  comment: string,
  allowedTags: readonly string[],
): Rs274CommentDirective | null {
  if (allowedTags.length === 0) return null;
  let inner = comment.trim();
  if (inner.startsWith('(') && inner.endsWith(')')) {
    inner = inner.slice(1, -1);
  }
  const commaIdx = inner.indexOf(',');
  if (commaIdx <= 0) return null;
  const rawTag = inner.slice(0, commaIdx).replace(/\s+/g, '').toUpperCase();
  const matched = allowedTags.find((t) => t.toUpperCase() === rawTag);
  if (!matched) return null;
  return {
    tag: matched.toUpperCase(),
    payload: inner.slice(commaIdx + 1).trim(),
  };
}

export interface Rs274FlavourHooks extends Rs274EmitterHooks {
  /** Optional custom comment directive parser for this flavour. */
  parseCommentDirective?: (comment: string) => Rs274CommentDirective | null;
}

/**
 * Declarative specification of an RS274 controller flavour (e.g. KMotion, GRBL, LinuxCNC, Haas).
 * Pure-data fields are JSON-serializable so future `*.flavour.json` profiles can instantiate
 * dialects and postprocessors through the exact same factory with zero code duplication.
 */
export interface Rs274FlavourSpec {
  id: string;
  name: string;
  badge?: string;
  description?: string;
  nativeTarget?: boolean;
  extensions?: readonly string[];
  fileExtension?: string;
  capabilities: PostCapabilities;
  radiusCompStrategy?: Rs274RadiusCompPreset | RadiusCompStrategy;
  stockSupport?: PluginDialectStockSupport;
  /** Parenthetical comment directive tags recognized by this flavour (e.g. `['MSG', 'USR', 'CMD', 'BUF']`). */
  commentDirectives?: readonly string[];
  /** Optional static header lines emitted at program start. */
  header?: readonly string[];
  /** Optional static footer lines emitted at program end. */
  footer?: readonly string[];
  /** Optional JS hooks for advanced flavours. */
  hooks?: Rs274FlavourHooks;
}

export type CreateRs274DialectConfig = Rs274FlavourSpec;

function buildEmitterHooks(spec: Rs274FlavourSpec): Rs274EmitterHooks | undefined {
  const hasHeader = Boolean(spec.header?.length || spec.hooks?.emitHeader);
  const hasFooter = Boolean(spec.footer?.length || spec.hooks?.emitFooter);
  if (!hasHeader && !hasFooter) return undefined;
  return {
    ...(hasHeader
      ? {
          emitHeader: () => [
            ...(spec.header ?? []),
            ...(spec.hooks?.emitHeader?.() ?? []),
          ],
        }
      : {}),
    ...(hasFooter
      ? {
          emitFooter: () => [
            ...(spec.hooks?.emitFooter?.() ?? []),
            ...(spec.footer ?? []),
          ],
        }
      : {}),
  };
}

const DEFAULT_RS274_EXTENSIONS = ['.ngc', '.nc', '.gcode', '.gco', '.tap', '.cnc'] as const;

const DEFAULT_RS274_STOCK_SUPPORT: PluginDialectStockSupport = {
  shapes: ['box', 'cylinder'],
  label: 'G-Code',
  description: 'Insert/update (STOCK/...) comment in G-code program',
};

/**
 * Composable factory for deriving an RS274 `PluginDialect` from a declarative `Rs274FlavourSpec`.
 */
export function createRs274Flavour(spec: Rs274FlavourSpec): PluginDialect {
  const extensions = spec.extensions ?? DEFAULT_RS274_EXTENSIONS;
  const emitterHooks = buildEmitterHooks(spec);
  return {
    id: spec.id,
    name: spec.name,
    badge: spec.badge ?? spec.id.toUpperCase(),
    nativeTarget: spec.nativeTarget ?? false,
    extensions,
    capabilities: spec.capabilities,
    radiusCompStrategy: resolveRs274CompStrategy(spec.radiusCompStrategy),
    parseToIgm(source: string) {
      const doc = parseGcodeToIgm(source);
      const warnings = Array.isArray(doc.metadata?.warnings)
        ? (doc.metadata.warnings as string[])
        : [];
      return { document: doc, warnings };
    },
    compileToRs274(source: string) {
      const lineCount = source.split(/\r?\n/).length;
      const lineMap: Record<number, number> = {};
      for (let i = 1; i <= lineCount; i++) lineMap[i] = i;
      return {
        gcode: source,
        lineMap,
        requestedMode: 'native',
        usedMode: 'native',
        fellBack: false,
        warnings: [],
      };
    },
    parseToProgram(source: string) {
      return parseGcodeToProgram(source);
    },
    emitFromProgram(program, options) {
      return emitRs274FromProgram(
        program,
        {
          ...(options?.fractionalDigits !== undefined
            ? { fractionalDigits: options.fractionalDigits }
            : {}),
        },
        {
          capabilities: spec.capabilities,
          ...(emitterHooks ? { hooks: emitterHooks } : {}),
        },
      );
    },
    stockSupport: spec.stockSupport ?? DEFAULT_RS274_STOCK_SUPPORT,
    editorLanguage: (theme) =>
      gcodeLanguageExtension(
        theme,
        spec.commentDirectives?.length ? { commentDirectives: spec.commentDirectives } : undefined,
      ),
  };
}

/** Backward-compatible alias for `createRs274Flavour`. */
export const createRs274Dialect = createRs274Flavour;

/**
 * Composable factory for deriving a `PluginPostProcessor` directly from an `Rs274FlavourSpec`.
 */
export function createRs274PostProcessor(spec: Rs274FlavourSpec): PluginPostProcessor {
  const emitterHooks = buildEmitterHooks(spec);
  const fileExtension = spec.fileExtension ?? spec.extensions?.[0] ?? '.ngc';
  const paramsSchema: readonly PostParamField[] = MILL_POSTPROCESSOR_FIELDS;

  const generateFromProgram = (
    program: IgmProgram,
    params: PostProcessorParams = {},
  ): PostProcessorResult =>
    emitRs274FromProgram(program, params, {
      capabilities: spec.capabilities,
      ...(emitterHooks ? { hooks: emitterHooks } : {}),
    });

  const generate = (doc: IgmDocument, params: PostProcessorParams = {}): string => {
    const rawArcFmt =
      params.custom?.arcFormat ?? (params as Record<string, unknown>).arcFormat;
    const arcFormat: 'auto' | 'ijk' | 'r' =
      rawArcFmt === 'r' ? 'r' : rawArcFmt === 'ijk' ? 'ijk' : 'auto';
    const program = compiledDocumentToProgram(doc, resolvePostJobDefaults(params), {
      preserveExecutableZ: params.preserveExecutableZ !== false,
      emitSemanticDrillCycles:
        spec.capabilities.cycles.includes('drill') ||
        spec.capabilities.cycles.includes('peck_drill'),
      arcFormat,
    });
    return generateFromProgram(program, params).code;
  };

  return {
    id: spec.id,
    name: spec.name,
    description: spec.description ?? `${spec.name} RS274 G-code postprocessor`,
    dialect: 'rs274',
    processType: 'mill',
    fileExtension,
    paramsSchema,
    generateFromProgram,
    generate,
    process(doc: IgmDocument, params?: Record<string, unknown>) {
      return generate(doc, params as PostProcessorParams | undefined);
    },
  };
}

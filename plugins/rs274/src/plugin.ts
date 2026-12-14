import type { PostCapabilities } from '@kmxcnc/igm';
import type { RadiusCompStrategy } from '@kmxcnc/cam-engine';
import type { KmxPlugin, PluginDialect } from '@kmxcnc/plugin-sdk';
import { parseGcodeToIgm } from './evaluator';
import { parseGcodeToProgram } from './to-program';
import { gcodeLanguageExtension } from './language';
import { millPostProcessor } from './postprocessor';
import {
  RS274_KMOTIONX_CAPABILITIES,
  emitRs274FromProgram,
  type Rs274EmitterHooks,
} from './emitter';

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

export interface CreateRs274DialectConfig {
  id: string;
  name: string;
  badge?: string;
  nativeTarget?: boolean;
  extensions?: readonly string[];
  capabilities: PostCapabilities;
  hooks?: Rs274EmitterHooks;
  radiusCompStrategy?: RadiusCompStrategy;
}

/**
 * Composable factory for deriving RS274 controller dialects (e.g. KMotionX, GRBL, LinuxCNC,
 * Fanuc, Haas) from the shared RS274 parser & emitter by overriding `capabilities` and optional hooks.
 */
export function createRs274Dialect(config: CreateRs274DialectConfig): PluginDialect {
  const extensions = config.extensions ?? ['.ngc', '.nc', '.gcode', '.gco', '.tap', '.cnc'];
  return {
    id: config.id,
    name: config.name,
    badge: config.badge ?? config.id.toUpperCase(),
    nativeTarget: config.nativeTarget ?? false,
    extensions,
    capabilities: config.capabilities,
    radiusCompStrategy: config.radiusCompStrategy ?? RS274_EMC_COMP_STRATEGY,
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
          capabilities: config.capabilities,
          ...(config.hooks ? { hooks: config.hooks } : {}),
        },
      );
    },
    stockSupport: {
      shapes: ['box', 'cylinder'],
      label: 'G-Code',
      description: 'Insert/update (STOCK/...) comment in G-code program',
    },
    editorLanguage: (theme) => gcodeLanguageExtension(theme),
  };
}

export const rs274Dialect: PluginDialect = createRs274Dialect({
  id: 'gcode',
  name: 'RS274 G-Code',
  badge: 'RS274',
  nativeTarget: true,
  extensions: ['.ngc', '.nc', '.gcode', '.gco', '.tap', '.cnc'],
  capabilities: RS274_KMOTIONX_CAPABILITIES,
});

export const rs274Plugin: KmxPlugin = {
  id: 'rs274',
  name: 'RS274 G-Code (Built-in)',
  version: '0.1.0',
  description:
    'Built-in KMotionX RS274NGC G-code dialect (parser, structured IgmProgram emitter, Standard Mill postprocessor, and syntax highlighting).',
  dialects: [rs274Dialect],
  postProcessors: [millPostProcessor],
};

import type { KmxPlugin, PluginDialect } from '@kmxcnc/plugin-sdk';
import { parseGcodeToIgm } from './gcode-to-igm';
import { parseGcodeToProgram } from './gcode-to-program';
import { gcodeLanguageExtension } from './language';
import { millPostProcessor } from './mill-postprocessor';
import {
  RS274_KMOTIONX_CAPABILITIES,
  emitRs274FromProgram,
} from './rs274-emitter';

export const rs274Dialect: PluginDialect = {
  id: 'gcode',
  name: 'RS274 G-Code',
  badge: 'RS274',
  nativeTarget: true,
  extensions: ['.ngc', '.nc', '.gcode', '.gco', '.tap', '.cnc'],
  capabilities: RS274_KMOTIONX_CAPABILITIES,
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
    return emitRs274FromProgram(program, {
      ...(options?.fractionalDigits !== undefined
        ? { fractionalDigits: options.fractionalDigits }
        : {}),
    });
  },
  editorLanguage: (theme) => gcodeLanguageExtension(theme),
};

export const rs274Plugin: KmxPlugin = {
  id: 'rs274',
  name: 'RS274 G-Code (Built-in)',
  version: '0.1.0',
  description:
    'Built-in KMotionX RS274NGC G-code dialect (parser, structured IgmProgram emitter, Standard Mill postprocessor, and syntax highlighting).',
  dialects: [rs274Dialect],
  postProcessors: [millPostProcessor],
};

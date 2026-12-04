import { documentToFlatProgram, type IgmProgram } from '@kmxcnc/igm';
import {
  emitRs274FromProgram,
  parseGcodeToIgm,
  parseGcodeToProgram,
} from '@kmxcnc/plugin-rs274';
import type { PluginRegistry } from '@kmxcnc/plugin-sdk';

export interface DialectConvertTarget {
  id: string;
  name: string;
  extension: string;
}

export interface ConvertDialectResult {
  code: string;
  newFilename: string;
  targetName: string;
  warnings: string[];
}

/**
 * Lists all available target dialects to convert into (RS274 + every registered dialect plugin
 * that supports `emitFromProgram` or provides a matching postprocessor), excluding `currentDialect`.
 */
export function listConvertTargets(
  currentDialect: string,
  pluginRegistry: PluginRegistry,
): DialectConvertTarget[] {
  const seen = new Set<string>();
  const targets: DialectConvertTarget[] = [];
  for (const dialect of pluginRegistry.getDialects()) {
    if (dialect.id === currentDialect || seen.has(dialect.id)) continue;
    const hasEmitter =
      typeof dialect.emitFromProgram === 'function' ||
      pluginRegistry.getPostProcessors().some((p) => p.dialect === dialect.id);
    if (!hasEmitter) continue;
    seen.add(dialect.id);
    targets.push({
      id: dialect.id,
      name: dialect.name,
      extension: dialect.extensions[0] ?? `.${dialect.id}`,
    });
  }
  if (currentDialect !== 'gcode' && !seen.has('gcode')) {
    targets.unshift({ id: 'gcode', name: 'RS274 G-Code', extension: '.ngc' });
  }
  return targets;
}

function replaceExtension(filename: string, nextExt: string): string {
  const cleanExt = nextExt.startsWith('.') ? nextExt : `.${nextExt}`;
  const trimmed = filename.trim() || 'program';
  const stripped = trimmed.replace(/\.[^./\\]+$/, '');
  return `${stripped}${cleanExt}`;
}

/**
 * Converts a CNC program between any two dialects (RS274 `'gcode'` and any registered `PluginDialect`)
 * via the shared `IgmProgram` structured IR, preserving subroutines, parameters, and cycles whenever
 * both dialects support them.
 */
export function convertProgramBetweenDialects(args: {
  source: string;
  filename: string;
  fromDialect: string;
  toDialect: string;
  pluginRegistry: PluginRegistry;
}): ConvertDialectResult {
  const { source, filename, fromDialect, toDialect, pluginRegistry } = args;
  const programName = (filename.split(/[\\/]/).pop() || 'PROGRAM').replace(/\.[^.]+$/, '');

  // 1. Parse source -> IgmProgram
  let program: IgmProgram;
  const warnings: string[] = [];

  if (fromDialect === 'gcode') {
    program = parseGcodeToProgram(source, { programName });
  } else {
    const srcPlugin = pluginRegistry.getDialect(fromDialect);
    if (srcPlugin?.parseToProgram) {
      program = srcPlugin.parseToProgram(source);
      if (!program.name) program = { ...program, name: programName };
    } else if (srcPlugin) {
      const parsed = srcPlugin.parseToIgm(source);
      warnings.push(...parsed.warnings);
      program = documentToFlatProgram(parsed.document, programName);
    } else {
      program = documentToFlatProgram(parseGcodeToIgm(source), programName);
    }
  }

  // 2. Emit IgmProgram -> target dialect
  if (toDialect === 'gcode') {
    const res = emitRs274FromProgram(program);
    return {
      code: res.code,
      newFilename: replaceExtension(filename, '.ngc'),
      targetName: 'RS274 G-Code',
      warnings: Array.from(new Set([...warnings, ...res.warnings])),
    };
  }

  const targetPlugin = pluginRegistry.getDialect(toDialect);
  if (!targetPlugin) {
    throw new Error(`Unknown target dialect: "${toDialect}"`);
  }

  const targetExt = targetPlugin.extensions[0] ?? `.${targetPlugin.id}`;
  if (targetPlugin.emitFromProgram) {
    const res = targetPlugin.emitFromProgram(program);
    return {
      code: res.code,
      newFilename: replaceExtension(filename, targetExt),
      targetName: targetPlugin.name,
      warnings: Array.from(new Set([...warnings, ...res.warnings])),
    };
  }

  // Fallback to plugin postprocessor via flat IGM if plugin lacks emitFromProgram
  const matchingPost = pluginRegistry
    .getPostProcessors()
    .find((p) => p.dialect === targetPlugin.id);
  if (!matchingPost) {
    throw new Error(`Dialect "${targetPlugin.name}" does not support program emission.`);
  }
  const flatDoc =
    fromDialect === 'gcode'
      ? parseGcodeToIgm(source)
      : (pluginRegistry.getDialect(fromDialect)?.parseToIgm(source).document ??
        parseGcodeToIgm(source));
  const code =
    typeof matchingPost.generate === 'function'
      ? matchingPost.generate(flatDoc)
      : matchingPost.process(flatDoc);

  return {
    code,
    newFilename: replaceExtension(filename, matchingPost.fileExtension ?? targetExt),
    targetName: targetPlugin.name,
    warnings,
  };
}

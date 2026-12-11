import { documentToFlatProgram, type IgmProgram } from '@kmxcnc/igm';
import type { PluginRegistry } from './registry.js';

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
 * Lists all available target dialects to convert into (every registered dialect plugin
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
  return targets;
}

function replaceExtension(filename: string, nextExt: string): string {
  const cleanExt = nextExt.startsWith('.') ? nextExt : `.${nextExt}`;
  const trimmed = filename.trim() || 'program';
  const stripped = trimmed.replace(/\.[^./\\]+$/, '');
  return `${stripped}${cleanExt}`;
}

/**
 * Converts a CNC program between any two registered dialects (including RS274 `'gcode'` and
 * any registered `PluginDialect`) via the shared `IgmProgram` structured IR, preserving
 * subroutines, parameters, and cycles whenever both dialects support them.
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

  const srcPlugin =
    pluginRegistry.getDialect(fromDialect) ?? pluginRegistry.getDialect('gcode');
  if (!srcPlugin) {
    throw new Error(`Unknown source dialect: "${fromDialect}"`);
  }

  // 1. Parse source -> IgmProgram
  let program: IgmProgram;
  const warnings: string[] = [];

  if (srcPlugin.parseToProgram) {
    program = srcPlugin.parseToProgram(source);
    if (!program.name) program = { ...program, name: programName };
  } else {
    const parsed = srcPlugin.parseToIgm(source);
    warnings.push(...parsed.warnings);
    program = documentToFlatProgram(parsed.document, programName);
  }

  // 2. Emit IgmProgram -> target dialect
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
  const flatDoc = srcPlugin.parseToIgm(source).document;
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

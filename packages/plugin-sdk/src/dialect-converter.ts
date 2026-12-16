import { evaluateIgmProgram, lowerIgmProgram } from '@kmxcnc/cam-engine';
import {
  FLAT_ONLY_CAPABILITIES,
  documentToFlatProgram,
  validateIgmProgram,
  type IgmDiagnostic,
  type IgmProgram,
  type PostCapabilities,
} from '@kmxcnc/igm';
import type { PluginRegistry } from './registry.js';
import type { PluginDialect, PluginDialectMode } from './types.js';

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
  for (const manifest of pluginRegistry.getDialectManifests()) {
    if (manifest.id === currentDialect || seen.has(manifest.id)) continue;
    if (pluginRegistry.isPluginLoaded(manifest.pluginId)) continue;
    seen.add(manifest.id);
    targets.push({
      id: manifest.id,
      name: manifest.name,
      extension: manifest.extensions[0] ?? `.${manifest.id}`,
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

export interface CompileBetweenDialectsArgs {
  source: string;
  fromDialect: string;
  toDialect: string;
  pluginRegistry: PluginRegistry;
  mode?: 'structured' | 'flattened';
  fractionalDigits?: number;
  programName?: string;
}

export interface CompileBetweenDialectsResult {
  code: string;
  lineMap: Record<number, number>;
  requestedMode: 'structured' | 'flattened';
  usedMode: 'structured' | 'flattened';
  fellBack: boolean;
  warnings: string[];
  diagnostics: IgmDiagnostic[];
  targetName: string;
  extension: string;
}

/**
 * Hub-and-Spoke compiler translating any registered CNC dialect `A` to any registered
 * target dialect `B` through `IgmProgram`:
 *   `parse(A) -> validate(B.capabilities) -> lower(B.capabilities) -> emit(B)`
 *
 * Works equally for dialect-to-dialect conversion (e.g. Heidenhain <-> ProtoTRAK) and
 * shadow execution compilation to a controller's native dialect (e.g. `'gcode'`, `'grbl'`).
 */
export function compileBetweenDialects(
  args: CompileBetweenDialectsArgs,
): CompileBetweenDialectsResult {
  const {
    source,
    fromDialect,
    toDialect,
    pluginRegistry,
    mode = 'structured',
    fractionalDigits,
    programName = 'PROGRAM',
  } = args;

  const srcPlugin =
    pluginRegistry.getDialect(fromDialect) ?? pluginRegistry.getDialect('gcode');
  if (!srcPlugin) {
    throw new Error(`Unknown source dialect: "${fromDialect}"`);
  }
  const targetPlugin = pluginRegistry.getDialect(toDialect);
  if (!targetPlugin) {
    throw new Error(`Unknown target dialect: "${toDialect}"`);
  }

  const warnings: string[] = [];
  let program: IgmProgram;
  if (srcPlugin.parseToProgram) {
    program = srcPlugin.parseToProgram(source);
    if (!program.name) program = { ...program, name: programName };
  } else {
    const parsed = srcPlugin.parseToIgm(source);
    warnings.push(...parsed.warnings);
    program = documentToFlatProgram(parsed.document, programName);
  }

  const targetCaps = targetPlugin.capabilities ?? FLAT_ONLY_CAPABILITIES;
  const validation = validateIgmProgram(program, targetCaps);
  const diagnostics = [...validation.diagnostics];
  for (const d of validation.errors) {
    warnings.push(d.line !== undefined ? `Line ${d.line}: ${d.message}` : d.message);
  }
  for (const d of validation.warnings) {
    warnings.push(d.line !== undefined ? `Line ${d.line}: ${d.message}` : d.message);
  }

  const effectiveCaps = mode === 'flattened' ? FLAT_ONLY_CAPABILITIES : targetCaps;
  const lowered = lowerIgmProgram(program, effectiveCaps);
  warnings.push(...lowered.warnings);

  const targetExt = targetPlugin.extensions[0] ?? `.${targetPlugin.id}`;

  if (targetPlugin.emitFromProgram) {
    const emitted = targetPlugin.emitFromProgram(lowered.program, {
      ...(fractionalDigits !== undefined ? { fractionalDigits } : {}),
    });
    const usedMode: 'structured' | 'flattened' =
      mode === 'flattened' || lowered.fullyFlattened ? 'flattened' : 'structured';
    return {
      code: emitted.code,
      lineMap: emitted.lineMap,
      requestedMode: mode,
      usedMode,
      fellBack: mode === 'structured' && lowered.fullyFlattened,
      warnings: Array.from(new Set([...warnings, ...emitted.warnings])),
      diagnostics,
      targetName: targetPlugin.name,
      extension: targetExt,
    };
  }

  // Fallback via flat IGM postprocessor when target dialect lacks `emitFromProgram`
  const matchingPost = pluginRegistry
    .getPostProcessors()
    .find((p) => p.dialect === targetPlugin.id);
  if (!matchingPost) {
    throw new Error(`Dialect "${targetPlugin.name}" does not support program emission.`);
  }
  const flatDoc = evaluateIgmProgram(lowered.program).document;
  const code =
    typeof matchingPost.generate === 'function'
      ? matchingPost.generate(flatDoc)
      : matchingPost.process(flatDoc);

  return {
    code,
    lineMap: {},
    requestedMode: mode,
    usedMode: 'flattened',
    fellBack: mode === 'structured',
    warnings: Array.from(new Set(warnings)),
    diagnostics,
    targetName: targetPlugin.name,
    extension: matchingPost.fileExtension ?? targetExt,
  };
}

export interface DefineDialectPluginConfig {
  id: string;
  name: string;
  badge?: string;
  nativeTarget?: boolean;
  extensions: readonly string[];
  capabilities: PostCapabilities;
  modes?: readonly PluginDialectMode[];
  defaultMode?: string;
  parseToProgram: (source: string) => IgmProgram;
  emitFromProgram?: PluginDialect['emitFromProgram'];
  parseToIgm?: PluginDialect['parseToIgm'];
  compileToRs274?: PluginDialect['compileToRs274'];
  applyStockToSource?: PluginDialect['applyStockToSource'];
  stockSupport?: PluginDialect['stockSupport'];
  editorLanguage?: PluginDialect['editorLanguage'];
}

/**
 * Factory for creating a `PluginDialect` with minimal boilerplate:
 * automatically derives `parseToIgm` from `parseToProgram` + `validateIgmProgram` + `evaluateIgmProgram`
 * when no custom `parseToIgm` is provided, and never couples the dialect to RS274.
 */
export function defineDialectPlugin(config: DefineDialectPluginConfig): PluginDialect {
  return {
    id: config.id,
    name: config.name,
    ...(config.badge ? { badge: config.badge } : {}),
    ...(config.nativeTarget !== undefined ? { nativeTarget: config.nativeTarget } : {}),
    extensions: config.extensions,
    capabilities: config.capabilities,
    ...(config.modes ? { modes: config.modes } : {}),
    ...(config.defaultMode ? { defaultMode: config.defaultMode } : {}),
    parseToProgram: config.parseToProgram,
    ...(config.emitFromProgram ? { emitFromProgram: config.emitFromProgram } : {}),
    ...(config.compileToRs274 ? { compileToRs274: config.compileToRs274 } : {}),
    ...(config.applyStockToSource ? { applyStockToSource: config.applyStockToSource } : {}),
    ...(config.stockSupport ? { stockSupport: config.stockSupport } : {}),
    ...(config.editorLanguage ? { editorLanguage: config.editorLanguage } : {}),
    parseToIgm:
      config.parseToIgm ??
      ((source: string) => {
        const program = config.parseToProgram(source);
        const validation = validateIgmProgram(program, config.capabilities);
        const evalRes = evaluateIgmProgram(program, { layerId: config.id });
        const diagWarnings = validation.diagnostics
          .filter((d) => d.severity === 'error' || d.severity === 'warning')
          .map((d) => (d.line !== undefined ? `Line ${d.line}: ${d.message}` : d.message));
        return {
          document: evalRes.document,
          warnings: Array.from(new Set([...(program.warnings ?? []), ...diagWarnings, ...evalRes.warnings])),
          diagnostics: validation.diagnostics,
        };
      }),
  };
}

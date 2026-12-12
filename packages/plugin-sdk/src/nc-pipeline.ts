import { applyRadiusCompensation, mergeToolTables } from '@kmxcnc/cam-engine';
import type { MachineConfig } from '@kmxcnc/cnc-core';
import {
  analyzePreflight,
  validateIgmProgram,
  type IgmDiagnostic,
  type IgmDocument,
  type IgmTool,
  type MachineLimits,
  type PreflightResult,
} from '@kmxcnc/igm';
import { compileBetweenDialects } from './dialect-converter.js';
import type { PluginRegistry } from './registry.js';

export interface CompiledNcOutput {
  compiledGcode: string;
  lineMap: Record<number, number>;
  warnings: string[];
}

export interface EvaluateNcProgramOptions {
  source: string;
  dialect: string;
  /** Target controller execution dialect (default: `'gcode'`). */
  targetDialect?: string;
  transpileMode?: string;
  blockDelete?: boolean;
  toolTable?: readonly IgmTool[];
  machineConfig?: MachineConfig | null;
  pluginRegistry: PluginRegistry;
  /** Optional RS274 parser override (e.g. supporting `blockDelete`). */
  parseRs274?: (source: string, opts?: { blockDelete?: boolean }) => IgmDocument;
}

export interface EvaluateNcProgramResult {
  igm: IgmDocument | null;
  rawIgm: IgmDocument | null;
  hasRadiusComp: boolean;
  compWarnings: string[];
  diagnostics: IgmDiagnostic[];
  preflight: PreflightResult | null;
  compiled: CompiledNcOutput | null;
}

/**
 * Converts a `MachineConfig` (whose dimensions and linear soft limits are in inches)
 * into metric `MachineLimits` (mm for linear axes, degrees for rotary A/B/C).
 */
export function buildMachineBoundsFromConfig(
  machineConfig: MachineConfig | null | undefined,
): MachineLimits {
  const dimX = machineConfig ? machineConfig.dimX * 25.4 : 300;
  const dimY = machineConfig ? machineConfig.dimY * 25.4 : 210;
  const dimZ = machineConfig ? machineConfig.dimZ * 25.4 : 60;

  const softLimitNeg: Partial<Record<'x' | 'y' | 'z' | 'a' | 'b' | 'c' | 'u' | 'v', number>> = {};
  const softLimitPos: Partial<Record<'x' | 'y' | 'z' | 'a' | 'b' | 'c' | 'u' | 'v', number>> = {};

  if (machineConfig) {
    for (const ax of machineConfig.axes) {
      const key = ax.name.toLowerCase() as 'x' | 'y' | 'z' | 'a' | 'b' | 'c' | 'u' | 'v';
      const isRotary = ax.degrees === true || ['A', 'B', 'C'].includes(ax.name);
      const factor = isRotary ? 1 : 25.4;
      if (ax.softLimitNeg !== undefined && Math.abs(ax.softLimitNeg) < 1e6) {
        softLimitNeg[key] = ax.softLimitNeg * factor;
      }
      if (ax.softLimitPos !== undefined && Math.abs(ax.softLimitPos) < 1e6) {
        softLimitPos[key] = ax.softLimitPos * factor;
      }
    }
  }

  return { dimX, dimY, dimZ, softLimitNeg, softLimitPos };
}

/**
 * Headless NC program evaluation pipeline: parses any registered dialect, optionally
 * transpiles non-RS274 dialects to RS274, merges tool tables, applies cutter radius
 * compensation, and runs preflight checks against machine bounds.
 */
export function evaluateNcProgram(options: EvaluateNcProgramOptions): EvaluateNcProgramResult {
  const {
    source,
    dialect,
    targetDialect = 'gcode',
    transpileMode = 'structured',
    blockDelete = false,
    toolTable = [],
    machineConfig,
    pluginRegistry,
    parseRs274,
  } = options;

  if (!source.trim()) {
    return {
      igm: null,
      rawIgm: null,
      hasRadiusComp: false,
      compWarnings: [],
      diagnostics: [],
      preflight: null,
      compiled: null,
    };
  }

  let parsed: IgmDocument;
  let compiledOut: CompiledNcOutput | null = null;
  const diagnostics: IgmDiagnostic[] = [];

  const activeDialect = pluginRegistry.getDialect(dialect);
  const targetPlugin = pluginRegistry.getDialect(targetDialect);

  if (activeDialect && !activeDialect.nativeTarget) {
    const evalResult = activeDialect.parseToIgm(source);
    if (evalResult.diagnostics) diagnostics.push(...evalResult.diagnostics);

    if (targetDialect === 'gcode' && typeof activeDialect.compileToRs274 === 'function') {
      const transpileResult = activeDialect.compileToRs274(source, transpileMode);
      if (transpileResult.diagnostics) diagnostics.push(...transpileResult.diagnostics);
      const warningSet = new Set<string>([...evalResult.warnings, ...transpileResult.warnings]);
      parsed = evalResult.document;
      compiledOut = {
        compiledGcode: transpileResult.gcode,
        lineMap: transpileResult.lineMap,
        warnings: Array.from(warningSet),
      };
    } else {
      const compiledRes = compileBetweenDialects({
        source,
        fromDialect: dialect,
        toDialect: targetDialect,
        pluginRegistry,
        mode: transpileMode === 'flattened' ? 'flattened' : 'structured',
      });
      diagnostics.push(...compiledRes.diagnostics);
      const warningSet = new Set<string>([...evalResult.warnings, ...compiledRes.warnings]);
      parsed = evalResult.document;
      compiledOut = {
        compiledGcode: compiledRes.code,
        lineMap: compiledRes.lineMap,
        warnings: Array.from(warningSet),
      };
    }
  } else if (parseRs274) {
    parsed = parseRs274(source, { blockDelete });
    if (activeDialect?.parseToProgram) {
      const val = validateIgmProgram(
        activeDialect.parseToProgram(source),
        targetPlugin?.capabilities ?? activeDialect.capabilities,
      );
      diagnostics.push(...val.diagnostics);
    }
  } else {
    const rs274 = activeDialect ?? pluginRegistry.getDialect('gcode');
    if (!rs274) {
      throw new Error(`No dialect plugin registered for "${dialect}" or "gcode".`);
    }
    const evalRes = rs274.parseToIgm(source);
    parsed = evalRes.document;
    if (evalRes.diagnostics) diagnostics.push(...evalRes.diagnostics);
  }

  const mergedTools = mergeToolTables({
    parsedTools: parsed.tools,
    machineTools: toolTable,
  });
  const mergedIgm: IgmDocument =
    mergedTools.length > 0 ? { ...parsed, tools: mergedTools } : parsed;

  const compResult = applyRadiusCompensation(mergedIgm, {
    tools: mergedTools,
    includeProgrammedContourLayer: true,
    strategy: activeDialect?.radiusCompStrategy ?? pluginRegistry.getDialect('gcode')?.radiusCompStrategy,
  });
  const effectiveIgm = compResult.document;

  const bounds = buildMachineBoundsFromConfig(machineConfig);
  const preflight = analyzePreflight(effectiveIgm, bounds);

  return {
    igm: effectiveIgm,
    rawIgm: mergedIgm,
    hasRadiusComp: compResult.compensated,
    compWarnings: compResult.warnings,
    diagnostics,
    preflight,
    compiled: compiledOut,
  };
}

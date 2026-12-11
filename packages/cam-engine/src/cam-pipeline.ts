import {
  analyzePreflight,
  type CamOperation,
  type CamWorkOriginPreset,
  type IgmDocument,
  type IgmTool,
  type MachineLimits,
  type PreflightResult,
} from '@kmxcnc/igm';
import type { ContourLeadPreview } from './contour-lead';
import { optimizeIgm } from './optimizer';
import {
  compileCamOperations,
  resolveOperationSegments,
  type CamJobDefaults,
} from './pocket-2d';
import { PROGRAMMED_CONTOUR_LAYER_ID, applyRadiusCompensation } from './radius-comp';
import { mergeToolTables } from './tool-merge';

export interface CamPostProcessorLike {
  readonly id: string;
  readonly dialect?: string;
  generate(doc: IgmDocument, params?: Record<string, unknown>): string;
}

export interface CamOptimizeSettings {
  translateToOrigin?: boolean;
  workOrigin?: CamWorkOriginPreset;
  joinAdjacent?: boolean;
  shortestPath?: boolean;
  mirrorX?: boolean;
  mirrorY?: boolean;
}

export interface CamLaserLayerOverride {
  presetName: string;
  ppiMcode?: string;
  feedRate: number;
  passes: number;
}

export interface EvaluateCamGeometryOptions {
  workingIgm: IgmDocument;
  operations: readonly CamOperation[];
  jobDefaults: CamJobDefaults;
  toolTable?: readonly IgmTool[];
  optimize?: CamOptimizeSettings;
  postDialect?: string;
  nativeMirroring?: boolean;
}

export interface EvaluateCamGeometryResult {
  optimizedIgm: IgmDocument;
  positionedIgm: IgmDocument;
  warningsByOpId: Record<string, string[]>;
  previewsByOpId: Record<string, ContourLeadPreview[]>;
}

/**
 * Stage 1 of the headless CAM pipeline: positions/mirrors the CAD document and
 * compiles ordered `CamOperation`s (or optimizes machinable layers when no operations exist).
 */
export function evaluateCamGeometry(
  options: EvaluateCamGeometryOptions,
): EvaluateCamGeometryResult {
  const {
    workingIgm,
    operations,
    jobDefaults,
    toolTable = [],
    optimize = {},
    postDialect,
    nativeMirroring = true,
  } = options;

  const camMirrorX = Boolean(optimize.mirrorX);
  const camMirrorY = Boolean(optimize.mirrorY);
  const workOrigin: CamWorkOriginPreset =
    optimize.workOrigin ?? (optimize.translateToOrigin ? 'bottom-left' : 'cad');
  const translateToOrigin = workOrigin !== 'cad';
  const joinAdjacent = optimize.joinAdjacent ?? true;
  const shortestPath = optimize.shortestPath ?? false;

  const useNativeHeidenhainMirror =
    postDialect === 'heidenhain' && nativeMirroring !== false && (camMirrorX || camMirrorY);
  const applyCamMirrorX = camMirrorX && !useNativeHeidenhainMirror;
  const applyCamMirrorY = camMirrorY && !useNativeHeidenhainMirror;

  if (operations.length === 0) {
    const positionedAll = optimizeIgm(workingIgm, {
      filterVisibleLayers: true,
      scale: 1,
      mirrorX: applyCamMirrorX,
      mirrorY: applyCamMirrorY,
      workOrigin,
      translateToOrigin,
      removeSingularities: true,
      joinAdjacent: false,
      shortestPath: false,
    });
    const machinableDoc: IgmDocument = {
      ...workingIgm,
      layers: workingIgm.layers.filter((l) => l.role !== 'reference'),
    };
    const opt = optimizeIgm(machinableDoc, {
      filterVisibleLayers: true,
      scale: 1,
      mirrorX: applyCamMirrorX,
      mirrorY: applyCamMirrorY,
      workOrigin,
      translateToOrigin,
      removeSingularities: true,
      joinAdjacent,
      shortestPath,
    });
    return {
      optimizedIgm: opt,
      positionedIgm: positionedAll,
      warningsByOpId: {},
      previewsByOpId: {},
    };
  }

  // Apply mirroring & origin translation first, then compile ordered CAM operations
  const positioned = optimizeIgm(workingIgm, {
    filterVisibleLayers: true,
    scale: 1,
    mirrorX: applyCamMirrorX,
    mirrorY: applyCamMirrorY,
    workOrigin,
    translateToOrigin,
    removeSingularities: true,
    joinAdjacent: false,
    shortestPath: false,
  });
  const res = compileCamOperations(positioned, operations, jobDefaults, toolTable);
  return {
    optimizedIgm: res.document,
    positionedIgm: positioned,
    warningsByOpId: res.warningsByOpId,
    previewsByOpId: res.previewsByOpId,
  };
}

export interface GenerateCamCodeOptions {
  optimizedIgm: IgmDocument;
  workingIgmExecutable?: boolean;
  hasLayerPocketOps?: boolean;
  postProcessor: CamPostProcessorLike | null | undefined;
  postParams?: Record<string, unknown>;
  jobDefaults: Required<
    Pick<CamJobDefaults, 'safeZ' | 'cutZ' | 'passCount' | 'feedRate' | 'plungeFeedRate' | 'spindleSpeed'>
  >;
  preserveExecutableZ?: boolean;
  mirrorX?: boolean;
  mirrorY?: boolean;
  laserLayerOverrides?: Record<string, CamLaserLayerOverride>;
}

/**
 * Stage 2 of the headless CAM pipeline: builds postprocessor parameters and emits NC code.
 */
export function generateCamCode(options: GenerateCamCodeOptions): string {
  const {
    optimizedIgm,
    workingIgmExecutable = false,
    hasLayerPocketOps = false,
    postProcessor,
    postParams = {},
    jobDefaults,
    preserveExecutableZ = true,
    mirrorX = false,
    mirrorY = false,
    laserLayerOverrides,
  } = options;

  if (!postProcessor) return '';
  const hasAnySeg = optimizedIgm.layers.some((l) => l.segments.length > 0);
  if (!hasAnySeg) return '';

  const isLaserPost = postProcessor.id === 'laser';
  const params: Record<string, unknown> = {
    ...postParams,
    ...(postProcessor.dialect === 'heidenhain' && (mirrorX || mirrorY)
      ? { mirrorX, mirrorY }
      : {}),
  };

  if (isLaserPost) {
    if (laserLayerOverrides && Object.keys(laserLayerOverrides).length > 0) {
      params.layerOverrides = laserLayerOverrides;
    }
  } else {
    params.safeZ = jobDefaults.safeZ;
    params.cutZ = jobDefaults.cutZ;
    params.passCount = Math.max(1, Math.floor(jobDefaults.passCount));
    params.feedRate = jobDefaults.feedRate;
    params.plungeFeedRate = jobDefaults.plungeFeedRate;
    if (jobDefaults.spindleSpeed > 0) {
      params.spindleSpeed = jobDefaults.spindleSpeed;
    } else {
      delete params.spindleSpeed;
    }
    if (jobDefaults.passCount > 1) {
      params.materialThickness = Math.abs(jobDefaults.cutZ);
    }
  }

  if ((workingIgmExecutable || optimizedIgm.executable || hasLayerPocketOps) && preserveExecutableZ) {
    params.preserveExecutableZ = true;
  } else if (workingIgmExecutable && !preserveExecutableZ) {
    params.preserveExecutableZ = false;
  }

  try {
    return postProcessor.generate(optimizedIgm, params);
  } catch {
    return '';
  }
}

export interface EvaluateCamPreviewOptions {
  generatedCode: string;
  optimizedIgm: IgmDocument;
  positionedIgm: IgmDocument;
  operations: readonly CamOperation[];
  cutZ: number;
  toolTable?: readonly IgmTool[];
  /** Parses the emitted NC code (RS274, Heidenhain, ProtoTRAK, etc.) back into an `IgmDocument`. */
  parseOutputToIgm: (code: string) => IgmDocument;
}

export interface EvaluateCamPreviewResult {
  previewIgm: IgmDocument;
  previewRawIgm: IgmDocument | null;
  previewActiveTool: IgmTool | null;
  previewHasRadiusComp: boolean;
  previewCompWarnings: string[];
}

/**
 * Stage 3 of the headless CAM pipeline: round-trips emitted NC code into an `IgmDocument`,
 * merges tools, applies cutter radius compensation, and overlays reference/programmed layers.
 */
export function evaluateCamPreview(
  options: EvaluateCamPreviewOptions,
): EvaluateCamPreviewResult {
  const {
    generatedCode,
    optimizedIgm,
    positionedIgm,
    operations,
    cutZ,
    toolTable = [],
    parseOutputToIgm,
  } = options;

  if (!generatedCode) {
    return {
      previewIgm: optimizedIgm,
      previewRawIgm: null,
      previewActiveTool: null,
      previewHasRadiusComp: false,
      previewCompWarnings: [],
    };
  }

  let parsed: IgmDocument;
  try {
    parsed = parseOutputToIgm(generatedCode);
  } catch {
    return {
      previewIgm: optimizedIgm,
      previewRawIgm: null,
      previewActiveTool: null,
      previewHasRadiusComp: false,
      previewCompWarnings: [],
    };
  }

  const mergedTools = mergeToolTables({
    parsedTools: parsed.tools,
    machineTools: toolTable,
    compiledTools: optimizedIgm.tools,
  });
  const mergedDoc: IgmDocument =
    mergedTools.length > 0 ? { ...parsed, tools: mergedTools } : parsed;

  const compRes = applyRadiusCompensation(mergedDoc, {
    tools: mergedTools,
    includeProgrammedContourLayer: true,
  });
  const effective = compRes.document;

  // For Cut-Sim default tool when a single-tool CAM-offset job has no T<n> on segments
  let defaultPreviewTool: IgmTool | null = mergedTools[0] ?? null;
  if (!defaultPreviewTool) {
    const enabledDias = new Set<number>();
    for (const op of operations) {
      if (!op.enabled || op.kind === 'move') continue;
      const d =
        op.kind === 'pocket'
          ? op.pocket?.toolDiameter
          : op.kind === 'drill'
            ? op.drill?.toolDiameter
            : op.contour?.toolDiameter;
      if (d !== undefined && Number.isFinite(d) && d > 0) enabledDias.add(d);
    }
    if (enabledDias.size === 1) {
      const onlyDia = Array.from(enabledDias)[0]!;
      defaultPreviewTool = { number: 0, type: 'flat', diameter: onlyDia, length: 40 };
    }
  }

  const extraLayers: IgmDocument['layers'] = [];

  // Overlay visible reference/construction layers at their 2.5D elevationZ (e.g. fixtures, clamps, Z planes)
  for (const refLayer of positionedIgm.layers) {
    if (!refLayer.visible || refLayer.role !== 'reference' || refLayer.segments.length === 0) {
      continue;
    }
    const z = refLayer.elevationZ ?? 0;
    extraLayers.push({
      id: `ref:${refLayer.id}`,
      name: `${refLayer.name || refLayer.id} (Ref Z${z})`,
      visible: true,
      role: 'reference',
      elevationZ: z,
      segments: refLayer.segments.map((seg) => ({
        ...seg,
        kind: 'geometry' as const,
        layer: `ref:${refLayer.id}`,
        start: { ...seg.start, z },
        end: { ...seg.end, z },
        ...(seg.type === 'arc' ? { center: { ...seg.center, z } } : {}),
      })),
    });
  }

  // For CAM-offset contour ops (no G41/G42 in G-code), overlay the uncompensated CAD contour
  let hasCamProgrammedContour = false;
  const hasProgrammedLayer = effective.layers.some((l) => l.id === PROGRAMMED_CONTOUR_LAYER_ID);
  if (!hasProgrammedLayer) {
    const camOffsetOps = operations.filter(
      (op) =>
        op.enabled &&
        op.kind === 'contour' &&
        op.contour?.cutSide &&
        op.contour.cutSide !== 'on' &&
        (op.contour.compMode ?? 'cam') === 'cam',
    );
    if (camOffsetOps.length > 0) {
      const refSegments = camOffsetOps.flatMap((op) => {
        const z = op.contour?.cutZ ?? cutZ;
        return resolveOperationSegments(positionedIgm, op.target).map((seg) => ({
          ...seg,
          kind: 'geometry' as const,
          layer: PROGRAMMED_CONTOUR_LAYER_ID,
          start: { ...seg.start, z },
          end: { ...seg.end, z },
        }));
      });
      if (refSegments.length > 0) {
        hasCamProgrammedContour = true;
        extraLayers.push({
          id: PROGRAMMED_CONTOUR_LAYER_ID,
          name: 'Programmed Contour',
          visible: true,
          segments: refSegments,
        });
      }
    }
  }

  const finalDoc =
    extraLayers.length > 0
      ? {
          ...effective,
          layers: [...effective.layers, ...extraLayers],
        }
      : effective;

  return {
    previewIgm: finalDoc,
    previewRawIgm: mergedDoc,
    previewActiveTool: defaultPreviewTool,
    previewHasRadiusComp: compRes.compensated || hasCamProgrammedContour,
    previewCompWarnings: compRes.warnings,
  };
}

export interface EvaluateCamPipelineOptions {
  workingIgm: IgmDocument;
  operations: readonly CamOperation[];
  jobDefaults: Required<
    Pick<CamJobDefaults, 'safeZ' | 'cutZ' | 'passCount' | 'feedRate' | 'plungeFeedRate' | 'spindleSpeed'>
  >;
  toolTable?: readonly IgmTool[];
  optimize?: CamOptimizeSettings;
  postProcessor: CamPostProcessorLike | null | undefined;
  postParams?: Record<string, unknown>;
  preserveExecutableZ?: boolean;
  laserLayerOverrides?: Record<string, CamLaserLayerOverride>;
  parseOutputToIgm?: (code: string) => IgmDocument;
  machineBounds?: MachineLimits;
}

export interface EvaluateCamPipelineResult
  extends EvaluateCamGeometryResult,
    EvaluateCamPreviewResult {
  generatedCode: string;
  preflight: PreflightResult;
}

/**
 * Runs the complete headless CAM pipeline (geometry -> NC code -> round-trip preview -> preflight).
 */
export function evaluateCamPipeline(
  options: EvaluateCamPipelineOptions,
): EvaluateCamPipelineResult {
  const {
    workingIgm,
    operations,
    jobDefaults,
    toolTable = [],
    optimize = {},
    postProcessor,
    postParams = {},
    preserveExecutableZ = true,
    laserLayerOverrides,
    parseOutputToIgm,
    machineBounds,
  } = options;

  const geom = evaluateCamGeometry({
    workingIgm,
    operations,
    jobDefaults,
    toolTable,
    optimize,
    postDialect: postProcessor?.dialect,
    nativeMirroring: postParams.nativeMirroring !== false,
  });

  const hasLayerPocketOps = operations.some((op) => op.enabled && op.kind === 'pocket');

  const generatedCode = generateCamCode({
    optimizedIgm: geom.optimizedIgm,
    workingIgmExecutable: workingIgm.executable,
    hasLayerPocketOps,
    postProcessor,
    postParams,
    jobDefaults,
    preserveExecutableZ,
    mirrorX: optimize.mirrorX,
    mirrorY: optimize.mirrorY,
    laserLayerOverrides,
  });

  const preview = parseOutputToIgm
    ? evaluateCamPreview({
        generatedCode,
        optimizedIgm: geom.optimizedIgm,
        positionedIgm: geom.positionedIgm,
        operations,
        cutZ: jobDefaults.cutZ,
        toolTable,
        parseOutputToIgm,
      })
    : {
        previewIgm: geom.optimizedIgm,
        previewRawIgm: null,
        previewActiveTool: null,
        previewHasRadiusComp: false,
        previewCompWarnings: [],
      };

  const preflight = analyzePreflight(preview.previewIgm, {
    dimX: machineBounds?.dimX ?? 300,
    dimY: machineBounds?.dimY ?? 210,
    dimZ: machineBounds?.dimZ ?? 60,
    ...(machineBounds?.softLimitNeg ? { softLimitNeg: machineBounds.softLimitNeg } : {}),
    ...(machineBounds?.softLimitPos ? { softLimitPos: machineBounds.softLimitPos } : {}),
  });

  return {
    ...geom,
    generatedCode,
    ...preview,
    preflight,
  };
}

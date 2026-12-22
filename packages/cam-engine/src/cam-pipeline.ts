import {
  analyzePreflight,
  computeSegmentLength,
  validateIgmProgram,
  type CamOperation,
  type CamWorkOriginPreset,
  type IgmDiagnostic,
  type IgmDocument,
  type IgmProgram,
  type IgmTool,
  type MachineLimits,
  type PreflightResult,
} from '@kmxcnc/igm';
import { compiledDocumentToProgram } from './cam-to-program';
import type { ContourLeadPreview } from './contour-lead';
import { optimizeIgm } from './optimizer';
import {
  compileCamOperations,
  resolveOperationSegments,
  type CamJobDefaults,
} from './cam-compiler';
import {
  PROGRAMMED_CONTOUR_LAYER_ID,
  applyRadiusCompensation,
  type RadiusCompStrategy,
} from './radius-comp';
import type { PostProcessType } from './postprocessor';
import type { Surface3dMeshInput } from './surface-3d';
import { mergeToolTables } from './tool-merge';

export interface CamPostProcessorLike {
  readonly id: string;
  readonly dialect?: string;
  readonly processType?: PostProcessType;
  readonly supportsNativeMirroring?: boolean;
  generate(doc: IgmDocument, params?: Record<string, unknown>): string;
  generateFromProgram?(
    program: IgmProgram,
    params?: Record<string, unknown>,
  ): { code: string; warnings?: string[] };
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
  supportsNativeMirroring?: boolean;
  nativeMirroring?: boolean;
  /** Optional active 3D reference model mesh for on-the-fly `surface3d` CAM compilation. */
  surface3dMesh?: Surface3dMeshInput | null;
}

export interface EvaluateCamGeometryResult {
  optimizedIgm: IgmDocument;
  positionedIgm: IgmDocument;
  warningsByOpId: Record<string, string[]>;
  previewsByOpId: Record<string, ContourLeadPreview[]>;
  resolvedToolsByOpId: Record<string, IgmTool>;
  usedToolNumbers: number[];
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
    supportsNativeMirroring,
    nativeMirroring = true,
  } = options;

  const camMirrorX = Boolean(optimize.mirrorX);
  const camMirrorY = Boolean(optimize.mirrorY);
  const workOrigin: CamWorkOriginPreset =
    optimize.workOrigin ?? (optimize.translateToOrigin ? 'bottom-left' : 'cad');
  const translateToOrigin = workOrigin !== 'cad';
  const joinAdjacent = optimize.joinAdjacent ?? true;
  const shortestPath = optimize.shortestPath ?? false;

  const canNativeMirror = Boolean(supportsNativeMirroring);
  const useNativeMirror =
    canNativeMirror && nativeMirroring !== false && (camMirrorX || camMirrorY);
  const applyCamMirrorX = camMirrorX && !useNativeMirror;
  const applyCamMirrorY = camMirrorY && !useNativeMirror;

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
      resolvedToolsByOpId: {},
      usedToolNumbers: [],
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
  const absoluteHelices = operations.filter(op => op.enabled && op.kind === 'helix');
  if (absoluteHelices.length && (camMirrorX || camMirrorY || translateToOrigin)) {
    return {
      positionedIgm: positioned,
      optimizedIgm: { ...positioned, layers: [], executable: false },
      warningsByOpId: Object.fromEntries(absoluteHelices.map(op => [op.id,
        ['CAM stopped: absolute Helix coordinates require CAD origin and no mirroring.']])),
      previewsByOpId: {}, resolvedToolsByOpId: {}, usedToolNumbers: [],
    };
  }
  const res = compileCamOperations(
    positioned,
    operations,
    jobDefaults,
    toolTable,
    options.surface3dMesh,
  );
  return {
    optimizedIgm: res.document,
    positionedIgm: positioned,
    warningsByOpId: res.warningsByOpId,
    previewsByOpId: res.previewsByOpId,
    resolvedToolsByOpId: res.resolvedToolsByOpId,
    usedToolNumbers: res.usedToolNumbers,
  };
}

export interface GenerateCamCodeOptions {
  optimizedIgm: IgmDocument;
  workingIgmExecutable?: boolean;
  hasLayerPocketOps?: boolean;
  postProcessor: CamPostProcessorLike | null | undefined;
  postParams?: Record<string, unknown>;
  jobDefaults: Required<
    Pick<CamJobDefaults, 'clearanceZ' | 'cutZ' | 'passCount' | 'feedRate' | 'plungeFeedRate' | 'spindleSpeed'>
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

  const isLaserPost = postProcessor.processType === 'laser';
  if (isLaserPost && optimizedIgm.layers.some(layer => 'semanticHelix' in layer)) {
    throw new Error('Helix operations require a milling post.');
  }
  const canNativeMirror = Boolean(postProcessor.supportsNativeMirroring);
  const params: Record<string, unknown> = {
    ...postParams,
    ...(canNativeMirror && (mirrorX || mirrorY) ? { mirrorX, mirrorY } : {}),
  };

  if (isLaserPost) {
    if (laserLayerOverrides && Object.keys(laserLayerOverrides).length > 0) {
      params.layerOverrides = laserLayerOverrides;
    }
  } else {
    params.clearanceZ = jobDefaults.clearanceZ;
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
    if (postProcessor.generateFromProgram) {
      const rawArcFmt =
        (params.custom as Record<string, unknown> | undefined)?.arcFormat ?? params.arcFormat;
      const arcFormat =
        rawArcFmt === 'polar' ||
        rawArcFmt === 'cartesian' ||
        rawArcFmt === 'ijk' ||
        rawArcFmt === 'r' ||
        rawArcFmt === 'auto'
          ? rawArcFmt
          : undefined;
      const program = compiledDocumentToProgram(optimizedIgm, jobDefaults, {
        preserveExecutableZ: params.preserveExecutableZ !== false,
        ...(canNativeMirror && mirrorX ? { mirrorX: true } : {}),
        ...(canNativeMirror && mirrorY ? { mirrorY: true } : {}),
        ...(arcFormat ? { arcFormat } : {}),
      });
      return postProcessor.generateFromProgram(program, params).code;
    }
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
  /** Optional controller-specific cutter radius compensation strategy. */
  radiusCompStrategy?: RadiusCompStrategy;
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
    radiusCompStrategy,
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
  const mergedDoc: IgmDocument = {
    ...parsed,
    ...(mergedTools.length > 0 ? { tools: mergedTools } : {}),
    ...(!parsed.stock && optimizedIgm.stock ? { stock: optimizedIgm.stock } : {}),
  };

  const compRes = applyRadiusCompensation(mergedDoc, {
    tools: mergedTools,
    includeProgrammedContourLayer: true,
    ...(radiusCompStrategy ? { strategy: radiusCompStrategy } : {}),
  });
  const effective = compRes.document;

  // For Cut-Sim default tool when a single-tool CAM-offset job has no T<n> on segments
  const singleNumber = optimizedIgm.tools?.length === 1 ? optimizedIgm.tools[0]?.number : undefined;
  let defaultPreviewTool: IgmTool | null =
    mergedTools.find(tool => tool.number === singleNumber) ?? mergedTools[0] ?? null;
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
    Pick<CamJobDefaults, 'clearanceZ' | 'cutZ' | 'passCount' | 'feedRate' | 'plungeFeedRate' | 'spindleSpeed'>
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
  /** Structured executable `IgmProgram` compiled from the CAM operations. */
  compiledProgram: IgmProgram;
  /** Validation diagnostics from `validateIgmProgram(compiledProgram)`. */
  programDiagnostics: IgmDiagnostic[];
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

  const canNativeMirror = Boolean(postProcessor?.supportsNativeMirroring);
  const compiledProgram = compiledDocumentToProgram(geom.optimizedIgm, jobDefaults, {
    preserveExecutableZ,
    ...(canNativeMirror && optimize.mirrorX ? { mirrorX: true } : {}),
    ...(canNativeMirror && optimize.mirrorY ? { mirrorY: true } : {}),
  });
  const programDiagnostics = validateIgmProgram(compiledProgram).diagnostics;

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
    compiledProgram,
    programDiagnostics,
    ...preview,
    preflight,
  };
}

export interface OperationTimeEstimate {
  byOpId: Record<string, number>;
  totalSec: number;
}

/**
 * Estimates machining runtime (in seconds) per compiled CAM operation layer and total.
 */
export function estimateOperationTimes(
  optimizedIgm: IgmDocument,
  defaultCutFeedMmPerMin = 600,
  rapidFeedMmPerMin = 3000,
): OperationTimeEstimate {
  const byOpId: Record<string, number> = {};
  let totalSec = 0;
  const safeCutFeed = defaultCutFeedMmPerMin > 0 ? defaultCutFeedMmPerMin : 600;
  const safeRapidFeed = rapidFeedMmPerMin > 0 ? rapidFeedMmPerMin : 3000;

  for (const layer of optimizedIgm.layers) {
    if (!layer.visible || layer.role === 'reference') continue;
    let sec = 0;
    for (const seg of layer.segments) {
      const len = computeSegmentLength(seg);
      if (len <= 0) continue;
      if (seg.kind === 'rapid') {
        sec += (len / safeRapidFeed) * 60;
      } else {
        const feed = seg.feedRate && seg.feedRate > 0 ? seg.feedRate : safeCutFeed;
        sec += (len / feed) * 60;
      }
    }
    byOpId[layer.id] = sec;
    totalSec += sec;
  }

  return { byOpId, totalSec };
}

export interface CamOrderOverlay {
  markers: Array<{ opId: string; index: number; x: number; y: number; name: string }>;
  transfers: Array<{ fromX: number; fromY: number; toX: number; toY: number }>;
}

/**
 * Extracts 2D CAM execution-order markers (`1`, `2`, `3`, ...) and inter-operation
 * rapid transfer lines from a compiled `IgmDocument` for 2D canvas visualization.
 */
export function extractCamOrderOverlay(optimizedIgm: IgmDocument): CamOrderOverlay {
  const markers: CamOrderOverlay['markers'] = [];
  const transfers: CamOrderOverlay['transfers'] = [];
  let prevEnd: { x: number; y: number } | null = null;
  let idx = 1;

  for (const layer of optimizedIgm.layers) {
    if (!layer.visible || layer.role === 'reference' || layer.segments.length === 0) continue;
    const first = layer.segments[0]!;
    const last = layer.segments[layer.segments.length - 1]!;
    // Pick the first cut start if available, otherwise the first segment's end (e.g. Move op)
    const firstCut = layer.segments.find((s) => s.kind !== 'rapid');
    const anchor = firstCut ? firstCut.start : last.end;

    markers.push({
      opId: layer.id,
      index: idx,
      x: anchor.x,
      y: anchor.y,
      name: layer.name || layer.id,
    });

    if (prevEnd && Math.hypot(first.start.x - prevEnd.x, first.start.y - prevEnd.y) > 0.1) {
      transfers.push({
        fromX: prevEnd.x,
        fromY: prevEnd.y,
        toX: first.start.x,
        toY: first.start.y,
      });
    } else if (prevEnd && Math.hypot(anchor.x - prevEnd.x, anchor.y - prevEnd.y) > 0.1) {
      transfers.push({
        fromX: prevEnd.x,
        fromY: prevEnd.y,
        toX: anchor.x,
        toY: anchor.y,
      });
    }

    prevEnd = { x: last.end.x, y: last.end.y };
    idx += 1;
  }

  return { markers, transfers };
}

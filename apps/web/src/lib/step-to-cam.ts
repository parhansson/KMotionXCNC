import type {
  CamOperation,
  CamOperationSurface3dParams,
  IgmLayer,
  IgmSegment,
} from '@kmxcnc/igm';
import type { BRepFaceInfo } from '@kmxcnc/plugin-sdk';
import { generateSurface3dIgm, type Surface3dMeshInput } from '@kmxcnc/cam-engine';

export interface StepFaceCamRequest {
  kind: 'pocket' | 'contour' | 'drill' | 'surface-rough' | 'surface-finish';
  face?: BRepFaceInfo;
  /** Extracted exact 2D/3D contour segments for planar Pocket/Contour operations. */
  segments?: IgmSegment[];
  /** One or more matched vertical cylindrical hole faces for Drill operations. */
  holeFaces?: BRepFaceInfo[];
  /** Tessellated 3D mesh for 3D Surface Roughing / Drop-Cutter Finishing. */
  mesh?: Surface3dMeshInput;
  /** Optional subset of faceIds to restrict 3D Surface machining to. */
  faceIds?: readonly number[];
  /** Optional model filename for naming whole-model 3D Surface operations. */
  modelName?: string;
}

export interface DeduplicatedHole {
  x: number;
  y: number;
  topZ: number;
  bottomZ: number;
  radius: number;
  faceIds: number[];
}

/**
 * Deduplicates vertical cylindrical B-Rep faces that share the same `(x, y)` axis center
 * (in STEP/OCCT, a single drilled hole is frequently split into two 180° cylindrical faces).
 */
export function deduplicateVerticalCylinderHoles(
  faces: readonly BRepFaceInfo[],
  centerTolMm = 0.05,
): DeduplicatedHole[] {
  const holes: DeduplicatedHole[] = [];
  for (const f of faces) {
    if (f.surfaceType !== 'cylinder' || !f.center || f.radius === undefined) continue;
    if (Math.abs(f.axis?.z ?? 0) < 0.95) continue;

    const existing = holes.find(
      (h) =>
        Math.hypot(h.x - f.center!.x, h.y - f.center!.y) <= centerTolMm &&
        Math.abs(h.radius - f.radius!) <= centerTolMm,
    );
    if (existing) {
      existing.topZ = Math.max(existing.topZ, f.maxZ);
      existing.bottomZ = Math.min(existing.bottomZ, f.minZ);
      existing.faceIds.push(f.faceId);
    } else {
      holes.push({
        x: f.center.x,
        y: f.center.y,
        topZ: f.maxZ,
        bottomZ: f.minZ,
        radius: f.radius,
        faceIds: [f.faceId],
      });
    }
  }
  return holes;
}

/**
 * Finds all vertical cylindrical faces in a STEP model whose radius matches `targetFace`
 * within `radiusTolMm`, returning both the matching raw faces and deduplicated hole centers.
 */
export function findMatchingCylinderHoles(
  allFaces: readonly BRepFaceInfo[],
  targetFace: BRepFaceInfo,
  radiusTolMm = 0.05,
): { faces: BRepFaceInfo[]; holes: DeduplicatedHole[] } {
  if (
    targetFace.surfaceType !== 'cylinder' ||
    targetFace.radius === undefined ||
    Math.abs(targetFace.axis?.z ?? 0) < 0.95
  ) {
    return { faces: [], holes: [] };
  }
  const matching = allFaces.filter(
    (f) =>
      f.surfaceType === 'cylinder' &&
      f.radius !== undefined &&
      Math.abs(f.axis?.z ?? 0) >= 0.95 &&
      Math.abs(f.radius - targetFace.radius!) <= radiusTolMm,
  );
  return {
    faces: matching,
    holes: deduplicateVerticalCylinderHoles(matching, radiusTolMm),
  };
}

export interface BuildPlanarStepCamOptions {
  face: BRepFaceInfo;
  segments: readonly IgmSegment[];
  kind: 'pocket' | 'contour';
  stockTopZ: number;
  stockBottomZ?: number;
  layerId: string;
  opId: string;
  toolDiameter?: number;
  toolNumber?: number;
  feedRate?: number;
  plungeFeed?: number;
}

/**
 * Builds a clean CAD `IgmLayer` + ready-to-compile `CamOperation` (`pocket` or `contour`)
 * from an exact horizontal planar B-Rep face extracted via `CadKernelService`.
 */
export function buildStepPlanarCamFeature(options: BuildPlanarStepCamOptions): {
  layer: IgmLayer;
  operation: CamOperation;
} {
  const {
    face,
    segments,
    kind,
    stockTopZ,
    stockBottomZ,
    layerId,
    opId,
    toolDiameter = 6,
    toolNumber,
    feedRate = 600,
    plungeFeed = 200,
  } = options;

  const faceZ = Number(face.maxZ.toFixed(3));
  const rawDepth = stockTopZ - faceZ;
  const fallbackDepth =
    stockBottomZ !== undefined && stockTopZ - stockBottomZ > 0.2
      ? stockTopZ - stockBottomZ
      : 5;
  const depth = Number(Math.max(0.5, rawDepth > 0.05 ? rawDepth : fallbackDepth).toFixed(3));
  const cutZ = Number((stockTopZ - depth).toFixed(3));

  const layerName = `STEP Face #${face.faceId + 1} (Z=${faceZ.toFixed(1)})`;
  const mappedSegments: IgmSegment[] = segments.map((seg, idx) => ({
    ...seg,
    id: `${layerId}-s${idx + 1}`,
    layer: layerId,
    kind: 'geometry',
  }));

  const layer: IgmLayer = {
    id: layerId,
    name: layerName,
    visible: true,
    color: kind === 'pocket' ? '#38bdf8' : '#a78bfa',
    elevationZ: stockTopZ,
    segments: mappedSegments,
  };

  if (kind === 'pocket') {
    const operation: CamOperation = {
      id: opId,
      name: `${layerName} Pocket`,
      enabled: true,
      kind: 'pocket',
      target: { type: 'layer', layerId },
      pocket: {
        toolDiameter,
        ...(toolNumber !== undefined ? { toolNumber } : {}),
        stepOverPct: 50,
        stepDown: Math.min(2, depth),
        depth,
        surfaceZ: stockTopZ,
        plungeFeed,
        strategy: 'offset',
        finishAllowance: 0,
      },
    };
    return { layer, operation };
  }

  const operation: CamOperation = {
    id: opId,
    name: `${layerName} Contour`,
    enabled: true,
    kind: 'contour',
    target: { type: 'layer', layerId },
    contour: {
      cutSide: 'outside',
      compMode: 'cam',
      toolDiameter,
      ...(toolNumber !== undefined ? { toolNumber } : {}),
      topZ: stockTopZ,
      cutZ,
      plungeFeed,
    },
  };
  return { layer, operation };
}

export interface BuildDrillStepCamOptions {
  holeFaces: readonly BRepFaceInfo[];
  stockTopZ: number;
  layerId: string;
  opId: string;
  toolNumber?: number;
  plungeFeed?: number;
}

/**
 * Builds a clean CAD `IgmLayer` (point centers) + ready-to-compile `drill` `CamOperation`
 * from one or more vertical cylindrical B-Rep hole faces.
 */
export function buildStepDrillCamFeature(options: BuildDrillStepCamOptions): {
  layer: IgmLayer;
  operation: CamOperation;
  holeCount: number;
} {
  const { holeFaces, stockTopZ, layerId, opId, toolNumber, plungeFeed = 180 } = options;
  const holes = deduplicateVerticalCylinderHoles(holeFaces);
  const firstHole = holes[0];
  const diameter = Number(((firstHole?.radius ?? 3) * 2).toFixed(3));
  const surfaceZ = firstHole ? Number(Math.max(stockTopZ, firstHole.topZ).toFixed(3)) : stockTopZ;
  const deepestZ =
    holes.length > 0 ? Math.min(...holes.map((h) => h.bottomZ)) : stockTopZ - 6;
  const depth = Number(Math.max(0.5, surfaceZ - deepestZ).toFixed(3));

  const label =
    holes.length > 1
      ? `STEP ${holes.length}× Ø${diameter.toFixed(1)} Holes`
      : `STEP Hole Ø${diameter.toFixed(1)}`;

  const segments: IgmSegment[] = holes.map((h, idx) => ({
    id: `${layerId}-h${idx + 1}`,
    type: 'point',
    kind: 'geometry',
    layer: layerId,
    start: { x: Number(h.x.toFixed(4)), y: Number(h.y.toFixed(4)), z: surfaceZ },
    end: { x: Number(h.x.toFixed(4)), y: Number(h.y.toFixed(4)), z: surfaceZ },
  }));

  const layer: IgmLayer = {
    id: layerId,
    name: label,
    visible: true,
    color: '#fbbf24',
    elevationZ: surfaceZ,
    segments,
  };

  const operation: CamOperation = {
    id: opId,
    name: `${label} Drill`,
    enabled: true,
    kind: 'drill',
    target: { type: 'layer', layerId },
    drill: {
      toolDiameter: diameter,
      ...(toolNumber !== undefined ? { toolNumber } : {}),
      surfaceZ,
      depth,
      cycle: depth > diameter * 1.5 ? 'peck' : 'simple',
      peckDepth: Math.max(1, Number((diameter * 0.5).toFixed(2))),
      plungeFeed,
    },
  };

  return { layer, operation, holeCount: holes.length };
}

export interface BuildSurface3dStepCamOptions {
  mesh: Surface3dMeshInput;
  mode: 'surface-rough' | 'surface-finish';
  stockTopZ: number;
  layerId: string;
  opId: string;
  faceIds?: readonly number[];
  label?: string;
  toolDiameter?: number;
  toolNumber?: number;
  feedRate?: number;
  clearanceZ?: number;
}

/**
 * Builds a 3D Surface CAM layer + executable 3D `CamOperation` from a `.step` / `.stl` mesh:
 * - `'surface-rough'`: Z-Level Waterline Roughing with flat endmill + 0.3 mm finish allowance.
 * - `'surface-finish'`: 3D Parallel Ball-Endmill Drop-Cutter Finishing with 0 mm allowance.
 */
export function buildStepSurface3dCamFeature(options: BuildSurface3dStepCamOptions): {
  layer: IgmLayer;
  operation: CamOperation;
  passCount: number;
} {
  const {
    mesh,
    mode,
    stockTopZ,
    layerId,
    opId,
    faceIds,
    label,
    toolDiameter = 6,
    toolNumber,
    feedRate = 800,
    clearanceZ = stockTopZ + 5,
  } = options;

  const isRough = mode === 'surface-rough';
  const surface3dParams: CamOperationSurface3dParams = {
    strategy: isRough ? 'waterline' : 'parallel',
    toolShape: isRough ? 'flat' : 'ball',
    toolDiameter,
    ...(toolNumber !== undefined ? { toolNumber } : {}),
    stepOverMm: isRough ? Math.max(1.5, Number((toolDiameter * 0.45).toFixed(2))) : Math.max(0.6, Number((toolDiameter * 0.2).toFixed(2))),
    stepDownMm: 2.0,
    sampleStepMm: isRough ? 1.0 : 0.6,
    angleDeg: 0,
    crossPass: false,
    finishAllowanceMm: isRough ? 0.3 : 0,
    feedRate,
    plungeFeed: Math.min(240, Math.round(feedRate * 0.35)),
    ...(faceIds && faceIds.length > 0 ? { faceIds: [...faceIds] } : {}),
  };

  const result = generateSurface3dIgm(mesh, {
    strategy: surface3dParams.strategy,
    toolShape: surface3dParams.toolShape,
    toolDiameterMm: surface3dParams.toolDiameter,
    cornerRadiusMm: surface3dParams.cornerRadius,
    stepOverMm: surface3dParams.stepOverMm,
    sampleStepMm: surface3dParams.sampleStepMm,
    stepDownMm: surface3dParams.stepDownMm,
    finishAllowanceMm: surface3dParams.finishAllowanceMm,
    angleDeg: surface3dParams.angleDeg,
    crossPass: surface3dParams.crossPass,
    stockTopZ,
    clearanceZ,
    faceIds: surface3dParams.faceIds,
    layerId,
    toolNumber: surface3dParams.toolNumber,
    feedRate: surface3dParams.feedRate,
    plungeFeedRate: surface3dParams.plungeFeed,
  });

  const baseName = label ?? (faceIds?.length ? `STEP Face #${faceIds[0]! + 1}` : '3D Model');
  const opName = isRough ? `${baseName} 3D Rough` : `${baseName} 3D Finish`;

  const layer: IgmLayer = {
    id: layerId,
    name: opName,
    visible: true,
    color: isRough ? '#fb923c' : '#22d3ee',
    segments: result.segments,
  };

  const operation: CamOperation = {
    id: opId,
    name: opName,
    enabled: true,
    kind: 'surface3d',
    target: { type: 'layer', layerId },
    surface3d: surface3dParams,
  };

  return { layer, operation, passCount: result.passCount };
}

/**
 * Regenerates the 3D Drop-Cutter / Waterline segments for an existing `surface3d` `CamOperation`
 * whenever the user edits any parameter (`stepOverMm`, `stepDownMm`, `angleDeg`, `crossPass`, etc.)
 * in the CAM inspector.
 */
export function regenerateSurface3dSegments(
  mesh: Surface3dMeshInput,
  params: CamOperationSurface3dParams,
  layerId: string,
  stockTopZ: number,
  clearanceZ: number,
): IgmSegment[] {
  const result = generateSurface3dIgm(mesh, {
    strategy: params.strategy,
    toolShape: params.toolShape,
    toolDiameterMm: Math.max(0.5, params.toolDiameter || 6),
    cornerRadiusMm: params.cornerRadius,
    stepOverMm: Math.max(0.1, params.stepOverMm || 1.2),
    sampleStepMm: Math.max(0.15, params.sampleStepMm || 0.8),
    stepDownMm: Math.max(0.25, params.stepDownMm || 2.0),
    finishAllowanceMm: Math.max(0, params.finishAllowanceMm ?? 0),
    angleDeg: params.angleDeg ?? 0,
    crossPass: Boolean(params.crossPass),
    stockTopZ,
    clearanceZ,
    faceIds: params.faceIds,
    layerId,
    toolNumber: params.toolNumber,
    feedRate: params.feedRate ?? 800,
    plungeFeedRate: params.plungeFeed ?? 200,
  });
  return result.segments;
}

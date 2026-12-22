import type {
  CamOperation,
  CamOperationSurface3dParams,
  IgmLayer,
  IgmSegment,
  Vec3,
} from '@kmxcnc/igm';
import type { Surface3dMeshInput } from './surface-3d';

/** Structural B-Rep face descriptor compatible with `@kmxcnc/plugin-sdk`'s `BRepFaceInfo`. */
export interface StepBRepFaceInfo {
  faceId: number;
  surfaceType: 'plane' | 'cylinder' | 'cone' | 'sphere' | 'torus' | 'freeform' | (string & {});
  normal?: Vec3;
  axis?: Vec3;
  center?: Vec3;
  radius?: number;
  minZ: number;
  maxZ: number;
}

type BRepFaceInfo = StepBRepFaceInfo;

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
export function findMatchingCylinderHoles<T extends BRepFaceInfo>(
  allFaces: readonly T[],
  targetFace: T,
  radiusTolMm = 0.05,
): { faces: T[]; holes: DeduplicatedHole[] } {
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
    feedRate,
    plungeFeed,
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
      cutting: { overrides: { feedRate, plungeFeedRate: plungeFeed } },
      target: { type: 'layer', layerId },
      pocket: {
        toolDiameter,
        ...(toolNumber !== undefined ? { toolNumber } : {}),
        stepOverPct: 50,
        stepDown: Math.min(2, depth),
        depth,
        surfaceZ: stockTopZ,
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
    cutting: { overrides: { feedRate, plungeFeedRate: plungeFeed } },
    target: { type: 'layer', layerId },
    contour: {
      cutSide: 'outside',
      compMode: 'cam',
      toolDiameter,
      ...(toolNumber !== undefined ? { toolNumber } : {}),
      topZ: stockTopZ,
      cutZ,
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
  const { holeFaces, stockTopZ, layerId, opId, toolNumber, plungeFeed } = options;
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
    cutting: { overrides: { plungeFeedRate: plungeFeed } },
    target: { type: 'layer', layerId },
    drill: {
      toolDiameter: diameter,
      ...(toolNumber !== undefined ? { toolNumber } : {}),
      surfaceZ,
      depth,
      cycle: depth > diameter * 1.5 ? 'peck' : 'simple',
      peckDepth: Math.max(1, Number((diameter * 0.5).toFixed(2))),
    },
  };

  return { layer, operation, holeCount: holes.length };
}

export interface BuildSurface3dStepCamOptions {
  mode: 'surface-rough' | 'surface-finish';
  opId: string;
  faceIds?: readonly number[];
  label?: string;
  toolDiameter?: number;
  toolNumber?: number;
  feedRate?: number;
}

/**
 * Builds a pure `surface3d` `CamOperation` (`target: { type: 'solid' }`) compiled on-the-fly
 * inside `compileCamOperations` directly from the active 3D STEP/STL mesh — adds ZERO layers
 * to the 2D CAD document, matching how Pocket / Contour / Drill operations work.
 */
export function buildStepSurface3dCamFeature(options: BuildSurface3dStepCamOptions): {
  operation: CamOperation;
} {
  const {
    mode,
    opId,
    faceIds,
    label,
    toolDiameter = 6,
    toolNumber,
    feedRate,
  } = options;

  const isRough = mode === 'surface-rough';
  const surface3dParams: CamOperationSurface3dParams = {
    strategy: isRough ? 'waterline' : 'parallel',
    toolShape: isRough ? 'flat' : 'ball',
    toolDiameter,
    ...(toolNumber !== undefined ? { toolNumber } : {}),
    stepOverMm: isRough
      ? Math.max(1.5, Number((toolDiameter * 0.45).toFixed(2)))
      : Math.max(0.6, Number((toolDiameter * 0.2).toFixed(2))),
    stepDownMm: 2.0,
    sampleStepMm: isRough ? 1.0 : 0.6,
    angleDeg: 0,
    crossPass: false,
    finishAllowanceMm: isRough ? 0.3 : 0,
    ...(faceIds && faceIds.length > 0 ? { faceIds: [...faceIds] } : {}),
  };

  const baseName = label ?? (faceIds?.length ? `STEP Face #${faceIds[0]! + 1}` : '3D Model');
  const opName = isRough ? `${baseName} 3D Rough` : `${baseName} 3D Finish`;

  const operation: CamOperation = {
    id: opId,
    name: opName,
    enabled: true,
    kind: 'surface3d',
    cutting: { overrides: { feedRate } },
    target: { type: 'solid' },
    surface3d: surface3dParams,
  };

  return { operation };
}

import type {
  CamOperation,
  CamOperationPocketParams,
  CamOperationTarget,
  IgmDocument,
} from '@kmxcnc/igm';
import type { MillCuttingPreset } from './mill-presets';
import type { CamJobDefaults } from './pocket-2d';

/**
 * Resolves the 2.5D CAD `elevationZ` of the layer containing the given CAM operation target.
 */
export function resolveTargetElevationZ(
  doc: IgmDocument,
  target: CamOperationTarget,
): number | undefined {
  if (target.type === 'layer') {
    return doc.layers.find((l) => l.id === target.layerId)?.elevationZ;
  }
  if (target.type === 'shapes') {
    const firstId = target.shapeIds[0];
    if (!firstId) return undefined;
    for (const l of doc.layers) {
      if (
        l.elevationZ !== undefined &&
        (l.shapes?.some((s) => s.id === firstId) || l.segments.some((s) => s.shapeId === firstId))
      ) {
        return l.elevationZ;
      }
    }
    return undefined;
  }
  const segSet = new Set(target.segmentIds);
  for (const l of doc.layers) {
    if (l.elevationZ !== undefined && l.segments.some((s) => s.id && segSet.has(s.id))) {
      return l.elevationZ;
    }
  }
  return undefined;
}

export interface CreateCamOperationOptions {
  id: string;
  kind: 'pocket' | 'contour' | 'drill' | 'move';
  target: CamOperationTarget;
  label: string;
  doc: IgmDocument;
  jobDefaults: Required<Pick<CamJobDefaults, 'safeZ' | 'cutZ' | 'feedRate' | 'plungeFeedRate'>>;
  defaultPocketConfig: CamOperationPocketParams;
}

/**
 * Creates a new `CamOperation` with sensible defaults (including 2.5D `elevationZ` inheritance
 * for Pocket `surfaceZ` and Contour `topZ`/`cutZ`, and a safe lift waypoint for Move / Safe Transfer).
 */
export function createCamOperation(options: CreateCamOperationOptions): CamOperation {
  const { id, kind, target, label, doc, jobDefaults, defaultPocketConfig } = options;

  if (kind === 'move') {
    const safeLiftZ = Math.max(jobDefaults.safeZ, 15);
    return {
      id,
      name: 'Safe Transfer',
      enabled: true,
      kind: 'move',
      target: { type: 'segments', segmentIds: [] },
      move: {
        waypoints: [{ z: safeLiftZ, rapid: true }],
      },
    };
  }

  const elevationZ = resolveTargetElevationZ(doc, target);
  if (kind === 'pocket') {
    return {
      id,
      name: `${label} Pocket`,
      enabled: true,
      kind: 'pocket',
      target,
      pocket: {
        ...defaultPocketConfig,
        ...(elevationZ !== undefined ? { surfaceZ: elevationZ } : {}),
      },
    };
  }

  if (kind === 'drill') {
    return {
      id,
      name: `${label} Drill`,
      enabled: true,
      kind: 'drill',
      target,
      drill: {
        toolDiameter: defaultPocketConfig.toolDiameter,
        ...(defaultPocketConfig.toolNumber !== undefined
          ? { toolNumber: defaultPocketConfig.toolNumber }
          : {}),
        ...(elevationZ !== undefined ? { surfaceZ: elevationZ } : {}),
        depth: Math.max(1, Math.abs(jobDefaults.cutZ) || 6),
        retractZ: jobDefaults.safeZ,
        cycle: 'peck',
        peckDepth: 2,
        plungeFeed: jobDefaults.plungeFeedRate,
      },
    };
  }

  return {
    id,
    name: `${label} Contour`,
    enabled: true,
    kind: 'contour',
    target,
    contour: {
      cutSide: 'on',
      compMode: 'cam',
      ...(elevationZ !== undefined
        ? {
            topZ: elevationZ,
            ...(jobDefaults.cutZ >= elevationZ ? { cutZ: elevationZ - 2 } : {}),
          }
        : {}),
    },
  };
}

/**
 * Moves a CAM operation one step earlier (`'up'`) or later (`'down'`) in execution order.
 */
export function moveCamOperation(
  operations: readonly CamOperation[],
  opId: string,
  direction: 'up' | 'down',
): CamOperation[] {
  const idx = operations.findIndex((o) => o.id === opId);
  if (idx < 0) return [...operations];
  const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
  if (targetIdx < 0 || targetIdx >= operations.length) return [...operations];
  const next = [...operations];
  const [item] = next.splice(idx, 1);
  next.splice(targetIdx, 0, item!);
  return next;
}

/**
 * Duplicates a CAM operation immediately after the original with deep-cloned params.
 */
export function duplicateCamOperation(
  operations: readonly CamOperation[],
  opId: string,
  newId: string,
): { operations: CamOperation[]; duplicated: CamOperation | null } {
  const idx = operations.findIndex((o) => o.id === opId);
  if (idx < 0) return { operations: [...operations], duplicated: null };
  const orig = operations[idx]!;
  const clone: CamOperation = {
    ...orig,
    id: newId,
    name: `${orig.name} Copy`,
    ...(orig.pocket ? { pocket: { ...orig.pocket } } : {}),
    ...(orig.contour ? { contour: { ...orig.contour } } : {}),
    ...(orig.drill ? { drill: { ...orig.drill } } : {}),
    ...(orig.move
      ? { move: { waypoints: orig.move.waypoints.map((wp) => ({ ...wp })) } }
      : {}),
  };
  const next = [...operations];
  next.splice(idx + 1, 0, clone);
  return { operations: next, duplicated: clone };
}

/**
 * Updates an operation's target geometry and automatically clears stale geometry-dependent
 * contour overrides (`startHint` and `approachPoint`) so switching targets cannot leave
 * far-away manual approach points behind.
 */
export function updateCamOperationTarget(
  op: CamOperation,
  target: CamOperationTarget,
): CamOperation {
  if (!op.contour) return { ...op, target };
  const { startHint: _s, approachPoint: _a, ...restContour } = op.contour;
  return { ...op, target, contour: restContour };
}

/**
 * Applies a mill cutting preset to a Pocket or Contour operation.
 */
export function applyPresetToCamOperation(
  op: CamOperation,
  preset: MillCuttingPreset,
  fallbackPocketConfig: CamOperationPocketParams,
): CamOperation {
  const spindlePatch =
    preset.spindleSpeed > 0 ? { spindleSpeed: preset.spindleSpeed } : {};
  if (op.kind === 'pocket') {
    const basePocket = op.pocket ?? fallbackPocketConfig;
    return {
      ...op,
      presetId: preset.id,
      ...spindlePatch,
      pocket: {
        ...basePocket,
        toolDiameter: preset.toolDiameter,
        ...(preset.toolNumber !== undefined ? { toolNumber: preset.toolNumber } : {}),
        feed: preset.feedRate,
        plungeFeed: preset.plungeFeed,
        stepDown: preset.stepDown,
        stepOverPct: preset.stepOverPct,
        clockwise: preset.clockwise ?? false,
        finishAllowance: preset.finishAllowance ?? 0,
      },
    };
  }
  const baseContour = op.contour ?? {};
  return {
    ...op,
    presetId: preset.id,
    ...spindlePatch,
    contour: {
      ...baseContour,
      toolDiameter: preset.toolDiameter,
      ...(preset.toolNumber !== undefined ? { toolNumber: preset.toolNumber } : {}),
      feed: preset.feedRate,
      clockwise: preset.clockwise ?? false,
    },
  };
}

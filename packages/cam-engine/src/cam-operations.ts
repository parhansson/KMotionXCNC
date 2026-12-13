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

/**
 * Collects all segment IDs belonging to an `IgmGroupObject` (recursively across nested sub-groups).
 */
function collectGroupSegmentIds(layer: IgmDocument['layers'][number], rootGroupId: string): string[] {
  const groups = layer.groups ?? [];
  const memberGroupIds = new Set<string>([rootGroupId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const g of groups) {
      if (g.parentGroupId && memberGroupIds.has(g.parentGroupId) && !memberGroupIds.has(g.id)) {
        memberGroupIds.add(g.id);
        grew = true;
      }
    }
  }
  const memberShapeIds = new Set<string>();
  for (const sh of layer.shapes ?? []) {
    if (sh.groupId && memberGroupIds.has(sh.groupId)) {
      memberShapeIds.add(sh.id);
    }
  }
  const ids: string[] = [];
  for (const seg of layer.segments) {
    if (!seg.id) continue;
    if (
      (seg.groupId && memberGroupIds.has(seg.groupId)) ||
      (seg.shapeId && memberShapeIds.has(seg.shapeId))
    ) {
      ids.push(seg.id);
    }
  }
  return ids;
}

/**
 * Builds the most semantic `CamOperationTarget` (hierarchical `IgmGroupObject`, parametric
 * `IgmShapeObject`, explicit `segments`, or fallback `layer`) and a human-readable label
 * from the current selection in a headless-compatible way.
 */
export function buildCamTargetFromSelection(
  doc: IgmDocument,
  selectedIds: ReadonlySet<string>,
  fallbackLayerId?: string,
): { target: CamOperationTarget; label: string } {
  if (selectedIds.size > 0) {
    // 1. Check if selection exactly matches one or more complete IgmGroupObjects
    const matchedGroups: Array<{ id: string; name: string }> = [];
    const coveredByGroups = new Set<string>();
    for (const layer of doc.layers) {
      const groups = layer.groups ?? [];
      if (groups.length === 0) continue;
      const fullySelected = new Set<string>();
      const segsByGroup = new Map<string, string[]>();
      for (const g of groups) {
        const gSegs = collectGroupSegmentIds(layer, g.id);
        segsByGroup.set(g.id, gSegs);
        if (gSegs.length > 0 && gSegs.every((id) => selectedIds.has(id))) {
          fullySelected.add(g.id);
        }
      }
      const groupById = new Map(groups.map((g) => [g.id, g]));
      for (const gId of fullySelected) {
        let ancestor = groupById.get(gId)?.parentGroupId;
        let hasSelectedAncestor = false;
        const seen = new Set<string>([gId]);
        while (ancestor && !seen.has(ancestor)) {
          seen.add(ancestor);
          if (fullySelected.has(ancestor)) {
            hasSelectedAncestor = true;
            break;
          }
          ancestor = groupById.get(ancestor)?.parentGroupId;
        }
        if (!hasSelectedAncestor) {
          const gObj = groupById.get(gId)!;
          matchedGroups.push({ id: gObj.id, name: gObj.name });
          for (const sId of segsByGroup.get(gId) ?? []) coveredByGroups.add(sId);
        }
      }
    }
    if (matchedGroups.length > 0 && coveredByGroups.size === selectedIds.size) {
      const label =
        matchedGroups.length === 1
          ? matchedGroups[0]!.name
          : `${matchedGroups.length} Groups`;
      return {
        target: { type: 'shapes', shapeIds: matchedGroups.map((g) => g.id) },
        label,
      };
    }

    // 2. Check if all selected segments belong to one or more IgmShapeObjects / shapeId groups
    const shapeIds = new Set<string>();
    let allBelongToShapes = true;
    for (const layer of doc.layers) {
      for (const seg of layer.segments) {
        if (!seg.id || !selectedIds.has(seg.id)) continue;
        if (seg.shapeId) shapeIds.add(seg.shapeId);
        else allBelongToShapes = false;
      }
    }
    if (allBelongToShapes && shapeIds.size > 0) {
      const ids = Array.from(shapeIds);
      const allShapes = doc.layers.flatMap((l) => l.shapes ?? []);
      const label =
        ids.length === 1
          ? (allShapes.find((s) => s.id === ids[0])?.name ?? 'Shape')
          : `${ids.length} Shapes`;
      return { target: { type: 'shapes', shapeIds: ids }, label };
    }

    // 3. Explicit segment list
    return {
      target: { type: 'segments', segmentIds: Array.from(selectedIds) },
      label: `Selection (${selectedIds.size})`,
    };
  }

  const targetLayer =
    (fallbackLayerId ? doc.layers.find((l) => l.id === fallbackLayerId) : undefined) ??
    doc.layers[0];
  return {
    target: { type: 'layer', layerId: targetLayer?.id ?? fallbackLayerId ?? '' },
    label: targetLayer?.name || targetLayer?.id || 'Layer',
  };
}

export interface CreatePresetFromOpOptions {
  id: string;
  name: string;
  material?: string;
  defaultToolDiameter?: number;
  jobDefaults: Pick<CamJobDefaults, 'feedRate' | 'plungeFeedRate' | 'spindleSpeed'>;
}

/**
 * Extracts a sanitized `MillCuttingPreset` from an existing `CamOperation` (headless-compatible).
 */
export function createPresetFromCamOperation(
  op: CamOperation,
  options: CreatePresetFromOpOptions,
): MillCuttingPreset {
  const defaultDia = options.defaultToolDiameter ?? 6;
  const p = op.pocket;
  const c = op.contour;
  const d = op.drill;
  const toolDiameter =
    op.kind === 'pocket'
      ? (p?.toolDiameter ?? defaultDia)
      : op.kind === 'drill'
        ? (d?.toolDiameter ?? defaultDia)
        : (c?.toolDiameter ?? defaultDia);
  const toolNumber =
    op.kind === 'pocket' ? p?.toolNumber : op.kind === 'drill' ? d?.toolNumber : c?.toolNumber;
  const feedRate =
    op.kind === 'pocket'
      ? (p?.feed ?? options.jobDefaults.feedRate ?? 400)
      : op.kind === 'drill'
        ? (d?.plungeFeed ?? options.jobDefaults.plungeFeedRate ?? 120)
        : (c?.feed ?? options.jobDefaults.feedRate ?? 400);
  const spindleSpeed =
    op.spindleSpeed !== undefined && op.spindleSpeed > 0
      ? op.spindleSpeed
      : options.jobDefaults.spindleSpeed && options.jobDefaults.spindleSpeed > 0
        ? options.jobDefaults.spindleSpeed
        : 12000;

  return {
    id: options.id,
    name: options.name.trim() || op.name || 'Custom Preset',
    material: options.material ?? 'Custom',
    toolDiameter: Math.max(0.1, toolDiameter),
    ...(toolNumber && toolNumber > 0 ? { toolNumber: Math.floor(toolNumber) } : {}),
    spindleSpeed: Math.max(0, spindleSpeed),
    feedRate: Math.max(1, feedRate),
    plungeFeed: Math.max(1, p?.plungeFeed ?? d?.plungeFeed ?? options.jobDefaults.plungeFeedRate ?? 120),
    stepDown: Math.max(0.05, p?.stepDown ?? 2),
    stepOverPct: Math.min(95, Math.max(5, p?.stepOverPct ?? 50)),
    clockwise: op.kind === 'pocket' ? Boolean(p?.clockwise) : Boolean(c?.clockwise),
    finishAllowance: Math.max(0, p?.finishAllowance ?? c?.finishAllowance ?? 0),
  };
}

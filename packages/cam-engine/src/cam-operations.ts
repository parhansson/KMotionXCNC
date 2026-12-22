import type {
  CamOperation,
  CamOperationPocketParams,
  CamOperationTarget,
  IgmDocument,
  IgmTool,
} from '@kmxcnc/igm';
import type { CuttingPreset, CuttingPresetProcessType } from './mill-presets';
import type { CamJobDefaults } from './cam-compiler';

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
  if (target.type === 'solid') return undefined;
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
  kind: 'pocket' | 'contour' | 'drill' | 'move' | 'helix';
  target: CamOperationTarget;
  label: string;
  doc: IgmDocument;
  jobDefaults: Required<Pick<CamJobDefaults, 'clearanceZ' | 'cutZ' | 'feedRate' | 'plungeFeedRate'>>;
  defaultPocketConfig: CamOperationPocketParams;
}

/**
 * Creates a new `CamOperation` with sensible defaults (including 2.5D `elevationZ` inheritance
 * for Pocket `surfaceZ` and Contour `topZ`/`cutZ`, and a safe lift waypoint for Move / Safe Transfer).
 */
export function createCamOperation(options: CreateCamOperationOptions): CamOperation {
  const { id, kind, target, label, doc, jobDefaults, defaultPocketConfig } = options;

  if (kind === 'helix') {
    return { id, name: label || 'Helix', enabled: true, kind,
      target,
      helix: { ...(target.type === 'segments' && !target.segmentIds.length
        ? { centerX: 0, centerY: 0, radius: 5 } : {}), startAngleDeg: 0, sweepDeg: 360,
        clockwise: false, startZ: 0, endZ: jobDefaults.cutZ, clearanceZ: jobDefaults.clearanceZ,
        feed: jobDefaults.feedRate } };
  }
  if (kind === 'move') {
    const safeLiftZ = Math.max(jobDefaults.clearanceZ, 15);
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
    ...(orig.helix ? { helix: { ...orig.helix } } : {}),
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
 * contour overrides (`startHint`, `approachPoint` and `exitPoint`) so switching targets cannot leave
 * far-away manual approach points behind.
 */
export function updateCamOperationTarget(
  op: CamOperation,
  target: CamOperationTarget,
): CamOperation {
  if (op.kind === 'helix' && op.helix) {
    const { centerX, centerY, radius, ...motion } = op.helix;
    return { ...op, target, helix: motion };
  }
  if (!op.contour) return { ...op, target };
  const { startHint: _s, approachPoint: _a, exitPoint: _e, ...restContour } = op.contour;
  if (restContour.leadOut?.mode === 'manual-exit') delete restContour.leadOut;
  return { ...op, target, contour: restContour };
}

/**
 * Applies a cutting preset (mill, laser, etc.) to a Pocket, Contour, or Drill operation.
 */
export function applyPresetToCamOperation(
  op: CamOperation,
  preset: CuttingPreset,
  fallbackPocketConfig: CamOperationPocketParams,
  overrideToolNumber?: number,
): CamOperation {
  const resolvedToolNumber = overrideToolNumber ?? preset.toolNumber;
  const coolantPatch = preset.coolant !== undefined ? { coolant: preset.coolant } : {};

  if (preset.processType === 'laser') {
    if (op.kind === 'pocket') {
      const basePocket = op.pocket ?? fallbackPocketConfig;
      return {
        ...op,
        presetId: preset.id,
        ...coolantPatch,
        pocket: {
          ...basePocket,
          ...(preset.toolDiameter > 0 ? { toolDiameter: preset.toolDiameter } : {}),
          ...(resolvedToolNumber !== undefined ? { toolNumber: resolvedToolNumber } : {}),
          feed: preset.feedRate,
          ...(preset.stepOverPct ? { stepOverPct: preset.stepOverPct } : {}),
        },
      };
    }
    if (op.kind === 'drill') {
      const baseDrill = op.drill ?? { depth: 1 };
      return {
        ...op,
        presetId: preset.id,
        ...coolantPatch,
        drill: {
          ...baseDrill,
          ...(preset.toolDiameter > 0 ? { toolDiameter: preset.toolDiameter } : {}),
          ...(resolvedToolNumber !== undefined ? { toolNumber: resolvedToolNumber } : {}),
          plungeFeed: preset.feedRate,
        },
      };
    }
    const baseContour = op.contour ?? {};
    return {
      ...op,
      presetId: preset.id,
      ...coolantPatch,
      contour: {
        ...baseContour,
        ...(preset.toolDiameter > 0 ? { toolDiameter: preset.toolDiameter } : {}),
        ...(resolvedToolNumber !== undefined ? { toolNumber: resolvedToolNumber } : {}),
        feed: preset.feedRate,
        ...(preset.passes && preset.passes >= 1 ? { passCount: Math.trunc(preset.passes) } : {}),
      },
    };
  }

  const spindlePatch =
    preset.spindleSpeed > 0 ? { spindleSpeed: preset.spindleSpeed } : {};
  if (op.kind === 'pocket') {
    const basePocket = op.pocket ?? fallbackPocketConfig;
    return {
      ...op,
      presetId: preset.id,
      ...spindlePatch,
      ...coolantPatch,
      pocket: {
        ...basePocket,
        toolDiameter: preset.toolDiameter,
        ...(resolvedToolNumber !== undefined ? { toolNumber: resolvedToolNumber } : {}),
        feed: preset.feedRate,
        plungeFeed: preset.plungeFeed,
        stepDown: preset.stepDown,
        stepOverPct: preset.stepOverPct,
        clockwise: preset.clockwise ?? false,
        finishAllowance: preset.finishAllowance ?? 0,
        ...(preset.entry !== undefined ? { entry: preset.entry } : {}),
      },
    };
  }
  if (op.kind === 'surface3d' && op.surface3d) {
    const dia = preset.toolDiameter > 0 ? preset.toolDiameter : op.surface3d.toolDiameter;
    const stepOver =
      preset.stepOverPct > 0
        ? Number(Math.max(0.15, (dia * preset.stepOverPct) / 100).toFixed(2))
        : op.surface3d.stepOverMm;
    return {
      ...op,
      presetId: preset.id,
      ...spindlePatch,
      ...coolantPatch,
      surface3d: {
        ...op.surface3d,
        toolDiameter: dia,
        ...(resolvedToolNumber !== undefined ? { toolNumber: resolvedToolNumber } : {}),
        feedRate: preset.feedRate,
        plungeFeed: preset.plungeFeed,
        stepDownMm: Math.max(0.25, preset.stepDown),
        stepOverMm: stepOver,
        ...(preset.finishAllowance !== undefined
          ? { finishAllowanceMm: preset.finishAllowance }
          : {}),
      },
    };
  }
  if (op.kind === 'drill') {
    const baseDrill = op.drill ?? { depth: 6 };
    return {
      ...op,
      presetId: preset.id,
      ...spindlePatch,
      ...coolantPatch,
      drill: {
        ...baseDrill,
        toolDiameter: preset.toolDiameter,
        ...(resolvedToolNumber !== undefined ? { toolNumber: resolvedToolNumber } : {}),
        plungeFeed: preset.plungeFeed,
        peckDepth: preset.peckDepth ?? preset.stepDown,
      },
    };
  }
  const baseContour = op.contour ?? {};
  return {
    ...op,
    presetId: preset.id,
    ...spindlePatch,
    ...coolantPatch,
    contour: {
      ...baseContour,
      toolDiameter: preset.toolDiameter,
      ...(resolvedToolNumber !== undefined ? { toolNumber: resolvedToolNumber } : {}),
      feed: preset.feedRate,
      plungeFeed: preset.plungeFeed,
      clockwise: preset.clockwise ?? false,
      finishAllowance: preset.finishAllowance ?? 0,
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
  processType?: CuttingPresetProcessType;
  tool?: IgmTool;
  defaultToolDiameter?: number;
  jobDefaults: Pick<CamJobDefaults, 'feedRate' | 'plungeFeedRate' | 'spindleSpeed'>;
}

/**
 * Extracts a sanitized `CuttingPreset` from an existing `CamOperation` (headless-compatible).
 */
export function createPresetFromCamOperation(
  op: CamOperation,
  options: CreatePresetFromOpOptions,
): CuttingPreset {
  const processType: CuttingPresetProcessType = options.processType ?? 'mill';
  const defaultDia = options.defaultToolDiameter ?? (processType === 'laser' ? 0.2 : 6);
  const p = op.pocket;
  const c = op.contour;
  const d = op.drill;
  const s3d = op.surface3d;
  const toolDiameter =
    options.tool?.diameter && options.tool.diameter > 0
      ? options.tool.diameter
      : op.kind === 'pocket'
        ? (p?.toolDiameter ?? defaultDia)
        : op.kind === 'drill'
          ? (d?.toolDiameter ?? defaultDia)
          : op.kind === 'surface3d'
            ? (s3d?.toolDiameter ?? defaultDia)
            : (c?.toolDiameter ?? defaultDia);
  const toolNumber =
    op.kind === 'pocket'
      ? p?.toolNumber
      : op.kind === 'drill'
        ? d?.toolNumber
        : op.kind === 'surface3d'
          ? s3d?.toolNumber
          : c?.toolNumber;
  const feedRate =
    op.kind === 'pocket'
      ? (p?.feed ?? options.jobDefaults.feedRate ?? 400)
      : op.kind === 'drill'
        ? (d?.plungeFeed ?? options.jobDefaults.plungeFeedRate ?? 120)
        : op.kind === 'surface3d'
          ? (s3d?.feedRate ?? options.jobDefaults.feedRate ?? 600)
          : (c?.feed ?? options.jobDefaults.feedRate ?? 400);

  if (processType === 'laser') {
    return {
      id: options.id,
      name: options.name.trim() || op.name || 'Custom Laser Preset',
      material: options.material ?? 'Custom',
      processType: 'laser',
      toolDiameter: Math.max(0.05, toolDiameter),
      ...(toolNumber && toolNumber > 0 ? { toolNumber: Math.floor(toolNumber) } : {}),
      feedRate: Math.max(1, feedRate),
      ...(op.coolant !== undefined ? { coolant: op.coolant } : {}),
      spindleSpeed: 0,
      plungeFeed: 120,
      stepDown: 1,
      stepOverPct: Math.min(95, Math.max(5, p?.stepOverPct ?? 50)),
      laserPpi: options.tool?.laserPpi ?? 300,
      laserPowerPct: options.tool?.laserPowerPct ?? 100,
      passes: Math.max(1, Math.trunc(c?.passCount ?? 1)),
    };
  }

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
    processType,
    toolDiameter: Math.max(0.1, toolDiameter),
    ...(toolNumber && toolNumber > 0 ? { toolNumber: Math.floor(toolNumber) } : {}),
    ...(op.coolant !== undefined ? { coolant: op.coolant } : {}),
    spindleSpeed: Math.max(0, spindleSpeed),
    feedRate: Math.max(1, feedRate),
    plungeFeed: Math.max(
      1,
      p?.plungeFeed ??
        c?.plungeFeed ??
        d?.plungeFeed ??
        s3d?.plungeFeed ??
        options.jobDefaults.plungeFeedRate ??
        120,
    ),
    stepDown: Math.max(0.05, p?.stepDown ?? s3d?.stepDownMm ?? 2),
    stepOverPct: Math.min(
      95,
      Math.max(
        5,
        p?.stepOverPct ??
          (s3d && toolDiameter > 0 ? Math.round((s3d.stepOverMm / toolDiameter) * 100) : 50),
      ),
    ),
    clockwise: op.kind === 'pocket' ? Boolean(p?.clockwise) : Boolean(c?.clockwise),
    finishAllowance: Math.max(0, p?.finishAllowance ?? c?.finishAllowance ?? s3d?.finishAllowanceMm ?? 0),
    ...(p?.entry !== undefined ? { entry: p.entry } : {}),
    ...(d?.peckDepth !== undefined && d.peckDepth > 0 ? { peckDepth: d.peckDepth } : {}),
  };
}

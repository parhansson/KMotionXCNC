import {
  computeBounds,
  centerPlungeWarning,
  ensureSegmentIds,
  undercutHead,
  type CamOperation,
  type CamOperationContourParams,
  type CamOperationDrillParams,
  type CamOperationTarget,
  type IgmCycleSpec,
  type IgmDocument,
  type IgmLayer,
  type IgmSegment,
  type IgmTool,
  type IgmProjectJobDefaults,
} from '@kmxcnc/igm';
import { resolveJobDefaults, resolveOperationCutting, withResolvedCutting } from './cutting-conditions';
import { canUseJobTool, withJobTool } from './machining-data';
import type { CompiledCamLayer } from './cam-to-program';
import { helixError, helixSegments, resolveHelix, type Helix } from './helix';
import type { ContourLeadPreview } from './contour-lead';
import { applyContourLayerOp } from './contour-op';
import { generateDrillToolpath } from './drill-op';
import { generateContourPocket, type ContourPocketOptions } from './pocket-2d';
import { detectSemanticPocketCycle } from './pocket-detect';

const EPS = 1e-6;

export type CamJobDefaults = IgmProjectJobDefaults;

export interface CompileCamOperationsResult {
  document: IgmDocument;
  warnings: string[];
  warningsByOpId: Record<string, string[]>;
  previewsByOpId: Record<string, ContourLeadPreview[]>;
  /** Resolved tool (explicit or auto-allocated) keyed by operation ID. */
  resolvedToolsByOpId: Record<string, IgmTool>;
  /** Sorted list of tool numbers actually referenced by enabled operations. */
  usedToolNumbers: number[];
}

/**
 * Resolves a `CamOperationTarget` (`layer`, `shapes`, or `segments`) against
 * the visible CAD layers of `doc`, returning the matching 2D segments.
 */
export function resolveOperationSegments(
  doc: IgmDocument,
  target: CamOperationTarget,
): IgmSegment[] {
  const isMachinableLayer = (l: IgmLayer) => l.visible && l.role !== 'reference';
  if (target.type === 'layer') {
    const layer = doc.layers.find((l) => l.id === target.layerId && isMachinableLayer(l));
    return layer ? [...layer.segments] : [];
  }
  if (target.type === 'shapes') {
    const idSet = new Set(target.shapeIds);
    if (idSet.size === 0) return [];
    const out: IgmSegment[] = [];
    for (const layer of doc.layers) {
      if (!isMachinableLayer(layer)) continue;

      // Expand any targeted IgmGroupObject IDs recursively through parentGroupId
      const matchedGroupIds = new Set<string>();
      const layerGroups = layer.groups ?? [];
      for (const g of layerGroups) {
        if (idSet.has(g.id)) matchedGroupIds.add(g.id);
      }
      if (matchedGroupIds.size > 0) {
        let grew = true;
        while (grew) {
          grew = false;
          for (const g of layerGroups) {
            if (g.parentGroupId && matchedGroupIds.has(g.parentGroupId) && !matchedGroupIds.has(g.id)) {
              matchedGroupIds.add(g.id);
              grew = true;
            }
          }
        }
      }

      // Collect shapeIds belonging to any matched group (in addition to directly targeted shapeIds)
      const matchedShapeIds = new Set<string>(idSet);
      if (matchedGroupIds.size > 0) {
        for (const sh of layer.shapes ?? []) {
          if (sh.groupId && matchedGroupIds.has(sh.groupId)) {
            matchedShapeIds.add(sh.id);
          }
        }
      }

      for (const seg of layer.segments) {
        if (
          (seg.shapeId && matchedShapeIds.has(seg.shapeId)) ||
          (seg.groupId && matchedGroupIds.has(seg.groupId))
        ) {
          out.push(seg);
        }
      }
    }
    return out;
  }
  if (target.type === 'solid') return [];
  const segSet = new Set(target.segmentIds);
  if (segSet.size === 0) return [];
  const out: IgmSegment[] = [];
  for (const layer of doc.layers) {
    if (!isMachinableLayer(layer)) continue;
    for (const seg of layer.segments) {
      if (seg.id && segSet.has(seg.id)) out.push(seg);
    }
  }
  return out;
}

import {
  generateSurface3dIgm,
  supportsSurfaceTool,
  type Surface3dMeshInput,
} from './surface-3d';

const surface3dSegmentCache = new WeakMap<Float32Array, Map<string, IgmSegment[]>>();

function getCachedSurface3dSegments(
  mesh: Surface3dMeshInput,
  params: NonNullable<CamOperation['surface3d']>,
  layerId: string,
  stockTopZ: number,
  clearanceZ: number,
  toolNumber?: number,
  tipAngleDeg?: number,
): IgmSegment[] {
  let byKey = surface3dSegmentCache.get(mesh.positions);
  if (!byKey) {
    byKey = new Map<string, IgmSegment[]>();
    surface3dSegmentCache.set(mesh.positions, byKey);
  }
  const key = JSON.stringify({ params, layerId, stockTopZ, clearanceZ, toolNumber, tipAngleDeg });
  const hit = byKey.get(key);
  if (hit) return hit;

  const res = generateSurface3dIgm(mesh, {
    strategy: params.strategy,
    toolShape: params.toolShape,
    tipAngleDeg,
    toolDiameterMm: Math.max(0.5, params.toolDiameter || 6),
    cornerRadiusMm: params.cornerRadius,
    stepOverMm: Math.max(0.15, params.stepOverMm || 1.2),
    sampleStepMm: Math.max(0.15, params.sampleStepMm || 0.8),
    stepDownMm: Math.max(0.25, params.stepDownMm || 2.0),
    finishAllowanceMm: Math.max(0, params.finishAllowanceMm ?? 0),
    angleDeg: params.angleDeg ?? 0,
    crossPass: Boolean(params.crossPass),
    stockTopZ,
    clearanceZ,
    faceIds: params.faceIds,
    layerId,
    toolNumber,
    feedRate: params.feedRate ?? 800,
    plungeFeedRate: params.plungeFeed ?? 200,
  });
  if (byKey.size > 24) byKey.clear();
  byKey.set(key, res.segments);
  return res.segments;
}

/**
 * Compiles an ordered list of `CamOperation`s against a CAD `IgmDocument`,
 * emitting one evaluated `IgmLayer` per enabled operation in exact execution order.
 *
 * The resulting `IgmDocument` is directly consumable by all postprocessors
 * (RS274, Heidenhain, ProtoTRAK, Laser), 3D Toolpath Preview, and Cut Sim.
 */
export function compileCamOperations(
  doc: IgmDocument,
  operations: readonly CamOperation[],
  jobDefaults?: CamJobDefaults,
  toolTable?: readonly IgmTool[],
  surface3dMesh?: Surface3dMeshInput | null,
): CompileCamOperationsResult {
  jobDefaults = resolveJobDefaults(jobDefaults ?? {});
  const jobTool = jobDefaults.setup?.tool?.data;
  const usesJobTool = operations.some(op => op.enabled && op.useJobTool && op.kind !== 'move');
  const originals = operations;
  operations = operations.map(op => withResolvedCutting(withJobTool(op, jobTool), jobDefaults));
  const warnings: string[] = [];
  const warningsByOpId: Record<string, string[]> = {};
  const previewsByOpId: Record<string, ContourLeadPreview[]> = {};
  let anyExecutable = false;
  const outLayers: IgmLayer[] = [];
  let hasPrevOp = false;
  let lastPos: { x: number; y: number; z: number } = {
    x: 0,
    y: 0,
    z: jobDefaults?.clearanceZ ?? 5,
  };

  const trackLastPos = (segs: readonly IgmSegment[], overrideZ?: number) => {
    const last = segs[segs.length - 1];
    if (last) {
      lastPos = {
        x: last.end.x,
        y: last.end.y,
        z: overrideZ !== undefined ? overrideZ : last.end.z,
      };
      hasPrevOp = true;
    }
  };

  const pushWarning = (opId: string, opName: string, msg: string) => {
    const formatted = `[${opName}] ${msg}`;
    warnings.push(formatted);
    (warningsByOpId[opId] ??= []).push(msg);
  };

  // --- Per-operation tool resolution ---
  const tableByNum = new Map<number, IgmTool>();
  for (const t of doc.tools ?? []) tableByNum.set(t.number, t);
  for (const t of toolTable ?? []) tableByNum.set(t.number, t);

  // Older projects could select a V-bit while retaining the previous ball
  // profile. Do not emit a partial job or relabel the physical tool.
  let incompatibleTool = false;
  for (const op of originals) {
    if (!op.enabled || op.kind === 'move') continue;
    if (op.useJobTool && (!jobTool || !canUseJobTool(op, jobTool))) {
      incompatibleTool = true;
      pushWarning(op.id, op.name, 'CAM stopped: select a compatible job tool or disable inheritance.');
    } else if (jobTool && !op.useJobTool) {
      const spec = op[op.kind];
      const explicitTool = tableByNum.get(jobTool.number);
      if (usesJobTool && spec?.toolNumber === jobTool.number &&
          ((spec.toolDiameter ?? explicitTool?.diameter) !== jobTool.diameter ||
            explicitTool?.type !== jobTool.type || explicitTool.length !== jobTool.length ||
            explicitTool.cornerRadius !== jobTool.cornerRadius)) {
        incompatibleTool = true;
        pushWarning(op.id, op.name, `CAM stopped: conflicting job tool T${jobTool.number}.`);
      }
      if (spec?.toolNumber !== jobTool.number &&
          Object.values(resolveOperationCutting(op, jobDefaults).sources).includes('job')) {
        pushWarning(op.id, op.name, 'Different tool: verify inherited job feeds and speeds.');
      }
    }
  }
  if (usesJobTool && jobTool) tableByNum.set(jobTool.number, jobTool);
  const undercuts = new Map<string, IgmTool>();
  const helices = new Map<string, Helix>();
  for (const op of operations) {
    if (!op.enabled || op.kind === 'move') continue;
    if (op.kind === 'helix') {
      const h = resolveHelix(op, resolveOperationSegments(doc, op.target));
      const error = h ? helixError(h) : 'Select one visible XY circle or arc for Helix.';
      if (h) helices.set(op.id, h);
      if (error) {
        incompatibleTool = true;
        pushWarning(op.id, op.name, `CAM stopped: ${error}`);
      }
      continue;
    }
    if (op.kind !== 'surface3d') {
      const spec = op.kind === 'pocket' ? op.pocket : op.kind === 'drill' ? op.drill : op.contour;
      const selected = spec?.toolNumber ? tableByNum.get(spec.toolNumber) : undefined;
      if ([spec?.toolType, selected?.type].some(type => type === 'tslot' || type === 'dovetail')) {
        try {
          if (!selected || !Number.isInteger(selected.number) || selected.number <= 0 || !undercutHead(selected)) {
            throw new RangeError('Select a project T-slot or dovetail tool with head and neck dimensions.');
          }
          undercuts.set(op.id, selected);
          pushWarning(op.id, op.name || op.id,
            `T${selected.number} ${selected.type}: check entry, neck clearance and exit in Cut Sim.`);
        } catch (error) {
          if (!(error instanceof RangeError)) throw error;
          incompatibleTool = true;
          pushWarning(op.id, op.name || op.id, `CAM stopped: ${error.message}`);
        }
      }
      continue;
    }
    if (!op.surface3d) continue;
    const { toolNumber, toolShape } = op.surface3d;
    const tool = toolNumber && toolNumber > 0 ? tableByNum.get(toolNumber) : undefined;
    if (tool && tool.type !== toolShape) {
      incompatibleTool = true;
      pushWarning(op.id, op.name || op.id,
        `CAM stopped: T${tool.number} is ${tool.type}, but the 3D surface requires ${toolShape}. ` +
        'Select a matching tool or choose Auto.');
    } else if (!supportsSurfaceTool(op.surface3d.strategy, toolShape)) {
      incompatibleTool = true;
      pushWarning(op.id, op.name || op.id, 'CAM stopped: V-bits require parallel finishing.');
    }
  }
  if (incompatibleTool) {
    const { tools: _tools, ...base } = doc;
    return {
      document: { ...base, executable: false, layers: [], bounds: computeBounds([]) },
      warnings, warningsByOpId, previewsByOpId, resolvedToolsByOpId: {}, usedToolNumbers: [],
    };
  }

  // A project-tool edit can leave a stale diameter/type on an operation.
  // Use one physical head for offsets, emitted tool definitions and preview,
  // without rewriting persisted operations or inferring a head from diameter.
  if (undercuts.size) operations = operations.map(op => {
    const tool = undercuts.get(op.id);
    if (!tool) return op;
    const spec = { toolType: tool.type, toolDiameter: tool.diameter };
    if (op.kind === 'pocket' && op.pocket) return { ...op, pocket: { ...op.pocket, ...spec } };
    if (op.kind === 'contour' && op.contour) return { ...op, contour: { ...op.contour, ...spec } };
    if (op.kind === 'drill' && op.drill) return { ...op, drill: { ...op.drill, ...spec } };
    return op;
  });

  const resolvedToolsMap = new Map<number, IgmTool>();
  const usedToolNums = new Set<number>();
  const explicitSeen = new Map<number, { diameter: number; opName: string }>();
  const distinctToolKeys = new Set<string>();

  const inferOpToolType = (op: CamOperation): IgmTool['type'] => {
    if (op.kind === 'helix') return op.helix?.toolType ??
      (op.helix?.toolNumber ? tableByNum.get(op.helix.toolNumber)?.type : undefined) ?? 'flat';
    if (op.kind === 'drill') return op.drill?.toolType ?? 'drill';
    if (op.kind === 'pocket') return op.pocket?.toolType ?? 'flat';
    if (op.kind === 'contour') return op.contour?.toolType ?? 'flat';
    if (op.kind === 'surface3d') return op.surface3d?.toolShape ?? 'flat';
    return 'flat';
  };

  for (const op of operations) {
    if (!op.enabled || op.kind === 'move') continue;
    const rawNum = op[op.kind]?.toolNumber;
    const rawDia = op[op.kind]?.toolDiameter;
    const explicitNum =
      rawNum !== undefined && Number.isFinite(rawNum) && rawNum > 0
        ? Math.floor(rawNum)
        : undefined;
    const opDia =
      rawDia !== undefined && Number.isFinite(rawDia) && rawDia > 0 ? rawDia : undefined;
    const tableTool = explicitNum !== undefined ? tableByNum.get(explicitNum) : undefined;
    const effectiveDia = opDia ?? (tableTool && tableTool.diameter > 0 ? tableTool.diameter : undefined);

    if (effectiveDia !== undefined) {
      const effType = tableTool?.type ?? inferOpToolType(op);
      distinctToolKeys.add(`${effType}:${effectiveDia.toFixed(3)}`);
    }

    if (explicitNum !== undefined) {
      usedToolNums.add(explicitNum);
      if (effectiveDia !== undefined) {
        const prev = explicitSeen.get(explicitNum);
        if (prev && Math.abs(prev.diameter - effectiveDia) > 0.01) {
          pushWarning(
            op.id,
            op.name || op.id,
            `Tool T${explicitNum} has conflicting diameters (${prev.diameter} mm on "${prev.opName}" vs ${effectiveDia} mm) — select a distinct tool number for each diameter.`,
          );
        } else if (!prev) {
          explicitSeen.set(explicitNum, { diameter: effectiveDia, opName: op.name || op.id });
          resolvedToolsMap.set(
            explicitNum,
            tableTool
              ? { ...tableTool, number: explicitNum, type: inferOpToolType(op), diameter: effectiveDia }
              : {
                  number: explicitNum,
                  type: inferOpToolType(op),
                  diameter: effectiveDia,
                  length: 0,
                  name: `T${explicitNum}`,
                },
          );
        }
      } else if (tableTool) {
        resolvedToolsMap.set(explicitNum, { ...tableTool });
      }
    }
  }

  const hasMultipleTools = distinctToolKeys.size >= 2;
  const autoToolByKey = new Map<string, number>();
  const resolvedToolNumByOpId = new Map<string, number>();

  const allocateFreeToolNum = (): number => {
    let n = 1;
    // Never collide with either already-used op tool numbers OR saved Project Tools!
    while (usedToolNums.has(n) || tableByNum.has(n)) n++;
    usedToolNums.add(n);
    return n;
  };

  for (const op of operations) {
    if (!op.enabled || op.kind === 'move') continue;
    const rawNum = op[op.kind]?.toolNumber;
    const explicitNum =
      rawNum !== undefined && Number.isFinite(rawNum) && rawNum > 0
        ? Math.floor(rawNum)
        : undefined;
    if (explicitNum !== undefined) continue;

    const rawDia = op[op.kind]?.toolDiameter;
    const opDia =
      rawDia !== undefined && Number.isFinite(rawDia) && rawDia > 0 ? rawDia : undefined;
    const isControllerComp =
      op.kind === 'contour' &&
      (op.contour?.cutSide ?? 'on') !== 'on' &&
      (op.contour?.compMode ?? 'cam') === 'controller';

    if (opDia !== undefined) {
      const opType = inferOpToolType(op);
      const key = `${opType}:${opDia.toFixed(3)}`;
      let assigned = autoToolByKey.get(key);
      if (assigned === undefined) {
        const matchedTable = toolTable?.find(
          (t) =>
            !explicitSeen.has(t.number) &&
            !usedToolNums.has(t.number) &&
            Math.abs(t.diameter - opDia) <= 0.05 &&
            t.type === opType,
        );
        assigned = matchedTable ? matchedTable.number : allocateFreeToolNum();
        usedToolNums.add(assigned);
        autoToolByKey.set(key, assigned);
        resolvedToolsMap.set(
          assigned,
          matchedTable
            ? { ...matchedTable, number: assigned, diameter: opDia }
            : {
                number: assigned,
                type: opType,
                diameter: opDia,
                length: 0,
                name: `T${assigned}`,
              },
        );
      }
      resolvedToolNumByOpId.set(op.id, assigned);
    }
  }

  for (const op of operations) {
    if (!op.enabled) continue;
    const opName = op.name || op.id;
    const opLayerMeta: Partial<Pick<CompiledCamLayer, 'spindleSpeed' | 'coolant'>> = {
      ...(op.spindleSpeed !== undefined && Number.isFinite(op.spindleSpeed) && op.spindleSpeed > 0
        ? { spindleSpeed: op.spindleSpeed }
        : {}),
      ...(op.coolant !== undefined ? { coolant: op.coolant } : {}),
    };

    if (op.kind === 'helix' && op.helix) {
      const h = { ...helices.get(op.id)!, toolNumber: op.helix.toolNumber ?? resolvedToolNumByOpId.get(op.id) };
      const segments = helixSegments(op.id, h, h.plungeFeed!);
      const layer: CompiledCamLayer = { id: op.id, name: opName, visible: true,
        segments, semanticHelix: h, ...opLayerMeta };
      outLayers.push(layer);
      trackLastPos(segments);
      anyExecutable = true;
      continue;
    }
    // On-the-fly 3D Surface CAM (Waterline Roughing / Parallel Finishing) directly from active 3D mesh
    if (op.kind === 'surface3d' && op.surface3d && op.target.type === 'solid') {
      if (!surface3dMesh) {
        pushWarning(op.id, opName, '3D Surface operation requires a loaded 3D STEP/STL model.');
        continue;
      }
      const stockTopZ =
        doc.stock?.type === 'box' ? Math.max(doc.stock.min.z, doc.stock.max.z) : 0;
      const clearanceZ = jobDefaults?.clearanceZ ?? stockTopZ + 5;
      const surfaceToolNum = op.surface3d.toolNumber ?? resolvedToolNumByOpId.get(op.id);
      const surfaceSegs = getCachedSurface3dSegments(
        surface3dMesh,
        op.surface3d,
        op.id,
        stockTopZ,
        clearanceZ,
        surfaceToolNum,
        surfaceToolNum ? resolvedToolsMap.get(surfaceToolNum)?.tipAngleDeg : undefined,
      );
      if (surfaceSegs.length === 0) {
        pushWarning(op.id, opName, '3D Surface generated 0 passes for the current model/parameters.');
        continue;
      }
      anyExecutable = true;
      trackLastPos(surfaceSegs, clearanceZ);
      const compiledLayer: CompiledCamLayer = {
        id: op.id,
        name: opName,
        visible: true,
        color: op.surface3d.strategy === 'waterline' ? '#fb923c' : '#22d3ee',
        segments: surfaceSegs,
        ...opLayerMeta,
      };
      outLayers.push(compiledLayer);
      hasPrevOp = true;
      continue;
    }

    // Explicit Move / Safe Transfer operation (does not require CAD target geometry)
    if (op.kind === 'move') {
      const waypoints = op.move?.waypoints ?? [];
      if (waypoints.length === 0) {
        pushWarning(op.id, opName, 'Move operation has no waypoints.');
        continue;
      }
      const moveSegs: IgmSegment[] = [];
      let cur = { ...lastPos };
      for (const wp of waypoints) {
        const next = {
          x: wp.x !== undefined && Number.isFinite(wp.x) ? wp.x : cur.x,
          y: wp.y !== undefined && Number.isFinite(wp.y) ? wp.y : cur.y,
          z: wp.z !== undefined && Number.isFinite(wp.z) ? wp.z : cur.z,
        };
        const feedRate = !wp.rapid
          ? wp.feed && wp.feed > 0
            ? wp.feed
            : jobDefaults?.feedRate
          : undefined;
        moveSegs.push({
          type: 'line',
          kind: wp.rapid ? 'rapid' : 'cut',
          start: { ...cur },
          end: { ...next },
          comp: 'none',
          layer: op.id,
          ...(feedRate !== undefined ? { feedRate } : {}),
        });
        cur = next;
      }
      if (moveSegs.length > 0) {
        anyExecutable = true;
        trackLastPos(moveSegs);
        outLayers.push({
          id: op.id,
          name: opName,
          visible: true,
          segments: moveSegs,
        });
      }
      continue;
    }

    const targetSegments = resolveOperationSegments(doc, op.target);

    if (targetSegments.length === 0) {
      pushWarning(op.id, opName, 'Target has no visible geometry.');
      continue;
    }

    const autoToolNum = resolvedToolNumByOpId.get(op.id);

    if (op.kind === 'pocket' && op.pocket) {
      const pocketOpts: ContourPocketOptions = {
        ...op.pocket,
        ...(autoToolNum !== undefined && !op.pocket.toolNumber ? { toolNumber: autoToolNum } : {}),
        ...(op.pocket.clearanceZ === undefined && jobDefaults?.clearanceZ !== undefined
          ? { clearanceZ: jobDefaults.clearanceZ }
          : {}),
        ...(hasPrevOp ? { initialPos: { ...lastPos } } : {}),
      };
      const res = generateContourPocket(targetSegments, pocketOpts, op.id);
      for (const w of res.warnings) {
        pushWarning(op.id, opName, w);
      }
      if (res.segments.length > 0) {
        anyExecutable = true;
        trackLastPos(res.segments);
        const detectedCycle =
          res.islandCount === 0 && res.loopCount === 1
            ? detectSemanticPocketCycle(targetSegments, pocketOpts)
            : undefined;
        outLayers.push({
          id: op.id,
          name: opName,
          visible: true,
          ...opLayerMeta,
          ...(op.pocket.clearanceZ !== undefined ? { clearanceZ: op.pocket.clearanceZ } : {}),
          ...(detectedCycle ? { semanticCycle: detectedCycle } : {}),
          segments: res.segments,
        });
      }
      continue;
    }

    if (op.kind === 'drill') {
      const drillParams: CamOperationDrillParams = {
        depth: 6,
        cycle: 'peck',
        peckDepth: 2,
        ...op.drill,
        ...(autoToolNum !== undefined && !op.drill?.toolNumber ? { toolNumber: autoToolNum } : {}),
      };
      const res = generateDrillToolpath(
        targetSegments,
        drillParams,
        op.id,
        jobDefaults,
        hasPrevOp ? { ...lastPos } : undefined,
      );
      for (const w of res.warnings) {
        pushWarning(op.id, opName, w);
      }
      if (res.segments.length > 0) {
        anyExecutable = true;
        trackLastPos(res.segments);
        const surfZ = drillParams.surfaceZ ?? 0;
        const depthAbs = Math.max(0.05, Math.abs(drillParams.depth));
        const rawClrZ =
          drillParams.clearanceZ ?? jobDefaults?.clearanceZ ?? Math.max(surfZ + 5, 5);
        const defRetZ = rawClrZ > surfZ + 0.5 ? Math.min(rawClrZ, surfZ + 2) : surfZ + 2;
        const retZ = drillParams.retractZ ?? defRetZ;
        const feed =
          drillParams.plungeFeed && drillParams.plungeFeed > 0
            ? drillParams.plungeFeed
            : (jobDefaults?.plungeFeedRate ?? 120);
        const cycleMode = drillParams.cycle ?? 'peck';
        const peckStep = Math.max(0.1, Math.abs(drillParams.peckDepth ?? 2));
        const dwellSec = Math.max(0, drillParams.dwellSec ?? 0);
        const drillSemanticCycle: IgmCycleSpec =
          cycleMode === 'peck' && peckStep < depthAbs - EPS
            ? {
                kind: 'peck_drill',
                surfaceZ: { type: 'number', value: surfZ },
                depth: { type: 'number', value: -depthAbs },
                retractZ: { type: 'number', value: retZ },
                peckDepth: { type: 'number', value: peckStep },
                feed: { type: 'number', value: feed },
                retractMode: 'initial',
              }
            : {
                kind: 'drill',
                surfaceZ: { type: 'number', value: surfZ },
                depth: { type: 'number', value: -depthAbs },
                retractZ: { type: 'number', value: retZ },
                feed: { type: 'number', value: feed },
                ...(dwellSec > 0
                  ? { dwellSec: { type: 'number', value: dwellSec } }
                  : {}),
                retractMode: 'initial',
              };
        outLayers.push({
          id: op.id,
          name: opName,
          visible: true,
          ...opLayerMeta,
          ...(drillParams.clearanceZ !== undefined ? { clearanceZ: drillParams.clearanceZ } : {}),
          ...(res.holes.length > 0
            ? {
                semanticCycle: drillSemanticCycle,
                semanticCyclePositions: res.holes.map((h) => ({ x: h.x, y: h.y })),
              }
            : {}),
          segments: res.segments,
        });
      }
      continue;
    }

    // Contour
    const baseLayer: IgmLayer = {
      id: op.id,
      name: opName,
      visible: true,
      ...opLayerMeta,
      segments: targetSegments.map((s) => ({ ...s, layer: op.id })),
    };

    if (op.contour) {
      const effectiveContour: CamOperationContourParams =
        autoToolNum !== undefined && !op.contour.toolNumber
          ? { ...op.contour, toolNumber: autoToolNum }
          : op.contour;
      const res = applyContourLayerOp(
        baseLayer,
        effectiveContour,
        jobDefaults,
        hasPrevOp ? { ...lastPos } : undefined,
      );
      for (const w of res.warnings) {
        pushWarning(op.id, opName, w);
      }
      if (res.executable) anyExecutable = true;
      if (res.previews.length > 0) {
        previewsByOpId[op.id] = res.previews;
      }
      trackLastPos(
        res.layer.segments,
        res.executable ? undefined : (jobDefaults?.clearanceZ ?? 5),
      );
      const layer: CompiledCamLayer = { ...res.layer, plungeFeedRate: effectiveContour.plungeFeed };
      outLayers.push(layer);
      continue;
    }

    if (baseLayer.segments.some((s) => s.kind === 'cut')) {
      anyExecutable = true;
    }
    const surfaceToolNum =
      op.kind === 'surface3d'
        ? (op.surface3d?.toolNumber ?? resolvedToolNumByOpId.get(op.id))
        : undefined;
    const finalLayer =
      surfaceToolNum !== undefined
        ? {
            ...baseLayer,
            segments: baseLayer.segments.map((s) =>
              s.kind === 'cut' || s.kind === 'rapid' ? { ...s, toolNumber: surfaceToolNum } : s,
            ),
          }
        : baseLayer;
    trackLastPos(finalLayer.segments, jobDefaults?.clearanceZ ?? 5);
    outLayers.push(finalLayer);
  }

  const resolvedToolsByOpId: Record<string, IgmTool> = {};
  const activeUsedNums = new Set<number>();
  for (const op of operations) {
    if (!op.enabled || op.kind === 'move') continue;
    const rawNum = op[op.kind]?.toolNumber;
    const num =
      (rawNum !== undefined && Number.isFinite(rawNum) && rawNum > 0
        ? Math.floor(rawNum)
        : undefined) ?? resolvedToolNumByOpId.get(op.id);
    if (num !== undefined) {
      activeUsedNums.add(num);
      const t = resolvedToolsMap.get(num) ?? tableByNum.get(num);
      if (t) resolvedToolsByOpId[op.id] = t;
    }
  }

  for (const layer of outLayers) {
    const tool = undercuts.get(layer.id);
    if (!tool) continue;
    for (const move of layer.segments) {
      const warning = centerPlungeWarning(tool, move, doc.stock);
      if (warning) {
        pushWarning(layer.id, layer.name || layer.id, warning);
        break;
      }
    }
  }

  // Only include tools actually referenced by enabled operations or emitted segments in the
  // compiled document so postprocessors never emit unused TOOL DEFs from the project library.
  const compiledToolNums = new Set<number>(activeUsedNums);
  for (const layer of outLayers) {
    for (const seg of layer.segments) {
      if (seg.toolNumber !== undefined && seg.toolNumber > 0) {
        compiledToolNums.add(seg.toolNumber);
      }
    }
  }
  const compiledTools: IgmTool[] = [];
  for (const num of Array.from(compiledToolNums).sort((a, b) => a - b)) {
    const tool = resolvedToolsMap.get(num) ?? tableByNum.get(num);
    if (tool) compiledTools.push(tool);
  }

  const { tools: _projectTools, ...docWithoutTools } = doc;
  const nextDoc: IgmDocument = {
    ...docWithoutTools,
    executable: doc.executable || anyExecutable,
    layers: outLayers,
    bounds: computeBounds(outLayers),
    ...(compiledTools.length > 0 ? { tools: compiledTools } : {}),
  };

  return {
    document: ensureSegmentIds(nextDoc),
    warnings,
    warningsByOpId,
    previewsByOpId,
    resolvedToolsByOpId,
    usedToolNumbers: Array.from(activeUsedNums).sort((a, b) => a - b),
  };
}

import { ncTools } from './nc-tools';
import {
  computeBounds,
  ensureSegmentIds,
  type CamOperation,
  type IgmCycleSpec,
  type IgmDocument,
  type IgmDrillCycleSpec,
  type IgmLayer,
  type IgmParametricShape,
  type IgmProgram,
  type IgmSegment,
  type PendingTool,
  type RadiusCompMode,
} from '@kmxcnc/igm';
import { buildParametricPocketContour } from './pocket';
import { evalIgmExpr } from './program-evaluator';
import { suggestHelix } from './helix';

export interface ExtractCamFromIgmOptions {
  /** Reference top-of-stock Z in mm (defaults to `doc.stock.max.z` for box stock, else `0`). */
  topZ?: number;
  /**
   * Optional structured `IgmProgram` parsed from the same NC source (via `dialect.parseToProgram`).
   * When provided, native `rect_pocket`, `circ_pocket`, `slot`, `drill`, `peck_drill`, and
   * `bolt_circle` cycles are reconstructed directly as parametric `IgmShapeObject` / `PointSegment`
   * CAD features and `Pocket` / `Drill` CAM operations.
   */
  program?: IgmProgram;
}

export interface ExtractedCamProject {
  /** Original executable path when reconstruction would discard motion. */
  preservedPath?: boolean;
  /** Clean 2D layers on successful extraction; otherwise the unmodified source. */
  document: IgmDocument;
  /** Reconstructed CAM operations referencing the extracted CAD layers in execution order. */
  operations: CamOperation[];
  /** Extracted job defaults. */
  jobDefaults: {
    clearanceZ: number;
    cutZ: number;
    passCount: number;
    feedRate: number;
    plungeFeedRate: number;
  };
  /** Informational notes or warnings from extraction. */
  warnings: string[];
}

interface RawContourRun {
  segments: IgmSegment[];
  cutZ: number;
  toolNumber?: number;
  comp: RadiusCompMode;
  feed?: number;
  plungeFeed?: number;
  abovePartComp: boolean;
  signature: string;
}

interface RawDrillHole {
  x: number;
  y: number;
  minZ: number;
  pecks: number;
  toolNumber?: number;
  plungeFeed?: number;
}

const Z_EPS = 1e-3;
const XY_EPS = 1e-3;

function projectSegmentTo2D(seg: IgmSegment, layerId: string): IgmSegment {
  if (seg.type === 'line') {
    return {
      ...seg,
      kind: 'geometry',
      layer: layerId,
      comp: undefined,
      start: { x: seg.start.x, y: seg.start.y, z: 0 },
      end: { x: seg.end.x, y: seg.end.y, z: 0 },
    };
  }
  if (seg.type === 'arc') {
    return {
      ...seg,
      kind: 'geometry',
      layer: layerId,
      comp: undefined,
      start: { x: seg.start.x, y: seg.start.y, z: 0 },
      end: { x: seg.end.x, y: seg.end.y, z: 0 },
      center: { x: seg.center.x, y: seg.center.y },
    };
  }
  return { ...seg, kind: 'geometry', layer: layerId, comp: undefined };
}

function computeRunSignature(segs: readonly IgmSegment[]): string {
  if (segs.length === 0) return '';
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const s of segs) {
    minX = Math.min(minX, s.start.x, s.end.x);
    minY = Math.min(minY, s.start.y, s.end.y);
    maxX = Math.max(maxX, s.start.x, s.end.x);
    maxY = Math.max(maxY, s.start.y, s.end.y);
  }
  const r = (n: number) => Math.round(n * 20) / 20; // 0.05 mm grid
  const first = segs[0]!;
  const last = segs[segs.length - 1]!;
  return `${segs.length}:${r(minX)},${r(minY)},${r(maxX)},${r(maxY)}:${r(first.start.x)},${r(first.start.y)}:${r(last.end.x)},${r(last.end.y)}`;
}

/**
 * Extracts clean 2D CAD layers + editable 2.5D CAM operations (`Contour`, `Drill`)
 * from an executable NC `IgmDocument` (parsed from Heidenhain `.h`, RS274 `.ngc`, ProtoTRAK, etc.).
 *
 * Uses Z-height relative to `topZ` to separate air positioning / above-part comp activation
 * from actual cutting geometry, collapses identical repeated XY passes into `passCount`,
 * and creates separate layers for distinct Z-levels or tools.
 */
export function extractCamFromIgm(
  doc: IgmDocument,
  options: ExtractCamFromIgmOptions = {},
): ExtractedCamProject {
  const warnings: string[] = [];
  const topZ =
    options.topZ !== undefined
      ? options.topZ
      : doc.stock?.type === 'box'
        ? doc.stock.max.z
        : 0;

  const { tools, pendingTools } = ncTools(doc, options.program);
  doc = { ...doc, tools, pendingTools };
  const toolByNum = new Map<number, PendingTool>();
  for (const tool of [...tools, ...pendingTools]) toolByNum.set(tool.number, tool);

  // Extract native semantic cycles directly from `options.program` when provided, and
  // record their source line numbers so the heuristic pass below skips their expanded segments.
  const cycleSourceLines = new Set<number>();
  const programCycleLayers: IgmLayer[] = [];
  const programCycleOps: CamOperation[] = [];
  let pocketCounter = 0;
  let progDrillCounter = 0;

  if (options.program && options.program.main.length > 0) {
    const unitScale = options.program.units === 'in' ? 25.4 : 1;
    const params: Record<string, number> = {};
    let curX = 0;
    let curY = 0;
    let activeTool: number | undefined;

    interface PendingProgramDrillGroup {
      cycle: IgmDrillCycleSpec;
      toolNumber?: number;
      holes: Array<{ x: number; y: number }>;
    }
    let pendingDrill: PendingProgramDrillGroup | null = null;

    const flushProgramDrill = () => {
      if (!pendingDrill || pendingDrill.holes.length === 0) {
        pendingDrill = null;
        return;
      }
      progDrillCounter += 1;
      const layerId = `extracted-drill-cycle-${progDrillCounter}`;
      const tool = pendingDrill.toolNumber ? toolByNum.get(pendingDrill.toolNumber) : undefined;
      const holeDia = tool?.diameter;
      const c = pendingDrill.cycle;
      const surfZ = evalIgmExpr(c.surfaceZ, params) * unitScale;
      const depthAbs = Math.max(0.1, Math.abs(evalIgmExpr(c.depth, params) * unitScale));
      const retZ = evalIgmExpr(c.retractZ, params) * unitScale;
      const feed = Math.max(1, Math.abs(evalIgmExpr(c.feed, params) * unitScale));
      const peckDepth =
        c.kind === 'peck_drill'
          ? Math.max(0.1, Math.abs(evalIgmExpr(c.peckDepth, params) * unitScale))
          : undefined;
      const dwellSec =
        c.kind === 'drill' && c.dwellSec ? Math.max(0, evalIgmExpr(c.dwellSec, params)) : undefined;

      programCycleLayers.push({
        id: layerId,
        name: `Drill Points ${progDrillCounter} (Z${(surfZ - depthAbs).toFixed(1)})`,
        visible: true,
        segments: pendingDrill.holes.map((h) => ({
          type: 'point' as const,
          kind: 'geometry' as const,
          start: { x: h.x, y: h.y, z: 0 },
          end: { x: h.x, y: h.y, z: 0 },
          ...(holeDia ? { diameter: holeDia } : {}),
          layer: layerId,
        })),
      });

      programCycleOps.push({
        id: `op-extracted-drill-cycle-${progDrillCounter}`,
        name: `Drill ${progDrillCounter} (${pendingDrill.holes.length} hole${pendingDrill.holes.length === 1 ? '' : 's'})`,
        enabled: true,
        kind: 'drill',
        target: { type: 'layer', layerId },
        drill: {
          ...(pendingDrill.toolNumber !== undefined ? { toolNumber: pendingDrill.toolNumber } : {}),
          ...(holeDia ? { toolDiameter: holeDia } : {}),
          surfaceZ: surfZ,
          depth: depthAbs,
          retractZ: retZ,
          cycle: c.kind === 'peck_drill' ? 'peck' : 'simple',
          ...(peckDepth !== undefined ? { peckDepth } : {}),
          ...(dwellSec !== undefined && dwellSec > 0 ? { dwellSec } : {}),
          plungeFeed: feed,
        },
      });
      pendingDrill = null;
    };

    const addDrillHoles = (cycle: IgmDrillCycleSpec, holes: Array<{ x: number; y: number }>) => {
      const keyOf = (c: IgmDrillCycleSpec) =>
        `${c.kind}:${evalIgmExpr(c.surfaceZ, params).toFixed(3)}:${evalIgmExpr(c.depth, params).toFixed(3)}:${evalIgmExpr(c.retractZ, params).toFixed(3)}:${evalIgmExpr(c.feed, params).toFixed(2)}:${c.kind === 'peck_drill' ? evalIgmExpr(c.peckDepth, params).toFixed(3) : ''}`;
      if (
        pendingDrill &&
        pendingDrill.toolNumber === activeTool &&
        keyOf(pendingDrill.cycle) === keyOf(cycle)
      ) {
        pendingDrill.holes.push(...holes);
      } else {
        flushProgramDrill();
        pendingDrill = { cycle, toolNumber: activeTool, holes: [...holes] };
      }
    };

    const pushPocketCycle = (
      shape: IgmParametricShape,
      shapeLabel: string,
      cycle: Extract<IgmCycleSpec, { kind: 'rect_pocket' | 'circ_pocket' | 'slot' }>,
    ) => {
      flushProgramDrill();
      pocketCounter += 1;
      const layerId = `extracted-pocket-${pocketCounter}`;
      const shapeId = `shape-extracted-pocket-${pocketCounter}`;
      const tool = activeTool ? toolByNum.get(activeTool) : undefined;
      const cycleToolDia =
        'toolDiameter' in cycle && cycle.toolDiameter
          ? Math.abs(evalIgmExpr(cycle.toolDiameter, params) * unitScale)
          : undefined;
      const toolDia =
        (cycleToolDia && cycleToolDia > 0 ? cycleToolDia : undefined) ??
        tool?.diameter;
      const surfZ = evalIgmExpr(cycle.surfaceZ, params) * unitScale;
      const depthAbs = Math.max(0.1, Math.abs(evalIgmExpr(cycle.depth, params) * unitScale));
      const retZ = evalIgmExpr(cycle.retractZ, params) * unitScale;
      const stepDown = cycle.stepDown
        ? Math.max(0.1, Math.abs(evalIgmExpr(cycle.stepDown, params) * unitScale))
        : depthAbs;
      const feed = Math.max(1, Math.abs(evalIgmExpr(cycle.feed, params) * unitScale));
      const plungeFeed = cycle.plungeFeed
        ? Math.max(1, Math.abs(evalIgmExpr(cycle.plungeFeed, params) * unitScale))
        : Math.round(feed * 0.4);
      const finishAllowance =
        'finishAllowance' in cycle && cycle.finishAllowance
          ? Math.max(0, Math.abs(evalIgmExpr(cycle.finishAllowance, params) * unitScale))
          : 0;

      const contourSegs = buildParametricPocketContour(shape, layerId).map((s) => ({
        ...s,
        shapeId,
      }));
      programCycleLayers.push({
        id: layerId,
        name: `${shapeLabel} (Z${(surfZ - depthAbs).toFixed(1)})`,
        visible: true,
        shapes: [{ id: shapeId, name: shapeLabel, shape }],
        segments: contourSegs,
      });
      programCycleOps.push({
        id: `op-extracted-pocket-${pocketCounter}`,
        name: `Pocket ${pocketCounter}: ${shapeLabel}`,
        enabled: true,
        kind: 'pocket',
        target: { type: 'layer', layerId },
        pocket: {
          ...(activeTool !== undefined ? { toolNumber: activeTool } : {}),
          toolDiameter: toolDia ?? 0, // Required pocket field; unresolved until assignment.
          strategy: 'offset',
          surfaceZ: surfZ,
          depth: depthAbs,
          stepDown,
          stepOverPct: 50,
          retractZ: retZ,
          finishAllowance,
          clockwise: Boolean(cycle.clockwise),
          feed,
          plungeFeed,
        },
      });
    };

    for (const op of options.program.main) {
      if (op.type === 'param_assign') {
        params[String(op.target)] = evalIgmExpr(op.expr, params);
        continue;
      }
      if (op.type === 'tool_change') {
        flushProgramDrill();
        activeTool = typeof op.tool === 'number' ? op.tool : undefined;
        continue;
      }
      if (op.type === 'rapid' || op.type === 'linear' || op.type === 'arc') {
        if (op.axes.x) {
          const v = evalIgmExpr(op.axes.x.value, params) * unitScale;
          curX = op.axes.x.incremental ? curX + v : v;
        }
        if (op.axes.y) {
          const v = evalIgmExpr(op.axes.y.value, params) * unitScale;
          curY = op.axes.y.incremental ? curY + v : v;
        }
        continue;
      }
      if (op.type !== 'cycle') continue;

      if (op.sourceRef?.line !== undefined) {
        cycleSourceLines.add(op.sourceRef.line);
      }

      const c = op.cycle;
      if (c.kind === 'drill' || c.kind === 'peck_drill') {
        const hx = op.at?.x
          ? op.at.x.incremental
            ? curX + evalIgmExpr(op.at.x.value, params) * unitScale
            : evalIgmExpr(op.at.x.value, params) * unitScale
          : curX;
        const hy = op.at?.y
          ? op.at.y.incremental
            ? curY + evalIgmExpr(op.at.y.value, params) * unitScale
            : evalIgmExpr(op.at.y.value, params) * unitScale
          : curY;
        curX = hx;
        curY = hy;
        addDrillHoles(c, [{ x: hx, y: hy }]);
      } else if (c.kind === 'bolt_circle') {
        const cx = evalIgmExpr(c.centerX, params) * unitScale;
        const cy = evalIgmExpr(c.centerY, params) * unitScale;
        const r = Math.abs(evalIgmExpr(c.radius, params) * unitScale);
        const startDeg = evalIgmExpr(c.startAngleDeg, params);
        const count = Math.max(1, Math.round(evalIgmExpr(c.holeCount, params)));
        const stepDeg = c.angleStepDeg ? evalIgmExpr(c.angleStepDeg, params) : 360 / count;
        const holes: Array<{ x: number; y: number }> = [];
        for (let k = 0; k < count; k++) {
          const rad = ((startDeg + k * stepDeg) * Math.PI) / 180;
          holes.push({ x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) });
        }
        addDrillHoles(c.drill, holes);
      } else if (c.kind === 'rect_pocket') {
        const cx = evalIgmExpr(c.centerX, params) * unitScale;
        const cy = evalIgmExpr(c.centerY, params) * unitScale;
        const lx = Math.abs(evalIgmExpr(c.lengthX, params) * unitScale);
        const wy = Math.abs(evalIgmExpr(c.widthY, params) * unitScale);
        const cr = c.cornerRadius ? Math.max(0, evalIgmExpr(c.cornerRadius, params) * unitScale) : 0;
        pushPocketCycle(
          { kind: 'rect', centerX: cx, centerY: cy, lengthX: lx, widthY: wy, cornerRadius: cr },
          `Rect ${lx.toFixed(1)}×${wy.toFixed(1)}`,
          c,
        );
      } else if (c.kind === 'circ_pocket') {
        const cx = evalIgmExpr(c.centerX, params) * unitScale;
        const cy = evalIgmExpr(c.centerY, params) * unitScale;
        const dia = Math.abs(evalIgmExpr(c.radius, params) * unitScale) * 2;
        pushPocketCycle(
          { kind: 'circle', centerX: cx, centerY: cy, diameter: dia },
          `Circle Ø${dia.toFixed(1)}`,
          c,
        );
      } else if (c.kind === 'slot') {
        const cx = evalIgmExpr(c.centerX, params) * unitScale;
        const cy = evalIgmExpr(c.centerY, params) * unitScale;
        const length = Math.abs(evalIgmExpr(c.length, params) * unitScale);
        const width = Math.abs(evalIgmExpr(c.width, params) * unitScale);
        const angleDeg = c.angleDeg ? evalIgmExpr(c.angleDeg, params) : 0;
        pushPocketCycle(
          { kind: 'slot', centerX: cx, centerY: cy, length, width, angleDeg },
          `Slot ${length.toFixed(1)}×${width.toFixed(1)}`,
          c,
        );
      }
    }
    flushProgramDrill();
  }

  const allSegs = doc.layers
    .filter((l) => l.visible && l.role !== 'reference')
    .flatMap((l) => l.segments)
    .filter(
      (seg) =>
        !(
          cycleSourceLines.size > 0 &&
          seg.sourceRef?.line !== undefined &&
          cycleSourceLines.has(seg.sourceRef.line)
        ),
    );

  if (allSegs.length === 0 && programCycleOps.length === 0) {
    warnings.push('No visible toolpath segments found to extract.');
    return {
      document: { ...doc, executable: false, layers: [] },
      operations: [],
      jobDefaults: { clearanceZ: 5, cutZ: -1, passCount: 1, feedRate: 400, plungeFeedRate: 120 },
      warnings,
    };
  }

  // Global stats
  let maxAirZ = topZ + 5;
  let foundAirZ = false;
  const cutFeeds: number[] = [];
  const plungeFeeds: number[] = [];

  for (const seg of allSegs) {
    const dxy = Math.hypot(seg.end.x - seg.start.x, seg.end.y - seg.start.y);
    if (seg.kind === 'rapid' || seg.end.z > topZ + Z_EPS) {
      if (!foundAirZ || seg.end.z > maxAirZ) {
        maxAirZ = seg.end.z;
        foundAirZ = true;
      }
    }
    if (seg.kind === 'cut' && seg.feedRate && seg.feedRate > 0) {
      if (seg.type === 'line' && dxy <= XY_EPS && seg.end.z < seg.start.z - Z_EPS) {
        plungeFeeds.push(seg.feedRate);
      } else if ((seg.type === 'arc' || dxy > XY_EPS) && Math.min(seg.start.z, seg.end.z) < topZ - Z_EPS) {
        cutFeeds.push(seg.feedRate);
      }
    }
  }

  const clearanceZ = Math.round(Math.max(topZ + 2, Math.min(maxAirZ, topZ + 100)) * 100) / 100;
  const defaultFeed = cutFeeds[0] ?? 400;
  const defaultPlungeFeed = plungeFeeds[0] ?? Math.min(150, defaultFeed);

  // Inspect before air filtering: the first complete turn may end at stock top.
  // A 2D contour cannot express a continuous change of Z. Do not mix inferred
  // operations with a partial raw path: the compiler would omit the latter.
  if (allSegs.some(s => s.kind === 'cut' && s.type === 'arc' &&
      ((s.plane ?? 'XY') !== 'XY' || s.start.z !== s.end.z))) {
    const op = programCycleOps.length ? undefined : suggestHelix(allSegs, clearanceZ, options.program);
    const cuts = allSegs.filter(s => s.kind === 'cut');
    const first = cuts[0];
    if (op?.helix && first?.type === 'arc') {
      const start = { x: first.start.x, y: first.start.y, z: 0 };
      const last = cuts.at(-1)!.end;
      const end = op.helix.sweepDeg >= 360 - 1e-8 ? { ...start } : { x: last.x, y: last.y, z: 0 };
      const layers: IgmLayer[] = [{ id: 'helix', name: 'Helix', visible: true, segments: [{
        id: 'helix-arc', layer: 'helix', kind: 'geometry', type: 'arc', plane: 'XY',
        start, end, center: { x: first.center.x, y: first.center.y },
        clockwise: first.clockwise, sourceRef: first.sourceRef,
      }] }];
      return { document: { ...doc, executable: false, layers, bounds: computeBounds(layers) },
        operations: [op], warnings: [],
        jobDefaults: { clearanceZ, cutZ: op.helix.endZ, passCount: 1, feedRate: op.helix.feed ?? defaultFeed,
          plungeFeedRate: defaultPlungeFeed } };
    }
    return {
      preservedPath: true, document: doc, operations: [],
      jobDefaults: { clearanceZ, cutZ: -1, passCount: 1, feedRate: defaultFeed, plungeFeedRate: defaultPlungeFeed },
      warnings: ['Kept the complete NC path: 2D CAM extraction cannot preserve helical or non-XY arcs.'],
    };
  }

  // Segment stream -> ordered sequence of contour runs & drill holes
  type ExtractedItem =
    | { kind: 'contour'; run: RawContourRun }
    | { kind: 'drill'; hole: RawDrillHole };

  const items: ExtractedItem[] = [];
  let curRun: RawContourRun | null = null;
  let pendingPlunge: {
    x: number;
    y: number;
    z: number;
    toolNumber?: number;
    feed?: number;
  } | null = null;
  let abovePartCompActive = false;

  const flushRun = () => {
    if (curRun && curRun.segments.length > 0) {
      curRun.signature = computeRunSignature(curRun.segments);
      items.push({ kind: 'contour', run: curRun });
    }
    curRun = null;
  };

  const recordDrillPlunge = (p: NonNullable<typeof pendingPlunge>) => {
    // Merge consecutive pecks at the same XY hole
    const prev = items[items.length - 1];
    if (
      prev &&
      prev.kind === 'drill' &&
      prev.hole.toolNumber === p.toolNumber &&
      Math.hypot(prev.hole.x - p.x, prev.hole.y - p.y) <= 0.05
    ) {
      prev.hole.minZ = Math.min(prev.hole.minZ, p.z);
      prev.hole.pecks += 1;
      if (p.feed && !prev.hole.plungeFeed) prev.hole.plungeFeed = p.feed;
    } else {
      items.push({
        kind: 'drill',
        hole: {
          x: p.x,
          y: p.y,
          minZ: p.z,
          pecks: 1,
          toolNumber: p.toolNumber,
          plungeFeed: p.feed,
        },
      });
    }
  };

  for (const seg of allSegs) {
    const dxy = Math.hypot(seg.end.x - seg.start.x, seg.end.y - seg.start.y);
    const isAir =
      seg.kind === 'rapid' ||
      (seg.start.z >= topZ - Z_EPS && seg.end.z >= topZ - Z_EPS);

    if (isAir) {
      if (pendingPlunge) {
        recordDrillPlunge(pendingPlunge);
        pendingPlunge = null;
      }
      flushRun();
      if (seg.comp && seg.comp !== 'none') {
        abovePartCompActive = true;
      } else if (seg.comp === 'none') {
        abovePartCompActive = false;
      }
      continue;
    }

    // A full circle has zero endpoint displacement, not zero XY travel.
    if (seg.type !== 'arc' && dxy <= XY_EPS) {
      if (seg.end.z < seg.start.z - Z_EPS && seg.end.z < topZ - Z_EPS) {
        // Plunge down into material
        flushRun();
        pendingPlunge = {
          x: seg.end.x,
          y: seg.end.y,
          z: seg.end.z,
          toolNumber: seg.toolNumber,
          feed: seg.feedRate,
        };
      } else if (seg.end.z > seg.start.z + Z_EPS) {
        // Retract upward
        if (pendingPlunge) {
          recordDrillPlunge(pendingPlunge);
          pendingPlunge = null;
        }
        flushRun();
      }
      continue;
    }

    // Horizontal XY cutting move below topZ
    const segZ = Math.round(Math.min(seg.start.z, seg.end.z) * 100) / 100;
    const segComp: RadiusCompMode = seg.comp ?? 'none';
    const plungeFeedForRun = pendingPlunge?.feed;
    pendingPlunge = null; // XY cut started, so the plunge was a contour entry, not a drill hole

    const canAppend =
      curRun !== null &&
      curRun.toolNumber === seg.toolNumber &&
      curRun.comp === segComp &&
      Math.abs(curRun.cutZ - segZ) <= 0.02 &&
      Math.hypot(
        seg.start.x - curRun.segments[curRun.segments.length - 1]!.end.x,
        seg.start.y - curRun.segments[curRun.segments.length - 1]!.end.y,
      ) <= 0.1;

    if (!canAppend) {
      flushRun();
      curRun = {
        segments: [seg],
        cutZ: segZ,
        toolNumber: seg.toolNumber,
        comp: segComp,
        feed: seg.feedRate,
        plungeFeed: plungeFeedForRun,
        abovePartComp: abovePartCompActive && segComp !== 'none',
        signature: '',
      };
    } else {
      curRun!.segments.push(seg);
      if (!curRun!.feed && seg.feedRate) curRun!.feed = seg.feedRate;
    }
  }

  if (pendingPlunge) {
    recordDrillPlunge(pendingPlunge);
  }
  flushRun();

  // Build clean 2D CAD layers + CAM operations, collapsing multipass contour runs and grouping drill holes
  const outLayers: IgmLayer[] = [...programCycleLayers];
  const operations: CamOperation[] = [...programCycleOps];
  let contourCounter = 0;
  let drillCounter = 0;
  let globalMinCutZ = topZ - 1;
  let foundCutZ = false;

  let i = 0;
  while (i < items.length) {
    const item = items[i]!;

    if (item.kind === 'drill') {
      // Group consecutive drill holes with same toolNumber and similar depth
      const group: RawDrillHole[] = [item.hole];
      while (
        i + 1 < items.length &&
        items[i + 1]!.kind === 'drill' &&
        (items[i + 1] as { kind: 'drill'; hole: RawDrillHole }).hole.toolNumber ===
          item.hole.toolNumber &&
        Math.abs(
          (items[i + 1] as { kind: 'drill'; hole: RawDrillHole }).hole.minZ - item.hole.minZ,
        ) <= 0.05
      ) {
        i += 1;
        group.push((items[i] as { kind: 'drill'; hole: RawDrillHole }).hole);
      }

      drillCounter += 1;
      const layerId = `extracted-drill-${drillCounter}`;
      const tool = item.hole.toolNumber ? toolByNum.get(item.hole.toolNumber) : undefined;
      const holeDia = tool?.diameter;
      const depth = Math.max(0.1, Math.round((topZ - item.hole.minZ) * 100) / 100);
      const maxPecks = Math.max(...group.map((h) => h.pecks));

      outLayers.push({
        id: layerId,
        name: `Drill Holes ${drillCounter} (Z${item.hole.minZ})`,
        visible: true,
        segments: group.map((h) => ({
          type: 'point' as const,
          kind: 'geometry' as const,
          start: { x: h.x, y: h.y, z: 0 },
          end: { x: h.x, y: h.y, z: 0 },
          ...(holeDia ? { diameter: holeDia } : {}),
          layer: layerId,
        })),
      });

      operations.push({
        id: `op-extracted-drill-${drillCounter}`,
        name: `Drill ${drillCounter} (${group.length} hole${group.length === 1 ? '' : 's'})`,
        enabled: true,
        kind: 'drill',
        target: { type: 'layer', layerId },
        drill: {
          ...(item.hole.toolNumber !== undefined ? { toolNumber: item.hole.toolNumber } : {}),
          ...(holeDia ? { toolDiameter: holeDia } : {}),
          surfaceZ: topZ,
          depth,
          clearanceZ,
          cycle: maxPecks > 1 ? 'peck' : 'simple',
          ...(maxPecks > 1 ? { peckDepth: Math.round((depth / maxPecks) * 100) / 100 } : {}),
          plungeFeed: item.hole.plungeFeed ?? defaultPlungeFeed,
        },
      });

      if (!foundCutZ || item.hole.minZ < globalMinCutZ) {
        globalMinCutZ = item.hole.minZ;
        foundCutZ = true;
      }
      i += 1;
      continue;
    }

    // Contour run — collapse consecutive multipass runs with identical XY signature, tool, and comp
    const firstRun = item.run;
    let passCount = 1;
    let deepestZ = firstRun.cutZ;
    let bestFeed = firstRun.feed;
    let bestPlunge = firstRun.plungeFeed;

    while (i + 1 < items.length && items[i + 1]!.kind === 'contour') {
      const nextRun = (items[i + 1] as { kind: 'contour'; run: RawContourRun }).run;
      if (
        nextRun.signature === firstRun.signature &&
        nextRun.toolNumber === firstRun.toolNumber &&
        nextRun.comp === firstRun.comp &&
        nextRun.cutZ < deepestZ - 0.02
      ) {
        passCount += 1;
        deepestZ = nextRun.cutZ;
        if (!bestFeed && nextRun.feed) bestFeed = nextRun.feed;
        if (!bestPlunge && nextRun.plungeFeed) bestPlunge = nextRun.plungeFeed;
        i += 1;
      } else {
        break;
      }
    }

    contourCounter += 1;
    const layerId = `extracted-contour-${contourCounter}`;
    const tool = firstRun.toolNumber ? toolByNum.get(firstRun.toolNumber) : undefined;
    const projectedSegs = firstRun.segments.map((s) => projectSegmentTo2D(s, layerId));

    outLayers.push({
      id: layerId,
      name: `Contour ${contourCounter} (Z${deepestZ})`,
      visible: true,
      segments: projectedSegs,
    });

    const ctrlCutSide =
      firstRun.comp === 'left' || firstRun.comp === 'right' ? firstRun.comp : null;
    operations.push({
      id: `op-extracted-contour-${contourCounter}`,
      name: `Contour ${contourCounter} (Z${deepestZ})`,
      enabled: true,
      kind: 'contour',
      target: { type: 'layer', layerId },
      contour: {
        cutSide: ctrlCutSide ?? 'on',
        compMode: ctrlCutSide ? 'controller' : 'cam',
        ...(firstRun.toolNumber !== undefined ? { toolNumber: firstRun.toolNumber } : {}),
        ...(tool?.diameter ? { toolDiameter: tool.diameter } : {}),
        topZ,
        cutZ: deepestZ,
        clearanceZ,
        passCount,
        ...(bestFeed ? { feed: bestFeed } : {}),
        ...(bestPlunge ? { plungeFeed: bestPlunge } : {}),
        ...(ctrlCutSide && firstRun.abovePartComp ? { entryPlane: 'above-part' } : {}),
      },
    });

    if (!foundCutZ || deepestZ < globalMinCutZ) {
      globalMinCutZ = deepestZ;
      foundCutZ = true;
    }

    i += 1;
  }

  // Preserve any visible reference layers from the input document
  for (const refLayer of doc.layers) {
    if (refLayer.visible && refLayer.role === 'reference') {
      outLayers.push({ ...refLayer });
    }
  }

  const nextDoc: IgmDocument = ensureSegmentIds({
    ...doc,
    executable: false,
    layers: outLayers,
    bounds: computeBounds(outLayers),
  });

  return {
    document: nextDoc,
    operations,
    jobDefaults: {
      clearanceZ,
      cutZ: foundCutZ ? globalMinCutZ : -1,
      passCount: 1,
      feedRate: defaultFeed,
      plungeFeedRate: defaultPlungeFeed,
    },
    warnings,
  };
}

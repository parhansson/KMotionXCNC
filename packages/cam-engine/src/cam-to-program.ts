import { resolveJobDefaults } from './cutting-conditions';
import {
  flattenSegment,
  numExpr,
  type CamOperation,
  type IgmAxisExpr,
  type IgmCycleSpec,
  type IgmDocument,
  type IgmLayer,
  type IgmOp,
  type IgmProgram,
  type IgmSegment,
  type RadiusCompMode,
} from '@kmxcnc/igm';

/**
 * Internal CAM-compiled layer shape carrying transient machining metadata
 * between `compileCamOperations` and `compiledDocumentToProgram`.
 * Pure CAD `IgmLayer`s in `@kmxcnc/igm` do NOT carry these fields.
 */
export interface CompiledCamLayer extends IgmLayer {
  plungeFeedRate?: number;
  semanticHelix?: import('./helix').Helix;
  cutZ?: number;
  clearanceZ?: number;
  passCount?: number;
  spindleSpeed?: number;
  coolant?: 'off' | 'flood' | 'mist';
  arcFormat?: 'auto' | 'cartesian' | 'polar' | 'ijk' | 'r';
  semanticCycle?: IgmCycleSpec;
  semanticCyclePositions?: Array<{ x: number; y: number }>;
}

export interface CompiledCamDocument extends Omit<IgmDocument, 'layers'> {
  layers: CompiledCamLayer[];
}
import { computeContourPassDepths } from './contour-lead';
import { compileCamOperations, type CamJobDefaults } from './cam-compiler';
import type { PostProcessorParams } from './post-sdk';

const POS_EPS = 1e-4;

export interface CompileCamToProgramOptions {
  /** Program name placed in `IgmProgram.name`. */
  programName?: string;
  /** Keep explicit Z coordinates from executable CAM segments (default: `true`). */
  preserveExecutableZ?: boolean;
  /** Emit native `transform: mirror` ops in the program header/footer. */
  mirrorX?: boolean;
  mirrorY?: boolean;
  /**
   * When true (default), drill layers with `semanticCycle` + `semanticCyclePositions`
   * emit high-level `{ type: 'cycle' }` ops so dialects with `capabilities.cycles`
   * emit native G81/G83 or CYCL DEF 1/200 while others auto-lower via `lowerIgmProgram`.
   */
  emitSemanticDrillCycles?: boolean;
  /**
   * When true (default: false), pocket layers with `semanticCycle` emit high-level
   * `{ type: 'cycle' }` ops instead of the compiled XY/Z toolpath segments.
   */
  emitSemanticPocketCycles?: boolean;
  /** When true, arcs are linearized into `linear` ops (for controllers with `supportArcs: false`). */
  linearizeArcs?: boolean;
  /** Optional default tool number when a layer has no explicit `toolNumber` on its segments. */
  defaultToolNumber?: number;
  /**
   * Default arc output mode for `compiledDocumentToProgram`:
   * - `'auto'` (default): emit `pole` + `polar_arc` (`CP IPA`) for arcs carrying `polarHint`, cartesian `arc` otherwise.
   * - `'polar'`: emit `pole` + `polar_arc` (`CP IPA`) for all XY arcs (non-polar dialects auto-lower via `lowerIgmProgram`).
   * - `'cartesian'` / `'ijk'` / `'r'`: always emit cartesian `arc` ops.
   */
  arcFormat?: 'auto' | 'cartesian' | 'polar' | 'ijk' | 'r';
}

export interface CompileCamToProgramResult {
  program: IgmProgram;
  /** Compiled intermediate document (useful during transition for legacy callers). */
  compiledDocument: IgmDocument;
  warnings: ReturnType<typeof compileCamOperations>['warnings'];
}

function axisAbs(v: number): IgmAxisExpr {
  return { value: numExpr(Math.round(v * 10000) / 10000) };
}

function near(a: number, b: number): boolean {
  return Math.abs(a - b) <= POS_EPS;
}

/**
 * Converts an already-compiled (or raw 2D) `IgmDocument` into a clean, executable
 * `IgmProgram` with `operation_marker`, modal `tool_change`/`spindle`/`coolant`,
 * semantic `cycle` ops, and `rapid`/`linear`/`arc` motions.
 */
export function compiledDocumentToProgram(
  doc: IgmDocument | CompiledCamDocument,
  jobDefaults: CamJobDefaults = {},
  options: CompileCamToProgramOptions = {},
): IgmProgram {
  jobDefaults = resolveJobDefaults(jobDefaults);
  const clearanceZ = jobDefaults.clearanceZ ?? 5;
  const defaultCutZ = jobDefaults.cutZ ?? -1;
  const defaultPassCount = Math.max(1, Math.floor(jobDefaults.passCount ?? 1));
  const defaultFeed = jobDefaults.feedRate ?? 400;
  const defaultPlungeFeed = jobDefaults.plungeFeedRate ?? defaultFeed;
  let layerPlungeFeed: number | undefined;
  const defaultSpindle = jobDefaults.spindleSpeed ?? 0;
  const preserveExecutableZ = options.preserveExecutableZ ?? true;
  const emitSemanticDrillCycles = options.emitSemanticDrillCycles ?? true;
  const emitSemanticPocketCycles = options.emitSemanticPocketCycles ?? false;
  const linearizeArcs = options.linearizeArcs ?? false;
  const defaultArcFormat = options.arcFormat ?? 'auto';
  let activeLayerArcFormat: 'auto' | 'cartesian' | 'polar' | 'ijk' | 'r' = defaultArcFormat;

  const main: IgmOp[] = [
    { type: 'units', unit: doc.units },
    { type: 'plane', plane: 'XY' },
    { type: 'distance_mode', mode: 'absolute' },
  ];

  const mirrorAxes: Array<'x' | 'y'> = [];
  if (options.mirrorX) mirrorAxes.push('x');
  if (options.mirrorY) mirrorAxes.push('y');
  if (mirrorAxes.length > 0) {
    main.push({ type: 'transform', kind: 'mirror', axes: mirrorAxes });
  }

  let curX = 0;
  let curY = 0;
  let curZ = clearanceZ;
  let hasXY = false;
  let hasZ = false;
  let activeTool: number | undefined;
  let activeSpindle = 0;
  let spindleRunning = false;
  let activeCoolant: 'off' | 'flood' | 'mist' = 'off';
  let activeComp: RadiusCompMode = 'none';

  const emitRetractToSafeZ = (targetSafeZ = clearanceZ) => {
    if (!hasZ || curZ < targetSafeZ - POS_EPS) {
      if (activeComp !== 'none') {
        main.push({ type: 'radius_comp', mode: 'none' });
        activeComp = 'none';
      }
      main.push({ type: 'rapid', axes: { z: axisAbs(targetSafeZ) } });
      curZ = targetSafeZ;
      hasZ = true;
    }
  };

  const syncToolSpindleCoolant = (
    layerToolNum: number | undefined,
    layerSpindle: number | undefined,
    layerCoolant: 'off' | 'flood' | 'mist' | undefined,
  ) => {
    const desiredSpindle =
      layerSpindle !== undefined && layerSpindle > 0
        ? layerSpindle
        : defaultSpindle > 0
          ? defaultSpindle
          : activeSpindle;

    if (layerToolNum !== undefined && layerToolNum !== activeTool) {
      emitRetractToSafeZ();
      main.push({
        type: 'tool_change',
        tool: layerToolNum,
        ...(desiredSpindle > 0 ? { spindleSpeed: numExpr(desiredSpindle) } : {}),
      });
      activeTool = layerToolNum;
      if (desiredSpindle > 0) {
        activeSpindle = desiredSpindle;
        spindleRunning = true;
      }
    } else if (desiredSpindle > 0 && (!spindleRunning || desiredSpindle !== activeSpindle)) {
      main.push({ type: 'spindle', state: 'cw', speed: numExpr(desiredSpindle) });
      activeSpindle = desiredSpindle;
      spindleRunning = true;
    }

    const desiredCoolant = layerCoolant ?? 'off';
    if (desiredCoolant !== activeCoolant) {
      main.push({ type: 'coolant', mode: desiredCoolant });
      activeCoolant = desiredCoolant;
    }
  };

  const emitSegmentMotion = (seg: IgmSegment, zOverride?: number) => {
    const segComp: RadiusCompMode = seg.comp ?? 'none';

    if (seg.type === 'point') {
      return;
    }

    // Handle mid-layer tool changes (e.g. executable G-code documents with T1 -> T3 on one layer)
    if (seg.toolNumber !== undefined && seg.toolNumber > 0 && seg.toolNumber !== activeTool) {
      const desiredSpindle = defaultSpindle > 0 ? defaultSpindle : activeSpindle;
      main.push({
        type: 'tool_change',
        tool: seg.toolNumber,
        ...(desiredSpindle > 0 ? { spindleSpeed: numExpr(desiredSpindle) } : {}),
        ...(seg.sourceRef ? { sourceRef: seg.sourceRef } : {}),
      });
      activeTool = seg.toolNumber;
      if (desiredSpindle > 0) {
        activeSpindle = desiredSpindle;
        spindleRunning = true;
      }
    }

    if (seg.type === 'bezier' || seg.type === 'spline') {
      const flat = flattenSegment(seg, { toleranceMm: 0.05 });
      for (const line of flat) {
        emitSegmentMotion(line, zOverride);
      }
      return;
    }

    const sx = seg.start.x;
    const sy = seg.start.y;
    const sz = zOverride !== undefined ? zOverride : seg.start.z;
    const ex = seg.end.x;
    const ey = seg.end.y;
    const ez = zOverride !== undefined ? zOverride : seg.end.z;

    if (seg.kind === 'rapid') {
      const axes: Partial<Record<'x' | 'y' | 'z' | 'a' | 'b' | 'c', IgmAxisExpr>> = {};
      if (!hasXY || !near(ex, curX)) axes.x = axisAbs(ex);
      if (!hasXY || !near(ey, curY)) axes.y = axisAbs(ey);
      if (!hasZ || !near(ez, curZ)) axes.z = axisAbs(ez);
      if (seg.end.a !== undefined) axes.a = axisAbs(seg.end.a);
      if (seg.end.b !== undefined) axes.b = axisAbs(seg.end.b);
      if (seg.end.c !== undefined) axes.c = axisAbs(seg.end.c);
      if (Object.keys(axes).length > 0 || segComp !== activeComp) {
        main.push({
          type: 'rapid',
          axes,
          ...(segComp !== activeComp ? { comp: segComp } : {}),
          ...(seg.sourceRef ? { sourceRef: seg.sourceRef } : {}),
        });
        activeComp = segComp;
      }
      curX = ex;
      curY = ey;
      curZ = ez;
      hasXY = true;
      hasZ = true;
      return;
    }

    // Cut / geometry segment: if disconnected from current position, rapid over & plunge
    const disconnectedXY = !hasXY || !near(sx, curX) || !near(sy, curY);
    const disconnectedZ = !hasZ || !near(sz, curZ);

    if (disconnectedXY) {
      emitRetractToSafeZ();
      main.push({
        type: 'rapid',
        axes: { x: axisAbs(sx), y: axisAbs(sy) },
      });
      curX = sx;
      curY = sy;
      hasXY = true;
      // If we travelled above clearanceZ (e.g. after a Safe Transfer Move at Z=40), rapid down to clearanceZ first
      if (curZ > clearanceZ + POS_EPS && sz < clearanceZ - POS_EPS) {
        main.push({
          type: 'rapid',
          axes: { z: axisAbs(clearanceZ) },
        });
        curZ = clearanceZ;
        hasZ = true;
      }
      if (!near(sz, curZ)) {
        main.push({
          type: 'linear',
          axes: { z: axisAbs(sz) },
          feed: numExpr(layerPlungeFeed ?? defaultPlungeFeed),
        });
        curZ = sz;
        hasZ = true;
      }
    } else if (disconnectedZ) {
      main.push({
        type: 'linear',
        axes: { z: axisAbs(sz) },
        feed: numExpr(layerPlungeFeed ?? seg.feedRate ?? defaultPlungeFeed),
      });
      curZ = sz;
      hasZ = true;
    }

    const feed = seg.feedRate ?? defaultFeed;
    const compPatch = segComp !== activeComp ? { comp: segComp } : {};

    if (seg.type === 'line') {
      const axes: Partial<Record<'x' | 'y' | 'z' | 'a' | 'b' | 'c', IgmAxisExpr>> = {};
      if (!near(ex, curX)) axes.x = axisAbs(ex);
      if (!near(ey, curY)) axes.y = axisAbs(ey);
      if (!near(ez, curZ)) axes.z = axisAbs(ez);
      if (seg.end.a !== undefined) axes.a = axisAbs(seg.end.a);
      if (seg.end.b !== undefined) axes.b = axisAbs(seg.end.b);
      if (seg.end.c !== undefined) axes.c = axisAbs(seg.end.c);
      if (Object.keys(axes).length > 0 || segComp !== activeComp) {
        main.push({
          type: 'linear',
          axes,
          feed: numExpr(feed),
          ...compPatch,
          ...(seg.cornerFeature ? { cornerFeature: seg.cornerFeature } : {}),
          ...(seg.sourceRef ? { sourceRef: seg.sourceRef } : {}),
        });
        activeComp = segComp;
      }
      curX = ex;
      curY = ey;
      curZ = ez;
      hasXY = true;
      hasZ = true;
      return;
    }

    if (seg.type === 'arc') {
      if (linearizeArcs) {
        const flat = flattenSegment(seg, { toleranceMm: 0.05 });
        for (const line of flat) {
          emitSegmentMotion(line, zOverride);
        }
        return;
      }

      const plane = seg.plane ?? 'XY';
      const wantsPolar =
        plane === 'XY' &&
        !seg.cornerFeature &&
        (activeLayerArcFormat === 'polar' ||
          (activeLayerArcFormat === 'auto' && Boolean(seg.polarHint)));

      if (wantsPolar) {
        const startAng = Math.atan2(sy - seg.center.y, sx - seg.center.x);
        const endAng = Math.atan2(ey - seg.center.y, ex - seg.center.x);
        const isFull = Math.hypot(ex - sx, ey - sy) < 1e-4;
        let sweepDeg: number;
        if (isFull) {
          sweepDeg = 360;
        } else {
          let sweepRad = seg.clockwise ? startAng - endAng : endAng - startAng;
          if (sweepRad <= 0) sweepRad += Math.PI * 2;
          sweepDeg = (sweepRad * 180) / Math.PI;
        }
        const hint = seg.polarHint;
        const useAbs = activeLayerArcFormat === 'auto' && hint?.mode === 'absolute';
        const angleVal = useAbs
          ? Math.round(hint!.angleDeg * 1000) / 1000
          : (() => {
              const mag =
                activeLayerArcFormat === 'auto' && hint?.mode === 'incremental'
                  ? Math.abs(hint.angleDeg)
                  : sweepDeg;
              const signed = seg.clockwise ? -mag : mag;
              return Math.round(signed * 1000) / 1000;
            })();

        main.push({
          type: 'pole',
          x: axisAbs(seg.center.x),
          y: axisAbs(seg.center.y),
          ...(seg.sourceRef ? { sourceRef: seg.sourceRef } : {}),
        });
        main.push({
          type: 'polar_arc',
          clockwise: seg.clockwise,
          angle: { value: numExpr(angleVal), incremental: !useAbs },
          ...(!near(ez, curZ) ? { z: axisAbs(ez) } : {}),
          feed: numExpr(feed),
          ...compPatch,
          ...(seg.sourceRef ? { sourceRef: seg.sourceRef } : {}),
        });
        activeComp = segComp;
        curX = ex;
        curY = ey;
        curZ = ez;
        hasXY = true;
        hasZ = true;
        return;
      }

      const endAxes: Partial<Record<'x' | 'y' | 'z', IgmAxisExpr>> = {
        x: axisAbs(ex),
        y: axisAbs(ey),
        ...(!near(ez, curZ) ? { z: axisAbs(ez) } : {}),
      };
      const i = seg.center.x - sx;
      const j = seg.center.y - sy;
      main.push({
        type: 'arc',
        clockwise: seg.clockwise,
        axes: endAxes,
        centerMode: 'offset',
        center: {
          x: numExpr(Math.round(i * 10000) / 10000),
          y: numExpr(Math.round(j * 10000) / 10000),
        },
        plane,
        feed: numExpr(feed),
        ...compPatch,
        ...(seg.cornerFeature ? { cornerFeature: seg.cornerFeature } : {}),
        ...(seg.sourceRef ? { sourceRef: seg.sourceRef } : {}),
      });
      activeComp = segComp;
      curX = ex;
      curY = ey;
      curZ = ez;
      hasXY = true;
      hasZ = true;
    }
  };

  for (const rawLayer of doc.layers) {
    const layer = rawLayer as CompiledCamLayer;
    layerPlungeFeed = layer.plungeFeedRate;
    if (!layer.visible || layer.role === 'reference') continue;
    if (layer.segments.length === 0 && !layer.semanticCycle) continue;

    activeLayerArcFormat = layer.arcFormat ?? defaultArcFormat;
    const rs274MarkerArcFormat =
      layer.arcFormat === 'r' || layer.arcFormat === 'ijk' ? layer.arcFormat : undefined;

    main.push({
      type: 'operation_marker',
      operationId: layer.id,
      name: layer.name || layer.id,
      ...(rs274MarkerArcFormat ? { arcFormat: rs274MarkerArcFormat } : {}),
    });

    const layerToolNum =
      layer.segments.find((s) => s.toolNumber !== undefined)?.toolNumber ??
      options.defaultToolNumber;
    syncToolSpindleCoolant(layerToolNum, layer.spindleSpeed, layer.coolant);

    if (layer.semanticHelix) {
      const h = layer.semanticHelix;
      emitRetractToSafeZ(h.clearanceZ);
      let emitted = false;
      for (const seg of layer.segments) {
        if (seg === layer.segments[0] && seg.kind === 'rapid' && curZ > h.clearanceZ) {
          emitSegmentMotion({ ...seg, end: { ...seg.end, z: curZ } });
        }
        if (seg.type !== 'arc') {
          emitSegmentMotion(seg);
        } else if (linearizeArcs) {
          emitSegmentMotion(seg);
        } else if (!emitted) {
          const sourceRef = seg.sourceRef;
          main.push({ type: 'pole', x: axisAbs(h.centerX), y: axisAbs(h.centerY), sourceRef },
            { type: 'polar_arc', clockwise: h.clockwise, sourceRef,
              angle: { value: numExpr(h.clockwise ? -h.sweepDeg : h.sweepDeg), incremental: true },
              z: { value: numExpr(h.endZ - h.startZ), incremental: true }, feed: numExpr(h.feed) });
          emitted = true;
        }
        if (emitted && seg.type === 'arc') {
          curX = seg.end.x;
          curY = seg.end.y;
          curZ = seg.end.z;
        }
      }
      continue;
    }

    // 1. Semantic Drill / Peck-Drill cycles
    if (
      emitSemanticDrillCycles &&
      layer.semanticCycle &&
      (layer.semanticCycle.kind === 'drill' || layer.semanticCycle.kind === 'peck_drill') &&
      layer.semanticCyclePositions &&
      layer.semanticCyclePositions.length > 0
    ) {
      const opClearanceZ = layer.clearanceZ ?? clearanceZ;
      emitRetractToSafeZ(opClearanceZ);
      for (const pos of layer.semanticCyclePositions) {
        main.push({
          type: 'cycle',
          cycle: layer.semanticCycle,
          at: { x: axisAbs(pos.x), y: axisAbs(pos.y) },
        });
        curX = pos.x;
        curY = pos.y;
        curZ = opClearanceZ;
        hasXY = true;
        hasZ = true;
      }
      continue;
    }

    // 2. Optional Semantic Pocket / Slot cycles
    if (
      emitSemanticPocketCycles &&
      layer.semanticCycle &&
      (layer.semanticCycle.kind === 'rect_pocket' ||
        layer.semanticCycle.kind === 'circ_pocket' ||
        layer.semanticCycle.kind === 'slot')
    ) {
      const opClearanceZ = layer.clearanceZ ?? clearanceZ;
      emitRetractToSafeZ(opClearanceZ);
      main.push({
        type: 'cycle',
        cycle: layer.semanticCycle,
      });
      continue;
    }

    // 3. Explicit executable toolpath segments vs 2D contour layers
    // Check per-layer so mixed documents (e.g. a 2.5D pocket layer + a 2D geometry contour layer)
    // still lower the 2D layer to its cutZ/passCount!
    const layerHasExplicitZ = Boolean(
      preserveExecutableZ &&
        doc.executable &&
        layer.segments.some((s) => s.kind === 'rapid' || s.kind === 'cut'),
    );

    if (layerHasExplicitZ) {
      for (const seg of layer.segments) {
        emitSegmentMotion(seg);
      }
    } else {
      const targetCutZ = layer.cutZ ?? defaultCutZ;
      const passes = Math.max(1, Math.floor(layer.passCount ?? defaultPassCount));
      const topZ = layer.elevationZ ?? 0;
      const depths = computeContourPassDepths(topZ, targetCutZ, passes);
      for (const z of depths) {
        for (const seg of layer.segments) {
          emitSegmentMotion(seg, z);
        }
      }
    }
  }

  // Safe program footer
  if (activeComp !== 'none') {
    main.push({ type: 'radius_comp', mode: 'none' });
  }
  if (activeCoolant !== 'off') {
    main.push({ type: 'coolant', mode: 'off' });
  }
  emitRetractToSafeZ();
  if (spindleRunning) {
    main.push({ type: 'spindle', state: 'off' });
  }
  if (mirrorAxes.length > 0) {
    main.push({ type: 'transform', kind: 'mirror', axes: [] });
  }
  main.push({ type: 'm_code', code: 30 });

  const usedProgramToolNums = new Set<number>();
  const usedProgramToolNames = new Set<string>();
  for (const stmt of main) {
    if (stmt.type === 'tool_change') {
      if (typeof stmt.tool === 'number' && stmt.tool > 0) {
        usedProgramToolNums.add(stmt.tool);
      } else if (typeof stmt.tool === 'string' && stmt.tool.trim()) {
        usedProgramToolNames.add(stmt.tool.trim());
      }
    }
  }
  const usedProgramTools =
    doc.tools && doc.tools.length > 0 && (usedProgramToolNums.size > 0 || usedProgramToolNames.size > 0)
      ? doc.tools.filter(
          (t) =>
            usedProgramToolNums.has(t.number) ||
            (t.name !== undefined && usedProgramToolNames.has(t.name)),
        )
      : [];

  return {
    version: 1,
    ...(options.programName ? { name: options.programName } : {}),
    units: doc.units,
    sourceDialect: 'cam',
    ...(doc.stock ? { stock: doc.stock } : {}),
    ...(usedProgramTools.length > 0 ? { tools: usedProgramTools } : {}),
    main,
    subroutines: [],
  };
}

/**
 * Compiles a CAD `IgmDocument` + `CamOperation[]` directly into a clean, dialect-neutral
 * `IgmProgram` ready for `validateIgmProgram`, `evaluateIgmProgram`, and any dialect's
 * `emitFromProgram`.
 */
export function compileCamOperationsToProgram(
  doc: IgmDocument,
  operations: readonly CamOperation[],
  jobDefaults?: CamJobDefaults,
  options?: CompileCamToProgramOptions,
): CompileCamToProgramResult {
  const compiled = compileCamOperations(doc, operations, jobDefaults);
  const program = compiledDocumentToProgram(compiled.document, jobDefaults, options);
  return {
    program,
    compiledDocument: compiled.document,
    warnings: compiled.warnings,
  };
}

/**
 * Extracts normalized `CamJobDefaults` from `PostProcessorParams` (handling `passCount`
 * and `materialThickness -> -|materialThickness|` consistently across all postprocessors).
 */
export function resolvePostJobDefaults(params: PostProcessorParams = {}): CamJobDefaults {
  const passCount =
    params.passCount !== undefined && params.passCount >= 1 ? Math.floor(params.passCount) : 1;
  const cutZ =
    params.cutZ !== undefined
      ? params.cutZ
      : params.materialThickness !== undefined && params.materialThickness > 0
        ? -Math.abs(params.materialThickness)
        : undefined;
  return {
    clearanceZ: params.clearanceZ,
    cutZ,
    passCount,
    feedRate: params.feedRate,
    plungeFeedRate: params.plungeFeedRate,
    spindleSpeed: params.spindleSpeed,
  };
}

/**
 * Resolves a sanitized alphanumeric program name from `params` or `doc.metadata`.
 */
export function resolvePostProgramName(
  doc: IgmDocument,
  params: PostProcessorParams = {},
  fallback = 'PART',
  maxLength = 16,
): string {
  const raw =
    params.custom?.programName ??
    (params as Record<string, unknown>).programName ??
    doc.metadata?.programName ??
    doc.metadata?.name ??
    doc.metadata?.filename ??
    doc.metadata?.sourceFile ??
    fallback;
  const stripped = String(raw)
    .replace(/^.*[\\/]/, '')
    .replace(/\.[^.]+$/, '');
  const cleaned = stripped.replace(/[^A-Za-z0-9_-]/g, '');
  return cleaned.length > 0 ? cleaned.slice(0, maxLength) : fallback;
}

/**
 * Resolves an optional explicit default tool number from `PostProcessorParams`.
 */
export function resolvePostToolNumber(params: PostProcessorParams = {}): number | undefined {
  const raw = params.custom?.toolNumber ?? (params as Record<string, unknown>).toolNumber;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.floor(raw);
  }
  return undefined;
}

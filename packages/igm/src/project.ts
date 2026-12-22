import { computeBounds } from './bounds';
import {
  cloneVec8,
  type IgmDocument,
  type IgmLayer,
  type IgmSegment,
  type IgmShapeObject,
  type IgmTool,
  type IgmToolType,
} from './types';

export const IGM_PROJECT_FORMAT = 'kmxcnc-igm-project' as const;

export type CamOperationTarget =
  | { type: 'layer'; layerId: string }
  | { type: 'shapes'; shapeIds: string[] }
  | { type: 'segments'; segmentIds: string[] }
  | { type: 'solid'; solidId?: string };

export type ContourEntryPlane = 'above-part' | 'cut-plane';
export type ContourLeadMode = 'none' | 'tangent-line' | 'normal-line' | 'arc';
export type ContourLeadOutMode = 'same' | ContourLeadMode | 'reverse-path' | 'return-to-approach' | 'manual-exit';

export interface ContourLeadParams {
  mode: ContourLeadMode;
  /** Linear lead-in distance in mm (default: auto = max(toolRadius * 1.25, 2)). */
  lengthMm?: number;
  /** Lead-in arc radius in mm when `mode === 'arc'`. */
  radiusMm?: number;
  /** Optional contour overlap distance in mm on closed loops before departing. */
  overlapMm?: number;
}

export interface ContourLeadOutParams {
  mode: ContourLeadOutMode;
  /** Linear lead-out distance in mm (defaults to lead-in length). */
  lengthMm?: number;
  /** Lead-out arc radius in mm when `mode === 'arc'`. */
  radiusMm?: number;
}

export interface CamToolSelection {
  toolNumber?: number;
  toolDiameter?: number;
}

export interface CamTypedToolSelection extends CamToolSelection {
  toolType?: IgmToolType;
}

/** Feed rates in mm/min; spindle speed in RPM. */
export interface CamFeedsAndSpeeds {
  feedRate?: number;
  plungeFeedRate?: number;
  spindleSpeed?: number;
}

export interface CamCuttingConditions {
  calculation?: import('./machining-data').MillingCalculation;
  snapshot?: CamFeedsAndSpeeds;
  snapshotCoolant?: CamCoolantMode;
  overrides?: CamFeedsAndSpeeds;
  coolant?: CamCoolantMode;
}

export interface CamHeights {
  clearanceZ?: number;
  retractZ?: number;
  topZ?: number;
  cutZ?: number;
}

export interface CamOperationContourParams extends CamTypedToolSelection, CamHeights {
  feed?: number;
  plungeFeed?: number;
  clockwise?: boolean;
  cutSide?: 'on' | 'inside' | 'outside' | 'left' | 'right';
  compMode?: 'cam' | 'controller';
  /** Reverses cut direction for open paths (useful to switch climb vs. conventional milling). */
  reverse?: boolean;
  passCount?: number;
  /**
   * Plane where cutter radius compensation / lead-in activates:
   * - `'above-part'`: engage `RL`/`RR` (`G41`/`G42`) on a tangent XY line at `retractZ`, then plunge vertically on the compensated point.
   * - `'cut-plane'`: plunge at a clear pre-position point with `R0`/`G40`, then lead into the contour at `passZ`.
   */
  entryPlane?: ContourEntryPlane;
  leadIn?: ContourLeadParams;
  leadOut?: ContourLeadOutParams;
  /** Optional user-picked start point hint on the contour (rotates/splits closed loops). */
  startHint?: { x: number; y: number };
  /** Optional manual pre-positioning point P_pre in XY. */
  approachPoint?: { x: number; y: number };
  /** Absolute XY destination before retract for a manual lead-out, in mm. */
  exitPoint?: { x: number; y: number };
  /** Optional holding tabs (bridges) raised above `cutZ` on deep/final passes. */
  tabs?: {
    count: number;
    widthMm: number;
    heightMm: number;
  };
  /** Optional wall finishing allowance in mm (CAM offset mode: roughs leaving allowance, then full-depth finish pass). */
  finishAllowance?: number;
  /**
   * Optional per-operation arc output format override (inherits postprocessor default if omitted or `'auto'`):
   * - `'cartesian'`: Heidenhain `CC + C X/Y` (or RS274 `I/J/K`)
   * - `'polar'`: Heidenhain `CC + CP IPA` (auto-lowered to `G2/G3` on RS274/ProtoTRAK)
   * - `'ijk'`: RS274 center offsets `I/J/K`
   * - `'r'`: RS274 radius format `R` (360° full circles automatically use `I/J`)
   */
  arcFormat?: 'auto' | 'cartesian' | 'polar' | 'ijk' | 'r';
}

export interface CamDepthHeights extends Pick<CamHeights, 'clearanceZ' | 'retractZ'> {
  surfaceZ?: number;
  /** Positive depth below surfaceZ. */
  depth: number;
}

export interface CamOperationPocketParams extends CamTypedToolSelection, CamDepthHeights {
  toolDiameter: number;
  strategy?: 'offset' | 'zigzag';
  stepDown?: number;
  stepOverPct?: number;
  finishAllowance?: number;
  entry?: 'plunge' | 'ramp' | 'helix';
  clockwise?: boolean;
  feed?: number;
  plungeFeed?: number;
}

export interface CamMoveWaypoint {
  x?: number;
  y?: number;
  z?: number;
  /** True for rapid positioning (`G0` / `FMAX`), false for linear feed (`G1` / `F...`). */
  rapid: boolean;
  /** Optional feed rate in mm/min when `rapid === false`. */
  feed?: number;
}

export interface CamOperationMoveParams {
  waypoints: CamMoveWaypoint[];
}

export interface CamOperationDrillParams extends CamTypedToolSelection, CamDepthHeights {
  /** 'simple' = single plunge, 'peck' = chip-breaking peck drill (default: 'peck'). */
  cycle?: 'simple' | 'peck';
  /** Max depth per peck in mm when cycle === 'peck' (default: 2). */
  peckDepth?: number;
  /** Optional dwell at bottom in seconds (default: 0). */
  dwellSec?: number;
  /** Plunge feed rate in mm/min (default: jobDefaults.plungeFeedRate ?? 120). */
  plungeFeed?: number;
  /** Optional minimum hole diameter filter in mm. */
  minHoleDiameter?: number;
  /** Optional maximum hole diameter filter in mm. */
  maxHoleDiameter?: number;
}

export interface CamOperationSurface3dParams extends CamToolSelection {
  /** `'waterline'` = Z-Level Pocket Roughing; `'parallel'` = 3D Parallel Drop-Cutter Finishing. */
  strategy: 'waterline' | 'parallel';
  /** Cutter tip profile used by Drop-Cutter. */
  toolShape: 'ball' | 'flat' | 'bullnose' | 'vbit';
  /** Cutter diameter in mm. */
  toolDiameter: number;
  /** Corner radius for `bullnose` tools (mm). */
  cornerRadius?: number;
  /** Stepover between parallel passes in mm. */
  stepOverMm: number;
  /** Z step-down per layer for `waterline` roughing in mm. */
  stepDownMm: number;
  /** Sample spacing along each pass in mm. */
  sampleStepMm: number;
  /** Raster angle in degrees (`0`, `45`, `90`, etc.). */
  angleDeg: number;
  /** Optional perpendicular second pass (`angleDeg + 90°`) for `parallel` finishing. */
  crossPass?: boolean;
  /** Stock/finish allowance left on the 3D surface in mm (`0.3` rough, `0` finish). */
  finishAllowanceMm: number;
  /** Cutting feed rate in mm/min. */
  feedRate?: number;
  /** Plunge feed rate in mm/min. */
  plungeFeed?: number;
  /** Optional subset of STEP B-Rep face IDs (`undefined` = whole model). */
  faceIds?: number[];
}

export interface CamOperationHelixParams extends CamTypedToolSelection, Required<Pick<CamHeights, 'clearanceZ'>> {
  /** Only for standalone operations without a CAD target. */
  centerX?: number;
  centerY?: number;
  radius?: number;
  startAngleDeg: number;
  sweepDeg: number;
  clockwise: boolean;
  startZ: number;
  endZ: number;
  feed?: number;
  plungeFeed?: number;
  sourceRef?: import('./types').SourceRef;
  originalProgram?: import('./program').IgmProgram;
}

/** One source of truth for operation kinds and their persisted parameter keys. */
export interface CamOperationParams {
  contour: CamOperationContourParams;
  pocket: CamOperationPocketParams;
  drill: CamOperationDrillParams;
  move: CamOperationMoveParams;
  helix: CamOperationHelixParams;
  surface3d: CamOperationSurface3dParams;
}

export type CamOperationKind = keyof CamOperationParams;
export type CamCoolantMode = 'off' | 'flood' | 'mist';

/** Older projects may omit parameters; editors provide defaults where supported. */
export interface CamOperation extends Partial<CamOperationParams> {
  id: string;
  name: string;
  enabled: boolean;
  kind: CamOperationKind;
  target: CamOperationTarget;
  presetId?: string;
  /** Authoritative when present. Older files use per-strategy feed fields. */
  cutting?: CamCuttingConditions;
  /** Opt-in only: imported and existing operations keep their tool binding. */
  useJobTool?: boolean;
  /** Optional per-operation spindle speed override (RPM); inherits job default if omitted. */
  spindleSpeed?: number;
  /** Optional per-operation coolant mode (`'off'`, `'flood'` M8, `'mist'` M7). */
  coolant?: CamCoolantMode;
}

export interface IgmProjectJobDefaults extends CamFeedsAndSpeeds, Pick<CamHeights, 'clearanceZ' | 'cutZ'> {
  calculation?: import('./machining-data').MillingCalculation;
  passCount?: number;
  coolant?: CamCoolantMode;
  setup?: import('./machining-data').MachiningSetup;
}

export type CamWorkOriginPreset =
  | 'cad'
  | 'bottom-left'
  | 'bottom-center'
  | 'bottom-right'
  | 'middle-left'
  | 'center'
  | 'middle-right'
  | 'top-left'
  | 'top-center'
  | 'top-right';

export interface IgmProjectCamSettings {
  selectedPostId?: string;
  jobDefaults?: IgmProjectJobDefaults;
  postParamsById?: Record<string, Record<string, number | string | boolean>>;
  layerPresetIds?: Record<string, string>;
  /** Ordered list of CAM machining operations compiled in sequence. */
  operations?: CamOperation[];
  optimize?: {
    scale?: number;
    translateToOrigin?: boolean;
    /** 9-point Work Coordinate Origin preset (`'cad'` keeps CAD coordinates unchanged). */
    workOrigin?: CamWorkOriginPreset;
    joinAdjacent?: boolean;
    shortestPath?: boolean;
    mirrorX?: boolean;
    mirrorY?: boolean;
  };
}

/** Migrate v1 saved numbers without consulting a mutable preset library.
 * Old strategy fields are inputs to geometry generators, not a second store. */
export function normalizeOperationCutting(op: CamOperation): CamOperation {
  if (op.kind === 'move') return op;
  const { spindleSpeed, coolant, ...base } = op;
  const params = op[op.kind];
  const feedRate = op.kind === 'surface3d' ? op.surface3d?.feedRate :
    op.kind === 'drill' ? undefined : op[op.kind]?.feed;
  const cutting = op.cutting ?? {
    overrides: { feedRate, plungeFeedRate: params?.plungeFeed, spindleSpeed }, coolant,
  };
  if (!params) return { ...base, cutting };
  const strategy = { ...params };
  delete strategy.plungeFeed;
  if ('feed' in strategy) delete strategy.feed;
  if ('feedRate' in strategy) delete strategy.feedRate;
  return { ...base, [op.kind]: strategy, cutting };
}

function toolKey(tool: IgmTool): string {
  return JSON.stringify(tool, (_, value) => isRecord(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
    : value);
}

/** Only called with a detached document at the v1 project boundary. */
function normalizeCam(cam: IgmProjectCamSettings, document: IgmDocument): IgmProjectCamSettings {
  const setup = cam.jobDefaults?.setup;
  if (setup) {
    const { tool: legacy, ...next } = setup as typeof setup & {
      tool?: import('./machining-data').MachiningSnapshot<'tool'> & { data: IgmTool };
    };
    if (legacy) {
      const { data, ...source } = legacy;
      if (!data || !Number.isSafeInteger(data.number) || data.number <= 0) {
        throw new Error('Invalid legacy job tool number.');
      }
      const tools = document.tools ?? [];
      const existing = tools.find(t => t.number === data.number);
      let number = data.number;
      if (!existing || toolKey(existing) !== toolKey(data)) {
        if (existing || document.pendingTools?.some(t => t.number === number)) {
          // Never retarget an explicit operation or imported move on collision.
          const reserved = new Set(tools.map(t => t.number));
          for (const t of document.pendingTools ?? []) reserved.add(t.number);
          for (const op of cam.operations ?? []) {
            const n = op.kind !== 'move' && op[op.kind]?.toolNumber;
            if (n) reserved.add(n);
          }
          for (const layer of document.layers) {
            for (const seg of layer.segments) if (seg.toolNumber) reserved.add(seg.toolNumber);
          }
          number = 1;
          while (reserved.has(number)) number++;
        }
        document.tools = [...tools, { ...data, number }];
      }
      next.toolNumber ??= number;
      document.metadata = { ...document.metadata, legacyJobToolSource: { ...source, originalNumber: data.number, number } };
    }
    if (setup.recipe) {
      const data = { ...setup.recipe.data };
      if ('toolNumber' in data) delete data.toolNumber;
      next.recipe = { ...setup.recipe, data };
    }
    if (setup.machine) {
      const data = setup.machine.data;
      next.machine = { ...setup.machine, data: { ...data,
        coolant: data.coolant.filter(mode => mode === 'mist' || mode === 'flood') } };
    }
    cam = { ...cam, jobDefaults: { ...cam.jobDefaults, setup: next } };
  }
  return Array.isArray(cam.operations)
    ? { ...cam, operations: cam.operations.map(normalizeOperationCutting) } : cam;
}

export interface IgmProjectFile {
  format: typeof IGM_PROJECT_FORMAT;
  version: 1;
  name: string;
  savedAt?: string;
  document: IgmDocument;
  cam?: IgmProjectCamSettings;
}

let idCounter = 0;

export function createSegmentId(prefix = 'seg'): string {
  idCounter += 1;
  return `${prefix}_${Date.now().toString(36)}_${idCounter.toString(36)}`;
}

/**
 * Ensures every segment in an IgmDocument has a unique, non-empty `id`
 * and recalculates `bounds`. Returns a new shallow-cloned document.
 */
export function ensureSegmentIds(doc: IgmDocument): IgmDocument {
  const seen = new Set<string>();
  const layers: IgmLayer[] = doc.layers.map((layer) => {
    const segments: IgmSegment[] = layer.segments.map((seg) => {
      let id = seg.id && seg.id.trim().length > 0 ? seg.id : createSegmentId();
      while (seen.has(id)) {
        id = createSegmentId();
      }
      seen.add(id);
      return seg.id === id ? seg : { ...seg, id };
    });
    return { ...layer, segments };
  });

  return {
    ...doc,
    layers,
    bounds: computeBounds(layers),
  };
}

/**
 * Deep-clones an IgmDocument so undo/redo snapshots are fully isolated.
 */
export function cloneIgmDocument(doc: IgmDocument): IgmDocument {
  const layers: IgmLayer[] = doc.layers.map((layer) => ({
    ...layer,
    ...(layer.shapes
      ? {
          shapes: layer.shapes.map((s) => ({
            ...s,
            shape: { ...s.shape },
          })),
        }
      : {}),
    ...(layer.groups ? { groups: layer.groups.map((g) => ({ ...g })) } : {}),
    segments: layer.segments.map((seg): IgmSegment => {
      if (seg.type === 'point') {
        return {
          ...seg,
          start: cloneVec8(seg.start),
          end: cloneVec8(seg.end),
          ...(seg.sourceRef ? { sourceRef: { ...seg.sourceRef } } : {}),
        };
      }
      if (seg.type === 'line') {
        return {
          ...seg,
          start: cloneVec8(seg.start),
          end: cloneVec8(seg.end),
          ...(seg.cornerFeature ? { cornerFeature: { ...seg.cornerFeature } } : {}),
          ...(seg.sourceRef ? { sourceRef: { ...seg.sourceRef } } : {}),
        };
      }
      if (seg.type === 'bezier') {
        return {
          ...seg,
          start: cloneVec8(seg.start),
          cp1: { ...seg.cp1 },
          cp2: { ...seg.cp2 },
          end: cloneVec8(seg.end),
          ...(seg.sourceRef ? { sourceRef: { ...seg.sourceRef } } : {}),
        };
      }
      if (seg.type === 'spline') {
        return {
          ...seg,
          start: cloneVec8(seg.start),
          end: cloneVec8(seg.end),
          controlPoints: seg.controlPoints.map((cp) => ({ ...cp })),
          ...(seg.knots ? { knots: [...seg.knots] } : {}),
          ...(seg.weights ? { weights: [...seg.weights] } : {}),
          ...(seg.sourceRef ? { sourceRef: { ...seg.sourceRef } } : {}),
        };
      }
      return {
        ...seg,
        start: cloneVec8(seg.start),
        end: cloneVec8(seg.end),
        center: { ...seg.center },
        ...(seg.cornerFeature ? { cornerFeature: { ...seg.cornerFeature } } : {}),
        ...(seg.sourceRef ? { sourceRef: { ...seg.sourceRef } } : {}),
      };
    }),
  }));

  return {
    ...doc,
    layers,
    bounds: computeBounds(layers),
    ...(doc.stock ? { stock: JSON.parse(JSON.stringify(doc.stock)) } : {}),
    ...(doc.tools ? { tools: doc.tools.map((t) => ({ ...t })) } : {}),
    ...(doc.pendingTools ? { pendingTools: doc.pendingTools.map(t => ({ ...t })) } : {}),
    ...(doc.metadata ? { metadata: JSON.parse(JSON.stringify(doc.metadata)) } : {}),
  };
}

export function serializeIgmProject(
  input: Omit<IgmProjectFile, 'format' | 'version'>,
): string {
  const normalizedDoc = ensureSegmentIds(input.document);
  const payload: IgmProjectFile = {
    format: IGM_PROJECT_FORMAT,
    version: 1,
    name: input.name || 'untitled',
    savedAt: input.savedAt ?? new Date().toISOString(),
    document: normalizedDoc,
    ...(input.cam ? { cam: normalizeCam(input.cam, normalizedDoc) } : {}),
  };
  return JSON.stringify(payload, null, 2);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function normalizeSourceRef(raw: unknown): IgmSegment['sourceRef'] {
  if (!isRecord(raw)) return undefined;
  if (typeof raw.source === 'string' && typeof raw.key === 'string') {
    return {
      source: raw.source,
      key: raw.key,
      ...(typeof raw.label === 'string' ? { label: raw.label } : {}),
      ...(typeof raw.line === 'number' ? { line: raw.line } : {}),
      ...(Array.isArray(raw.callStack) ? { callStack: raw.callStack as number[] } : {}),
    };
  }
  // Backward-compatible upgrade for legacy closed-union SourceRefs in older .igm.json files
  const kind = typeof raw.kind === 'string' ? raw.kind : undefined;
  if (!kind) return undefined;
  if (typeof raw.line === 'number') {
    const source = kind === 'dialect' && typeof raw.dialect === 'string' ? raw.dialect : kind;
    return {
      source,
      key: String(raw.line),
      line: raw.line,
      ...(Array.isArray(raw.callStack) ? { callStack: raw.callStack as number[] } : {}),
    };
  }
  if (typeof raw.elementId === 'string') {
    return { source: kind, key: raw.elementId, label: `${kind.toUpperCase()} #${raw.elementId}` };
  }
  if (typeof raw.handle === 'string') {
    return { source: kind, key: raw.handle, label: `${kind.toUpperCase()} ${raw.handle}` };
  }
  if (typeof raw.page === 'number' && typeof raw.opIndex === 'number') {
    return {
      source: kind,
      key: `${raw.page}:${raw.opIndex}`,
      label: `${kind.toUpperCase()} p.${raw.page} #${raw.opIndex}`,
    };
  }
  if (typeof raw.id === 'string') {
    return { source: kind, key: raw.id, label: `${kind.toUpperCase()} #${raw.id}` };
  }
  return undefined;
}

function validateIgmDocument(raw: unknown): IgmDocument {
  if (!isRecord(raw)) {
    throw new Error('Invalid IGM document: expected an object.');
  }
  if (raw.version !== 1) {
    throw new Error(`Unsupported IGM document version: ${String(raw.version)}`);
  }
  if (!Array.isArray(raw.layers)) {
    throw new Error('Invalid IGM document: missing layers array.');
  }

  const layers: IgmLayer[] = raw.layers.map((l, idx) => {
    if (!isRecord(l) || !Array.isArray(l.segments)) {
      throw new Error(`Invalid IGM layer at index ${idx}.`);
    }
    const id = typeof l.id === 'string' && l.id.trim() ? l.id : `layer-${idx + 1}`;
    const name = typeof l.name === 'string' ? l.name : id;
    const visible = typeof l.visible === 'boolean' ? l.visible : true;
    const color = typeof l.color === 'string' ? l.color : undefined;
    const elevationZ =
      typeof l.elevationZ === 'number' && Number.isFinite(l.elevationZ) ? l.elevationZ : undefined;
    const role = l.role === 'reference' || l.role === 'geometry' ? l.role : undefined;
    const shapes: IgmShapeObject[] | undefined = Array.isArray(l.shapes)
      ? (l.shapes as unknown[]).filter(
          (s): s is IgmShapeObject =>
            isRecord(s) &&
            typeof s.id === 'string' &&
            typeof s.name === 'string' &&
            isRecord(s.shape),
        )
      : undefined;
    const groups = Array.isArray(l.groups)
      ? (l.groups as IgmLayer['groups'])?.filter(
          (g): g is NonNullable<IgmLayer['groups']>[number] =>
            isRecord(g) && typeof g.id === 'string' && typeof g.name === 'string',
        )
      : undefined;
    const segments = (l.segments as IgmSegment[]).map((seg) => {
      if (!isRecord(seg) || !seg.sourceRef) return seg;
      const normalized = normalizeSourceRef(seg.sourceRef);
      return normalized ? { ...seg, sourceRef: normalized } : seg;
    });
    return {
      id,
      name,
      visible,
      ...(color ? { color } : {}),
      ...(elevationZ !== undefined ? { elevationZ } : {}),
      ...(role ? { role } : {}),
      ...(shapes && shapes.length > 0 ? { shapes } : {}),
      ...(groups && groups.length > 0 ? { groups } : {}),
      segments,
    };
  });

  const doc: IgmDocument = {
    version: 1,
    units: 'mm',
    executable: Boolean(raw.executable),
    layers,
    bounds: computeBounds(layers),
    ...(isRecord(raw.stock) ? { stock: raw.stock as IgmDocument['stock'] } : {}),
    ...(Array.isArray(raw.solids) ? { solids: raw.solids as IgmDocument['solids'] } : {}),
    ...(Array.isArray(raw.fixtures) ? { fixtures: raw.fixtures as IgmDocument['fixtures'] } : {}),
    ...(Array.isArray(raw.tools) ? { tools: raw.tools as IgmDocument['tools'] } : {}),
    ...(Array.isArray(raw.pendingTools) ? { pendingTools: raw.pendingTools as IgmDocument['pendingTools'] } : {}),
    ...(isRecord(raw.metadata) ? { metadata: raw.metadata } : {}),
  };

  return ensureSegmentIds(doc);
}

/**
 * Parses either a full `IgmProjectFile` (`.igm.json`) or a raw `IgmDocument` JSON file.
 */
export function parseIgmProject(json: string, fallbackName = 'imported-project'): IgmProjectFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    throw new Error(`Failed to parse IGM JSON: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!isRecord(parsed)) {
    throw new Error('Invalid IGM project file: expected JSON object.');
  }

  if (parsed.format === IGM_PROJECT_FORMAT) {
    if (parsed.version !== 1) {
      throw new Error(`Unsupported IGM project version: ${String(parsed.version)}`);
    }
    const document = validateIgmDocument(parsed.document);
    return {
      format: IGM_PROJECT_FORMAT,
      version: 1,
      name: typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name : fallbackName,
      savedAt: typeof parsed.savedAt === 'string' ? parsed.savedAt : undefined,
      document,
      cam: isRecord(parsed.cam) ? normalizeCam(parsed.cam as IgmProjectCamSettings, document) : undefined,
    };
  }

  // Fallback: accept a bare IgmDocument JSON
  if (parsed.version === 1 && Array.isArray(parsed.layers)) {
    const document = validateIgmDocument(parsed);
    return {
      format: IGM_PROJECT_FORMAT,
      version: 1,
      name: fallbackName,
      document,
    };
  }

  throw new Error('Unrecognized file format: expected a KMXCNC IGM project (.igm.json).');
}

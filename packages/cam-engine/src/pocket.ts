import {
  computeBounds,
  ensureSegmentIds,
  numExpr,
  type IgmCycleSpec,
  type IgmDocument,
  type IgmProgram,
} from '@kmxcnc/igm';
import { evaluateIgmProgram } from './program-evaluator';

export type ParametricPocketKind = 'rect_pocket' | 'circ_pocket' | 'slot';

export interface ParametricPocketBase {
  kind: ParametricPocketKind;
  /** Pocket center X in mm. */
  centerX: number;
  /** Pocket center Y in mm. */
  centerY: number;
  /** Tool diameter in mm (must fit inside the pocket). */
  toolDiameter: number;
  /** Optional tool number from machine tool table. */
  toolNumber?: number;
  /** Top surface Z in mm (typically 0). */
  surfaceZ: number;
  /** Total cut depth below surfaceZ in mm (positive value, e.g. 6 cuts down to surfaceZ - 6). */
  depth: number;
  /** Safe retract Z in mm (e.g. 5). */
  retractZ: number;
  /** Max Z depth per pass in mm (e.g. 2). */
  stepDown: number;
  /** Radial step-over as percentage of tool diameter (10..95, default 50). */
  stepOverPct: number;
  /** XY cutting feed rate in mm/min. */
  feed: number;
  /** Z plunge feed rate in mm/min. */
  plungeFeed: number;
  /** false = climb / CCW (default), true = conventional / CW. */
  clockwise: boolean;
  /** Optional wall finishing allowance in mm. */
  finishAllowance?: number;
}

export interface RectPocketSpec extends ParametricPocketBase {
  kind: 'rect_pocket';
  lengthX: number;
  widthY: number;
  cornerRadius: number;
}

export interface CircPocketSpec extends ParametricPocketBase {
  kind: 'circ_pocket';
  diameter: number;
}

export interface SlotPocketSpec extends ParametricPocketBase {
  kind: 'slot';
  length: number;
  width: number;
  angleDeg: number;
}

export type ParametricPocketSpec = RectPocketSpec | CircPocketSpec | SlotPocketSpec;

export interface PocketValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

export function validateParametricPocket(spec: ParametricPocketSpec): PocketValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!Number.isFinite(spec.toolDiameter) || spec.toolDiameter <= 0) {
    errors.push('Tool diameter must be greater than 0 mm.');
  }
  if (!Number.isFinite(spec.depth) || spec.depth <= 0) {
    errors.push('Pocket depth must be greater than 0 mm.');
  }
  if (!Number.isFinite(spec.stepDown) || spec.stepDown <= 0) {
    errors.push('Step down must be greater than 0 mm.');
  }
  if (!Number.isFinite(spec.feed) || spec.feed <= 0) {
    errors.push('Feed rate must be greater than 0 mm/min.');
  }
  if (!Number.isFinite(spec.plungeFeed) || spec.plungeFeed <= 0) {
    errors.push('Plunge feed rate must be greater than 0 mm/min.');
  }
  if (spec.retractZ <= spec.surfaceZ) {
    warnings.push('Safe Z is at or below Surface Z.');
  }
  if (spec.stepOverPct < 5 || spec.stepOverPct > 100) {
    errors.push('Step-over must be between 5% and 100%.');
  }

  const toolD = Math.max(0, spec.toolDiameter);
  const finish = Math.max(0, spec.finishAllowance ?? 0);

  if (spec.kind === 'rect_pocket') {
    if (spec.lengthX <= 0 || spec.widthY <= 0) {
      errors.push('Pocket length and width must be greater than 0 mm.');
    } else if (spec.lengthX < toolD + finish * 2 || spec.widthY < toolD + finish * 2) {
      errors.push(
        `Tool diameter (${toolD.toFixed(2)} mm) does not fit inside ${spec.lengthX} × ${spec.widthY} mm pocket.`,
      );
    }
    const maxCr = Math.min(spec.lengthX, spec.widthY) / 2;
    if (spec.cornerRadius < 0 || spec.cornerRadius > maxCr) {
      errors.push(`Corner radius must be between 0 and ${maxCr.toFixed(2)} mm.`);
    } else if (spec.cornerRadius > 0 && spec.cornerRadius < toolD / 2) {
      warnings.push(
        `Corner radius (${spec.cornerRadius} mm) is smaller than tool radius (${(toolD / 2).toFixed(2)} mm); actual corner radius will be ${(toolD / 2).toFixed(2)} mm.`,
      );
    }
  } else if (spec.kind === 'circ_pocket') {
    if (spec.diameter <= 0) {
      errors.push('Pocket diameter must be greater than 0 mm.');
    } else if (spec.diameter < toolD + finish * 2) {
      errors.push(
        `Tool diameter (${toolD.toFixed(2)} mm) does not fit inside Ø${spec.diameter} mm circular pocket.`,
      );
    }
  } else if (spec.kind === 'slot') {
    if (spec.length <= 0 || spec.width <= 0) {
      errors.push('Slot length and width must be greater than 0 mm.');
    } else if (spec.width < toolD) {
      errors.push(
        `Tool diameter (${toolD.toFixed(2)} mm) exceeds slot width (${spec.width} mm).`,
      );
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}

/**
 * Converts a Level 1 `ParametricPocketSpec` into a canonical `IgmCycleSpec`.
 */
export function pocketSpecToCycle(spec: ParametricPocketSpec): IgmCycleSpec {
  const stepOverMm = Math.max(0.05, (spec.toolDiameter * spec.stepOverPct) / 100);
  const finish = spec.finishAllowance && spec.finishAllowance > 0 ? spec.finishAllowance : undefined;

  if (spec.kind === 'rect_pocket') {
    return {
      kind: 'rect_pocket',
      centerX: numExpr(spec.centerX),
      centerY: numExpr(spec.centerY),
      lengthX: numExpr(spec.lengthX),
      widthY: numExpr(spec.widthY),
      surfaceZ: numExpr(spec.surfaceZ),
      depth: numExpr(spec.depth),
      retractZ: numExpr(spec.retractZ),
      stepDown: numExpr(spec.stepDown),
      stepOver: numExpr(stepOverMm),
      ...(spec.cornerRadius > 0 ? { cornerRadius: numExpr(spec.cornerRadius) } : {}),
      clockwise: spec.clockwise,
      feed: numExpr(spec.feed),
      plungeFeed: numExpr(spec.plungeFeed),
      toolDiameter: numExpr(spec.toolDiameter),
      ...(finish !== undefined ? { finishAllowance: numExpr(finish) } : {}),
    };
  }

  if (spec.kind === 'circ_pocket') {
    return {
      kind: 'circ_pocket',
      centerX: numExpr(spec.centerX),
      centerY: numExpr(spec.centerY),
      radius: numExpr(spec.diameter / 2),
      surfaceZ: numExpr(spec.surfaceZ),
      depth: numExpr(spec.depth),
      retractZ: numExpr(spec.retractZ),
      stepDown: numExpr(spec.stepDown),
      stepOver: numExpr(stepOverMm),
      clockwise: spec.clockwise,
      feed: numExpr(spec.feed),
      plungeFeed: numExpr(spec.plungeFeed),
      toolDiameter: numExpr(spec.toolDiameter),
      ...(finish !== undefined ? { finishAllowance: numExpr(finish) } : {}),
    };
  }

  return {
    kind: 'slot',
    centerX: numExpr(spec.centerX),
    centerY: numExpr(spec.centerY),
    length: numExpr(spec.length),
    width: numExpr(spec.width),
    ...(spec.angleDeg !== 0 ? { angleDeg: numExpr(spec.angleDeg) } : {}),
    surfaceZ: numExpr(spec.surfaceZ),
    depth: numExpr(spec.depth),
    retractZ: numExpr(spec.retractZ),
    stepDown: numExpr(spec.stepDown),
    feed: numExpr(spec.feed),
    plungeFeed: numExpr(spec.plungeFeed),
    clockwise: spec.clockwise,
  };
}

/**
 * Builds a complete `IgmProgram` containing the semantic pocket cycle.
 * This program can be lowered to RS274 G-code or emitted natively to Heidenhain
 * (`CYCL DEF 251/252/253`) or ProtoTRAK (`G105/G106`) via any registered dialect!
 */
export function buildPocketProgram(
  spec: ParametricPocketSpec,
  programName = 'POCKET',
): IgmProgram {
  const cycle = pocketSpecToCycle(spec);
  return {
    version: 1,
    units: 'mm',
    sourceDialect: 'cad-pocket',
    name: programName,
    main: [
      { type: 'units', unit: 'mm' },
      { type: 'plane', plane: 'G17' },
      { type: 'distance_mode', mode: 'absolute' },
      ...(spec.toolNumber !== undefined
        ? [{ type: 'tool_change' as const, tool: spec.toolNumber }]
        : []),
      {
        type: 'rapid',
        axes: {
          z: { value: numExpr(spec.retractZ), incremental: false },
        },
      },
      { type: 'cycle', cycle },
    ],
    subroutines: [],
  };
}

/**
 * Evaluates a Level 1 `ParametricPocketSpec` into an executable 3D `IgmDocument`
 * ready for 2D CAD display, 3D toolpath & cut-sim preview, and post-processing.
 */
export function generatePocketIgm(
  spec: ParametricPocketSpec,
  layerName?: string,
): IgmDocument {
  const program = buildPocketProgram(spec);
  const evalRes = evaluateIgmProgram(program, {
    toolDiameter: spec.toolDiameter,
  });

  const label =
    layerName ??
    (spec.kind === 'rect_pocket'
      ? `Rect Pocket ${spec.lengthX}×${spec.widthY}`
      : spec.kind === 'circ_pocket'
        ? `Circ Pocket Ø${spec.diameter}`
        : `Slot ${spec.length}×${spec.width}`);

  const layerId = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'pocket';

  const rawSegs = evalRes.document.layers.flatMap((l) =>
    l.segments.map((s) => ({ ...s, layer: layerId })),
  );
  // Drop leading positioning rapids from (0,0,0) so the pocket's bounds and 2D CAD display stay clean
  const firstCutIdx = rawSegs.findIndex((s) => s.kind === 'cut');
  const allSegs = firstCutIdx > 0 ? rawSegs.slice(firstCutIdx) : rawSegs;

  const doc: IgmDocument = {
    version: 1,
    units: 'mm',
    executable: true,
    layers: [
      {
        id: layerId,
        name: label,
        visible: true,
        segments: allSegs,
        semanticCycle: pocketSpecToCycle(spec),
      },
    ],
    bounds: computeBounds(allSegs),
    metadata: {
      pocketSpec: spec,
    },
  };

  return ensureSegmentIds(doc);
}

import type { CompiledCamLayer } from './cam-to-program';
import {
  computeBounds,
  ensureSegmentIds,
  numExpr,
  type IgmCycleSpec,
  type IgmDocument,
  type IgmParametricShape,
  type IgmProgram,
  type IgmSegment,
  type IgmShapeObject,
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
      { type: 'plane', plane: 'XY' },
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
      } as CompiledCamLayer,
    ],
    bounds: computeBounds(allSegs),
    metadata: {
      pocketSpec: spec,
    },
  };

  return ensureSegmentIds(doc);
}

/**
 * Extracts the pure 2D geometric shape definition (`IgmParametricShape`) from a
 * `ParametricPocketSpec`.
 */
export function pocketSpecToShape(spec: ParametricPocketSpec): IgmParametricShape {
  if (spec.kind === 'rect_pocket') {
    return {
      kind: 'rect',
      centerX: spec.centerX,
      centerY: spec.centerY,
      lengthX: spec.lengthX,
      widthY: spec.widthY,
      cornerRadius: spec.cornerRadius,
    };
  }
  if (spec.kind === 'circ_pocket') {
    return {
      kind: 'circle',
      centerX: spec.centerX,
      centerY: spec.centerY,
      diameter: spec.diameter,
    };
  }
  return {
    kind: 'slot',
    centerX: spec.centerX,
    centerY: spec.centerY,
    length: spec.length,
    width: spec.width,
    angleDeg: spec.angleDeg,
  };
}

/**
 * Builds an editable 2D closed contour (`kind: 'geometry'`) for a parametric
 * 2D shape (`rect`, `circle`, or `slot`).
 *
 * The resulting contour is standard 2D CAD geometry that works seamlessly with
 * Level 2 `applyLayerCamOperations` (including automatic `semanticCycle` detection
 * for Heidenhain/ProtoTRAK, island support, and live editing in CAD).
 */
export function buildParametricPocketContour(
  shape: IgmParametricShape,
  layerId = 'pocket',
): IgmSegment[] {
  const segs: IgmSegment[] = [];
  const line = (x0: number, y0: number, x1: number, y1: number) => {
    segs.push({
      type: 'line',
      kind: 'geometry',
      start: { x: x0, y: y0, z: 0 },
      end: { x: x1, y: y1, z: 0 },
      layer: layerId,
    });
  };
  const arc = (
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    cx: number,
    cy: number,
    clockwise = false,
  ) => {
    segs.push({
      type: 'arc',
      kind: 'geometry',
      start: { x: x0, y: y0, z: 0 },
      end: { x: x1, y: y1, z: 0 },
      center: { x: cx, y: cy },
      clockwise,
      plane: 'XY',
      layer: layerId,
    });
  };

  if (shape.kind === 'circle') {
    const r = Math.max(0.05, shape.diameter / 2);
    arc(shape.centerX + r, shape.centerY, shape.centerX + r, shape.centerY, shape.centerX, shape.centerY, false);
    return segs;
  }

  if (shape.kind === 'rect') {
    const hx = Math.max(0.05, shape.lengthX / 2);
    const hy = Math.max(0.05, shape.widthY / 2);
    const x0 = shape.centerX - hx;
    const x1 = shape.centerX + hx;
    const y0 = shape.centerY - hy;
    const y1 = shape.centerY + hy;
    const r = Math.max(0, Math.min(shape.cornerRadius, Math.min(hx, hy)));

    if (r <= 1e-4) {
      line(x0, y0, x1, y0);
      line(x1, y0, x1, y1);
      line(x1, y1, x0, y1);
      line(x0, y1, x0, y0);
      return segs;
    }

    const hasHoriz = x1 - r > x0 + r + 1e-5;
    const hasVert = y1 - r > y0 + r + 1e-5;
    if (hasHoriz) line(x0 + r, y0, x1 - r, y0);
    arc(x1 - r, y0, x1, y0 + r, x1 - r, y0 + r, false);
    if (hasVert) line(x1, y0 + r, x1, y1 - r);
    arc(x1, y1 - r, x1 - r, y1, x1 - r, y1 - r, false);
    if (hasHoriz) line(x1 - r, y1, x0 + r, y1);
    arc(x0 + r, y1, x0, y1 - r, x0 + r, y1 - r, false);
    if (hasVert) line(x0, y1 - r, x0, y0 + r);
    arc(x0, y0 + r, x0 + r, y0, x0 + r, y0 + r, false);
    return segs;
  }

  if (shape.kind === 'polygon') {
    const n = Math.max(3, Math.round(shape.sides));
    const R = Math.max(0.05, shape.radius);
    const baseRad = (shape.angleDeg * Math.PI) / 180;
    const step = (Math.PI * 2) / n;
    const verts: Array<{ x: number; y: number }> = [];
    for (let i = 0; i < n; i++) {
      const a = baseRad + i * step;
      verts.push({ x: shape.centerX + R * Math.cos(a), y: shape.centerY + R * Math.sin(a) });
    }

    const halfAngle = Math.PI / n;
    const maxCr = R * Math.cos(halfAngle);
    const cr = Math.max(0, Math.min(shape.cornerRadius, maxCr * 0.999));

    if (cr <= 1e-4) {
      for (let i = 0; i < n; i++) {
        const a = verts[i]!;
        const b = verts[(i + 1) % n]!;
        line(a.x, a.y, b.x, b.y);
      }
      return segs;
    }

    // Distance from vertex along each adjacent edge to the fillet tangency point
    const setback = cr * Math.tan(halfAngle);
    // Distance from polygon center to each corner fillet arc center
    const centerDist = Math.max(0, R - cr / Math.cos(halfAngle));

    for (let i = 0; i < n; i++) {
      const v0 = verts[i]!;
      const v1 = verts[(i + 1) % n]!;
      const v2 = verts[(i + 2) % n]!;

      const dx01 = v1.x - v0.x;
      const dy01 = v1.y - v0.y;
      const len01 = Math.hypot(dx01, dy01);
      const ux01 = dx01 / len01;
      const uy01 = dy01 / len01;

      const dx12 = v2.x - v1.x;
      const dy12 = v2.y - v1.y;
      const len12 = Math.hypot(dx12, dy12);
      const ux12 = dx12 / len12;
      const uy12 = dy12 / len12;

      const edgeStartX = v0.x + ux01 * setback;
      const edgeStartY = v0.y + uy01 * setback;
      const edgeEndX = v1.x - ux01 * setback;
      const edgeEndY = v1.y - uy01 * setback;
      if (Math.hypot(edgeEndX - edgeStartX, edgeEndY - edgeStartY) > 1e-5) {
        line(edgeStartX, edgeStartY, edgeEndX, edgeEndY);
      }

      const arcEndX = v1.x + ux12 * setback;
      const arcEndY = v1.y + uy12 * setback;
      const a1 = baseRad + ((i + 1) % n) * step;
      const cx = shape.centerX + centerDist * Math.cos(a1);
      const cy = shape.centerY + centerDist * Math.sin(a1);
      arc(edgeEndX, edgeEndY, arcEndX, arcEndY, cx, cy, false);
    }
    return segs;
  }

  // Slot (stadium shape rotated by angleDeg around center)
  const r = Math.max(0.05, shape.width / 2);
  const halfStraight = Math.max(0, (shape.length - shape.width) / 2);
  if (halfStraight <= 1e-4) {
    arc(shape.centerX + r, shape.centerY, shape.centerX + r, shape.centerY, shape.centerX, shape.centerY, false);
    return segs;
  }

  const rad = (shape.angleDeg * Math.PI) / 180;
  const ux = Math.cos(rad);
  const uy = Math.sin(rad);
  const nx = -uy;
  const ny = ux;

  const c1x = shape.centerX - ux * halfStraight;
  const c1y = shape.centerY - uy * halfStraight;
  const c2x = shape.centerX + ux * halfStraight;
  const c2y = shape.centerY + uy * halfStraight;

  const p1x = c1x - nx * r;
  const p1y = c1y - ny * r;
  const p2x = c2x - nx * r;
  const p2y = c2y - ny * r;
  const p3x = c2x + nx * r;
  const p3y = c2y + ny * r;
  const p4x = c1x + nx * r;
  const p4y = c1y + ny * r;

  line(p1x, p1y, p2x, p2y);
  arc(p2x, p2y, p3x, p3y, c2x, c2y, false);
  line(p3x, p3y, p4x, p4y);
  arc(p4x, p4y, p1x, p1y, c1x, c1y, false);
  return segs;
}

/**
 * Formats a concise human-readable label for a parametric pocket shape.
 */
export function formatParametricShapeLabel(shape: IgmParametricShape): string {
  if (shape.kind === 'rect') {
    return `Rect ${shape.lengthX}×${shape.widthY}`;
  }
  if (shape.kind === 'circle') {
    return `Circle Ø${shape.diameter}`;
  }
  if (shape.kind === 'polygon') {
    const n = Math.max(3, Math.round(shape.sides));
    const names: Record<number, string> = {
      3: 'Triangle',
      4: 'Square',
      5: 'Pentagon',
      6: 'Hexagon',
      7: 'Heptagon',
      8: 'Octagon',
    };
    const r = Math.round(shape.radius * 100) / 100;
    return `${names[n] ?? `${n}-gon`} R${r}`;
  }
  return `Slot ${shape.length}×${shape.width}`;
}

/**
 * Builds an editable 2D `IgmDocument` containing a single layer with an
 * `IgmShapeObject` and its `shapeId`-linked 2D contour segments.
 */
export function buildEditablePocketDocument(
  spec: ParametricPocketSpec,
  shapeName?: string,
  layerId = 'features',
): IgmDocument {
  const shape = pocketSpecToShape(spec);
  const label = shapeName ?? formatParametricShapeLabel(shape);
  const shapeId =
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'shape';

  const shapeObj: IgmShapeObject = { id: shapeId, name: label, shape };
  const segments = buildParametricPocketContour(shape, layerId).map((s) => ({
    ...s,
    shapeId,
  }));
  const doc: IgmDocument = {
    version: 1,
    units: 'mm',
    executable: false,
    layers: [
      {
        id: layerId,
        name: layerId === 'features' ? 'Features' : label,
        visible: true,
        shapes: [shapeObj],
        segments,
      },
    ],
    bounds: computeBounds(segments),
  };

  return ensureSegmentIds(doc);
}

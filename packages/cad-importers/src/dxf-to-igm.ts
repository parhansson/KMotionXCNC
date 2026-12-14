import DxfParser, {
  type IArcEntity,
  type ICircleEntity,
  type IDxf,
  type IEllipseEntity,
  type IEntity,
  type IInsertEntity,
  type ILineEntity,
  type ILwpolylineEntity,
  type IPoint,
  type IPolylineEntity,
  type ISplineEntity,
} from 'dxf-parser';
import {
  type ArcSegment,
  type IgmDocument,
  type IgmLayer,
  type LineSegment,
  type SplineSegment,
  computeBounds,
} from '@kmxcnc/igm';

export type DxfUnitOverride = 'mm' | 'in' | 'cm' | 'm' | 'ft' | 'pt' | 'px96';

export interface DxfParseOptions {
  /** Whether to read $INSUNITS from the DXF header (default: true). */
  useInsUnits?: boolean;
  /** Override input units instead of reading $INSUNITS header. */
  units?: DxfUnitOverride;
  /** Extra uniform scale factor (default: 1). */
  scale?: number;
  /** Number of segments used when approximating SPLINE (when preserveSplines is false) and ELLIPSE entities (default: 32). */
  splineSubdivisions?: number;
  /** Preserve DXF SPLINE entities as first-class IGM SplineSegments instead of pre-tessellating (default: true). */
  preserveSplines?: boolean;
}

export function getDxfInsUnitsLabel(insUnits: number | undefined): string {
  switch (insUnits) {
    case 0:
      return '0: Unitless';
    case 1:
      return '1: Inches';
    case 2:
      return '2: Feet';
    case 3:
      return '3: Miles';
    case 4:
      return '4: Millimeters';
    case 5:
      return '5: Centimeters';
    case 6:
      return '6: Meters';
    default:
      return insUnits !== undefined ? `${insUnits}: Other` : 'Not set';
  }
}

function getDxfUnitScale(
  dxf: IDxf,
  useInsUnits: boolean,
  overrideUnits?: DxfUnitOverride,
): number {
  if (overrideUnits) {
    switch (overrideUnits) {
      case 'in':
        return 25.4;
      case 'ft':
        return 304.8;
      case 'cm':
        return 10;
      case 'm':
        return 1000;
      case 'pt':
        return 25.4 / 72;
      case 'px96':
        return 25.4 / 96;
      case 'mm':
        return 1;
    }
  }
  if (!useInsUnits) {
    return 1;
  }
  const insUnits = dxf.header?.$INSUNITS;
  if (typeof insUnits === 'number') {
    switch (insUnits) {
      case 1: // Inches
        return 25.4;
      case 2: // Feet
        return 304.8;
      case 4: // Millimeters
        return 1;
      case 5: // Centimeters
        return 10;
      case 6: // Meters
        return 1000;
      default:
        return 1;
    }
  }
  return 1;
}

function dxfColorToHex(colorInt: number | undefined): string | undefined {
  if (colorInt === undefined || !Number.isFinite(colorInt)) return undefined;
  const hex = (colorInt & 0xffffff).toString(16).padStart(6, '0');
  return `#${hex}`;
}

/**
 * Converts a DXF bulge segment between p1 and p2 into an ArcSegment.
 * Bulge = tan(includedAngle / 4). Positive bulge = CCW, negative bulge = CW.
 */
function bulgeToArcSegment(
  p1: { x: number; y: number; z: number },
  p2: { x: number; y: number; z: number },
  bulge: number,
  layer: string,
  handle: string,
): ArcSegment | LineSegment {
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  const chord = Math.hypot(dx, dy);
  if (chord < 1e-9 || Math.abs(bulge) < 1e-9) {
    return {
      type: 'line',
      kind: 'geometry',
      start: p1,
      end: p2,
      layer,
      sourceRef: { source: 'dxf', key: handle, label: `DXF ${handle}` },
    };
  }

  const theta = 4 * Math.atan(Math.abs(bulge));
  const radius = chord / (2 * Math.sin(theta / 2));
  const sagittaOffset = radius * Math.cos(theta / 2);

  const mx = (p1.x + p2.x) / 2;
  const my = (p1.y + p2.y) / 2;
  // Unit normal to the left of p1->p2
  const nx = -dy / chord;
  const ny = dx / chord;

  // Positive bulge = CCW (center on left for <180 deg, right for >180 deg)
  const sign = bulge > 0 ? 1 : -1;
  const cx = mx + sign * sagittaOffset * nx;
  const cy = my + sign * sagittaOffset * ny;

  return {
    type: 'arc',
    kind: 'geometry',
    start: p1,
    end: p2,
    center: { x: cx, y: cy, z: p1.z },
    clockwise: bulge < 0,
    plane: 'XY',
    layer,
    sourceRef: { source: 'dxf', key: handle, label: `DXF ${handle}` },
  };
}

/**
 * Evaluates a B-spline curve at parameter t using Cox-de Boor recursion.
 */
function evalBSpline(
  degree: number,
  knots: number[],
  points: IPoint[],
  t: number,
): { x: number; y: number; z: number } {
  const n = points.length - 1;
  if (n < 0) return { x: 0, y: 0, z: 0 };

  // Find knot span
  let k = degree;
  for (let i = degree; i <= n; i++) {
    const ki = knots[i] ?? 0;
    const ki1 = knots[i + 1] ?? 0;
    if (t >= ki && t < ki1) {
      k = i;
      break;
    }
    if (i === n) k = n;
  }

  const d: Array<{ x: number; y: number; z: number }> = [];
  for (let j = 0; j <= degree; j++) {
    const pt = points[Math.max(0, Math.min(n, k - degree + j))];
    d.push({ x: pt?.x ?? 0, y: pt?.y ?? 0, z: pt?.z ?? 0 });
  }

  for (let r = 1; r <= degree; r++) {
    for (let j = degree; j >= r; j--) {
      const idx = k - degree + j;
      const denom = (knots[idx + degree + 1 - r] ?? 0) - (knots[idx] ?? 0);
      const alpha = Math.abs(denom) > 1e-12 ? (t - (knots[idx] ?? 0)) / denom : 0;
      const prev = d[j - 1] ?? { x: 0, y: 0, z: 0 };
      const curr = d[j] ?? { x: 0, y: 0, z: 0 };
      d[j] = {
        x: (1 - alpha) * prev.x + alpha * curr.x,
        y: (1 - alpha) * prev.y + alpha * curr.y,
        z: (1 - alpha) * prev.z + alpha * curr.z,
      };
    }
  }

  return d[degree] ?? { x: 0, y: 0, z: 0 };
}

function sampleSpline(spline: ISplineEntity, subdivisions: number): Array<{ x: number; y: number; z: number }> {
  const ctrl = spline.controlPoints;
  if (!ctrl || ctrl.length < 2) {
    const fit = spline.fitPoints ?? [];
    return fit.map((p) => ({ x: p.x, y: p.y, z: p.z ?? 0 }));
  }

  const degree = Math.min(spline.degreeOfSplineCurve || 3, ctrl.length - 1);
  let knots = spline.knotValues ?? [];
  const expectedKnots = ctrl.length + degree + 1;

  if (knots.length < expectedKnots) {
    // Generate clamped uniform knot vector
    knots = [];
    for (let i = 0; i < expectedKnots; i++) {
      if (i <= degree) knots.push(0);
      else if (i >= expectedKnots - degree - 1) knots.push(1);
      else knots.push((i - degree) / (ctrl.length - degree));
    }
  }

  const tMin = knots[degree] ?? 0;
  const tMax = knots[ctrl.length] ?? 1;
  if (Math.abs(tMax - tMin) < 1e-12) {
    return ctrl.map((p) => ({ x: p.x, y: p.y, z: p.z ?? 0 }));
  }

  const uniqueKnots: number[] = [tMin];
  for (const kv of knots) {
    if (kv > tMin + 1e-12 && kv < tMax - 1e-12) {
      const prev = uniqueKnots[uniqueKnots.length - 1] ?? tMin;
      if (kv - prev > 1e-12) {
        uniqueKnots.push(kv);
      }
    }
  }
  uniqueKnots.push(tMax);

  const spanCount = Math.max(1, uniqueKnots.length - 1);
  const stepsPerSpan =
    spanCount === 1
      ? subdivisions
      : Math.max(6, Math.min(subdivisions, Math.ceil(subdivisions / Math.min(spanCount, 4))));

  const pts: Array<{ x: number; y: number; z: number }> = [];
  for (let s = 0; s < spanCount; s++) {
    const u0 = uniqueKnots[s]!;
    const u1 = uniqueKnots[s + 1]!;
    const startStep = s === 0 ? 0 : 1;
    for (let i = startStep; i <= stepsPerSpan; i++) {
      const t = i === stepsPerSpan ? u1 : u0 + ((u1 - u0) * i) / stepsPerSpan;
      pts.push(evalBSpline(degree, knots, ctrl, t));
    }
  }
  return pts;
}

interface AffineTransform {
  a: number;
  b: number;
  c: number;
  d: number;
  tx: number;
  ty: number;
  sz: number;
  tz: number;
}

const IDENTITY_TRANSFORM: AffineTransform = {
  a: 1,
  b: 0,
  c: 0,
  d: 1,
  tx: 0,
  ty: 0,
  sz: 1,
  tz: 0,
};

function composeTransform(outer: AffineTransform, inner: AffineTransform): AffineTransform {
  return {
    a: outer.a * inner.a + outer.c * inner.b,
    b: outer.b * inner.a + outer.d * inner.b,
    c: outer.a * inner.c + outer.c * inner.d,
    d: outer.b * inner.c + outer.d * inner.d,
    tx: outer.a * inner.tx + outer.c * inner.ty + outer.tx,
    ty: outer.b * inner.tx + outer.d * inner.ty + outer.ty,
    sz: outer.sz * inner.sz,
    tz: outer.sz * inner.tz + outer.tz,
  };
}

function applyTransform(
  xform: AffineTransform,
  p: { x: number; y: number; z?: number },
): { x: number; y: number; z: number } {
  return {
    x: xform.a * p.x + xform.c * p.y + xform.tx,
    y: xform.b * p.x + xform.d * p.y + xform.ty,
    z: xform.sz * (p.z ?? 0) + xform.tz,
  };
}

function isUniform2DTransform(xform: AffineTransform): { uniform: boolean; scale: number; flipped: boolean } {
  const sx = Math.hypot(xform.a, xform.b);
  const sy = Math.hypot(xform.c, xform.d);
  const dot = xform.a * xform.c + xform.b * xform.d;
  const det = xform.a * xform.d - xform.b * xform.c;
  const scaleDiff = Math.abs(sx - sy);
  const tol = Math.max(1, sx, sy) * 1e-6;
  const uniform = sx > 1e-12 && scaleDiff <= tol && Math.abs(dot) <= tol * Math.max(1, sx);
  return { uniform, scale: (sx + sy) / 2, flipped: det < 0 };
}

function sampleArcPoints(
  center: { x: number; y: number; z?: number },
  radius: number,
  startAngle: number,
  endAngle: number,
  subdivisions: number,
): Array<{ x: number; y: number; z: number }> {
  let sweep = endAngle - startAngle;
  if (sweep <= 1e-12) sweep += Math.PI * 2;
  const steps = Math.max(8, Math.ceil((sweep / (Math.PI * 2)) * subdivisions));
  const cz = center.z ?? 0;
  const pts: Array<{ x: number; y: number; z: number }> = [];
  for (let i = 0; i <= steps; i++) {
    const a = startAngle + (sweep * i) / steps;
    pts.push({
      x: center.x + radius * Math.cos(a),
      y: center.y + radius * Math.sin(a),
      z: cz,
    });
  }
  return pts;
}

/**
 * Parses a DXF string into an IGM document (canonical mm).
 */
export function parseDxfToIgm(dxfText: string, options: DxfParseOptions = {}): IgmDocument {
  const parser = new DxfParser();
  const dxf = parser.parseSync(dxfText);

  if (!dxf) {
    return {
      version: 1,
      units: 'mm',
      executable: false,
      layers: [],
      bounds: computeBounds([]),
      metadata: { source: 'dxf', error: 'Failed to parse DXF' },
    };
  }

  const useInsUnits = options.useInsUnits !== false;
  const scale = getDxfUnitScale(dxf, useInsUnits, options.units) * (options.scale ?? 1);
  const insUnits = typeof dxf.header?.$INSUNITS === 'number' ? dxf.header.$INSUNITS : undefined;
  const subdivisions = Math.max(8, options.splineSubdivisions ?? 32);

  const layerTable = dxf.tables?.layer?.layers ?? {};
  const layerMap = new Map<string, IgmLayer>();

  const ensureLayer = (name: string): IgmLayer => {
    const id = name || '0';
    let layer = layerMap.get(id);
    if (!layer) {
      const def = layerTable[id];
      const color = dxfColorToHex(def?.color);
      layer = {
        id,
        name: def?.name ?? id,
        visible: def ? def.visible !== false && !def.frozen : true,
        ...(color ? { color } : {}),
        segments: [],
      };
      layerMap.set(id, layer);
    }
    return layer;
  };

  const blocks = dxf.blocks ?? {};
  let totalProcessedEntities = 0;

  const pushPolylinePoints = (
    layer: IgmLayer,
    pts: Array<{ x: number; y: number; z: number }>,
    handle: string,
  ) => {
    for (let i = 0; i + 1 < pts.length; i++) {
      const p0 = pts[i];
      const p1 = pts[i + 1];
      if (!p0 || !p1) continue;
      layer.segments.push({
        type: 'line',
        kind: 'geometry',
        start: p0,
        end: p1,
        layer: layer.id,
        sourceRef: { source: 'dxf', key: handle, label: `DXF ${handle}` },
      });
    }
  };

  const processEntities = (
    entityList: IEntity[],
    xform: AffineTransform,
    inheritedLayer: string | undefined,
    blockStack: Set<string>,
  ) => {
    const pt = (p: { x: number; y: number; z?: number }) => {
      const tp = applyTransform(xform, p);
      return {
        x: tp.x * scale,
        y: tp.y * scale,
        z: tp.z * scale,
      };
    };

    const { uniform: isUniform, scale: xformScale, flipped } = isUniform2DTransform(xform);

    for (let idx = 0; idx < entityList.length; idx++) {
      const entity = entityList[idx];
      if (!entity) continue;
      totalProcessedEntities++;

      const effectiveLayerName =
        entity.layer && entity.layer !== '0' ? entity.layer : inheritedLayer || entity.layer || '0';
      const handleStr = entity.handle != null ? String(entity.handle) : '';
      const handle = handleStr !== '' ? handleStr : `dxf-${totalProcessedEntities}`;

      if (entity.type === 'INSERT') {
        const ins = entity as IInsertEntity;
        const blockName = ins.name;
        if (!blockName || blockStack.has(blockName) || blockStack.size >= 32) continue;
        const block = blocks[blockName];
        if (!block || !block.entities?.length) continue;

        const sx = ins.xScale ?? 1;
        const sy = ins.yScale ?? 1;
        const sz = ins.zScale ?? 1;
        const rad = ((ins.rotation ?? 0) * Math.PI) / 180;
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);
        const bx = block.position?.x ?? 0;
        const by = block.position?.y ?? 0;
        const bz = block.position?.z ?? 0;
        const baseX = ins.position?.x ?? 0;
        const baseY = ins.position?.y ?? 0;
        const baseZ = ins.position?.z ?? 0;

        const cols = Math.max(1, ins.columnCount ?? 1);
        const rows = Math.max(1, ins.rowCount ?? 1);
        const colSpacing = ins.columnSpacing ?? 0;
        const rowSpacing = ins.rowSpacing ?? 0;

        const a = cos * sx;
        const b = sin * sx;
        const c = -sin * sy;
        const d = cos * sy;

        const nextStack = new Set(blockStack);
        nextStack.add(blockName);

        for (let row = 0; row < rows; row++) {
          for (let col = 0; col < cols; col++) {
            const gx = col * colSpacing;
            const gy = row * rowSpacing;
            const px = baseX + cos * gx - sin * gy;
            const py = baseY + sin * gx + cos * gy;
            const localTransform: AffineTransform = {
              a,
              b,
              c,
              d,
              tx: px - (a * bx + c * by),
              ty: py - (b * bx + d * by),
              sz,
              tz: baseZ - sz * bz,
            };
            processEntities(
              block.entities,
              composeTransform(xform, localTransform),
              effectiveLayerName,
              nextStack,
            );
          }
        }
        continue;
      }

      const layer = ensureLayer(effectiveLayerName);

      switch (entity.type) {
        case 'POINT': {
          const rawPt = (entity as { position?: { x: number; y: number; z?: number } }).position;
          if (rawPt && Number.isFinite(rawPt.x) && Number.isFinite(rawPt.y)) {
            const p = pt(rawPt);
            layer.segments.push({
              type: 'point',
              kind: 'geometry',
              start: p,
              end: { ...p },
              layer: layer.id,
              sourceRef: { source: 'dxf', key: handle, label: `DXF ${handle}` },
            });
          }
          break;
        }

        case 'LINE': {
          const line = entity as ILineEntity;
          const v0 = line.vertices?.[0];
          const v1 = line.vertices?.[1];
          if (v0 && v1) {
            layer.segments.push({
              type: 'line',
              kind: 'geometry',
              start: pt(v0),
              end: pt(v1),
              layer: layer.id,
              sourceRef: { source: 'dxf', key: handle, label: `DXF ${handle}` },
            });
          }
          break;
        }

        case 'LWPOLYLINE': {
          const poly = entity as ILwpolylineEntity;
          const verts = poly.vertices ?? [];
          if (verts.length < 2) break;
          const rawZ = poly.elevation ?? 0;
          const count = poly.shape ? verts.length : verts.length - 1;
          for (let i = 0; i < count; i++) {
            const v0 = verts[i];
            const v1 = verts[(i + 1) % verts.length];
            if (!v0 || !v1) continue;
            const p0 = pt({ x: v0.x, y: v0.y, z: rawZ });
            const p1 = pt({ x: v1.x, y: v1.y, z: rawZ });
            if (v0.bulge && Math.abs(v0.bulge) > 1e-9) {
              if (isUniform) {
                const effBulge = flipped ? -v0.bulge : v0.bulge;
                layer.segments.push(bulgeToArcSegment(p0, p1, effBulge, layer.id, handle));
              } else {
                const localArc = bulgeToArcSegment(
                  { x: v0.x, y: v0.y, z: rawZ },
                  { x: v1.x, y: v1.y, z: rawZ },
                  v0.bulge,
                  layer.id,
                  handle,
                );
                if (localArc.type === 'arc') {
                  const r = Math.hypot(localArc.start.x - localArc.center.x, localArc.start.y - localArc.center.y);
                  const a0 = Math.atan2(localArc.start.y - localArc.center.y, localArc.start.x - localArc.center.x);
                  const a1 = Math.atan2(localArc.end.y - localArc.center.y, localArc.end.x - localArc.center.x);
                  const sampled = localArc.clockwise
                    ? sampleArcPoints(localArc.center, r, a1, a0, subdivisions).reverse()
                    : sampleArcPoints(localArc.center, r, a0, a1, subdivisions);
                  pushPolylinePoints(layer, sampled.map(pt), handle);
                } else {
                  layer.segments.push({
                    type: 'line',
                    kind: 'geometry',
                    start: p0,
                    end: p1,
                    layer: layer.id,
                    sourceRef: { source: 'dxf', key: handle, label: `DXF ${handle}` },
                  });
                }
              }
            } else {
              layer.segments.push({
                type: 'line',
                kind: 'geometry',
                start: p0,
                end: p1,
                layer: layer.id,
                sourceRef: { source: 'dxf', key: handle, label: `DXF ${handle}` },
              });
            }
          }
          break;
        }

        case 'POLYLINE': {
          const poly = entity as IPolylineEntity;
          const verts = poly.vertices ?? [];
          if (verts.length < 2) break;
          const count = poly.shape ? verts.length : verts.length - 1;
          for (let i = 0; i < count; i++) {
            const v0 = verts[i];
            const v1 = verts[(i + 1) % verts.length];
            if (!v0 || !v1) continue;
            const p0 = pt(v0);
            const p1 = pt(v1);
            const bulge = (v0 as unknown as { bulge?: number }).bulge;
            if (bulge && Math.abs(bulge) > 1e-9) {
              const effBulge = flipped ? -bulge : bulge;
              layer.segments.push(bulgeToArcSegment(p0, p1, effBulge, layer.id, handle));
            } else {
              layer.segments.push({
                type: 'line',
                kind: 'geometry',
                start: p0,
                end: p1,
                layer: layer.id,
                sourceRef: { source: 'dxf', key: handle, label: `DXF ${handle}` },
              });
            }
          }
          break;
        }

        case 'CIRCLE': {
          const circle = entity as ICircleEntity;
          if (circle.radius > 1e-9) {
            if (isUniform) {
              const center = pt(circle.center);
              const r = circle.radius * xformScale * scale;
              if (r > 1e-9) {
                const startEnd = { x: center.x + r, y: center.y, z: center.z };
                layer.segments.push({
                  type: 'arc',
                  kind: 'geometry',
                  start: startEnd,
                  end: { ...startEnd },
                  center,
                  clockwise: flipped,
                  plane: 'XY',
                  layer: layer.id,
                  sourceRef: { source: 'dxf', key: handle, label: `DXF ${handle}` },
                });
              }
            } else {
              const sampled = sampleArcPoints(
                { x: circle.center.x, y: circle.center.y, z: circle.center.z ?? 0 },
                circle.radius,
                0,
                Math.PI * 2,
                subdivisions,
              );
              pushPolylinePoints(layer, sampled.map(pt), handle);
            }
          }
          break;
        }

        case 'ARC': {
          const arc = entity as IArcEntity;
          if (arc.radius > 1e-9) {
            // dxf-parser converts DXF arc angles to radians
            const startAngle = arc.startAngle;
            const endAngle = arc.endAngle;
            const rawStart = {
              x: arc.center.x + arc.radius * Math.cos(startAngle),
              y: arc.center.y + arc.radius * Math.sin(startAngle),
              z: arc.center.z ?? 0,
            };
            const rawEnd = {
              x: arc.center.x + arc.radius * Math.cos(endAngle),
              y: arc.center.y + arc.radius * Math.sin(endAngle),
              z: arc.center.z ?? 0,
            };
            if (isUniform) {
              layer.segments.push({
                type: 'arc',
                kind: 'geometry',
                start: pt(rawStart),
                end: pt(rawEnd),
                center: pt(arc.center),
                clockwise: flipped, // DXF arcs are CCW in local space; reflection flips to CW
                plane: 'XY',
                layer: layer.id,
                sourceRef: { source: 'dxf', key: handle, label: `DXF ${handle}` },
              });
            } else {
              const sampled = sampleArcPoints(
                { x: arc.center.x, y: arc.center.y, z: arc.center.z ?? 0 },
                arc.radius,
                startAngle,
                endAngle,
                subdivisions,
              );
              pushPolylinePoints(layer, sampled.map(pt), handle);
            }
          }
          break;
        }

        case 'SPLINE': {
          const spline = entity as ISplineEntity;
          const preserveSplines = options.preserveSplines ?? true;
          const ctrl = spline.controlPoints;
          if (preserveSplines && ctrl && ctrl.length >= 2) {
            const transformedCtrl = ctrl.map((c) => pt(c));
            const degree = Math.max(1, Math.min(spline.degreeOfSplineCurve || 3, transformedCtrl.length - 1));
            const knots =
              spline.knotValues && spline.knotValues.length === transformedCtrl.length + degree + 1
                ? [...spline.knotValues]
                : undefined;
            const first = transformedCtrl[0]!;
            const last = transformedCtrl[transformedCtrl.length - 1]!;
            const seg: SplineSegment = {
              type: 'spline',
              kind: 'geometry',
              start: { x: first.x, y: first.y, z: first.z },
              end: { x: last.x, y: last.y, z: last.z },
              degree,
              controlPoints: transformedCtrl,
              ...(knots ? { knots } : {}),
              layer: layer.id,
              sourceRef: { source: 'dxf', key: handle, label: `DXF ${handle}` },
            };
            layer.segments.push(seg);
          } else {
            const pts = sampleSpline(spline, subdivisions);
            pushPolylinePoints(layer, pts.map(pt), handle);
          }
          break;
        }

        case 'ELLIPSE': {
          const ell = entity as IEllipseEntity;
          const cx = ell.center.x;
          const cy = ell.center.y;
          const cz = ell.center.z ?? 0;
          const mx = ell.majorAxisEndPoint.x;
          const my = ell.majorAxisEndPoint.y;
          const a = Math.hypot(mx, my);
          const b = a * (ell.axisRatio || 1);
          const rot = Math.atan2(my, mx);
          const cosR = Math.cos(rot);
          const sinR = Math.sin(rot);
          const t0 = ell.startAngle ?? 0;
          let t1 = ell.endAngle ?? Math.PI * 2;
          if (t1 <= t0) t1 += Math.PI * 2;
          const pts: Array<{ x: number; y: number; z: number }> = [];
          for (let i = 0; i <= subdivisions; i++) {
            const t = t0 + ((t1 - t0) * i) / subdivisions;
            const lx = a * Math.cos(t);
            const ly = b * Math.sin(t);
            pts.push(
              pt({
                x: cx + lx * cosR - ly * sinR,
                y: cy + lx * sinR + ly * cosR,
                z: cz,
              }),
            );
          }
          pushPolylinePoints(layer, pts, handle);
          break;
        }

        default:
          break;
      }
    }
  };

  processEntities(dxf.entities ?? [], IDENTITY_TRANSFORM, undefined, new Set());

  const layers = Array.from(layerMap.values()).filter((l) => l.segments.length > 0);

  return {
    version: 1,
    units: 'mm',
    executable: false,
    layers,
    bounds: computeBounds(layers),
    metadata: {
      source: 'dxf',
      scale,
      insUnits,
      entityCount: totalProcessedEntities,
    },
  };
}

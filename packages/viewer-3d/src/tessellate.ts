import { evaluateMotion, prepareMotion, previewChordSteps, samplePreviewArc } from '@kmxcnc/machining-geometry/motion';
import {
  sampleBezier,
  sampleSpline,
  type IgmDocument,
  type IgmSegment,
  type LineSegment,
  type MoveKind,
  type SourceRef,
  type Vec8,
} from '@kmxcnc/igm';
import type {
  RenderLayerBuffer,
  RenderSceneData,
  RotaryAxisAOptions,
  TessellateOptions,
  Vec3,
} from './types';

const DEFAULT_ARC_TOLERANCE_MM = 0.015;
const DEG_TO_RAD = Math.PI / 180;
const MOVE_KINDS: readonly MoveKind[] = ['rapid', 'cut', 'geometry'];

/**
 * Projects an 8-axis IGM point into 3D space (mm).
 * When `rotaryAxisA.enabled` is true, maps the A axis (degrees) cylindrically
 * around the X axis with base cylinder radius `radiusMm` + Z offset.
 */
export function projectPoint(pt: Vec8, rotary?: RotaryAxisAOptions): Vec3 {
  if (!rotary?.enabled) {
    return { x: pt.x, y: pt.y, z: pt.z };
  }
  const theta = (pt.a ?? 0) * DEG_TO_RAD;
  const r = rotary.radiusMm + pt.z;
  const cos = Math.cos(theta);
  const sin = Math.sin(theta);
  return {
    x: pt.x,
    y: pt.y * cos - r * sin,
    z: pt.y * sin + r * cos,
  };
}

/**
 * Tessellates a line segment into a polyline of Vec8 points.
 * Subdivides rotary A moves when cylindrical projection is enabled so the
 * projected path curves smoothly around the cylinder.
 */
function tessellateLine(
  seg: LineSegment,
  toleranceMm: number,
  rotary?: RotaryAxisAOptions,
): Vec8[] {
  if (!rotary?.enabled) {
    return [seg.start, seg.end];
  }

  const a0 = seg.start.a ?? 0;
  const a1 = seg.end.a ?? 0;
  const deltaRad = (a1 - a0) * DEG_TO_RAD;
  if (Math.abs(deltaRad) < 1e-6) {
    return [seg.start, seg.end];
  }

  const effectiveRadius = Math.max(
    Math.abs(rotary.radiusMm + seg.start.z),
    Math.abs(rotary.radiusMm + seg.end.z),
    Math.abs(rotary.radiusMm),
  );
  const steps = previewChordSteps(effectiveRadius, deltaRad, toleranceMm);
  const motion = prepareMotion(seg);
  const points = [seg.start];
  for (let i = 1; i < steps; i++) points.push(evaluateMotion(motion, i / steps));
  points.push(seg.end);
  return points;
}

function tessellateSegment(
  seg: IgmSegment,
  toleranceMm: number,
  rotary?: RotaryAxisAOptions,
): Vec8[] {
  if (seg.type === 'point') {
    return [];
  }
  if (seg.type === 'line') {
    return tessellateLine(seg, toleranceMm, rotary);
  }
  if (seg.type === 'bezier') {
    return sampleBezier(seg, toleranceMm);
  }
  if (seg.type === 'spline') {
    return sampleSpline(seg, toleranceMm);
  }
  return samplePreviewArc(seg, toleranceMm);
}

interface LayerBucket {
  coords: number[];
  sourceRefs: (SourceRef | null)[];
}

/**
 * Pure, renderer-independent tessellation of an IGM document into packed
 * Float32Array line-segment buffers grouped by layer and MoveKind.
 */
export function tessellateIgm(
  doc: IgmDocument,
  options?: TessellateOptions,
): RenderSceneData {
  const toleranceMm = options?.arcToleranceMm ?? DEFAULT_ARC_TOLERANCE_MM;
  const rotary = options?.rotaryAxisA;

  const layers: RenderLayerBuffer[] = [];
  let totalSegments = 0;

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;

  const expandBounds = (p: Vec3): void => {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.z < minZ) minZ = p.z;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
    if (p.z > maxZ) maxZ = p.z;
  };

  for (const layer of doc.layers) {
    if (!layer.visible) continue;

    const buckets: Record<MoveKind, LayerBucket> = {
      rapid: { coords: [], sourceRefs: [] },
      cut: { coords: [], sourceRefs: [] },
      geometry: { coords: [], sourceRefs: [] },
    };

    for (const seg of layer.segments) {
      if (seg.type === 'point') {
        const bucket = buckets[seg.kind];
        const ref: SourceRef | null = seg.sourceRef ?? null;
        const r = 1.5;
        const p = seg.start;
        const pairs: [Vec8, Vec8][] = [
          [
            { ...p, x: p.x - r },
            { ...p, x: p.x + r },
          ],
          [
            { ...p, y: p.y - r },
            { ...p, y: p.y + r },
          ],
        ];
        for (const [aRaw, bRaw] of pairs) {
          const a = projectPoint(aRaw, rotary);
          const b = projectPoint(bRaw, rotary);
          expandBounds(a);
          expandBounds(b);
          bucket.coords.push(a.x, a.y, a.z, b.x, b.y, b.z);
          bucket.sourceRefs.push(ref);
        }
        continue;
      }

      const polyline = tessellateSegment(seg, toleranceMm, rotary);
      if (polyline.length < 2) continue;

      const bucket = buckets[seg.kind];
      const ref: SourceRef | null = seg.sourceRef ?? null;

      let prev = projectPoint(polyline[0]!, rotary);
      expandBounds(prev);

      for (let i = 1; i < polyline.length; i++) {
        const curr = projectPoint(polyline[i]!, rotary);
        expandBounds(curr);
        bucket.coords.push(prev.x, prev.y, prev.z, curr.x, curr.y, curr.z);
        bucket.sourceRefs.push(ref);
        prev = curr;
      }
    }

    for (const kind of MOVE_KINDS) {
      const bucket = buckets[kind];
      const segmentCount = bucket.sourceRefs.length;
      if (segmentCount === 0) continue;

      layers.push({
        layerId: layer.id,
        kind,
        positions: new Float32Array(bucket.coords),
        segmentCount,
        sourceRefs: bucket.sourceRefs,
      });
      totalSegments += segmentCount;
    }
  }

  const bounds =
    totalSegments > 0
      ? {
          min: { x: minX, y: minY, z: minZ },
          max: { x: maxX, y: maxY, z: maxZ },
        }
      : {
          min: { x: 0, y: 0, z: 0 },
          max: { x: 0, y: 0, z: 0 },
        };

  return {
    layers,
    bounds,
    totalSegments,
  };
}

import {
  computeSegmentBounds,
  getArcGeometry,
  type IgmDocument,
  type IgmSegment,
} from '@kmxcnc/igm';
import { getArcMetrics, getCurveMetrics } from './geometry';
import { intersectSegments2D } from './intersections';
import type { Point2D, SnapOptions, SnapResult } from './types';

export const DEFAULT_SNAP_OPTIONS: SnapOptions = {
  enabled: true,
  endpoint: true,
  intersection: true,
  midpoint: true,
  center: true,
  tangent: true,
  grid: true,
  gridStepMm: 5,
  snapRadiusMm: 3,
};

/**
 * Finds the best snap point (object snaps first: endpoint > center > midpoint, then grid).
 */
export function findSnapPoint(
  doc: IgmDocument,
  worldPt: Point2D,
  options: SnapOptions,
): SnapResult {
  if (!options.enabled) {
    return { point: worldPt, kind: 'none' };
  }

  let best: SnapResult | null = null;
  let bestScore = Infinity;

  const tryCandidate = (
    pt: Point2D,
    kind: 'endpoint' | 'intersection' | 'midpoint' | 'center' | 'tangent',
    priorityBias: number,
    segmentId?: string,
  ) => {
    const dist = Math.hypot(pt.x - worldPt.x, pt.y - worldPt.y);
    if (dist > options.snapRadiusMm) return;
    // Slight bias so endpoints win over midpoints at equal distance
    const score = dist + priorityBias;
    if (score < bestScore) {
      bestScore = score;
      best = { point: pt, kind, segmentId };
    }
  };

  const nearbyForIntersection: IgmSegment[] = [];
  const checkIntersection = options.intersection !== false;
  const checkTangent = options.tangent !== false && Boolean(options.anchorPoint);

  if (options.endpoint || options.midpoint || options.center || checkIntersection || checkTangent) {
    for (const layer of doc.layers) {
      if (!layer.visible) continue;
      for (const seg of layer.segments) {
        if (seg.id && options.excludeSegmentIds?.has(seg.id)) continue;

        if (checkIntersection && (seg.type === 'line' || seg.type === 'arc')) {
          const b = computeSegmentBounds(seg);
          const pad = options.snapRadiusMm;
          if (
            !b.empty &&
            worldPt.x >= b.min.x - pad &&
            worldPt.x <= b.max.x + pad &&
            worldPt.y >= b.min.y - pad &&
            worldPt.y <= b.max.y + pad
          ) {
            nearbyForIntersection.push(seg);
          }
        }

        if (options.endpoint) {
          tryCandidate({ x: seg.start.x, y: seg.start.y }, 'endpoint', 0, seg.id);
          tryCandidate({ x: seg.end.x, y: seg.end.y }, 'endpoint', 0, seg.id);
        }

        if (seg.type === 'line') {
          if (options.midpoint) {
            tryCandidate(
              {
                x: (seg.start.x + seg.end.x) / 2,
                y: (seg.start.y + seg.end.y) / 2,
              },
              'midpoint',
              0.05,
              seg.id,
            );
          }
        } else if (seg.type === 'arc') {
          if (options.center) {
            tryCandidate({ x: seg.center.x, y: seg.center.y }, 'center', 0.02, seg.id);
          }
          if (options.midpoint) {
            const m = getArcMetrics(seg);
            tryCandidate(m.midpoint, 'midpoint', 0.05, seg.id);
          }
          if (checkTangent && options.anchorPoint) {
            const g = getArcGeometry(seg);
            if (g.radius > 1e-4) {
              const dx = options.anchorPoint.x - g.cu;
              const dy = options.anchorPoint.y - g.cv;
              const d = Math.hypot(dx, dy);
              if (d > g.radius + 1e-4) {
                const baseAngle = Math.atan2(dy, dx);
                const phi = Math.acos(Math.min(1, g.radius / d));
                const isFull = Math.abs(g.sweep) >= Math.PI * 2 - 1e-5;
                const TWO_PI = Math.PI * 2;
                const norm = (a: number) => ((a % TWO_PI) + TWO_PI) % TWO_PI;
                for (const sign of [1, -1] as const) {
                  const ang = baseAngle + sign * phi;
                  let onArc = isFull;
                  if (!onArc) {
                    const delta =
                      g.sweep >= 0 ? norm(ang - g.startAngle) : norm(g.startAngle - ang);
                    onArc = delta <= Math.abs(g.sweep) + 1e-4;
                  }
                  if (onArc) {
                    tryCandidate(
                      {
                        x: g.cu + g.radius * Math.cos(ang),
                        y: g.cv + g.radius * Math.sin(ang),
                      },
                      'tangent',
                      0.015,
                      seg.id,
                    );
                  }
                }
              }
            }
          }
        } else if (seg.type === 'point') {
          if (options.endpoint || options.center) {
            tryCandidate({ x: seg.start.x, y: seg.start.y }, 'center', 0, seg.id);
          }
        } else {
          if (options.midpoint) {
            const m = getCurveMetrics(seg);
            tryCandidate(m.midpoint, 'midpoint', 0.05, seg.id);
          }
        }
      }
    }

    if (checkIntersection && nearbyForIntersection.length >= 2) {
      const cap = Math.min(nearbyForIntersection.length, 32);
      for (let i = 0; i < cap; i++) {
        for (let j = i + 1; j < cap; j++) {
          const pts = intersectSegments2D(nearbyForIntersection[i]!, nearbyForIntersection[j]!);
          for (const pt of pts) {
            tryCandidate(pt, 'intersection', 0.01, nearbyForIntersection[i]!.id);
          }
        }
      }
    }
  }

  if (best) return best;

  if (options.grid && options.gridStepMm > 0) {
    const step = options.gridStepMm;
    const gx = Math.round(worldPt.x / step) * step;
    const gy = Math.round(worldPt.y / step) * step;
    const dist = Math.hypot(gx - worldPt.x, gy - worldPt.y);
    if (dist <= Math.max(options.snapRadiusMm, step * 0.75)) {
      return { point: { x: gx, y: gy }, kind: 'grid' };
    }
  }

  return { point: worldPt, kind: 'none' };
}

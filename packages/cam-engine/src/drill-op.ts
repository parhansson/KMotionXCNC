import type {
  ArcSegment,
  CamOperationDrillParams,
  IgmSegment,
  LineSegment,
} from '@kmxcnc/igm';
import { chainContourSegments } from './contour-lead';
import type { CamJobDefaults } from './cam-compiler';

const EPS = 1e-6;

export interface DrillHoleCenter {
  x: number;
  y: number;
  diameter: number;
}

export interface GenerateDrillResult {
  segments: IgmSegment[];
  holes: DrillHoleCenter[];
  warnings: string[];
}

function isFullCircleArc(seg: IgmSegment): seg is ArcSegment {
  if (seg.type !== 'arc' || seg.plane !== 'XY') return false;
  return Math.hypot(seg.start.x - seg.end.x, seg.start.y - seg.end.y) <= 1e-3;
}

function makeDrillLine(
  start: { x: number; y: number; z: number },
  end: { x: number; y: number; z: number },
  kind: 'rapid' | 'cut',
  layer: string,
  feedRate?: number,
  toolNumber?: number,
): LineSegment {
  return {
    type: 'line',
    kind,
    start,
    end,
    layer,
    ...(feedRate !== undefined ? { feedRate } : {}),
    ...(toolNumber !== undefined ? { toolNumber } : {}),
  };
}

/**
 * Extracts drill hole centers from CAD target segments (points, full circles, and closed multi-arc circles),
 * optionally filtering by `minHoleDiameter` / `maxHoleDiameter`.
 */
export function extractDrillCenters(
  segments: readonly IgmSegment[],
  filter?: { minHoleDiameter?: number; maxHoleDiameter?: number },
): DrillHoleCenter[] {
  const raw: DrillHoleCenter[] = [];
  const nonCircleSegs: IgmSegment[] = [];

  for (const seg of segments) {
    if (seg.type === 'point') {
      raw.push({
        x: seg.start.x,
        y: seg.start.y,
        diameter: seg.diameter ?? 0,
      });
    } else if (isFullCircleArc(seg)) {
      const r = Math.hypot(seg.start.x - seg.center.x, seg.start.y - seg.center.y);
      if (r > 1e-4) {
        raw.push({ x: seg.center.x, y: seg.center.y, diameter: r * 2 });
      }
    } else {
      nonCircleSegs.push(seg);
    }
  }

  // Also detect closed multi-arc circles (e.g. two 180-degree arcs exported from DXF/SVG)
  if (nonCircleSegs.length > 0) {
    const chains = chainContourSegments(nonCircleSegs);
    for (const ch of chains) {
      if (!ch.closed || ch.segments.length === 0) continue;
      if (ch.segments.every((s) => s.type === 'arc')) {
        const first = ch.segments[0] as ArcSegment;
        const r = Math.hypot(first.start.x - first.center.x, first.start.y - first.center.y);
        const sameCenter = ch.segments.every(
          (s) =>
            s.type === 'arc' &&
            Math.hypot(s.center.x - first.center.x, s.center.y - first.center.y) <= 0.05 &&
            Math.abs(Math.hypot(s.start.x - s.center.x, s.start.y - s.center.y) - r) <= 0.05,
        );
        if (sameCenter && r > 1e-4) {
          raw.push({ x: first.center.x, y: first.center.y, diameter: r * 2 });
        }
      }
    }
  }

  // Deduplicate centers within 0.05 mm and apply optional diameter filter
  // (pure CAD points with diameter === 0 always pass the diameter filter so they can be drilled directly).
  const unique: DrillHoleCenter[] = [];
  for (const h of raw) {
    if (h.diameter > 0) {
      if (
        filter?.minHoleDiameter !== undefined &&
        Number.isFinite(filter.minHoleDiameter) &&
        h.diameter < filter.minHoleDiameter - 0.01
      ) {
        continue;
      }
      if (
        filter?.maxHoleDiameter !== undefined &&
        Number.isFinite(filter.maxHoleDiameter) &&
        h.diameter > filter.maxHoleDiameter + 0.01
      ) {
        continue;
      }
    }
    if (!unique.some((u) => Math.hypot(u.x - h.x, u.y - h.y) <= 0.05)) {
      unique.push(h);
    }
  }

  return unique;
}

/**
 * Generates an executable 3D drilling toolpath (simple plunge or chip-breaking peck cycle)
 * for all detected hole centers in `targetSegments`.
 */
export function generateDrillToolpath(
  targetSegments: readonly IgmSegment[],
  params: CamOperationDrillParams,
  layerId: string,
  jobDefaults?: CamJobDefaults,
  initialPos?: { x: number; y: number; z: number },
): GenerateDrillResult {
  const warnings: string[] = [];
  const holes = extractDrillCenters(targetSegments, {
    minHoleDiameter: params.minHoleDiameter,
    maxHoleDiameter: params.maxHoleDiameter,
  });

  if (holes.length === 0) {
    warnings.push('No circular holes matched the Drill operation target/diameter filter.');
    return { segments: [], holes: [], warnings };
  }

  const surfaceZ = params.surfaceZ ?? 0;
  const totalDepth = Math.max(0.05, Math.abs(params.depth));
  const targetZ = surfaceZ - totalDepth;
  const rawClearance = params.clearanceZ ?? jobDefaults?.clearanceZ ?? Math.max(surfaceZ + 5, 5);
  const defaultRetract =
    rawClearance > surfaceZ + 0.5 ? Math.min(rawClearance, surfaceZ + 2) : surfaceZ + 2;
  const retractZ = params.retractZ ?? defaultRetract;
  const clearanceZ =
    params.clearanceZ !== undefined ? params.clearanceZ : Math.max(rawClearance, retractZ);
  const cycle = params.cycle ?? 'peck';
  const peckDepth = Math.max(0.1, params.peckDepth ?? 2);
  const plungeFeed =
    params.plungeFeed && params.plungeFeed > 0
      ? params.plungeFeed
      : (jobDefaults?.plungeFeedRate ?? 120);
  const toolNumber = params.toolNumber;

  const out: IgmSegment[] = [];
  let curPos = initialPos ? { ...initialPos } : { x: holes[0]!.x, y: holes[0]!.y, z: clearanceZ };
  let hasStarted = Boolean(initialPos);

  for (const hole of holes) {
    if (!hasStarted) {
      out.push(
        makeDrillLine(
          { x: hole.x, y: hole.y, z: clearanceZ },
          { x: hole.x, y: hole.y, z: clearanceZ },
          'rapid',
          layerId,
          undefined,
          toolNumber,
        ),
      );
      curPos = { x: hole.x, y: hole.y, z: clearanceZ };
      if (Math.abs(curPos.z - retractZ) > EPS) {
        out.push(
          makeDrillLine(
            curPos,
            { x: hole.x, y: hole.y, z: retractZ },
            'rapid',
            layerId,
            undefined,
            toolNumber,
          ),
        );
        curPos = { x: hole.x, y: hole.y, z: retractZ };
      }
      hasStarted = true;
    } else {
      const travelZ = Math.max(curPos.z, clearanceZ);
      if (curPos.z < travelZ - EPS) {
        out.push(
          makeDrillLine(
            curPos,
            { x: curPos.x, y: curPos.y, z: travelZ },
            'rapid',
            layerId,
            undefined,
            toolNumber,
          ),
        );
        curPos = { x: curPos.x, y: curPos.y, z: travelZ };
      }
      if (Math.hypot(hole.x - curPos.x, hole.y - curPos.y) > EPS) {
        out.push(
          makeDrillLine(
            curPos,
            { x: hole.x, y: hole.y, z: travelZ },
            'rapid',
            layerId,
            undefined,
            toolNumber,
          ),
        );
        curPos = { x: hole.x, y: hole.y, z: travelZ };
      }
      if (Math.abs(curPos.z - retractZ) > EPS) {
        out.push(
          makeDrillLine(
            curPos,
            { x: hole.x, y: hole.y, z: retractZ },
            'rapid',
            layerId,
            undefined,
            toolNumber,
          ),
        );
        curPos = { x: hole.x, y: hole.y, z: retractZ };
      }
    }

    if (cycle === 'peck' && peckDepth < totalDepth - EPS) {
      const peckCount = Math.max(1, Math.ceil(totalDepth / peckDepth - 1e-9));
      for (let i = 1; i <= peckCount; i++) {
        const z = surfaceZ - Math.min(totalDepth, i * peckDepth);
        out.push(
          makeDrillLine(curPos, { x: hole.x, y: hole.y, z }, 'cut', layerId, plungeFeed, toolNumber),
        );
        curPos = { x: hole.x, y: hole.y, z };
        out.push(
          makeDrillLine(curPos, { x: hole.x, y: hole.y, z: retractZ }, 'rapid', layerId, undefined, toolNumber),
        );
        curPos = { x: hole.x, y: hole.y, z: retractZ };
      }
    } else {
      out.push(
        makeDrillLine(curPos, { x: hole.x, y: hole.y, z: targetZ }, 'cut', layerId, plungeFeed, toolNumber),
      );
      curPos = { x: hole.x, y: hole.y, z: targetZ };
      out.push(
        makeDrillLine(curPos, { x: hole.x, y: hole.y, z: retractZ }, 'rapid', layerId, undefined, toolNumber),
      );
      curPos = { x: hole.x, y: hole.y, z: retractZ };
    }
    if (Math.abs(curPos.z - clearanceZ) > EPS) {
      out.push(
        makeDrillLine(curPos, { x: hole.x, y: hole.y, z: clearanceZ }, 'rapid', layerId, undefined, toolNumber),
      );
      curPos = { x: hole.x, y: hole.y, z: clearanceZ };
    }
  }

  return { segments: out, holes, warnings };
}

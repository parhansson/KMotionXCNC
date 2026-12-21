import type { Vec3 } from '@kmxcnc/igm';
import {
  ensurePolylineWinding,
  hasAreaOutsideMask,
  makeArcSlotPolylines,
  makeCirclePolyline,
  makeStadiumPolyline,
  polylineToBulgeVerts,
  unionCavalierPolylines,
  Vector2,
  type BulgeVertex2D,
  type Polyline,
} from './cavalier-utils';

/** Structural swept tool volume compatible with `@kmxcnc/plugin-sdk`'s `BRepToolVolumeSpec`. */
export interface OptimizableBRepToolVolume {
  p0: Vec3;
  p1: Vec3;
  radiusMm: number;
  lengthMm: number;
  toolType: 'flat' | 'ball' | 'drill' | 'vbit' | 'bullnose' | 'custom';
  cornerRadiusMm?: number;
  arc?: {
    center: Vec3;
    clockwise: boolean;
  };
  region2d?: {
    zBottom: number;
    height: number;
    outer: ReadonlyArray<BulgeVertex2D>;
    holes?: ReadonlyArray<ReadonlyArray<BulgeVertex2D>>;
    cornerRadiusMm?: number;
  };
}

export interface OptimizeBRepCutsOptions {
  /** Top Z of the stock in mm (used to size extruded cut regions cleanly above the stock). */
  stockMaxZ: number;
  /** Optional chord tolerance (unused by exact arc Cavalier union; kept for API compatibility). */
  arcToleranceMm?: number;
}

export interface OptimizeBRepCutsResult {
  cuts: OptimizableBRepToolVolume[];
  /** Count of original raw volumes before 2.5D union & deepest-Z-first subsumption. */
  inputCount: number;
  /** Number of 2.5D Z-levels that were completely subsumed by deeper cuts and skipped. */
  subsumedZLevels: number;
  /** Breakdown of output volumes for diagnostics. */
  stats: {
    region2dCount: number;
    drillCount: number;
    remaining3dCount: number;
    uniqueZLevels: number;
  };
}

/**
 * Collapses hundreds/thousands of 2.5D horizontal flat/bullnose cuts and peck-drill plunges into
 * a minimal set of **exact arc-preserving** extruded 2D cut regions (`region2d` with `bulge` arcs)
 * + analytical cylinders using **Deepest-Z-first Cavalier Contours 2D Union + Subsumption**.
 *
 * Unlike polygon-only boolean engines, `cavalier-contours-js` keeps every circular tool corner
 * and arc cut as an exact mathematical `bulge` arc — feeding directly into OpenCASCADE as exact
 * `CYLINDRICAL_SURFACE` faces with zero polygonization and zero arc-fitting heuristics.
 */
export function optimizeBRepCuts25D(
  cuts: readonly OptimizableBRepToolVolume[],
  options: OptimizeBRepCutsOptions,
): OptimizeBRepCutsResult {
  if (cuts.length === 0) {
    return {
      cuts: [],
      inputCount: 0,
      subsumedZLevels: 0,
      stats: { region2dCount: 0, drillCount: 0, remaining3dCount: 0, uniqueZLevels: 0 },
    };
  }

  const stockMaxZ = options.stockMaxZ;

  // 1. Partition into deduplicated vertical holes, 2.5D flat/bullnose horizontal Z-levels, and true 3D/ball cuts
  const drillMap = new Map<string, OptimizableBRepToolVolume>();
  const zLevelMap = new Map<number, OptimizableBRepToolVolume[]>();
  const remaining3d: OptimizableBRepToolVolume[] = [];

  for (const vol of cuts) {
    if (vol.region2d) {
      remaining3d.push(vol);
      continue;
    }

    const isBall = vol.toolType === 'ball';
    const dx = vol.p1.x - vol.p0.x;
    const dy = vol.p1.y - vol.p0.y;
    const dz = vol.p1.z - vol.p0.z;
    const distXY = Math.hypot(dx, dy);

    // Pure vertical plunge / peck drill -> deduplicate to deepest Z per (X, Y, R)
    if (!vol.arc && !isBall && distXY < 1e-4) {
      const key = `${Math.round(vol.p1.x * 1000)}:${Math.round(vol.p1.y * 1000)}:${Math.round(vol.radiusMm * 1000)}`;
      const minZ = Math.min(vol.p0.z, vol.p1.z);
      const existing = drillMap.get(key);
      if (!existing || minZ < Math.min(existing.p0.z, existing.p1.z)) {
        drillMap.set(key, {
          ...vol,
          p0: { x: vol.p1.x, y: vol.p1.y, z: stockMaxZ + 5 },
          p1: { x: vol.p1.x, y: vol.p1.y, z: minZ },
          lengthMm: Math.max(vol.lengthMm, stockMaxZ - minZ + 10),
        });
      }
      continue;
    }

    // Horizontal 2.5D cut -> group by Z-depth (0.01 mm quantization)
    if (!isBall && Math.abs(dz) < 1e-3) {
      const zKey = Math.round(vol.p0.z * 100) / 100;
      let bucket = zLevelMap.get(zKey);
      if (!bucket) {
        bucket = [];
        zLevelMap.set(zKey, bucket);
      }
      bucket.push(vol);
      continue;
    }

    // True 3D sloped move or ball-endmill cut -> keep exact 3D swept volume
    remaining3d.push(vol);
  }

  // Sort Z-levels DEEPEST first (lowest Z -> highest Z)
  const sortedZLevels = Array.from(zLevelMap.keys()).sort((a, b) => a - b);
  const sortedDrills = Array.from(drillMap.values()).sort((a, b) => a.p1.z - b.p1.z);

  const outCuts: OptimizableBRepToolVolume[] = [];
  let alreadyCutDeeper: Polyline[] = [];
  let drillIdx = 0;
  let subsumedZLevels = 0;

  const absorbDrillsUpToZ = (zLimit: number) => {
    const newCircles: Polyline[] = [];
    while (drillIdx < sortedDrills.length && sortedDrills[drillIdx]!.p1.z <= zLimit + 1e-4) {
      const hole = sortedDrills[drillIdx++]!;
      const circlePl = makeCirclePolyline(hole.p1.x, hole.p1.y, hole.radiusMm, true);
      if (hasAreaOutsideMask([circlePl], alreadyCutDeeper, 0.02, 0.02)) {
        outCuts.push(hole);
      }
      newCircles.push(circlePl);
    }
    if (newCircles.length > 0) {
      alreadyCutDeeper = unionCavalierPolylines([...alreadyCutDeeper, ...newCircles]).outers;
    }
  };

  for (const z of sortedZLevels) {
    // First absorb any drilled holes deeper than (or at) this Z-level as exact analytical cylinders
    absorbDrillsUpToZ(z);

    const levelCuts = zLevelMap.get(z)!;
    const sweptPlines: Polyline[] = [];
    const sweptHoles: Polyline[] = [];

    for (const c of levelCuts) {
      const r = Math.max(0.05, c.radiusMm);
      if (c.arc) {
        const { outer, hole } = makeArcSlotPolylines(c.p0, c.p1, c.arc.center, c.arc.clockwise, r);
        sweptPlines.push(outer);
        if (hole) sweptHoles.push(hole);
      } else {
        sweptPlines.push(makeStadiumPolyline(c.p0.x, c.p0.y, c.p1.x, c.p1.y, r));
      }
    }

    if (sweptPlines.length === 0) continue;

    // Exact arc-preserving 2D boolean union of all tool moves on this Z-level!
    const levelRegion = unionCavalierPolylines(sweptPlines, sweptHoles);
    const levelOuters = levelRegion.outers.filter((p) => Math.abs(p.area()) >= 0.1);
    if (levelOuters.length === 0) continue;

    // Subsumption check: skip this Z-level entirely if deeper passes already cleared it
    const hasNewMaterial = hasAreaOutsideMask(levelOuters, alreadyCutDeeper, 0.1, 0.05);

    // Update cumulative deeper-cut footprint for all shallower Z-levels above this one
    alreadyCutDeeper =
      alreadyCutDeeper.length > 0
        ? unionCavalierPolylines([...alreadyCutDeeper, ...levelOuters]).outers
        : levelOuters;

    if (!hasNewMaterial) {
      subsumedZLevels++;
      continue;
    }

    // Preserve bullnose cornerRadius when all cuts at this Z-level share a bullnose radius
    const bullnoseRadii = levelCuts
      .filter((c) => c.toolType === 'bullnose' && c.cornerRadiusMm && c.cornerRadiusMm > 0.05)
      .map((c) => c.cornerRadiusMm!);
    const levelCornerRadius =
      bullnoseRadii.length === levelCuts.length && bullnoseRadii.length > 0
        ? Math.min(...bullnoseRadii)
        : undefined;

    // Attach each island hole to its smallest enclosing outer polyline
    const sortedOuters = [...levelOuters]
      .map((pl) => ({ pl, area: Math.abs(pl.area()), holes: [] as Polyline[] }))
      .sort((a, b) => a.area - b.area);

    for (const hl of levelRegion.holes) {
      if (Math.abs(hl.area()) < 0.1 || hl.vertexCount < 2) continue;
      const probe = hl.at(0);
      const parent = sortedOuters.find(
        (o) => o.pl.windingNumber(new Vector2(probe.x, probe.y)) !== 0,
      );
      if (parent) {
        parent.holes.push(ensurePolylineWinding(hl, false));
      }
    }

    const height = Math.max(2, stockMaxZ - z + 5);
    for (const o of sortedOuters) {
      const outerVerts = polylineToBulgeVerts(o.pl);
      if (outerVerts.length < 2) continue;
      const holeVerts = o.holes
        .map((h) => polylineToBulgeVerts(h))
        .filter((hv) => hv.length >= 2);

      outCuts.push({
        p0: { x: outerVerts[0]!.x, y: outerVerts[0]!.y, z },
        p1: { x: outerVerts[0]!.x, y: outerVerts[0]!.y, z },
        radiusMm: 1,
        lengthMm: height,
        toolType: levelCornerRadius !== undefined ? 'bullnose' : 'flat',
        ...(levelCornerRadius !== undefined ? { cornerRadiusMm: levelCornerRadius } : {}),
        region2d: {
          zBottom: z,
          height,
          outer: outerVerts,
          ...(holeVerts.length > 0 ? { holes: holeVerts } : {}),
          ...(levelCornerRadius !== undefined ? { cornerRadiusMm: levelCornerRadius } : {}),
        },
      });
    }
  }

  // Absorb any remaining drilled holes shallower than the shallowest horizontal Z-level
  absorbDrillsUpToZ(Infinity);

  // Append any true 3D ramped / ball-endmill cuts — skipping helical/ramped entries already
  // completely inside deeper 2.5D pockets!
  const deepestHorizontalZ = sortedZLevels.length > 0 ? sortedZLevels[0]! : Infinity;
  for (const vol of remaining3d) {
    if (
      !vol.region2d &&
      vol.toolType !== 'ball' &&
      alreadyCutDeeper.length > 0 &&
      Math.min(vol.p0.z, vol.p1.z) >= deepestHorizontalZ - 1e-4
    ) {
      const swept = makeStadiumPolyline(vol.p0.x, vol.p0.y, vol.p1.x, vol.p1.y, vol.radiusMm);
      if (!hasAreaOutsideMask([swept], alreadyCutDeeper, 0.05, 0.05)) {
        continue;
      }
    }
    outCuts.push(vol);
  }

  let region2dCount = 0;
  let drillCount = 0;
  let remaining3dCount = 0;
  for (const c of outCuts) {
    if (c.region2d) region2dCount++;
    else if (!c.arc && Math.hypot(c.p1.x - c.p0.x, c.p1.y - c.p0.y) < 1e-4) drillCount++;
    else remaining3dCount++;
  }

  return {
    cuts: outCuts,
    inputCount: cuts.length,
    subsumedZLevels,
    stats: {
      region2dCount,
      drillCount,
      remaining3dCount,
      uniqueZLevels: sortedZLevels.length,
    },
  };
}

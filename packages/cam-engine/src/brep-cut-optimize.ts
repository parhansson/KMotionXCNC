import { coneRise, type Vec3 } from '@kmxcnc/igm';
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

/**
 * Fidelity level for B-Rep STEP export optimization:
 * - `'fast'`: 2.5D union + subsumption; skips 3D bottom filleting on complex (>12-edge) regions.
 * - `'standard'` (default): group by (Z, corner radius), attempt fillets up to 250 edges.
 * - `'exact'`: preserve individual cuts except proven full-disk cleanup; reject unsupported sweeps.
 */
export type BRepExportFidelity = 'fast' | 'standard' | 'exact';

/** Structural swept tool volume compatible with `@kmxcnc/plugin-sdk`'s `BRepToolVolumeSpec`. */
export interface OptimizableBRepToolVolume {
  p0: Vec3;
  p1: Vec3;
  radiusMm: number;
  lengthMm: number;
  toolType: 'flat' | 'ball' | 'drill' | 'vbit' | 'bullnose' | 'custom' | 'tslot' | 'dovetail';
  headHeightMm?: number;
  topRadiusMm?: number;
  tipAngleDeg?: number;
  tipHeightMm?: number;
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
    maxFilletEdges?: number;
  };
}

export interface OptimizeBRepCutsOptions {
  /** Top Z of the stock in mm (used to size extruded cut regions cleanly above the stock). */
  stockMaxZ: number;
  /** Export fidelity level (`'fast' | 'standard' | 'exact'`, default `'standard'`). */
  fidelity?: BRepExportFidelity;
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
  const fidelity: BRepExportFidelity = options.fidelity ?? 'standard';
  const maxFilletEdges = fidelity === 'fast' ? 12 : 250;

  // 1. Partition into deduplicated vertical holes, 2.5D horizontal (Z, cornerRadius) levels, and true 3D cuts
  const drillMap = new Map<string, OptimizableBRepToolVolume>();
  const zLevelMap = new Map<
    string,
    { z: number; cornerRadiusMm: number; cuts: OptimizableBRepToolVolume[] }
  >();
  const remaining3d: OptimizableBRepToolVolume[] = [];

  for (const vol of cuts) {
    if (vol.region2d) {
      remaining3d.push(vol);
      continue;
    }

    const isBall = vol.toolType === 'ball';
    const cornerR =
      vol.toolType === 'bullnose' && vol.cornerRadiusMm && vol.cornerRadiusMm > 0
        ? vol.cornerRadiusMm
        : 0;
    const conical = vol.toolType === 'drill' || vol.toolType === 'vbit';
    if (fidelity === 'exact' || isBall || vol.toolType === 'vbit' ||
      vol.toolType === 'tslot' || vol.toolType === 'dovetail' ||
        (conical && (vol.arc || vol.p0.x !== vol.p1.x || vol.p0.y !== vol.p1.y))) {
      remaining3d.push(vol);
      continue;
    }
    const dx = vol.p1.x - vol.p0.x;
    const dy = vol.p1.y - vol.p0.y;
    const dz = vol.p1.z - vol.p0.z;
    const distXY = Math.hypot(dx, dy);

    // Pure vertical plunge / peck drill -> deduplicate to deepest Z per (X, Y, R, cornerR)
    if (!vol.arc && !isBall && distXY < 1e-4) {
      const key = `${vol.p1.x}:${vol.p1.y}:${vol.radiusMm}:${cornerR}:${vol.toolType}:${vol.tipAngleDeg}:${vol.tipHeightMm}`;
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

    // Horizontal 2.5D cut -> group by (Z-depth, bullnose cornerRadius)
    if (Math.abs(dz) < 1e-4) {
      const zKey = vol.p0.z;
      const bucketKey = `${zKey}:${cornerR}`;
      let bucket = zLevelMap.get(bucketKey);
      if (!bucket) {
        bucket = { z: zKey, cornerRadiusMm: cornerR, cuts: [] };
        zLevelMap.set(bucketKey, bucket);
      }
      bucket.cuts.push(vol);
      continue;
    }

    // True 3D sloped move, ball-endmill cut, or exact-mode bullnose cut -> keep exact 3D swept volume
    remaining3d.push(vol);
  }

  // Sort Z-levels DEEPEST first (lowest Z -> highest Z; flat before bullnose at same Z)
  const sortedBuckets = Array.from(zLevelMap.values()).sort(
    (a, b) => a.z - b.z || a.cornerRadiusMm - b.cornerRadiusMm,
  );
  const uniqueZCount = new Set(sortedBuckets.map((b) => b.z)).size;
  // Only the cylindrical portion clears the full footprint of a pointed tool.
  const maskZ = (hole: OptimizableBRepToolVolume) => hole.p1.z +
    (hole.toolType === 'drill' || hole.toolType === 'vbit'
      ? hole.tipHeightMm ?? hole.radiusMm * coneRise(hole.toolType, hole.tipAngleDeg) : 0);
  const sortedDrills = Array.from(drillMap.values()).sort((a, b) => maskZ(a) - maskZ(b));

  const outCuts: OptimizableBRepToolVolume[] = [];
  let alreadyCutDeeper: Polyline[] = [];
  let drillIdx = 0;
  let subsumedZLevels = 0;

  const absorbDrillsUpToZ = (zLimit: number) => {
    const newCircles: Polyline[] = [];
    while (drillIdx < sortedDrills.length && maskZ(sortedDrills[drillIdx]!) <= zLimit) {
      const hole = sortedDrills[drillIdx++]!;
      const circlePl = makeCirclePolyline(hole.p1.x, hole.p1.y, hole.radiusMm, true);
      if (hole.toolType === 'drill' || hole.toolType === 'vbit' ||
          hasAreaOutsideMask([circlePl], alreadyCutDeeper, 0.02, 0.02)) {
        outCuts.push(hole);
      }
      if (!hole.cornerRadiusMm) newCircles.push(circlePl);
    }
    if (newCircles.length > 0) {
      alreadyCutDeeper.push(...newCircles);
    }
  };

  for (const bucket of sortedBuckets) {
    const z = bucket.z;
    // First absorb any drilled holes deeper than (or at) this Z-level as exact analytical cylinders
    absorbDrillsUpToZ(z);

    const levelCuts = bucket.cuts;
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

    // A rounded bottom doesn't clear its full footprint. Keep islands intact too.
    if (!bucket.cornerRadiusMm) {
      const mask = unionCavalierPolylines([...alreadyCutDeeper, ...levelOuters], levelRegion.holes);
      if (!mask.holes.length) alreadyCutDeeper = mask.outers;
      else if (!sweptHoles.length) alreadyCutDeeper.push(...sweptPlines);
    }

    if (!hasNewMaterial) {
      subsumedZLevels++;
      continue;
    }

    const levelCornerRadius = bucket.cornerRadiusMm || undefined;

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
          ...(levelCornerRadius !== undefined
            ? { cornerRadiusMm: levelCornerRadius, maxFilletEdges }
            : {}),
        },
      });
    }
  }

  // Absorb any remaining drilled holes shallower than the shallowest horizontal Z-level
  absorbDrillsUpToZ(Infinity);

  // The final 2D mask includes shallower passes and cannot prove a ramp is redundant.
  for (const vol of remaining3d) {
    const prev = outCuts.at(-1);
    if (fidelity === 'exact' && prev && appendFlatCleanup(outCuts, prev, vol, stockMaxZ)) continue;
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
      uniqueZLevels: uniqueZCount,
    },
  };
}

/** Two complementary level XY arcs of a flat cutter reaching the pole
 * remove one disk. Only consider already executed cuts in this snapshot.
 * A linear ramp is contained if both endpoint disks fit (convexity). */
function appendFlatCleanup(out: OptimizableBRepToolVolume[], a: OptimizableBRepToolVolume,
  b: OptimizableBRepToolVolume, stockTop: number): boolean {
  if (!a.arc || !b.arc || a.toolType !== 'flat' || b.toolType !== 'flat' ||
      a.region2d || b.region2d || a.radiusMm !== b.radiusMm || a.arc.clockwise !== b.arc.clockwise) return false;
  const { x, y } = a.arc.center;
  const z = a.p0.z;
  if (x !== b.arc.center.x || y !== b.arc.center.y || a.p1.z !== z || b.p0.z !== z || b.p1.z !== z ||
      a.p0.x !== b.p1.x || a.p0.y !== b.p1.y || a.p1.x !== b.p0.x || a.p1.y !== b.p0.y ||
      z + Math.min(a.lengthMm, b.lengthMm) <= stockTop) return false;
  const dist = (p: Vec3) => Math.hypot(p.x - x, p.y - y);
  const path = dist(a.p0);
  if (!(path > 0 && path <= a.radiusMm && path === dist(a.p1))) return false;
  const radiusMm = path + a.radiusMm;
  out.pop();
  while (out.length) {
    const ramp = out.at(-1)!;
    if (ramp.toolType !== 'flat' || ramp.arc || ramp.region2d || ramp.p0.z === ramp.p1.z ||
        ![ramp.p0, ramp.p1].every(p => p.z >= z && dist(p) + ramp.radiusMm <= radiusMm + 1e-10)) break;
    out.pop();
  }
  const center = { x, y, z };
  out.push({ p0: center, p1: center, toolType: 'flat', radiusMm, lengthMm: Math.min(a.lengthMm, b.lengthMm) });
  return true;
}

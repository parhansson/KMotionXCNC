import {
  Clipper,
  EndType,
  FillRule,
  JoinType,
  type PathD,
  type PathsD,
} from 'clipper2-ts';
import type { Vec3 } from '@kmxcnc/igm';

const CLIPPER_PRECISION = 4;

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
    outer: ReadonlyArray<{ x: number; y: number }>;
    holes?: ReadonlyArray<ReadonlyArray<{ x: number; y: number }>>;
    cornerRadiusMm?: number;
  };
}

export interface OptimizeBRepCutsOptions {
  /** Top Z of the stock in mm (used to size extruded cut regions cleanly above the stock). */
  stockMaxZ: number;
  /** Chord tolerance in mm when sampling rounded tool caps & arcs in Clipper2 (default `0.05`). */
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

function signedArea2D(pts: ReadonlyArray<{ x: number; y: number }>): number {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const p0 = pts[i]!;
    const p1 = pts[(i + 1) % pts.length]!;
    a += p0.x * p1.y - p1.x * p0.y;
  }
  return a * 0.5;
}

function pointInPolygon2D(
  pt: { x: number; y: number },
  poly: ReadonlyArray<{ x: number; y: number }>,
): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i]!.x;
    const yi = poly[i]!.y;
    const xj = poly[j]!.x;
    const yj = poly[j]!.y;
    const intersect =
      yi > pt.y !== yj > pt.y && pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi + 1e-18) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function sampleArcToPathD(
  p0: Vec3,
  p1: Vec3,
  center: Vec3,
  clockwise: boolean,
  arcTolMm: number,
): PathD {
  const r = Math.hypot(p0.x - center.x, p0.y - center.y);
  if (r < 1e-4) return [{ x: p0.x, y: p0.y }];

  const a0 = Math.atan2(p0.y - center.y, p0.x - center.x);
  const a1 = Math.atan2(p1.y - center.y, p1.x - center.x);
  const isFull = Math.hypot(p1.x - p0.x, p1.y - p0.y) < 1e-3;

  let sweep: number;
  if (isFull) {
    sweep = clockwise ? -2 * Math.PI : 2 * Math.PI;
  } else if (clockwise) {
    sweep = a1 - a0;
    while (sweep >= -1e-6) sweep -= 2 * Math.PI;
  } else {
    sweep = a1 - a0;
    while (sweep <= 1e-6) sweep += 2 * Math.PI;
  }

  const maxAngle = 2 * Math.acos(Math.max(-1, Math.min(1, 1 - Math.min(arcTolMm, r * 0.5) / r)));
  const steps = Math.max(4, Math.min(96, Math.ceil(Math.abs(sweep) / Math.max(0.05, maxAngle))));
  const path: PathD = [];
  for (let i = 0; i <= steps; i++) {
    const ang = a0 + (sweep * i) / steps;
    path.push({
      x: center.x + Math.cos(ang) * r,
      y: center.y + Math.sin(ang) * r,
    });
  }
  return path;
}

function buildCirclePathD(cx: number, cy: number, r: number, arcTolMm: number): PathD {
  const maxAngle = 2 * Math.acos(Math.max(-1, Math.min(1, 1 - Math.min(arcTolMm, r * 0.5) / r)));
  const steps = Math.max(12, Math.min(64, Math.ceil((2 * Math.PI) / Math.max(0.08, maxAngle))));
  const path: PathD = [];
  for (let i = 0; i < steps; i++) {
    const ang = (2 * Math.PI * i) / steps;
    path.push({ x: cx + Math.cos(ang) * r, y: cy + Math.sin(ang) * r });
  }
  return path;
}

/**
 * Collapses hundreds/thousands of 2.5D horizontal flat-endmill cuts and peck-drill plunges into
 * a minimal set of exact extruded 2D cut regions (`region2d`) + analytical cylinders using
 * **Deepest-Z-first Clipper2 2D Union + Subsumption**.
 *
 * Since a flat endmill cutting at `Z = -16` already clears all material directly above it up to
 * the top of the stock, shallower passes (`Z = -2 .. -14`) over the same pocket/contour are
 * completely subsumed (`difference = ∅`) and skipped — typically speeding up OpenCASCADE B-Rep
 * STEP export by 20×–100×.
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

  const arcTol = Math.max(0.02, options.arcToleranceMm ?? 0.06);
  const stockMaxZ = options.stockMaxZ;

  // 1. Partition into deduplicated vertical holes, 2.5D flat horizontal Z-levels, and true 3D/ball cuts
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

    // Pure vertical plunge / peck drill (flat or drill) -> deduplicate to deepest Z per (X, Y, R)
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

    // Horizontal 2.5D cut (flat / drill / bullnose / custom) -> group by Z-depth (0.01 mm quantization)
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
  let alreadyCutDeeper: PathsD = [];
  let drillIdx = 0;
  let subsumedZLevels = 0;

  const absorbDrillsUpToZ = (zLimit: number) => {
    const newHoleFootprints: PathsD = [];
    while (drillIdx < sortedDrills.length && sortedDrills[drillIdx]!.p1.z <= zLimit + 1e-4) {
      const hole = sortedDrills[drillIdx++]!;
      const circlePoly = buildCirclePathD(hole.p1.x, hole.p1.y, hole.radiusMm, arcTol);
      // Skip hole if completely subsumed by an even deeper pocket
      const diff =
        alreadyCutDeeper.length > 0
          ? Clipper.differenceD([circlePoly], alreadyCutDeeper, FillRule.NonZero, CLIPPER_PRECISION)
          : [circlePoly];
      const remArea = diff.reduce((acc, p) => acc + Math.abs(signedArea2D(p)), 0);
      if (remArea > 0.01) {
        outCuts.push(hole);
      }
      newHoleFootprints.push(circlePoly);
    }
    if (newHoleFootprints.length > 0) {
      alreadyCutDeeper =
        alreadyCutDeeper.length > 0
          ? Clipper.unionD(alreadyCutDeeper, newHoleFootprints, FillRule.NonZero, CLIPPER_PRECISION)
          : Clipper.unionD(newHoleFootprints, [], FillRule.NonZero, CLIPPER_PRECISION);
    }
  };

  for (const z of sortedZLevels) {
    // First absorb any drilled holes deeper than (or at) this Z-level as exact analytical cylinders
    absorbDrillsUpToZ(z);

    const levelCuts = zLevelMap.get(z)!;
    // Group polylines by tool radius so we run ONE Clipper.inflatePathsD per unique radius!
    const byRadius = new Map<number, PathsD>();
    for (const c of levelCuts) {
      const rKey = Math.round(c.radiusMm * 1000) / 1000;
      let list = byRadius.get(rKey);
      if (!list) {
        list = [];
        byRadius.set(rKey, list);
      }
      if (c.arc) {
        list.push(sampleArcToPathD(c.p0, c.p1, c.arc.center, c.arc.clockwise, arcTol));
      } else {
        list.push([
          { x: c.p0.x, y: c.p0.y },
          { x: c.p1.x, y: c.p1.y },
        ]);
      }
    }

    const inflatedAll: PathsD = [];
    for (const [r, paths] of byRadius) {
      const inflated = Clipper.inflatePathsD(
        paths,
        r,
        JoinType.Round,
        EndType.Round,
        2,
        CLIPPER_PRECISION,
        arcTol,
      );
      for (const p of inflated) inflatedAll.push(p);
    }

    if (inflatedAll.length === 0) continue;

    const levelUnion = Clipper.unionD(inflatedAll, [], FillRule.NonZero, CLIPPER_PRECISION);

    // Test whether this Z-level actually removes any NEW material not already cleared by
    // deeper passes (dilating the deeper mask by +0.05 mm eliminates chordal micro-slivers).
    let hasNewMaterial = true;
    if (alreadyCutDeeper.length > 0) {
      const dilatedDeeper = Clipper.inflatePathsD(
        alreadyCutDeeper,
        0.05,
        JoinType.Miter,
        EndType.Polygon,
        2,
        CLIPPER_PRECISION,
      );
      const newMaterial = Clipper.differenceD(
        levelUnion,
        dilatedDeeper,
        FillRule.NonZero,
        CLIPPER_PRECISION,
      );
      const newArea = newMaterial.reduce((acc, p) => acc + Math.abs(signedArea2D(p)), 0);
      hasNewMaterial = newArea >= 0.1;
    }

    // Update cumulative deeper-cut footprint for all shallower Z-levels above this one
    alreadyCutDeeper =
      alreadyCutDeeper.length > 0
        ? Clipper.unionD(alreadyCutDeeper, levelUnion, FillRule.NonZero, CLIPPER_PRECISION)
        : levelUnion;

    if (!hasNewMaterial) {
      subsumedZLevels++;
      continue;
    }

    // Emit the CLEAN, un-fragmented `levelUnion` directly!
    // Mathematically: (Stock \ A) \ (B \ A) === (Stock \ A) \ B,
    // so we NEVER need to pass coplanar rings or crescent slivers to OpenCASCADE!
    // Use tight simplification (0.015 mm) so rounded tool corners keep enough points for
    // exact analytical arc-fitting (`CYLINDRICAL_SURFACE`) in OpenCASCADE!
    const effective = Clipper.simplifyPathsD(levelUnion, 0.025, true).filter(
      (p) => p.length >= 3 && Math.abs(signedArea2D(p)) >= 0.1,
    );

    if (effective.length === 0) {
      subsumedZLevels++;
      continue;
    }

    // Separate positive-area outer loops from negative-area island holes
    const outers: Array<{
      pts: Array<{ x: number; y: number }>;
      area: number;
      holes: Array<Array<{ x: number; y: number }>>;
    }> = [];
    const holeLoops: Array<Array<{ x: number; y: number }>> = [];

    for (const path of effective) {
      const pts = path.map((pt) => ({ x: pt.x, y: pt.y }));
      const area = signedArea2D(pts);
      if (area > 0) {
        outers.push({ pts, area, holes: [] });
      } else if (area < 0) {
        holeLoops.push(pts);
      }
    }

    // Sort smallest outer first so nested holes attach to their innermost enclosing outer loop
    outers.sort((a, b) => a.area - b.area);
    for (const hl of holeLoops) {
      const probe = hl[0]!;
      const parent = outers.find((o) => pointInPolygon2D(probe, o.pts));
      if (parent) {
        parent.holes.push(hl);
      }
    }

    // Preserve bullnose cornerRadius when all cuts at this Z-level share a bullnose radius
    const bullnoseRadii = levelCuts
      .filter((c) => c.toolType === 'bullnose' && c.cornerRadiusMm && c.cornerRadiusMm > 0.05)
      .map((c) => c.cornerRadiusMm!);
    const levelCornerRadius =
      bullnoseRadii.length === levelCuts.length && bullnoseRadii.length > 0
        ? Math.min(...bullnoseRadii)
        : undefined;

    const height = Math.max(2, stockMaxZ - z + 5);
    for (const o of outers) {
      outCuts.push({
        p0: { x: o.pts[0]!.x, y: o.pts[0]!.y, z },
        p1: { x: o.pts[0]!.x, y: o.pts[0]!.y, z },
        radiusMm: 1,
        lengthMm: height,
        toolType: levelCornerRadius !== undefined ? 'bullnose' : 'flat',
        ...(levelCornerRadius !== undefined ? { cornerRadiusMm: levelCornerRadius } : {}),
        region2d: {
          zBottom: z,
          height,
          outer: o.pts,
          ...(o.holes.length > 0 ? { holes: o.holes } : {}),
          ...(levelCornerRadius !== undefined ? { cornerRadiusMm: levelCornerRadius } : {}),
        },
      });
    }
  }

  // Absorb any remaining drilled holes shallower than the shallowest horizontal Z-level
  absorbDrillsUpToZ(Infinity);

  // Append any true 3D ramped / ball-endmill cuts — skipping helical/ramped entries that are
  // already completely subsumed by deeper 2.5D pockets in `alreadyCutDeeper`!
  const deepestHorizontalZ = sortedZLevels.length > 0 ? sortedZLevels[0]! : Infinity;
  for (const vol of remaining3d) {
    if (
      !vol.region2d &&
      vol.toolType !== 'ball' &&
      alreadyCutDeeper.length > 0 &&
      Math.min(vol.p0.z, vol.p1.z) >= deepestHorizontalZ - 1e-4
    ) {
      // Quick check: if both endpoints' tool footprints are completely inside `alreadyCutDeeper`,
      // this ramp/helix is inside a pocket that was already cleared deeper — skip it!
      const swept = Clipper.inflatePathsD(
        [[{ x: vol.p0.x, y: vol.p0.y }, { x: vol.p1.x, y: vol.p1.y }]],
        vol.radiusMm,
        JoinType.Round,
        EndType.Round,
        2,
        CLIPPER_PRECISION,
        arcTol,
      );
      const diff = Clipper.differenceD(swept, alreadyCutDeeper, FillRule.NonZero, CLIPPER_PRECISION);
      const remArea = diff.reduce((acc, p) => acc + Math.abs(signedArea2D(p)), 0);
      if (remArea < 0.02) continue;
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

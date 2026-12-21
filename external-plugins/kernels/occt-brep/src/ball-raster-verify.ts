import type { BRepFaceInfo, BRepImportResult, BRepToolVolumeSpec } from '@kmxcnc/plugin-sdk';

export type BallMove = Pick<BRepToolVolumeSpec, 'p0' | 'p1' | 'radiusMm'>;

/** Exact lowest Z removed at (x, y) by a 3-axis ball endmill moving linearly from p0 to p1. */
export function ballMoveEnvelopeZ(move: BallMove, x: number, y: number): number {
  const { p0, p1, radiusMm: r } = move;
  const dx = p1.x - p0.x, dy = p1.y - p0.y, dz = p1.z - p0.z;
  const qx = x - p0.x, qy = y - p0.y, r2 = r * r, lxy2 = dx * dx + dy * dy;
  if (lxy2 <= 1e-20) {
    const rho2 = qx * qx + qy * qy;
    return rho2 > r2 ? Infinity : Math.min(p0.z, p1.z) + r - Math.sqrt(Math.max(0, r2 - rho2));
  }
  const lxy = Math.sqrt(lxy2), w2 = (qx * dy - qy * dx) ** 2 / lxy2;
  if (w2 > r2) return Infinity;
  const s = Math.sqrt(Math.max(0, r2 - w2)), tPerp = (qx * dx + qy * dy) / lxy2;
  const a = Math.max(0, tPerp - s / lxy), b = Math.min(1, tPerp + s / lxy);
  if (a > b) return Infinity;
  const l3d = Math.hypot(lxy, dz), tStar = tPerp - (s * dz) / (lxy * l3d);
  if (tStar >= a && tStar <= b) return p0.z + r + tPerp * dz - (s * l3d) / lxy;
  const t = tStar < a ? a : b;
  return p0.z + r + t * dz - Math.sqrt(Math.max(0, r2 - (qx - t * dx) ** 2 - (qy - t * dy) ** 2));
}

/** Lowest analytic surface Z at (x, y) over stockTopZ and all nearby linear ball moves. */
export function ballRasterEnvelopeZ(cuts: readonly BallMove[], stockTopZ: number, x: number, y: number): number {
  let z = stockTopZ;
  for (const c of cuts) {
    const r = c.radiusMm;
    if (x < Math.min(c.p0.x, c.p1.x) - r || x > Math.max(c.p0.x, c.p1.x) + r ||
        y < Math.min(c.p0.y, c.p1.y) - r || y > Math.max(c.p0.y, c.p1.y) + r) continue;
    const mz = ballMoveEnvelopeZ(c, x, y);
    if (mz < z) z = mz;
  }
  return z;
}

/** Exact analytic Z on a B-Rep sphere or non-vertical cylinder closest to triZ; falls back to triZ. */
export function analyticFaceZ(face: BRepFaceInfo | undefined, x: number, y: number, triZ: number): number {
  if (!face?.center || !(face.radius && face.radius > 0)) return triZ;
  const r = face.radius, r2 = r * r;
  if (face.surfaceType === 'sphere') {
    const rho2 = (x - face.center.x) ** 2 + (y - face.center.y) ** 2;
    if (rho2 > r2 && Math.sqrt(rho2) - r > 1e-3) return triZ;
    const dz = Math.sqrt(Math.max(0, r2 - rho2));
    const lo = face.center.z - dz, hi = face.center.z + dz;
    return Math.abs(lo - triZ) <= Math.abs(hi - triZ) ? lo : hi;
  }
  if (face.surfaceType === 'cylinder' && face.axis) {
    const aLen = Math.hypot(face.axis.x, face.axis.y, face.axis.z);
    if (aLen < 1e-12) return triZ;
    const ax = face.axis.x / aLen, ay = face.axis.y / aLen, az = face.axis.z / aLen;
    const aXY2 = ax * ax + ay * ay;
    if (aXY2 < 1e-10) return triZ;
    const qx = x - face.center.x, qy = y - face.center.y;
    const w2 = (qx * ay - qy * ax) ** 2 / aXY2;
    if (w2 > r2 && Math.sqrt(w2) - r > 1e-3) return triZ;
    const zAxis = face.center.z + ((qx * ax + qy * ay) / aXY2) * az;
    const span = Math.sqrt(Math.max(0, r2 - w2)) / Math.sqrt(aXY2);
    const lo = zAxis - span, hi = zAxis + span;
    return Math.abs(lo - triZ) <= Math.abs(hi - triZ) ? lo : hi;
  }
  return triZ;
}

/** Simple per-triangle XY hit selection returning the highest surface Z (analytic sphere/cylinder when available). */
export function sampleSolidTopZ(solid: Pick<BRepImportResult, 'mesh' | 'faces'>, x: number, y: number): number {
  const { positions: p, indices, faceIds } = solid.mesh;
  const { faces } = solid;
  let highest = -Infinity;
  for (let i = 0; i < indices!.length; i += 3) {
    const a = indices![i]! * 3, b = indices![i + 1]! * 3, c = indices![i + 2]! * 3;
    const u = p[b]! - p[a]!, v = p[b + 1]! - p[a + 1]!, w = p[c]! - p[a]!, h = p[c + 1]! - p[a + 1]!;
    const det = u * h - v * w;
    if (Math.abs(det) < 1e-10) continue;
    const dx = x - p[a]!, dy = y - p[a + 1]!;
    const r = (dx * h - dy * w) / det, s = (dy * u - dx * v) / det;
    if (r >= -1e-7 && s >= -1e-7 && r + s <= 1.0000001) {
      const triZ = (1 - r - s) * p[a + 2]! + r * p[b + 2]! + s * p[c + 2]!;
      const fid = faceIds ? faceIds[i / 3] : undefined;
      const face = fid === undefined ? undefined : faces[fid]?.faceId === fid ? faces[fid] : faces.find((f) => f.faceId === fid);
      highest = Math.max(highest, analyticFaceZ(face, x, y, triZ));
    }
  }
  return highest;
}

/** Two-sided verification of reimported ball raster STEP at every cut end and midpoint (including vertical moves). */
export function verifyBallRasterStep(
  solid: BRepImportResult, cuts: readonly BallMove[], stockTopZ: number, stock?: BRepImportResult['bounds'],
) {
  let checked = 0, missing = 0, outside = 0, maxUndercut = 0, maxOvercut = 0, worst = '';
  const check = (label: string, x: number, y: number) => {
    // A lateral probe at a turnaround can fall beyond the original box.
    // Never use the output bounds here: they could hide missing material.
    if (stock && (x < stock.min.x || x > stock.max.x || y < stock.min.y || y > stock.max.y)) {
      outside++;
      return;
    }
    const expected = ballRasterEnvelopeZ(cuts, stockTopZ, x, y);
    const measured = sampleSolidTopZ(solid, x, y);
    if (!Number.isFinite(measured)) { missing++; return; }
    checked++;
    const diff = measured - expected;
    if (diff > maxUndercut) maxUndercut = diff;
    if (-diff > maxOvercut) maxOvercut = -diff;
    if (Math.abs(diff) >= Math.max(maxUndercut, maxOvercut)) {
      worst = `${label} (${x.toFixed(3)},${y.toFixed(3)}) exp=${expected.toFixed(5)} got=${measured.toFixed(5)} err=${diff >= 0 ? '+' : ''}${diff.toFixed(5)}`;
    }
  };
  for (let i = 0; i < cuts.length; i++) {
    const { p0, p1 } = cuts[i]!;
    if (i === 0 || Math.hypot(p0.x - cuts[i - 1]!.p1.x, p0.y - cuts[i - 1]!.p1.y) > 1e-5) {
      check(`cut ${i + 1} start`, p0.x, p0.y);
    }
    check(`cut ${i + 1} end`, p1.x, p1.y);
    if (Math.hypot(p1.x - p0.x, p1.y - p0.y) > 1e-6) {
      check(`cut ${i + 1} mid`, 0.5 * (p0.x + p1.x), 0.5 * (p0.y + p1.y));
      // At R3 and 5 mm stepover these probes are midway between passes.
      const dx = p1.x - p0.x, dy = p1.y - p0.y;
      const offset = cuts[i]!.radiusMm * (5 / 6) / Math.hypot(dx, dy);
      for (const sign of [-1, 1]) {
        check(`cut ${i + 1} side ${sign}`, (p0.x + p1.x) / 2 - sign * dy * offset,
          (p0.y + p1.y) / 2 + sign * dx * offset);
      }
    }
  }
  return { checked, missing, outside, maxUndercut, maxOvercut, maxDeviation: Math.max(maxUndercut, maxOvercut), worst };
}

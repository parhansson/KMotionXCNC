import type { BRepToolVolumeSpec } from '@kmxcnc/plugin-sdk';

/** Test-only oracle for a linear cut with a vertical tool and a convex tip.
 * Clip the path to the cutter footprint, then minimise the surface height
 * numerically. Independent of OCCT and the CAM contact/sweep algorithms.
 * Returns Infinity outside the footprint. Not suitable for undercuts. */
export function referenceCutZ(move: BRepToolVolumeSpec, x: number, y: number): number {
  const { p0, p1, radiusMm: r, toolType } = move;
  if (move.arc || move.region2d || toolType === 'custom') throw new Error('Unsupported reference geometry');
  const dx = p1.x - p0.x, dy = p1.y - p0.y, dz = p1.z - p0.z;
  const length = Math.hypot(dx, dy);
  const qx = x - p0.x, qy = y - p0.y;
  const corner = toolType === 'ball' ? r : toolType === 'bullnose' ? move.cornerRadiusMm ?? r / 4 : 0;
  const angle = move.tipAngleDeg ?? (toolType === 'drill' ? 118 : 90);
  const rise = toolType === 'drill' || toolType === 'vbit' ? 1 / Math.tan(angle * Math.PI / 360) : 0;
  const height = (t: number) => {
    const rho = Math.hypot(qx - dx * t, qy - dy * t);
    const offset = Math.max(0, rho - (r - corner));
    return p0.z + dz * t + rho * rise + corner - Math.sqrt(Math.max(0, corner * corner - offset * offset));
  };
  if (!length) return Math.hypot(qx, qy) <= r ? height(dz < 0 ? 1 : 0) : Infinity;
  const distance = (qx * dy - qy * dx) / length;
  if (Math.abs(distance) > r) return Infinity;
  const t = (qx * dx + qy * dy) / (length * length);
  const span = Math.sqrt(r * r - distance * distance) / length;
  let lo = Math.max(0, t - span), hi = Math.min(1, t + span);
  if (lo > hi) return Infinity;
  const endMin = Math.min(height(lo), height(hi));
  for (let n = 0; n < 72; n++) {
    const a = (2 * lo + hi) / 3, b = (lo + 2 * hi) / 3;
    if (height(a) < height(b)) hi = b;
    else lo = a;
  }
  return Math.min(endMin, height((lo + hi) / 2));
}

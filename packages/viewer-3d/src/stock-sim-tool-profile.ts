import type { IgmTool } from '@kmxcnc/igm';
import type { MeshGeometryData, RadialToolProfile } from './types';

/**
 * Extracts a rotationally symmetric 1D radial height profile from a 3D tool mesh
 * (`.wrl`, `.obj`, `.stl`, `.3mf`) by computing the lower Z envelope as a function
 * of radial distance from the tool's Z centerline.
 *
 * Samples both vertices and triangle edges so coarse meshes (e.g. V-bits or tapered
 * mills) produce a smooth, gap-free cutting profile.
 */
export function extractRadialToolProfile(
  mesh: MeshGeometryData,
  numBins = 96,
): RadialToolProfile | null {
  const pos = mesh.positions;
  if (pos.length < 9) return null;

  const bins = Math.max(8, Math.min(256, Math.round(numBins)));
  let minZ = Infinity;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  for (let i = 0; i < pos.length; i += 3) {
    const x = pos[i]!;
    const y = pos[i + 1]!;
    const z = pos[i + 2]!;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
  }

  if (!Number.isFinite(minZ)) return null;

  // Center XY around the mesh's radial midpoint in case the model isn't centered at (0,0)
  const centerX = (minX + maxX) * 0.5;
  const centerY = (minY + maxY) * 0.5;

  let maxR = 0;
  for (let i = 0; i < pos.length; i += 3) {
    const r = Math.hypot(pos[i]! - centerX, pos[i + 1]! - centerY);
    if (r > maxR) maxR = r;
  }
  if (maxR <= 1e-6) return null;

  const samples = new Float32Array(bins);
  samples.fill(Infinity);

  const recordPoint = (x: number, y: number, z: number) => {
    const r = Math.hypot(x - centerX, y - centerY);
    const bin = Math.min(bins - 1, Math.max(0, Math.round((r / maxR) * (bins - 1))));
    const zRel = Math.max(0, z - minZ);
    if (zRel < samples[bin]!) {
      samples[bin] = zRel;
    }
  };

  const sampleEdge = (
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number,
  ) => {
    const rA = Math.hypot(ax - centerX, ay - centerY);
    const rB = Math.hypot(bx - centerX, by - centerY);
    const spanBins = Math.abs(rB - rA) / maxR * (bins - 1);
    const steps = Math.max(1, Math.min(bins, Math.ceil(spanBins * 2)));
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      recordPoint(ax + (bx - ax) * t, ay + (by - ay) * t, az + (bz - az) * t);
    }
  };

  for (let i = 0; i + 8 < pos.length; i += 9) {
    const ax = pos[i]!;
    const ay = pos[i + 1]!;
    const az = pos[i + 2]!;
    const bx = pos[i + 3]!;
    const by = pos[i + 4]!;
    const bz = pos[i + 5]!;
    const cx = pos[i + 6]!;
    const cy = pos[i + 7]!;
    const cz = pos[i + 8]!;

    sampleEdge(ax, ay, az, bx, by, bz);
    sampleEdge(bx, by, bz, cx, cy, cz);
    sampleEdge(cx, cy, cz, ax, ay, az);
  }

  // Fill any empty bins by linear interpolation from nearest populated neighbors
  let firstPopulated = -1;
  for (let i = 0; i < bins; i++) {
    if (Number.isFinite(samples[i]!)) {
      firstPopulated = i;
      break;
    }
  }
  if (firstPopulated < 0) return null;

  for (let i = 0; i < firstPopulated; i++) {
    samples[i] = samples[firstPopulated]!;
  }

  let prev = firstPopulated;
  for (let i = firstPopulated + 1; i < bins; i++) {
    if (Number.isFinite(samples[i]!)) {
      if (i - prev > 1) {
        const z0 = samples[prev]!;
        const z1 = samples[i]!;
        for (let k = prev + 1; k < i; k++) {
          const t = (k - prev) / (i - prev);
          samples[k] = z0 + (z1 - z0) * t;
        }
      }
      prev = i;
    }
  }
  for (let i = prev + 1; i < bins; i++) {
    samples[i] = samples[prev]!;
  }

  // Ensure the lowest point is anchored at z = 0
  let profileMin = Infinity;
  for (let i = 0; i < bins; i++) {
    if (samples[i]! < profileMin) profileMin = samples[i]!;
  }
  if (profileMin > 0 && Number.isFinite(profileMin)) {
    for (let i = 0; i < bins; i++) {
      samples[i] = Math.max(0, samples[i]! - profileMin);
    }
  }

  return { radius: maxR, samples };
}

/**
 * Evaluates a `RadialToolProfile` at radial distance `dist` (`0 <= dist <= effectiveRadius`),
 * linearly interpolating between adjacent profile bins.
 */
export function evaluateRadialProfileZ(
  profile: RadialToolProfile,
  dist: number,
  effectiveRadius: number,
): number {
  const n = profile.samples.length;
  if (n === 0 || effectiveRadius <= 0) return 0;
  const u = Math.min(1, Math.max(0, dist / effectiveRadius)) * (n - 1);
  const idx0 = Math.floor(u);
  const idx1 = Math.min(n - 1, idx0 + 1);
  const frac = u - idx0;
  const z0 = profile.samples[idx0]!;
  const z1 = profile.samples[idx1]!;
  // Scale vertical profile proportionally if the tool diameter overrides the mesh radius
  const zScale = profile.radius > 1e-6 ? effectiveRadius / profile.radius : 1;
  return (z0 + (z1 - z0) * frac) * zScale;
}

/**
 * Returns the vertical Z offset above the tool tip at radial distance `dist`
 * from the tool centerline (0 <= dist <= radius).
 */
export function evaluateToolProfileZ(
  tool: IgmTool,
  dist: number,
  radialProfile?: RadialToolProfile | null,
): number {
  const radius =
    tool.diameter > 0
      ? Math.max(tool.diameter / 2, 0.1)
      : Math.max(radialProfile?.radius ?? 3, 0.1);

  if (radialProfile && radialProfile.samples.length > 0) {
    return evaluateRadialProfileZ(radialProfile, dist, radius);
  }

  const clamped = Math.min(Math.max(dist, 0), radius);

  switch (tool.type) {
    case 'ball':
      return radius - Math.sqrt(Math.max(0, radius * radius - clamped * clamped));

    case 'bullnose': {
      const cr = Math.min(Math.max(tool.cornerRadius ?? radius * 0.25, 0), radius);
      const flatR = Math.max(0, radius - cr);
      if (clamped <= flatR) return 0;
      const d = clamped - flatR;
      return cr - Math.sqrt(Math.max(0, cr * cr - d * d));
    }

    case 'vbit':
    case 'drill': {
      const defaultAngle = tool.type === 'drill' ? 118 : 90;
      const angleDeg = Math.max(5, Math.min(175, tool.tipAngleDeg ?? defaultAngle));
      const halfRad = (angleDeg * Math.PI) / 360;
      return clamped / Math.tan(halfRad);
    }

    case 'flat':
    case 'laser':
    case 'custom':
    default:
      return 0;
  }
}

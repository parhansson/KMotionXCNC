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
export interface ExtractRadialToolProfileOptions {
  /**
   * When true, assumes the mesh is already centered on the XY spindle axis `(0, 0)`
   * (e.g. output of `normalizeToolMesh`), so asymmetric 1-flute/fly-cutter tools
   * revolve around the true spindle axis instead of the bounding-box midpoint.
   */
  assumeCentered?: boolean;
  /**
   * Optional Z cutoff in mm above the tool tip (`minZ`). When set, vertices/edges
   * above this height (e.g. tool holders/collets) are excluded from the cutting profile.
   */
  maxHeightMm?: number;
}

export function extractRadialToolProfile(
  mesh: MeshGeometryData,
  numBins = 96,
  options?: ExtractRadialToolProfileOptions,
): RadialToolProfile | null {
  const pos = mesh.positions;
  if (pos.length < 9) return null;

  const bins = Math.max(8, Math.min(256, Math.round(numBins)));
  const axialBins = 64;
  let minZ = Infinity;
  let maxZ = -Infinity;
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
    if (z > maxZ) maxZ = z;
  }

  if (!Number.isFinite(minZ) || !Number.isFinite(maxZ)) return null;
  const fullHeight = Math.max(0.1, maxZ - minZ);
  const maxHeightMm =
    options?.maxHeightMm && options.maxHeightMm > 0
      ? Math.min(fullHeight, options.maxHeightMm)
      : fullHeight;
  const height = Math.max(0.1, maxHeightMm);

  // Use (0,0) when already normalized by normalizeToolMesh; otherwise fall back to bbox center
  const centerX = options?.assumeCentered ? 0 : (minX + maxX) * 0.5;
  const centerY = options?.assumeCentered ? 0 : (minY + maxY) * 0.5;

  let maxR = 0;
  for (let i = 0; i < pos.length; i += 3) {
    const zRel = pos[i + 2]! - minZ;
    if (zRel > height + 1e-4) continue;
    const r = Math.hypot(pos[i]! - centerX, pos[i + 1]! - centerY);
    if (r > maxR) maxR = r;
  }
  if (maxR <= 1e-6) return null;

  const samples = new Float32Array(bins);
  samples.fill(Infinity);
  const axialRadiusSamples = new Float32Array(axialBins);
  axialRadiusSamples.fill(-1);

  const recordPoint = (x: number, y: number, z: number) => {
    const zRel = Math.max(0, z - minZ);
    if (zRel > height + 1e-4) return;
    const r = Math.hypot(x - centerX, y - centerY);
    const bin = Math.min(bins - 1, Math.max(0, Math.round((r / maxR) * (bins - 1))));
    if (zRel < samples[bin]!) {
      samples[bin] = zRel;
    }
    const zBin = Math.min(axialBins - 1, Math.max(0, Math.round((zRel / height) * (axialBins - 1))));
    if (r > axialRadiusSamples[zBin]!) {
      axialRadiusSamples[zBin] = r;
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
    const spanRBins = (Math.abs(rB - rA) / maxR) * (bins - 1);
    const spanZBins = (Math.abs(bz - az) / height) * (axialBins - 1);
    const steps = Math.max(1, Math.min(Math.max(bins, axialBins), Math.ceil(Math.max(spanRBins, spanZBins) * 2)));
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      recordPoint(ax + (bx - ax) * t, ay + (by - ay) * t, az + (bz - az) * t);
    }
  };

  const idx = mesh.indices;
  if (idx && idx.length >= 3) {
    for (let i = 0; i + 2 < idx.length; i += 3) {
      const ia = idx[i]! * 3;
      const ib = idx[i + 1]! * 3;
      const ic = idx[i + 2]! * 3;
      const ax = pos[ia]!, ay = pos[ia + 1]!, az = pos[ia + 2]!;
      const bx = pos[ib]!, by = pos[ib + 1]!, bz = pos[ib + 2]!;
      const cx = pos[ic]!, cy = pos[ic + 1]!, cz = pos[ic + 2]!;
      sampleEdge(ax, ay, az, bx, by, bz);
      sampleEdge(bx, by, bz, cx, cy, cz);
      sampleEdge(cx, cy, cz, ax, ay, az);
    }
  } else {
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

  // Fill any unpopulated axial R(z) bins by linear interpolation
  let firstAxial = -1;
  for (let i = 0; i < axialBins; i++) {
    if (axialRadiusSamples[i]! >= 0) {
      firstAxial = i;
      break;
    }
  }
  if (firstAxial >= 0) {
    for (let i = 0; i < firstAxial; i++) {
      axialRadiusSamples[i] = axialRadiusSamples[firstAxial]!;
    }
    let prevA = firstAxial;
    for (let i = firstAxial + 1; i < axialBins; i++) {
      if (axialRadiusSamples[i]! >= 0) {
        if (i - prevA > 1) {
          const r0 = axialRadiusSamples[prevA]!;
          const r1 = axialRadiusSamples[i]!;
          for (let k = prevA + 1; k < i; k++) {
            const t = (k - prevA) / (i - prevA);
            axialRadiusSamples[k] = r0 + (r1 - r0) * t;
          }
        }
        prevA = i;
      }
    }
    for (let i = prevA + 1; i < axialBins; i++) {
      axialRadiusSamples[i] = axialRadiusSamples[prevA]!;
    }
  } else {
    axialRadiusSamples.fill(maxR);
  }

  return { radius: maxR, samples, height, axialRadiusSamples };
}

/**
 * Evaluates the revolved outer radius `R(z)` of a `RadialToolProfile` at height `zAboveTip`
 * above the tool tip (`0 <= zAboveTip <= height`). Supports arbitrary undercuts (T-slot,
 * dovetail, lollipop). Returns `0` when `zAboveTip` is outside `[0, height]`.
 */
export function evaluateAxialProfileRadius(
  profile: RadialToolProfile,
  zAboveTip: number,
  effectiveRadius?: number,
): number {
  const arr = profile.axialRadiusSamples;
  const h = profile.height ?? 0;
  if (!arr || arr.length === 0 || h <= 1e-6) {
    return effectiveRadius ?? profile.radius;
  }
  if (zAboveTip < 0 || zAboveTip > h) return 0;
  const u = (zAboveTip / h) * (arr.length - 1);
  const i0 = Math.floor(u);
  const i1 = Math.min(arr.length - 1, i0 + 1);
  const frac = u - i0;
  const rNative = arr[i0]! + (arr[i1]! - arr[i0]!) * frac;
  const scale =
    effectiveRadius !== undefined && profile.radius > 1e-6
      ? effectiveRadius / profile.radius
      : 1;
  return rNative * scale;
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

/**
 * Generates an axial outer-radius envelope `R(z)` (length `numBins`, covering `z in [0, fluteLen]`)
 * for parametric tools that have non-cylindrical tips (`bullnose`, `vbit`, `drill`).
 * Returns `null` for `flat`, `ball`, `laser`, and `custom` (which have native/custom paths).
 */
export function buildParametricAxialProfile(
  tool: IgmTool,
  radius: number,
  fluteLen: number,
  numBins = 64,
): Float32Array | null {
  if (tool.type !== 'bullnose' && tool.type !== 'vbit' && tool.type !== 'drill') {
    return null;
  }
  const r = Math.max(0.05, radius);
  const h = Math.max(r * 2, fluteLen);
  const bins = new Float32Array(numBins);

  if (tool.type === 'bullnose') {
    const cr = Math.max(0.01, Math.min(tool.cornerRadius ?? r * 0.25, r));
    const flatR = Math.max(0, r - cr);
    for (let i = 0; i < numBins; i++) {
      const z = (i / (numBins - 1)) * h;
      if (z < cr) {
        const dz = cr - z;
        bins[i] = flatR + Math.sqrt(Math.max(0, cr * cr - dz * dz));
      } else {
        bins[i] = r;
      }
    }
    return bins;
  }

  // vbit / drill
  const defaultAngle = tool.type === 'drill' ? 118 : 90;
  const angleDeg = Math.max(5, Math.min(175, tool.tipAngleDeg ?? defaultAngle));
  const tanHalf = Math.tan((angleDeg * Math.PI) / 360);
  for (let i = 0; i < numBins; i++) {
    const z = (i / (numBins - 1)) * h;
    bins[i] = Math.min(r, z * tanHalf);
  }
  return bins;
}

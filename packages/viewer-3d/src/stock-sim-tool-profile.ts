export {
  buildParametricAxialProfile, evaluateToolProfileZ, evaluateAxialProfileRadius, evaluateRadialProfileZ,
} from '@kmxcnc/machining-geometry/tools';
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

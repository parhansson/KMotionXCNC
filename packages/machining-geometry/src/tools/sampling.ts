/**
 * Rotationally symmetric 1D radial height profile extracted from a 3D tool mesh
 * (`.wrl`, `.obj`, `.stl`, `.3mf`).
 *
 * `samples[i]` stores the height offset `>= 0` above the tool tip at normalized
 * radius `i / (samples.length - 1)` in `[0, 1]`.
 */
export interface RadialToolProfile {
  /** Native maximum radius of the source mesh in mm. */
  radius: number;
  /** Monotonically sampled Z offsets above the tip (`samples[0] === 0`) for 2.5D heightmap. */
  samples: Float32Array;
  /** Total axial height of the profiled tool in mm (tip at Z = 0 to top). */
  height?: number;
  /**
   * Axial outer-radius envelope `R(z)` sampled uniformly over `z ∈ [0, height]`.
   * Represents arbitrary revolved profiles INCLUDING undercuts (T-slot, dovetail, lollipop).
   */
  axialRadiusSamples?: Float32Array;
}

/** Match the uniform XYZ scaling of the radial height evaluator. The axial
 * evaluator itself takes native Z, so supply a scaled domain exactly once. */
export function scaledAxialProfile(profile: RadialToolProfile, effectiveRadius: number): RadialToolProfile {
  if (!profile.height || profile.radius <= 1e-6 || profile.radius === effectiveRadius) return profile;
  return { ...profile, height: profile.height * (effectiveRadius / profile.radius) };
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

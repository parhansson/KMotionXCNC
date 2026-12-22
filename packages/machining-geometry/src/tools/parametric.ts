import { coneRise, toolCornerRadius, undercutHead, type IgmTool } from '@kmxcnc/igm';
import { evaluateRadialProfileZ, type RadialToolProfile } from './sampling';

/**
 * Returns the vertical Z offset above the tool tip at radial distance `dist`
 * from the tool centerline (0 <= dist <= radius).
 */
export function evaluateToolProfileZ(
  tool: IgmTool,
  dist: number,
  radialProfile?: RadialToolProfile | null,
): number {
  if (tool.type === 'tslot' || tool.type === 'dovetail') throw new Error('Undercuts require a volumetric simulator');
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
      const cr = Math.min(Math.max(toolCornerRadius(tool, radius), 0), radius);
      const flatR = Math.max(0, radius - cr);
      if (clamped <= flatR) return 0;
      const d = clamped - flatR;
      return cr - Math.sqrt(Math.max(0, cr * cr - d * d));
    }

    case 'vbit':
    case 'drill': {
      return clamped * coneRise(tool.type, tool.tipAngleDeg);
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
  const head = undercutHead(tool);
  if (!head && tool.type !== 'bullnose' && tool.type !== 'vbit' && tool.type !== 'drill') {
    return null;
  }
  if (!Number.isInteger(numBins) || numBins < 2) throw new RangeError('Expected at least two profile bins');
  if (!(radius > 0 && fluteLen > 0 && Number.isFinite(radius) && Number.isFinite(fluteLen))) {
    throw new RangeError('Invalid axial profile dimensions');
  }
  const r = radius;
  const h = fluteLen;
  const bins = new Float32Array(numBins);
  if (head) {
    if (fluteLen !== head.height || radius !== head.radius) throw new RangeError('Inconsistent cutting head dimensions');
    for (let i = 0; i < numBins; i++) bins[i] = radius + (head.topRadius - radius) * i / (numBins - 1);
    return bins;
  }

  if (tool.type === 'bullnose') {
    const cr = Math.max(0, Math.min(toolCornerRadius(tool, r), r));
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
  if (tool.type !== 'vbit' && tool.type !== 'drill') throw new Error('Unsupported axial profile');
  const rise = coneRise(tool.type, tool.tipAngleDeg);
  for (let i = 0; i < numBins; i++) {
    const z = (i / (numBins - 1)) * h;
    bins[i] = Math.min(r, z / rise);
  }
  return bins;
}

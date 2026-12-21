import type { BRepToolVolumeSpec } from '@kmxcnc/plugin-sdk';

const xyLength = (m: BRepToolVolumeSpec) => Math.hypot(m.p1.x - m.p0.x, m.p1.y - m.p0.y);

/** Empirical OCCT strategy, not a change to machine execution order.
 * Return the original indices so diagnostics still refer to the source cuts. */
export function sweepOrder(toolVolumes: readonly BRepToolVolumeSpec[]) {
  const total = toolVolumes.length;
  // The selected stock snapshot is fixed before subtraction. Subtracting
  // that same set backwards avoids OCCT failures at coincident V-groove
  // tips on successive ramps. Never reorder CAM moves or mixed tools.
  const reverseV = toolVolumes.every(m => m.toolType === 'vbit' && !m.arc && !m.region2d) &&
    toolVolumes.some(m => xyLength(m) > 0 && m.p0.z !== m.p1.z);
  const sourceIndices = reverseV ? Array.from({ length: total }, (_, j) => total - 1 - j) : undefined;
  if (sourceIndices) {
    // Cut the incoming link before a steep outgoing ramp at a sharp turn.
    // Otherwise the ramp's exposed tip can defeat intersection of the link.
    for (let j = 0; j + 1 < total; j++) {
      const a = sourceIndices[j]!, b = sourceIndices[j + 1]!;
      const ramp = toolVolumes[a]!, link = toolVolumes[b]!;
      if (link.p1.x !== ramp.p0.x || link.p1.y !== ramp.p0.y || link.p1.z !== ramp.p0.z ||
          !xyLength(ramp) || ramp.p1.z - ramp.p0.z <= xyLength(ramp) ||
          link.radiusMm !== ramp.radiusMm || link.tipAngleDeg !== ramp.tipAngleDeg) continue;
      const dot = (link.p1.x - link.p0.x) * (ramp.p1.x - ramp.p0.x) +
        (link.p1.y - link.p0.y) * (ramp.p1.y - ramp.p0.y);
      if (dot >= 0) continue;
      sourceIndices[j] = b;
      sourceIndices[j + 1] = a;
      j++;
    }
  }
  return sourceIndices;
}

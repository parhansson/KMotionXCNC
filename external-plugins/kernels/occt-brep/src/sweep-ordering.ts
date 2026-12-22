import type { BRepToolVolumeSpec } from '@kmxcnc/plugin-sdk';

const xyLength = (m: BRepToolVolumeSpec) => Math.hypot(m.p1.x - m.p0.x, m.p1.y - m.p0.y);

export const connects = (a: BRepToolVolumeSpec, b: BRepToolVolumeSpec) =>
  !b.arc && !b.region2d && a.toolType === b.toolType && a.cornerRadiusMm === b.cornerRadiusMm &&
  a.radiusMm === b.radiusMm && a.lengthMm === b.lengthMm &&
  a.p1.x === b.p0.x && a.p1.y === b.p0.y && a.p1.z === b.p0.z;

export function continuesRow(first: BRepToolVolumeSpec, next: BRepToolVolumeSpec) {
  const dx = first.p1.x - first.p0.x, dy = first.p1.y - first.p0.y;
  const nx = next.p1.x - next.p0.x, ny = next.p1.y - next.p0.y;
  return dx * ny === dy * nx && dx * nx + dy * ny > 0;
}

/** Merge only exact G1 continuations. A second grade is eligible only when
 * the whole job is one straight bullnose valley with room for a common cap. */
export function planLinearSweep(
  moves: readonly BRepToolVolumeSpec[], start: number, limit: number, stockTop: number,
): { move: BRepToolVolumeSpec; end: number; uphill?: BRepToolVolumeSpec } {
  const run = (index: number) => {
    const first = moves[index]!;
    const dz = first.p1.z - first.p0.z;
    let end = index;
    while (end < limit) {
      const next = moves[end + 1]!;
      if (!connects(moves[end]!, next) || xyLength(next) < 1e-4 || !continuesRow(first, next)) break;
      const nz = next.p1.z - next.p0.z;
      if (dz === 0 ? nz !== 0 :
          dz * (next.p1.x - next.p0.x) !== nz * (first.p1.x - first.p0.x) ||
          dz * (next.p1.y - next.p0.y) !== nz * (first.p1.y - first.p0.y)) break;
      end++;
    }
    return { move: end === index ? first : { ...first, p1: moves[end]!.p1 }, end };
  };
  const row = run(start);
  const { move, end } = row;
  const next = moves[end + 1];
  if (start !== 0 || limit !== moves.length - 1 || move.toolType !== 'bullnose' ||
      !move.cornerRadiusMm || move.cornerRadiusMm <= 0 || move.cornerRadiusMm >= move.radiusMm ||
      move.p0.z - move.p1.z <= 1e-8 || !next || !connects(move, next) ||
      !continuesRow(move, next) || xyLength(next) < 1e-4 || next.p1.z - next.p0.z <= 1e-8) return row;
  const second = run(end + 1);
  const high = second.move.p1.z;
  const cap = Math.min(move.p0.z, high) + move.lengthMm;
  if (second.end !== limit || !(cap > Math.max(stockTop, move.p0.z, high) + 1e-5)) return row;
  return { move, end: limit, uphill: second.move };
}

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

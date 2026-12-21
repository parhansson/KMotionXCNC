import type { BRepToolVolumeSpec as BallMove } from '@kmxcnc/plugin-sdk';

const lengthXY = ({ p0, p1 }: BallMove) => Math.hypot(p1.x - p0.x, p1.y - p0.y);
const slope = (m: BallMove) => Math.atan2(m.p1.z - m.p0.z, lengthXY(m));

export const isBallLine = (m: BallMove) => m.toolType === 'ball' && !m.arc && !m.region2d;

// Index XY extents, not just endpoints: a pole may touch the middle of a long ramp.
// Each segment is stored once, regardless of length or diameter.
interface Box { left: number; right: number; bottom: number; top: number }
interface Entry extends Box { index: number }
type Query = (box: Box, visit: (index: number) => void) => void;

function bounds({ p0, p1, radiusMm: r }: BallMove): Box {
  return {
    left: Math.min(p0.x, p1.x) - r, right: Math.max(p0.x, p1.x) + r,
    bottom: Math.min(p0.y, p1.y) - r, top: Math.max(p0.y, p1.y) + r,
  };
}

function overlaps(a: Box, b: Box) {
  return a.left <= b.right && a.right >= b.left && a.bottom <= b.top && a.top >= b.bottom;
}

function buildIndex(entries: Entry[]): Query {
  if (entries.length <= 8) return (box, visit) => {
    for (const e of entries) if (overlaps(e, box)) visit(e.index);
  };
  const extent = { ...entries[0]! };
  for (const e of entries) {
    extent.left = Math.min(extent.left, e.left);
    extent.right = Math.max(extent.right, e.right);
    extent.bottom = Math.min(extent.bottom, e.bottom);
    extent.top = Math.max(extent.top, e.top);
  }
  const axis = extent.right - extent.left > extent.top - extent.bottom ? 'left' : 'bottom';
  entries.sort((a, b) => a[axis] - b[axis]);
  const mid = entries.length >> 1;
  const left = buildIndex(entries.slice(0, mid)), right = buildIndex(entries.slice(mid));
  return (box, visit) => {
    if (!overlaps(extent, box)) return;
    left(box, visit);
    right(box, visit);
  };
}

/** Reintroduce selected poses already contained in the ball sweeps as separate
 * OCCT arguments. The thresholds guide face partitioning, never cutter size.
 * The caller supplies one continuous, straight XY row, excluding its plunge. */
export function createBallRasterIndex(cuts: readonly BallMove[]) {
  const query = buildIndex(cuts.flatMap((m, index) =>
    isBallLine(m) && lengthXY(m) >= 1e-4 ? [{ ...bounds(m), index }] : []));

  // Only rank earlier, compatible sweeps with intersecting XY bounds. Keep
  // OCCT's all-pairs work bounded to four sweeps including the failed one.
  function localGroup(index: number) {
    const m = cuts[index]!;
    const candidates: { j: number; distance: number }[] = [];
    query(bounds(m), j => {
      const other = cuts[j]!;
      if (j >= index || other.radiusMm !== m.radiusMm || other.lengthMm !== m.lengthMm) return;
      const dx = m.p0.x + m.p1.x - other.p0.x - other.p1.x;
      const dy = m.p0.y + m.p1.y - other.p0.y - other.p1.y;
      candidates.push({ j, distance: dx * dx + dy * dy });
    });
    candidates.sort((a, b) => a.distance - b.distance || a.j - b.j);
    return [...candidates.slice(0, 3).map(c => c.j).sort((a, b) => a - b), index];
  }

  function additionalTips(start: number, end: number, peak?: number) {
    const row = cuts[start]!;
    const r = row.radiusMm;
    const ux = (row.p1.x - row.p0.x) / lengthXY(row);
    const uy = (row.p1.y - row.p0.y) / lengthXY(row);
    const candidates = new Map<number, number>();
    const gaps = new Map<number, number>();
    // Compare the two side poles of each tip with the opposite row's ball
    // centre line. Check both directions: the risky pole can be on the stock.
    function compare(j: number, k: number) {
      const cur = cuts[j]!, next = cuts[j + 1], p = cur.p1;
      const m = cuts[k]!, a = m.p0, b = m.p1;
      const dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z;
      const prior = j < start;
      for (const sign of [-1, 1]) {
        const x = p.x - sign * uy * r - a.x, y = p.y + sign * ux * r - a.y, z = p.z - a.z;
        const t = Math.max(0, Math.min(1, (x * dx + y * dy + z * dz) / (dx * dx + dy * dy + dz * dz)));
        if (z >= dz * t) continue;
        const distance = Math.hypot(x - dx * t, y - dy * t, z - dz * t) - r;
        if (distance >= 0) continue;
        if (!prior) {
          const key = 2 * j + (sign > 0 ? 1 : 0);
          gaps.set(key, Math.min(gaps.get(key) ?? Infinity, distance));
        } else if (next && isBallLine(next) && next.radiusMm === r && next.lengthMm === row.lengthMm &&
            next.p0.x === p.x && next.p0.y === p.y && next.p0.z === p.z &&
            lengthXY(next) > 3 * r && lengthXY(m) > 3 * r && t > 1e-6 && t < 1 - 1e-6) {
          const turn = slope(next) - slope(cur);
          if (turn > 0 && turn < Math.PI / 12) candidates.set(j, 0);
        }
      }
    }

    for (let j = start; j <= end; j++) {
      query(bounds(cuts[j]!), k => {
        if (k >= start) return;
        const m = cuts[k]!;
        if (m.radiusMm !== r || m.lengthMm !== row.lengthMm) return;
        if (Math.abs((m.p1.x - m.p0.x) * uy - (m.p1.y - m.p0.y) * ux) > 1e-10 * lengthXY(m)) return;
        compare(j, k);
        compare(k, j);
      });
    }
    // Shallow incursions leave very short intersections near the spherical poles.
    for (const [key, gap] of gaps) {
      if (gap > -0.07 * r) candidates.set(Math.floor(key / 2), gap);
    }
    return [...candidates].sort((a, b) => b[1] - a[1] || a[0] - b[0]).flatMap(([j]) => {
      const p = cuts[j]!.p1;
      if (peak !== undefined && peak >= start && candidates.has(peak) && j !== end) {
        const q = cuts[peak]!.p1;
        if (Math.hypot(p.x - q.x, p.y - q.y) < r) return [];
      }
      return [p];
    });
  }
  return Object.assign(additionalTips, { localGroup });
}

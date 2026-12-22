import { getArcGeometry, type CamOperation, type CamOperationHelixParams as Helix,
  type IgmProgram, type IgmSegment } from '@kmxcnc/igm';

const deg = Math.PI / 180;

export function helixError(h?: Helix): string | undefined {
  if (!h || ![h.centerX, h.centerY, h.radius, h.startAngleDeg, h.sweepDeg,
    h.startZ, h.endZ, h.clearanceZ, h.feed].every(Number.isFinite) ||
    typeof h.clockwise !== 'boolean') return 'Invalid helix parameters.';
  if (h.radius <= 0 || h.feed <= 0 || h.sweepDeg <= 0 || h.sweepDeg > 360 * 10000 ||
      h.startZ === h.endZ) return 'Check radius, feed, sweep (up to 10000 turns) and Z travel.';
  if (h.clearanceZ < Math.max(h.startZ, h.endZ)) return 'Clearance must cover both helix endpoints.';
  if (h.toolNumber !== undefined && (!Number.isInteger(h.toolNumber) || h.toolNumber < 1))
    return 'Select a positive integer tool number.';
}

/** Evaluated path for preview/simulation. The post receives the unsplit sweep. */
export function helixSegments(layer: string, h: Helix, plunge: number): IgmSegment[] {
  const center = { x: h.centerX, y: h.centerY };
  const point = (travel: number) => {
    const a = (h.startAngleDeg + (h.clockwise ? -travel : travel) % 360) * deg;
    return { x: center.x + h.radius * Math.cos(a), y: center.y + h.radius * Math.sin(a),
      z: travel === h.sweepDeg ? h.endZ : h.startZ + (h.endZ - h.startZ) * travel / h.sweepDeg };
  };
  const meta = { layer, toolNumber: h.toolNumber, sourceRef: h.sourceRef ?? { source: 'cam', key: layer } };
  let start = point(0);
  const above = { ...start, z: h.clearanceZ };
  const path: IgmSegment[] = [{ ...meta, type: 'line', kind: 'rapid', start: above, end: above }];
  if (above.z !== start.z) path.push({ ...meta, type: 'line', kind: 'cut', start: above,
    end: start, feedRate: plunge });
  for (let travel = 0; travel < h.sweepDeg; travel += 360) {
    const end = point(Math.min(travel + 360, h.sweepDeg));
    path.push({ ...meta, type: 'arc', kind: 'cut', plane: 'XY', center, start, end,
      clockwise: h.clockwise, feedRate: h.feed });
    start = end;
  }
  path.push({ ...meta, type: 'line', kind: 'rapid', start, end: { ...start, z: h.clearanceZ } });
  return path;
}

/** Offer only a single continuous constant-lead cut, never infer threading. */
export function suggestHelix(path: IgmSegment[], clearance: number, program?: IgmProgram): CamOperation | undefined {
  const cuts = path.filter(s => s.kind !== 'rapid');
  const first = cuts[0];
  if (first?.type !== 'arc' || !first.feedRate || !cuts.length) return;
  const offset = path.indexOf(first);
  const g = getArcGeometry(first);
  const lead = (first.end.z - first.start.z) / Math.abs(g.sweep);
  let prev = first.start;
  let sweep = 0;
  for (const [i, s] of cuts.entries()) {
    if (path[offset + i] !== s || s.type !== 'arc' || s.plane !== 'XY' ||
        s.kind !== 'cut' || (s.comp && s.comp !== 'none') || s.clockwise !== first.clockwise ||
        s.toolNumber !== first.toolNumber || s.feedRate !== first.feedRate ||
        Math.hypot(s.start.x - prev.x, s.start.y - prev.y, s.start.z - prev.z) > 1e-6 ||
        Math.hypot(s.center.x - first.center.x, s.center.y - first.center.y) > 1e-6 ||
        [s.start, s.end].some(p => p.a || p.b || p.c ||
          Math.abs(Math.hypot(p.x - first.center.x, p.y - first.center.y) - g.radius) > 1e-6)) return;
    sweep += Math.abs(getArcGeometry(s).sweep);
    if (Math.abs(s.end.z - first.start.z - sweep * lead) > 1e-6) return;
    prev = s.end;
  }
  const helix: Helix = { centerX: first.center.x, centerY: first.center.y, radius: g.radius,
    startAngleDeg: g.startAngle / deg, sweepDeg: sweep / deg, clockwise: first.clockwise,
    startZ: first.start.z, endZ: prev.z, clearanceZ: Math.max(clearance, first.start.z, prev.z),
    feed: first.feedRate, toolNumber: first.toolNumber || undefined,
    sourceRef: first.sourceRef, originalProgram: program };
  if (!helixError(helix)) return { id: 'helix-1', name: 'Helix 1', kind: 'helix', enabled: true,
    target: { type: 'segments', segmentIds: [] }, helix };
}

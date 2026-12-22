import {
  type ArcSegment,
  type CamOperationContourParams,
  type ContourEntryPlane,
  type ContourLeadMode,
  type ContourLeadOutMode,
  type IgmSegment,
  type LineSegment,
  type RadiusCompMode,
  flattenCurves,
  getArcGeometry,
} from '@kmxcnc/igm';

export interface Pt2 {
  x: number;
  y: number;
}

export interface ContourChain {
  segments: Array<LineSegment | ArcSegment>;
  closed: boolean;
}

export interface ContourZStack {
  topZ: number;
  cutZ: number;
  retractZ: number;
  clearanceZ: number;
  passDepths: number[];
}

export interface EffectiveLeadConfig {
  entryPlane: ContourEntryPlane;
  leadInMode: ContourLeadMode;
  leadOutMode: Exclude<ContourLeadOutMode, 'same'>;
  leadInLengthMm: number;
  leadOutLengthMm: number;
  leadInArcRadiusMm: number;
  leadOutArcRadiusMm: number;
  overlapMm: number;
  toolRadiusMm: number;
  isControllerComp: boolean;
}

export interface ContourLeadPreview {
  chainIndex: number;
  closed: boolean;
  entryPlane: ContourEntryPlane;
  prePoint: Pt2;
  startPoint: Pt2;
  endPoint: Pt2;
  exitPoint: Pt2;
  exitPlane?: ContourEntryPlane;
  startTangent: Pt2;
  endTangent: Pt2;
  toolDiameterMm: number;
  leadInSegments: Array<LineSegment | ArcSegment>;
  leadOutSegments: Array<LineSegment | ArcSegment>;
}

export interface BuildContour3DOptions {
  contour: CamOperationContourParams;
  layerId: string;
  activeComp: RadiusCompMode;
  /** +1 when tool sits to the left of travel direction, -1 when to the right. */
  sideSign: 1 | -1;
  /** Optional starting tool position from a previous CAM operation (e.g., Safe Transfer). */
  initialPos?: { x: number; y: number; z: number };
  jobDefaults?: {
    clearanceZ?: number;
    cutZ?: number;
    passCount?: number;
    feedRate?: number;
    plungeFeedRate?: number;
  };
}

export interface BuildContour3DResult {
  segments: IgmSegment[];
  warnings: string[];
  previews: ContourLeadPreview[];
  zStack: ContourZStack;
}

const EPS = 1e-6;
const CHAIN_TOL = 0.05;

function dist2(a: Pt2, b: Pt2): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function isFullCircle(seg: LineSegment | ArcSegment): seg is ArcSegment {
  return seg.type === 'arc' && seg.plane === 'XY' && dist2(seg.start, seg.end) <= 1e-3;
}

function reverseLinearOrArc(seg: LineSegment | ArcSegment): LineSegment | ArcSegment {
  if (seg.type === 'line') {
    return { ...seg, start: { ...seg.end }, end: { ...seg.start } };
  }
  return {
    ...seg,
    start: { ...seg.end },
    end: { ...seg.start },
    clockwise: !seg.clockwise,
  };
}

/**
 * Flattens curves and chains `LineSegment`/`ArcSegment` elements into ordered
 * open or closed contour chains while preserving segment orientation whenever possible.
 */
export function chainContourSegments(
  inputSegments: readonly IgmSegment[],
  tol = CHAIN_TOL,
): ContourChain[] {
  const flatDoc = flattenCurves(
    {
      version: 1,
      units: 'mm',
      executable: false,
      layers: [{ id: '_tmp', name: '_tmp', visible: true, segments: [...inputSegments] }],
      bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 }, empty: true },
    },
    { toleranceMm: 0.02 },
  );
  const segs = (flatDoc.layers[0]?.segments ?? []).filter(
    (s): s is LineSegment | ArcSegment =>
      (s.type === 'line' || s.type === 'arc') && s.kind !== 'rapid',
  );

  const used = new Array<boolean>(segs.length).fill(false);
  const chains: ContourChain[] = [];

  for (let i = 0; i < segs.length; i++) {
    if (used[i]) continue;
    used[i] = true;
    const first = segs[i]!;

    if (isFullCircle(first)) {
      chains.push({ segments: [first], closed: true });
      continue;
    }

    const chain: Array<LineSegment | ArcSegment> = [first];
    let grew = true;
    while (grew) {
      grew = false;
      const head = chain[0]!.start;
      const tail = chain[chain.length - 1]!.end;
      if (chain.length >= 2 && dist2(head, tail) <= tol) break;

      // Prefer exact forward continuation (preserves climb/conventional orientation)
      let matchIdx = -1;
      let matchMode: 'tail-fwd' | 'tail-rev' | 'head-fwd' | 'head-rev' = 'tail-fwd';
      let bestDist = tol;

      for (let j = 0; j < segs.length; j++) {
        if (used[j]) continue;
        const cand = segs[j]!;
        if (isFullCircle(cand)) continue;

        const dTF = dist2(tail, cand.start);
        if (dTF <= bestDist) {
          bestDist = dTF;
          matchIdx = j;
          matchMode = 'tail-fwd';
        }
      }

      if (matchIdx < 0) {
        for (let j = 0; j < segs.length; j++) {
          if (used[j]) continue;
          const cand = segs[j]!;
          if (isFullCircle(cand)) continue;

          const dTR = dist2(tail, cand.end);
          if (dTR <= bestDist) {
            bestDist = dTR;
            matchIdx = j;
            matchMode = 'tail-rev';
          }
          const dHF = dist2(head, cand.end);
          if (dHF <= bestDist) {
            bestDist = dHF;
            matchIdx = j;
            matchMode = 'head-fwd';
          }
          const dHR = dist2(head, cand.start);
          if (dHR <= bestDist) {
            bestDist = dHR;
            matchIdx = j;
            matchMode = 'head-rev';
          }
        }
      }

      if (matchIdx >= 0) {
        used[matchIdx] = true;
        const cand = segs[matchIdx]!;
        if (matchMode === 'tail-fwd') {
          chain.push(cand);
        } else if (matchMode === 'tail-rev') {
          chain.push(reverseLinearOrArc(cand));
        } else if (matchMode === 'head-fwd') {
          chain.unshift(cand);
        } else {
          chain.unshift(reverseLinearOrArc(cand));
        }
        grew = true;
      }
    }

    const closed =
      chain.length >= 2 && dist2(chain[0]!.start, chain[chain.length - 1]!.end) <= tol;
    chains.push({ segments: chain, closed });
  }

  return chains;
}

/** Unit tangent vector at the start of a line or XY arc segment. */
export function getSegmentStartTangent(seg: LineSegment | ArcSegment): Pt2 {
  if (seg.type === 'line') {
    const dx = seg.end.x - seg.start.x;
    const dy = seg.end.y - seg.start.y;
    const len = Math.hypot(dx, dy);
    return len > EPS ? { x: dx / len, y: dy / len } : { x: 1, y: 0 };
  }
  const rx = seg.start.x - seg.center.x;
  const ry = seg.start.y - seg.center.y;
  const r = Math.hypot(rx, ry);
  if (r <= EPS) return { x: 1, y: 0 };
  const ux = rx / r;
  const uy = ry / r;
  return seg.clockwise ? { x: uy, y: -ux } : { x: -uy, y: ux };
}

/** Unit tangent vector at the end of a line or XY arc segment. */
export function getSegmentEndTangent(seg: LineSegment | ArcSegment): Pt2 {
  if (seg.type === 'line') {
    return getSegmentStartTangent(seg);
  }
  const rx = seg.end.x - seg.center.x;
  const ry = seg.end.y - seg.center.y;
  const r = Math.hypot(rx, ry);
  if (r <= EPS) return { x: 1, y: 0 };
  const ux = rx / r;
  const uy = ry / r;
  return seg.clockwise ? { x: uy, y: -ux } : { x: -uy, y: ux };
}

function sideNormal(tangent: Pt2, sideSign: 1 | -1): Pt2 {
  // Left normal is (-ty, tx); right normal is (ty, -tx)
  return {
    x: -tangent.y * sideSign,
    y: tangent.x * sideSign,
  };
}

function projectPointOnSegment(
  seg: LineSegment | ArcSegment,
  pt: Pt2,
): { point: Pt2; dist: number; t: number } {
  if (seg.type === 'line') {
    const dx = seg.end.x - seg.start.x;
    const dy = seg.end.y - seg.start.y;
    const len2 = dx * dx + dy * dy;
    if (len2 <= EPS * EPS) {
      return {
        point: { x: seg.start.x, y: seg.start.y },
        dist: dist2(pt, seg.start),
        t: 0,
      };
    }
    const rawT = ((pt.x - seg.start.x) * dx + (pt.y - seg.start.y) * dy) / len2;
    const t = Math.max(0, Math.min(1, rawT));
    const proj = { x: seg.start.x + t * dx, y: seg.start.y + t * dy };
    return { point: proj, dist: dist2(pt, proj), t };
  }

  const { cu, cv, radius, startAngle, sweep } = getArcGeometry(seg);
  if (radius <= EPS) {
    return {
      point: { x: seg.start.x, y: seg.start.y },
      dist: dist2(pt, seg.start),
      t: 0,
    };
  }
  const TWO_PI = Math.PI * 2;
  const angle = Math.atan2(pt.y - cv, pt.x - cu);
  const full = isFullCircle(seg);

  let delta: number;
  if (seg.clockwise) {
    // sweep is negative
    delta = ((startAngle - angle) % TWO_PI + TWO_PI) % TWO_PI;
    const absSweep = full ? TWO_PI : Math.abs(sweep);
    if (delta <= absSweep + 1e-6) {
      const t = absSweep > EPS ? delta / absSweep : 0;
      const proj = { x: cu + radius * Math.cos(angle), y: cv + radius * Math.sin(angle) };
      return { point: proj, dist: dist2(pt, proj), t: Math.max(0, Math.min(1, t)) };
    }
  } else {
    delta = ((angle - startAngle) % TWO_PI + TWO_PI) % TWO_PI;
    const absSweep = full ? TWO_PI : Math.abs(sweep);
    if (delta <= absSweep + 1e-6) {
      const t = absSweep > EPS ? delta / absSweep : 0;
      const proj = { x: cu + radius * Math.cos(angle), y: cv + radius * Math.sin(angle) };
      return { point: proj, dist: dist2(pt, proj), t: Math.max(0, Math.min(1, t)) };
    }
  }

  const dStart = dist2(pt, seg.start);
  const dEnd = dist2(pt, seg.end);
  if (dStart <= dEnd) {
    return { point: { x: seg.start.x, y: seg.start.y }, dist: dStart, t: 0 };
  }
  return { point: { x: seg.end.x, y: seg.end.y }, dist: dEnd, t: 1 };
}

function splitSegmentAtPoint(
  seg: LineSegment | ArcSegment,
  pt: Pt2,
): [LineSegment | ArcSegment, LineSegment | ArcSegment] {
  if (seg.type === 'line') {
    const base = { ...seg };
    delete base.cornerFeature;
    const first: LineSegment = {
      ...base,
      start: { ...seg.start },
      end: { ...seg.start, x: pt.x, y: pt.y },
    };
    const second: LineSegment = {
      ...base,
      start: { ...seg.end, x: pt.x, y: pt.y },
      end: { ...seg.end },
    };
    return [first, second];
  }

  // Full circle rotated to start/end at pt
  if (dist2(seg.start, seg.end) <= 1e-3) {
    const rotated: ArcSegment = {
      ...seg,
      start: { ...seg.start, x: pt.x, y: pt.y },
      end: { ...seg.end, x: pt.x, y: pt.y },
    };
    return [rotated, rotated];
  }

  const base = { ...seg };
  delete base.cornerFeature;
  const first: ArcSegment = {
    ...base,
    start: { ...seg.start },
    end: { ...seg.start, x: pt.x, y: pt.y },
    center: { ...seg.center },
  };
  const second: ArcSegment = {
    ...base,
    start: { ...seg.end, x: pt.x, y: pt.y },
    end: { ...seg.end },
    center: { ...seg.center },
  };
  return [first, second];
}

/**
 * Selects the start point of a closed contour loop:
 * - If `startHint` is given, splits/rotates the loop to start at the closest point on the loop.
 * - Otherwise, automatically splits the longest non-chamfer straight line at its midpoint so
 *   lead-in never starts at a sharp corner and all `cornerFeature` fillets/chamfers remain interior.
 */
export function rotateClosedLoopStart(
  segments: readonly (LineSegment | ArcSegment)[],
  startHint?: Pt2,
): Array<LineSegment | ArcSegment> {
  if (segments.length === 0) return [];

  if (segments.length === 1 && isFullCircle(segments[0]!)) {
    const circle = segments[0]!;
    if (!startHint) return [circle];
    const proj = projectPointOnSegment(circle, startHint);
    return [
      {
        ...circle,
        start: { ...circle.start, x: proj.point.x, y: proj.point.y },
        end: { ...circle.end, x: proj.point.x, y: proj.point.y },
      },
    ];
  }

  if (startHint) {
    let bestIdx = 0;
    let bestProj = projectPointOnSegment(segments[0]!, startHint);
    for (let i = 1; i < segments.length; i++) {
      const proj = projectPointOnSegment(segments[i]!, startHint);
      if (proj.dist < bestProj.dist) {
        bestProj = proj;
        bestIdx = i;
      }
    }

    const seg = segments[bestIdx]!;
    const nearStart = dist2(bestProj.point, seg.start) <= 0.05;
    const nearEnd = dist2(bestProj.point, seg.end) <= 0.05;

    if (nearStart) {
      return [...segments.slice(bestIdx), ...segments.slice(0, bestIdx)];
    }
    if (nearEnd) {
      const nextIdx = (bestIdx + 1) % segments.length;
      return [...segments.slice(nextIdx), ...segments.slice(0, nextIdx)];
    }

    const [firstHalf, secondHalf] = splitSegmentAtPoint(seg, bestProj.point);
    return [
      secondHalf,
      ...segments.slice(bestIdx + 1),
      ...segments.slice(0, bestIdx),
      firstHalf,
    ];
  }

  // Smart automatic default: midpoint of the longest straight non-cornerFeature line
  let bestLineIdx = -1;
  let bestLen = 0.5;
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i]!;
    if (s.type !== 'line' || s.cornerFeature) continue;
    const len = dist2(s.start, s.end);
    if (len > bestLen) {
      bestLen = len;
      bestLineIdx = i;
    }
  }

  if (bestLineIdx < 0) {
    return [...segments];
  }

  const chosen = segments[bestLineIdx] as LineSegment;
  const mid: Pt2 = {
    x: (chosen.start.x + chosen.end.x) * 0.5,
    y: (chosen.start.y + chosen.end.y) * 0.5,
  };
  const [firstHalf, secondHalf] = splitSegmentAtPoint(chosen, mid);
  return [
    secondHalf,
    ...segments.slice(bestLineIdx + 1),
    ...segments.slice(0, bestLineIdx),
    firstHalf,
  ];
}

/**
 * Computes pass Z depths distributed evenly from `topZ` down to `cutZ`.
 */
export function computeContourPassDepths(
  topZ: number,
  cutZ: number,
  passCount: number,
): number[] {
  const n = Math.max(1, Math.floor(passCount));
  if (n <= 1) return [cutZ];
  const out: number[] = [];
  for (let i = 1; i <= n; i++) {
    out.push(topZ + ((cutZ - topZ) * i) / n);
  }
  return out;
}

/**
 * Resolves the 4-level Z-height stack (`clearanceZ`, `retractZ`, `topZ`, `cutZ`) for a contour op.
 */
export function resolveContourZStack(
  contour: CamOperationContourParams,
  jobDefaults?: BuildContour3DOptions['jobDefaults'],
): ContourZStack {
  const topZ = contour.topZ ?? 0;
  const cutZ = contour.cutZ ?? jobDefaults?.cutZ ?? -1;
  const passCount = Math.max(1, Math.floor(contour.passCount ?? jobDefaults?.passCount ?? 1));
  const rawClearance = contour.clearanceZ ?? jobDefaults?.clearanceZ ?? Math.max(topZ + 5, 5);
  const defaultRetract =
    rawClearance > topZ + 0.5 ? Math.min(rawClearance, topZ + 2) : topZ + 2;
  const retractZ = contour.retractZ ?? defaultRetract;
  const clearanceZ =
    contour.clearanceZ !== undefined ? contour.clearanceZ : Math.max(rawClearance, retractZ);

  return {
    topZ,
    cutZ,
    retractZ,
    clearanceZ,
    passDepths: computeContourPassDepths(topZ, cutZ, passCount),
  };
}

/**
 * Resolves effective lead-in/lead-out settings with safe controller-comp defaults.
 */
export function resolveEffectiveLeadConfig(
  contour: CamOperationContourParams,
): EffectiveLeadConfig {
  const cutSide = contour.cutSide ?? 'on';
  const compMode = contour.compMode ?? 'cam';
  const isControllerComp = cutSide !== 'on' && compMode === 'controller';

  const toolRadiusMm =
    contour.toolDiameter && contour.toolDiameter > 0 ? contour.toolDiameter / 2 : 0;
  const effectiveRadius = toolRadiusMm > 0 ? toolRadiusMm : 3;
  const autoLength = Math.round(Math.max(effectiveRadius * 1.25, 2) * 1000) / 1000;
  const autoArcRadius =
    Math.round(
      (isControllerComp ? Math.max(effectiveRadius * 1.25 + 1, 3) : Math.max(effectiveRadius, 2)) *
        1000,
    ) / 1000;

  const entryPlane: ContourEntryPlane = contour.entryPlane ?? 'above-part';
  const leadInMode: ContourLeadMode =
    contour.leadIn?.mode ?? (isControllerComp ? 'tangent-line' : 'none');
  const rawLeadOut = contour.leadOut?.mode ?? 'same';
  const leadOutMode = rawLeadOut === 'same' ? leadInMode : rawLeadOut;

  const leadInLengthMm =
    contour.leadIn?.lengthMm !== undefined && contour.leadIn.lengthMm > 0
      ? contour.leadIn.lengthMm
      : autoLength;
  const leadOutLengthMm =
    contour.leadOut?.lengthMm !== undefined && contour.leadOut.lengthMm > 0
      ? contour.leadOut.lengthMm
      : leadInLengthMm;

  const leadInArcRadiusMm =
    contour.leadIn?.radiusMm !== undefined && contour.leadIn.radiusMm > 0
      ? contour.leadIn.radiusMm
      : autoArcRadius;
  const leadOutArcRadiusMm =
    contour.leadOut?.radiusMm !== undefined && contour.leadOut.radiusMm > 0
      ? contour.leadOut.radiusMm
      : leadInArcRadiusMm;

  const overlapMm =
    contour.leadIn?.overlapMm !== undefined && contour.leadIn.overlapMm > 0
      ? contour.leadIn.overlapMm
      : 0;

  return {
    entryPlane,
    leadInMode,
    leadOutMode,
    leadInLengthMm,
    leadOutLengthMm,
    leadInArcRadiusMm,
    leadOutArcRadiusMm,
    overlapMm,
    toolRadiusMm,
    isControllerComp,
  };
}

/**
 * Returns true when a contour operation requires full 3D executable toolpath lowering
 * (lead-in/lead-out, explicit Z-stack, or interactive start/approach points).
 */
export function shouldCompileContour3D(contour: CamOperationContourParams): boolean {
  const cfg = resolveEffectiveLeadConfig(contour);
  return (
    cfg.leadInMode !== 'none' ||
    cfg.leadOutMode !== 'none' ||
    contour.topZ !== undefined ||
    contour.retractZ !== undefined ||
    contour.clearanceZ !== undefined ||
    contour.startHint !== undefined ||
    contour.approachPoint !== undefined ||
    (contour.tabs !== undefined && contour.tabs.count > 0)
  );
}

/**
 * Applies evenly spaced holding tabs (bridges) to a single contour pass when `passZ < tabTopZ`.
 * Splits straight line segments intersecting tab intervals with vertical lift -> tab cut -> vertical plunge.
 */
function applyHoldingTabsToPass(
  segs: readonly (LineSegment | ArcSegment)[],
  passZ: number,
  tabTopZ: number,
  tabCount: number,
  tabWidthMm: number,
  layerId: string,
  activeComp: RadiusCompMode,
  cutFeed: number | undefined,
  plungeFeed: number | undefined,
  toolNumber?: number,
): (LineSegment | ArcSegment)[] {
  const stamped = segs.map((s) =>
    stampContourSegAtZ(s, passZ, layerId, activeComp, cutFeed, toolNumber),
  );
  if (tabCount <= 0 || tabWidthMm <= 0.1 || passZ >= tabTopZ - EPS) {
    return stamped;
  }

  const segLengths = stamped.map((s) =>
    s.type === 'line'
      ? Math.hypot(s.end.x - s.start.x, s.end.y - s.start.y)
      : Math.abs(getArcGeometry(s).sweep) * getArcGeometry(s).radius,
  );
  const totalLen = segLengths.reduce((acc, l) => acc + l, 0);
  if (totalLen <= tabWidthMm * 1.5) return stamped;

  const spacing = totalLen / tabCount;
  const halfW = Math.min(tabWidthMm / 2, spacing * 0.35);
  const intervals: Array<[number, number]> = [];
  for (let i = 0; i < tabCount; i++) {
    const center = (i + 0.5) * spacing;
    intervals.push([Math.max(0.05, center - halfW), Math.min(totalLen - 0.05, center + halfW)]);
  }

  const result: (LineSegment | ArcSegment)[] = [];
  let accum = 0;
  for (let i = 0; i < stamped.length; i++) {
    const seg = stamped[i]!;
    const len = segLengths[i]!;
    const s0 = accum;
    const s1 = accum + len;
    accum = s1;

    if (seg.type !== 'line' || len <= EPS) {
      result.push(seg);
      continue;
    }

    // Collect clipped tab intervals overlapping [s0, s1]
    const localTabs: Array<[number, number]> = [];
    for (const [a, b] of intervals) {
      const lo = Math.max(s0, a);
      const hi = Math.min(s1, b);
      if (hi - lo > 0.05) {
        localTabs.push([(lo - s0) / len, (hi - s0) / len]);
      }
    }

    if (localTabs.length === 0) {
      result.push(seg);
      continue;
    }

    const ptAt = (t: number) => ({
      x: seg.start.x + (seg.end.x - seg.start.x) * t,
      y: seg.start.y + (seg.end.y - seg.start.y) * t,
    });

    let cursorT = 0;
    for (const [tStart, tEnd] of localTabs) {
      if (tStart > cursorT + 1e-5) {
        const a = ptAt(cursorT);
        const b = ptAt(tStart);
        result.push(
          makeMoveLine(
            { x: a.x, y: a.y, z: passZ },
            { x: b.x, y: b.y, z: passZ },
            'cut',
            layerId,
            activeComp,
            cutFeed,
            toolNumber,
          ),
        );
      }
      const pEnter = ptAt(tStart);
      const pLeave = ptAt(tEnd);
      // Lift over tab -> cut across tab top -> plunge back to passZ
      result.push(
        makeMoveLine(
          { x: pEnter.x, y: pEnter.y, z: passZ },
          { x: pEnter.x, y: pEnter.y, z: tabTopZ },
          'cut',
          layerId,
          activeComp,
          cutFeed,
          toolNumber,
        ),
        makeMoveLine(
          { x: pEnter.x, y: pEnter.y, z: tabTopZ },
          { x: pLeave.x, y: pLeave.y, z: tabTopZ },
          'cut',
          layerId,
          activeComp,
          cutFeed,
          toolNumber,
        ),
        makeMoveLine(
          { x: pLeave.x, y: pLeave.y, z: tabTopZ },
          { x: pLeave.x, y: pLeave.y, z: passZ },
          'cut',
          layerId,
          activeComp,
          plungeFeed,
          toolNumber,
        ),
      );
      cursorT = tEnd;
    }

    if (cursorT < 1 - 1e-5) {
      const a = ptAt(cursorT);
      const b = ptAt(1);
      result.push(
        makeMoveLine(
          { x: a.x, y: a.y, z: passZ },
          { x: b.x, y: b.y, z: passZ },
          'cut',
          layerId,
          activeComp,
          cutFeed,
          toolNumber,
        ),
      );
    }
  }

  return result;
}

function makeMoveLine(
  from: { x: number; y: number; z: number },
  to: { x: number; y: number; z: number },
  kind: 'rapid' | 'cut',
  layerId: string,
  comp: RadiusCompMode,
  feedRate?: number,
  toolNumber?: number,
): LineSegment {
  return {
    type: 'line',
    kind,
    start: { x: from.x, y: from.y, z: from.z },
    end: { x: to.x, y: to.y, z: to.z },
    layer: layerId,
    comp,
    ...(kind === 'cut' && feedRate !== undefined ? { feedRate } : {}),
    ...(toolNumber !== undefined ? { toolNumber } : {}),
  };
}

function makeArcAtZ(
  start: Pt2,
  end: Pt2,
  center: Pt2,
  clockwise: boolean,
  z: number,
  layerId: string,
  comp: RadiusCompMode,
  feedRate?: number,
  toolNumber?: number,
): ArcSegment {
  return {
    type: 'arc',
    kind: 'cut',
    start: { x: start.x, y: start.y, z },
    end: { x: end.x, y: end.y, z },
    center: { x: center.x, y: center.y, z },
    clockwise,
    plane: 'XY',
    layer: layerId,
    comp,
    ...(feedRate !== undefined ? { feedRate } : {}),
    ...(toolNumber !== undefined ? { toolNumber } : {}),
  };
}

function stampContourSegAtZ(
  seg: LineSegment | ArcSegment,
  z: number,
  layerId: string,
  comp: RadiusCompMode,
  feedRate?: number,
  toolNumber?: number,
): LineSegment | ArcSegment {
  if (seg.type === 'line') {
    return {
      ...seg,
      kind: 'cut',
      layer: layerId,
      comp,
      ...(feedRate !== undefined ? { feedRate } : {}),
      ...(toolNumber !== undefined ? { toolNumber } : {}),
      start: { ...seg.start, z },
      end: { ...seg.end, z },
    };
  }
  return {
    ...seg,
    kind: 'cut',
    layer: layerId,
    comp,
    ...(feedRate !== undefined ? { feedRate } : {}),
    ...(toolNumber !== undefined ? { toolNumber } : {}),
    start: { ...seg.start, z },
    end: { ...seg.end, z },
    center: { ...seg.center, z },
  };
}

function buildOverlapSegment(
  firstSeg: LineSegment | ArcSegment,
  overlapMm: number,
  z: number,
  layerId: string,
  comp: RadiusCompMode,
  feedRate?: number,
  toolNumber?: number,
): LineSegment | ArcSegment | null {
  if (overlapMm <= EPS) return null;
  if (firstSeg.type === 'line') {
    const dx = firstSeg.end.x - firstSeg.start.x;
    const dy = firstSeg.end.y - firstSeg.start.y;
    const len = Math.hypot(dx, dy);
    if (len <= EPS) return null;
    const d = Math.min(overlapMm, len * 0.5);
    const ex = firstSeg.start.x + (dx / len) * d;
    const ey = firstSeg.start.y + (dy / len) * d;
    return makeMoveLine(
      { x: firstSeg.start.x, y: firstSeg.start.y, z },
      { x: ex, y: ey, z },
      'cut',
      layerId,
      comp,
      feedRate,
      toolNumber,
    );
  }
  const { cu, cv, radius, startAngle, sweep } = getArcGeometry(firstSeg);
  if (radius <= EPS) return null;
  const arcLen = Math.abs(sweep) * radius;
  const d = Math.min(overlapMm, arcLen * 0.25);
  const dAngle = (d / radius) * (firstSeg.clockwise ? -1 : 1);
  const endAngle = startAngle + dAngle;
  return makeArcAtZ(
    firstSeg.start,
    { x: cu + radius * Math.cos(endAngle), y: cv + radius * Math.sin(endAngle) },
    { x: cu, y: cv },
    firstSeg.clockwise,
    z,
    layerId,
    comp,
    feedRate,
    toolNumber,
  );
}

/**
 * Compiles 2D contour segments into a complete, controller-safe 3D executable toolpath
 * with Z-height stack (`clearanceZ`, `retractZ`, `topZ`, `cutZ`) and lead-in / lead-out
 * (`above-part` or `cut-plane`) suitable for RS274 (G41/G42/G40) and Heidenhain TNC 155 (RL/RR/R0).
 */
export function buildContour3DToolpath(
  inputSegments: readonly IgmSegment[],
  options: BuildContour3DOptions,
): BuildContour3DResult {
  const { contour, layerId, activeComp, sideSign, jobDefaults } = options;
  const warnings: string[] = [];
  const cfg = resolveEffectiveLeadConfig(contour);
  const zStack = resolveContourZStack(contour, jobDefaults);

  const cutFeed =
    contour.feed && contour.feed > 0
      ? contour.feed
      : jobDefaults?.feedRate && jobDefaults.feedRate > 0
        ? jobDefaults.feedRate
        : undefined;
  const plungeFeed =
    contour.plungeFeed && contour.plungeFeed > 0
      ? contour.plungeFeed
      : jobDefaults?.plungeFeedRate && jobDefaults.plungeFeedRate > 0
        ? jobDefaults.plungeFeedRate
        : undefined;
  const toolNumber = contour.toolNumber;
  const toolDia = contour.toolDiameter && contour.toolDiameter > 0 ? contour.toolDiameter : 6;

  // Validate lead-in dimensions for controller radius compensation
  if (cfg.isControllerComp && cfg.leadInMode !== 'none' && cfg.toolRadiusMm > 0) {
    if (contour.leadIn?.lengthMm !== undefined && contour.leadIn.lengthMm <= cfg.toolRadiusMm + 1e-4) {
      warnings.push(
        `Lead-in length (${contour.leadIn.lengthMm.toFixed(2)} mm) should exceed tool radius (${cfg.toolRadiusMm.toFixed(2)} mm) for controller compensation (G41/G42 · RL/RR).`,
      );
    }
    if (
      cfg.entryPlane === 'cut-plane' &&
      cfg.leadInMode === 'arc' &&
      cfg.leadInArcRadiusMm <= cfg.toolRadiusMm + 0.1
    ) {
      warnings.push(
        `Lead-in arc radius (${cfg.leadInArcRadiusMm.toFixed(2)} mm) must exceed tool radius (${cfg.toolRadiusMm.toFixed(2)} mm) to avoid inner-arc gouge.`,
      );
    }
  }

  const chains = chainContourSegments(inputSegments);
  const out: Array<LineSegment | ArcSegment> = [];
  const depthExit = cfg.leadOutMode === 'reverse-path' || cfg.leadOutMode === 'return-to-approach' ||
    cfg.leadOutMode === 'manual-exit';
  if (depthExit && activeComp !== 'none') {
    warnings.push('Controller compensation may change the return path or reject a reversal. Use CAM offset to retrace the tool centre.');
  }
  if (cfg.leadOutMode === 'manual-exit' && !contour.exitPoint) {
    warnings.push('Missing exit point. Pick Exit before using this path; the tool retracts at the contour end.');
  }
  if (cfg.leadOutMode === 'return-to-approach' || cfg.leadOutMode === 'manual-exit') {
    warnings.push('Straight exit at cutting depth may cross uncut stock. Check the return in Cut Sim.');
  }
  const previews: ContourLeadPreview[] = [];

  let curPos: { x: number; y: number; z: number } | null = options.initialPos
    ? { ...options.initialPos }
    : null;

  const emitRapidTo = (to: { x: number; y: number; z: number }) => {
    if (curPos) {
      if (
        Math.abs(curPos.x - to.x) <= EPS &&
        Math.abs(curPos.y - to.y) <= EPS &&
        Math.abs(curPos.z - to.z) <= EPS
      ) {
        return;
      }
      out.push(makeMoveLine(curPos, to, 'rapid', layerId, 'none', undefined, toolNumber));
    } else {
      // First positioning move at clearanceZ from same XY (or Z-only start)
      out.push(
        makeMoveLine(
          { x: to.x, y: to.y, z: zStack.clearanceZ },
          to,
          'rapid',
          layerId,
          'none',
          undefined,
          toolNumber,
        ),
      );
    }
    curPos = { ...to };
  };

  const tabCount = contour.tabs && contour.tabs.count > 0 ? Math.floor(contour.tabs.count) : 0;
  const tabWidthMm = Math.max(0.5, contour.tabs?.widthMm ?? 4);
  const tabHeightMm = Math.max(0.2, contour.tabs?.heightMm ?? 1.5);
  const tabTopZ = Math.min(zStack.topZ, zStack.cutZ + tabHeightMm);

  const emitContourPassAtZ = (segs: readonly (LineSegment | ArcSegment)[], passZ: number) => {
    const passSegs =
      tabCount > 0
        ? applyHoldingTabsToPass(
            segs,
            passZ,
            tabTopZ,
            tabCount,
            tabWidthMm,
            layerId,
            activeComp,
            cutFeed,
            plungeFeed,
            toolNumber,
          )
        : segs.map((seg) =>
            stampContourSegAtZ(seg, passZ, layerId, activeComp, cutFeed, toolNumber),
          );
    for (const s of passSegs) {
      out.push(s);
      curPos = { x: s.end.x, y: s.end.y, z: s.end.z };
    }
  };

  for (let chainIdx = 0; chainIdx < chains.length; chainIdx++) {
    const rawChain = chains[chainIdx]!;
    if (rawChain.segments.length === 0) continue;

    const orderedSegs = rawChain.closed
      ? rotateClosedLoopStart(rawChain.segments, contour.startHint)
      : rawChain.segments;

    const firstSeg = orderedSegs[0]!;
    const lastSeg = orderedSegs[orderedSegs.length - 1]!;
    const pStart: Pt2 = { x: firstSeg.start.x, y: firstSeg.start.y };
    const pEnd: Pt2 = { x: lastSeg.end.x, y: lastSeg.end.y };
    const tStart = getSegmentStartTangent(firstSeg);
    const tEnd = getSegmentEndTangent(lastSeg);
    const nStart = sideNormal(tStart, sideSign);
    const nEnd = sideNormal(tEnd, sideSign);

    const leadInArcR =
      cfg.isControllerComp && cfg.toolRadiusMm > 0
        ? Math.max(cfg.leadInArcRadiusMm, cfg.toolRadiusMm + 0.5)
        : cfg.leadInArcRadiusMm;
    const leadOutArcR =
      cfg.isControllerComp && cfg.toolRadiusMm > 0
        ? Math.max(cfg.leadOutArcRadiusMm, cfg.toolRadiusMm + 0.5)
        : cfg.leadOutArcRadiusMm;

    // Compute lead-in geometry & pre-position point P_pre
    let pPre: Pt2 = { ...pStart };
    let arcEntryPt: Pt2 | null = null;
    let arcEntryCenter: Pt2 | null = null;
    const arcEntryCw = sideSign < 0; // Left comp (+1) -> CCW (false); Right comp (-1) -> CW (true)

    if (cfg.leadInMode !== 'none') {
      if (cfg.entryPlane === 'above-part') {
        // Above-part activation: strictly collinear backward tangent extension so compensated
        // tool center lands at exact P_start + R * nStart before the vertical plunge!
        pPre = {
          x: pStart.x - tStart.x * cfg.leadInLengthMm,
          y: pStart.y - tStart.y * cfg.leadInLengthMm,
        };
      } else if (cfg.leadInMode === 'arc') {
        // C1-smooth: linear activation along -nStart -> 90-deg tangent arc -> contour start
        arcEntryCenter = {
          x: pStart.x + nStart.x * leadInArcR,
          y: pStart.y + nStart.y * leadInArcR,
        };
        arcEntryPt = {
          x: arcEntryCenter.x - tStart.x * leadInArcR,
          y: arcEntryCenter.y - tStart.y * leadInArcR,
        };
        pPre = {
          x: arcEntryPt.x + nStart.x * cfg.leadInLengthMm,
          y: arcEntryPt.y + nStart.y * cfg.leadInLengthMm,
        };
      } else if (cfg.leadInMode === 'normal-line') {
        pPre = {
          x: pStart.x + nStart.x * cfg.leadInLengthMm,
          y: pStart.y + nStart.y * cfg.leadInLengthMm,
        };
      } else {
        // 'tangent-line' in cut-plane: open path extends straight back; closed loop angles outward to stay clear of wall
        if (rawChain.closed) {
          const outward = Math.max(cfg.leadInLengthMm * 0.6, cfg.toolRadiusMm + 1);
          pPre = {
            x: pStart.x - tStart.x * cfg.leadInLengthMm + nStart.x * outward,
            y: pStart.y - tStart.y * cfg.leadInLengthMm + nStart.y * outward,
          };
        } else {
          pPre = {
            x: pStart.x - tStart.x * cfg.leadInLengthMm,
            y: pStart.y - tStart.y * cfg.leadInLengthMm,
          };
        }
      }
    }

    // Manual approach point override (used when user sets approachPoint in Step 3)
    const manualApproach = contour.approachPoint;
    let useDirectManualApproach = false;
    if (manualApproach && cfg.leadInMode !== 'none') {
      const distManual = dist2(manualApproach, pStart);
      if (cfg.isControllerComp && cfg.toolRadiusMm > 0 && distManual <= cfg.toolRadiusMm + 1e-4) {
        warnings.push(
          `Manual approach point is only ${distManual.toFixed(2)} mm from start (tool radius ${cfg.toolRadiusMm.toFixed(2)} mm).`,
        );
      }
      if (cfg.entryPlane === 'cut-plane') {
        pPre = { ...manualApproach };
        arcEntryPt = null;
        arcEntryCenter = null;
        useDirectManualApproach = true;
      } else {
        // In above-part: check whether manualApproach -> pStart is already collinear with tStart
        const vx = pStart.x - manualApproach.x;
        const vy = pStart.y - manualApproach.y;
        const vLen = Math.hypot(vx, vy);
        const dot = vLen > EPS ? (vx / vLen) * tStart.x + (vy / vLen) * tStart.y : 0;
        if (!cfg.isControllerComp || (dot > 0.995 && vLen > cfg.toolRadiusMm)) {
          pPre = { ...manualApproach };
          useDirectManualApproach = true;
        }
        // Otherwise we rapid to manualApproach first, then align through pPre -> pStart
      }
    }

    // Compute lead-out geometry & exit point P_exit
    const previewLeadInSegs: Array<LineSegment | ArcSegment> = [];
    const previewLeadOutSegs: Array<LineSegment | ArcSegment> = [];
    let pExit: Pt2 = { ...pEnd };

    // Retrace emitted moves, including at-depth lead, tabs and overlap,
    // but never reverse the plunge or a rapid.
    const emitDepthExit = (first: number, preview: boolean) => {
      const append = (move: LineSegment | ArcSegment) => {
        out.push(move);
        if (preview) previewLeadOutSegs.push(move);
        curPos = { ...move.end };
      };
      if (cfg.leadOutMode === 'reverse-path') {
        for (let i = out.length - 1; i >= first; i--) {
          append({ ...reverseLinearOrArc(out[i]!), comp: 'none' });
        }
      } else {
        const target = cfg.leadOutMode === 'manual-exit' ? contour.exitPoint : manualApproach ?? pPre;
        if (target && dist2(curPos!, target) > EPS) {
          append(makeMoveLine(curPos!, { ...target, z: curPos!.z }, 'cut', layerId, 'none', cutFeed, toolNumber));
        }
      }
      pExit = { x: curPos!.x, y: curPos!.y };
    };

    const buildLeadOutAt = (
      fromPt: Pt2,
      z: number,
      endTan: Pt2,
      endNorm: Pt2,
      isAbovePartExit: boolean,
    ): Array<LineSegment | ArcSegment> => {
      if (cfg.leadOutMode === 'none') {
        if (cfg.isControllerComp) {
          // Always deactivate G40/R0 on a short linear XY move so controller never faults on pure Z retract
          const ex = {
            x: fromPt.x + endTan.x * cfg.leadOutLengthMm,
            y: fromPt.y + endTan.y * cfg.leadOutLengthMm,
          };
          pExit = ex;
          return [
            makeMoveLine(
              { x: fromPt.x, y: fromPt.y, z },
              { x: ex.x, y: ex.y, z },
              'cut',
              layerId,
              'none',
              cutFeed,
              toolNumber,
            ),
          ];
        }
        pExit = { ...fromPt };
        return [];
      }

      if (isAbovePartExit) {
        const ex = {
          x: fromPt.x + endTan.x * cfg.leadOutLengthMm,
          y: fromPt.y + endTan.y * cfg.leadOutLengthMm,
        };
        pExit = ex;
        return [
          makeMoveLine(
            { x: fromPt.x, y: fromPt.y, z },
            { x: ex.x, y: ex.y, z },
            'cut',
            layerId,
            'none',
            cutFeed,
            toolNumber,
          ),
        ];
      }

      if (cfg.leadOutMode === 'arc') {
        const c: Pt2 = {
          x: fromPt.x + endNorm.x * leadOutArcR,
          y: fromPt.y + endNorm.y * leadOutArcR,
        };
        const arcEnd: Pt2 = {
          x: c.x + endTan.x * leadOutArcR,
          y: c.y + endTan.y * leadOutArcR,
        };
        const ex: Pt2 = {
          x: arcEnd.x + endNorm.x * cfg.leadOutLengthMm,
          y: arcEnd.y + endNorm.y * cfg.leadOutLengthMm,
        };
        pExit = ex;
        return [
          makeArcAtZ(
            fromPt,
            arcEnd,
            c,
            sideSign < 0,
            z,
            layerId,
            activeComp,
            cutFeed,
            toolNumber,
          ),
          makeMoveLine(
            { x: arcEnd.x, y: arcEnd.y, z },
            { x: ex.x, y: ex.y, z },
            'cut',
            layerId,
            'none',
            cutFeed,
            toolNumber,
          ),
        ];
      }

      if (cfg.leadOutMode === 'normal-line') {
        const ex: Pt2 = {
          x: fromPt.x + endNorm.x * cfg.leadOutLengthMm,
          y: fromPt.y + endNorm.y * cfg.leadOutLengthMm,
        };
        pExit = ex;
        return [
          makeMoveLine(
            { x: fromPt.x, y: fromPt.y, z },
            { x: ex.x, y: ex.y, z },
            'cut',
            layerId,
            'none',
            cutFeed,
            toolNumber,
          ),
        ];
      }

      // 'tangent-line' in cut-plane
      const ex: Pt2 = rawChain.closed
        ? {
            x:
              fromPt.x +
              endTan.x * cfg.leadOutLengthMm +
              endNorm.x * Math.max(cfg.leadOutLengthMm * 0.6, cfg.toolRadiusMm + 1),
            y:
              fromPt.y +
              endTan.y * cfg.leadOutLengthMm +
              endNorm.y * Math.max(cfg.leadOutLengthMm * 0.6, cfg.toolRadiusMm + 1),
          }
        : {
            x: fromPt.x + endTan.x * cfg.leadOutLengthMm,
            y: fromPt.y + endTan.y * cfg.leadOutLengthMm,
          };
      pExit = ex;
      return [
        makeMoveLine(
          { x: fromPt.x, y: fromPt.y, z },
          { x: ex.x, y: ex.y, z },
          'cut',
          layerId,
          'none',
          cutFeed,
          toolNumber,
        ),
      ];
    };

    const emitApproachToPre = (targetPre: Pt2) => {
      const travelZ = curPos ? Math.max(curPos.z, zStack.clearanceZ) : zStack.clearanceZ;
      if (curPos && curPos.z < travelZ - EPS) {
        emitRapidTo({ x: curPos.x, y: curPos.y, z: travelZ });
      }
      if (manualApproach && !useDirectManualApproach) {
        emitRapidTo({ x: manualApproach.x, y: manualApproach.y, z: travelZ });
        if (Math.abs(zStack.clearanceZ - travelZ) > EPS) {
          emitRapidTo({ x: manualApproach.x, y: manualApproach.y, z: zStack.clearanceZ });
        }
        if (Math.abs(zStack.retractZ - zStack.clearanceZ) > EPS) {
          emitRapidTo({ x: manualApproach.x, y: manualApproach.y, z: zStack.retractZ });
        }
        emitRapidTo({ x: targetPre.x, y: targetPre.y, z: zStack.retractZ });
        return;
      }
      emitRapidTo({ x: targetPre.x, y: targetPre.y, z: travelZ });
      if (Math.abs(zStack.clearanceZ - travelZ) > EPS) {
        emitRapidTo({ x: targetPre.x, y: targetPre.y, z: zStack.clearanceZ });
      }
      if (Math.abs(zStack.retractZ - zStack.clearanceZ) > EPS) {
        emitRapidTo({ x: targetPre.x, y: targetPre.y, z: zStack.retractZ });
      }
    };

    // Emit passes for this chain
    if (cfg.entryPlane === 'above-part') {
      if (rawChain.closed) {
        // Engage compensation ONCE in the air at retractZ, then step down across passes!
        emitApproachToPre(pPre);
        if (cfg.leadInMode !== 'none' && dist2(pPre, pStart) > EPS) {
          const leadSeg = makeMoveLine(
            { x: pPre.x, y: pPre.y, z: zStack.retractZ },
            { x: pStart.x, y: pStart.y, z: zStack.retractZ },
            'cut',
            layerId,
            activeComp,
            cutFeed,
            toolNumber,
          );
          out.push(leadSeg);
          previewLeadInSegs.push(leadSeg);
          curPos = { x: pStart.x, y: pStart.y, z: zStack.retractZ };
        }

        let currentEndPt: Pt2 = { ...pEnd };
        let currentEndTan: Pt2 = { ...tEnd };
        let currentEndNorm: Pt2 = { ...nEnd };
        let lastPassStart = 0;

        for (let passIdx = 0; passIdx < zStack.passDepths.length; passIdx++) {
          const passZ = zStack.passDepths[passIdx]!;
          // Vertical plunge at compensated start point (keeps RL/RR / G41/G42 active!)
          out.push(
            makeMoveLine(
              curPos!,
              { x: pStart.x, y: pStart.y, z: passZ },
              'cut',
              layerId,
              activeComp,
              plungeFeed,
              toolNumber,
            ),
          );
          curPos = { x: pStart.x, y: pStart.y, z: passZ };

          lastPassStart = out.length;
          emitContourPassAtZ(orderedSegs, passZ);

          const isLastPass = passIdx === zStack.passDepths.length - 1;
          if (isLastPass && cfg.overlapMm > 0) {
            const ov = buildOverlapSegment(
              firstSeg,
              cfg.overlapMm,
              passZ,
              layerId,
              activeComp,
              cutFeed,
              toolNumber,
            );
            if (ov) {
              out.push(ov);
              curPos = { x: ov.end.x, y: ov.end.y, z: passZ };
              currentEndPt = { x: ov.end.x, y: ov.end.y };
              currentEndTan = getSegmentEndTangent(ov);
              currentEndNorm = sideNormal(currentEndTan, sideSign);
            }
          }
        }

        // Lift vertically to retractZ while keeping compensation active, then deactivate on XY move
        if (depthExit) {
          emitDepthExit(lastPassStart, true);
          currentEndPt = pExit;
        }
        out.push(
          makeMoveLine(
            curPos!,
            { x: currentEndPt.x, y: currentEndPt.y, z: zStack.retractZ },
            'cut',
            layerId,
            depthExit ? 'none' : activeComp,
            cutFeed,
            toolNumber,
          ),
        );
        curPos = { x: currentEndPt.x, y: currentEndPt.y, z: zStack.retractZ };

        const exitSegs = depthExit ? [] : buildLeadOutAt(
          currentEndPt,
          zStack.retractZ,
          currentEndTan,
          currentEndNorm,
          true,
        );
        for (const s of exitSegs) {
          out.push(s);
          previewLeadOutSegs.push(s);
          curPos = { x: s.end.x, y: s.end.y, z: s.end.z };
        }
      } else {
        // Open path in above-part mode: engage at start, plunge, cut, lift & deactivate per pass
        for (let passIdx = 0; passIdx < zStack.passDepths.length; passIdx++) {
          const passZ = zStack.passDepths[passIdx]!;
          emitApproachToPre(pPre);

          if (cfg.leadInMode !== 'none' && dist2(pPre, pStart) > EPS) {
            const leadSeg = makeMoveLine(
              { x: pPre.x, y: pPre.y, z: zStack.retractZ },
              { x: pStart.x, y: pStart.y, z: zStack.retractZ },
              'cut',
              layerId,
              activeComp,
              cutFeed,
              toolNumber,
            );
            out.push(leadSeg);
            if (passIdx === 0) previewLeadInSegs.push(leadSeg);
            curPos = { x: pStart.x, y: pStart.y, z: zStack.retractZ };
          }

          // Vertical plunge on compensated start point
          out.push(
            makeMoveLine(
              curPos!,
              { x: pStart.x, y: pStart.y, z: passZ },
              'cut',
              layerId,
              activeComp,
              plungeFeed,
              toolNumber,
            ),
          );
          curPos = { x: pStart.x, y: pStart.y, z: passZ };

          const passStart = out.length;
          emitContourPassAtZ(orderedSegs, passZ);
          if (depthExit) emitDepthExit(passStart, passIdx === 0);
          const liftAt = depthExit ? pExit : pEnd;

          // Ordinary above-part exits keep compensation until the XY move.
          out.push(
            makeMoveLine(
              curPos!,
              { ...liftAt, z: zStack.retractZ },
              'cut',
              layerId,
              depthExit ? 'none' : activeComp,
              cutFeed,
              toolNumber,
            ),
          );
          curPos = { ...liftAt, z: zStack.retractZ };

          const exitSegs = depthExit ? [] : buildLeadOutAt(pEnd, zStack.retractZ, tEnd, nEnd, true);
          for (const s of exitSegs) {
            out.push(s);
            if (passIdx === 0) previewLeadOutSegs.push(s);
            curPos = { x: s.end.x, y: s.end.y, z: s.end.z };
          }
        }
      }
    } else {
      // entryPlane === 'cut-plane'
      for (let passIdx = 0; passIdx < zStack.passDepths.length; passIdx++) {
        const passZ = zStack.passDepths[passIdx]!;
        emitApproachToPre(pPre);

        // Plunge at clear P_pre with R0 / G40 (uncompensated!)
        out.push(
          makeMoveLine(
            curPos!,
            { x: pPre.x, y: pPre.y, z: passZ },
            'cut',
            layerId,
            'none',
            plungeFeed,
            toolNumber,
          ),
        );
        curPos = { x: pPre.x, y: pPre.y, z: passZ };
        const passStart = out.length;

        // Lead-in at passZ with activeComp
        if (cfg.leadInMode !== 'none') {
          if (arcEntryPt && arcEntryCenter) {
            const actLine = makeMoveLine(
              { x: pPre.x, y: pPre.y, z: passZ },
              { x: arcEntryPt.x, y: arcEntryPt.y, z: passZ },
              'cut',
              layerId,
              activeComp,
              cutFeed,
              toolNumber,
            );
            const entryArc = makeArcAtZ(
              arcEntryPt,
              pStart,
              arcEntryCenter,
              arcEntryCw,
              passZ,
              layerId,
              activeComp,
              cutFeed,
              toolNumber,
            );
            out.push(actLine, entryArc);
            if (passIdx === 0) previewLeadInSegs.push(actLine, entryArc);
            curPos = { x: pStart.x, y: pStart.y, z: passZ };
          } else if (dist2(pPre, pStart) > EPS) {
            const leadLine = makeMoveLine(
              { x: pPre.x, y: pPre.y, z: passZ },
              { x: pStart.x, y: pStart.y, z: passZ },
              'cut',
              layerId,
              activeComp,
              cutFeed,
              toolNumber,
            );
            out.push(leadLine);
            if (passIdx === 0) previewLeadInSegs.push(leadLine);
            curPos = { x: pStart.x, y: pStart.y, z: passZ };
          }
        }

        // Contour segments at passZ
        emitContourPassAtZ(orderedSegs, passZ);

        let exitFromPt: Pt2 = { ...pEnd };
        let exitFromTan: Pt2 = { ...tEnd };
        let exitFromNorm: Pt2 = { ...nEnd };

        if (rawChain.closed && cfg.overlapMm > 0) {
          const ov = buildOverlapSegment(
            firstSeg,
            cfg.overlapMm,
            passZ,
            layerId,
            activeComp,
            cutFeed,
            toolNumber,
          );
          if (ov) {
            out.push(ov);
            curPos = { x: ov.end.x, y: ov.end.y, z: passZ };
            exitFromPt = { x: ov.end.x, y: ov.end.y };
            exitFromTan = getSegmentEndTangent(ov);
            exitFromNorm = sideNormal(exitFromTan, sideSign);
          }
        }

        // Lead-out at passZ (ending with comp: 'none' on linear XY move)
        if (depthExit) emitDepthExit(passStart, passIdx === 0);
        const exitSegs = depthExit ? [] : buildLeadOutAt(exitFromPt, passZ, exitFromTan, exitFromNorm, false);
        for (const s of exitSegs) {
          out.push(s);
          if (passIdx === 0) previewLeadOutSegs.push(s);
          curPos = { x: s.end.x, y: s.end.y, z: s.end.z };
        }

        // Retract to local retractZ
        emitRapidTo({ x: curPos.x, y: curPos.y, z: zStack.retractZ });
      }
    }

    previews.push({
      chainIndex: chainIdx,
      closed: rawChain.closed,
      entryPlane: cfg.entryPlane,
      prePoint: pPre,
      startPoint: pStart,
      endPoint: pEnd,
      exitPoint: pExit,
      exitPlane: depthExit ? 'cut-plane' : cfg.entryPlane,
      startTangent: tStart,
      endTangent: tEnd,
      toolDiameterMm: toolDia,
      leadInSegments: previewLeadInSegs,
      leadOutSegments: previewLeadOutSegs,
    });
  }

  // Final retract to clearanceZ
  if (curPos && curPos.z < zStack.clearanceZ - EPS) {
    emitRapidTo({ x: curPos.x, y: curPos.y, z: zStack.clearanceZ });
  }

  return {
    segments: out,
    warnings,
    previews,
    zStack,
  };
}

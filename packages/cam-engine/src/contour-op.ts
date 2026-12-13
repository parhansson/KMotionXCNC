import { Clipper } from 'clipper2-ts';
import {
  computeBounds,
  type ArcSegment,
  type CamOperationContourParams,
  type IgmDocument,
  type IgmLayer,
  type IgmSegment,
  type RadiusCompMode,
} from '@kmxcnc/igm';
import type { CompiledCamLayer } from './cam-to-program';
import type { CamJobDefaults } from './cam-compiler';
import {
  buildContour3DToolpath,
  chainContourSegments,
  shouldCompileContour3D,
  type ContourLeadPreview,
  type Pt2,
} from './contour-lead';
import {
  fromClipperPath,
  inflateRegion,
  sampleSegmentPoints,
  toClipperPath,
} from './pocket-2d';
import { applyRadiusCompensation } from './radius-comp';

export type ContourCutSide = 'on' | 'inside' | 'outside' | 'left' | 'right';
export type ContourCompMode = 'cam' | 'controller';

export interface ApplyContourLayerOpResult {
  layer: IgmLayer;
  warnings: string[];
  executable: boolean;
  previews: ContourLeadPreview[];
}

function reverseSegment(seg: IgmSegment): IgmSegment {
  if (seg.type === 'point') {
    return { ...seg, start: { ...seg.start }, end: { ...seg.end } };
  }
  if (seg.type === 'line') {
    return { ...seg, start: { ...seg.end }, end: { ...seg.start } };
  }
  if (seg.type === 'bezier') {
    return {
      ...seg,
      start: { ...seg.end },
      cp1: { ...seg.cp2 },
      cp2: { ...seg.cp1 },
      end: { ...seg.start },
    };
  }
  if (seg.type === 'spline') {
    const reversedCtrl = [...seg.controlPoints].reverse().map((cp) => ({ ...cp }));
    let reversedKnots: number[] | undefined;
    if (seg.knots && seg.knots.length > 0) {
      const kMin = seg.knots[0]!;
      const kMax = seg.knots[seg.knots.length - 1]!;
      reversedKnots = [...seg.knots].reverse().map((k) => kMin + kMax - k);
    }
    const reversedWeights = seg.weights ? [...seg.weights].reverse() : undefined;
    return {
      ...seg,
      start: { ...seg.end },
      end: { ...seg.start },
      controlPoints: reversedCtrl,
      ...(reversedKnots ? { knots: reversedKnots } : {}),
      ...(reversedWeights ? { weights: reversedWeights } : {}),
    };
  }
  return {
    ...seg,
    start: { ...seg.end },
    end: { ...seg.start },
    clockwise: !seg.clockwise,
  };
}

function reverseContourSegments(segments: readonly IgmSegment[]): IgmSegment[] {
  return [...segments].reverse().map(reverseSegment);
}

function isFullCircleArc(seg: IgmSegment): seg is ArcSegment {
  if (seg.type !== 'arc' || seg.plane !== 'XY') return false;
  return Math.hypot(seg.start.x - seg.end.x, seg.start.y - seg.end.y) <= 1e-3;
}

function segmentsProperlyIntersect2D(a: Pt2, b: Pt2, c: Pt2, d: Pt2): boolean {
  const cross = (p: Pt2, q: Pt2, r: Pt2) =>
    (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  const d1 = cross(a, b, c);
  const d2 = cross(a, b, d);
  const d3 = cross(c, d, a);
  const d4 = cross(c, d, b);
  return (
    ((d1 > 1e-6 && d2 < -1e-6) || (d1 < -1e-6 && d2 > 1e-6)) &&
    ((d3 > 1e-6 && d4 < -1e-6) || (d3 < -1e-6 && d4 > 1e-6))
  );
}

function hasPolygonSelfIntersection(pts: readonly Pt2[]): boolean {
  const n = pts.length;
  if (n < 4) return false;
  for (let i = 0; i < n; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % n]!;
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue; // adjacent wrap-around edge
      const c = pts[j]!;
      const d = pts[(j + 1) % n]!;
      if (segmentsProperlyIntersect2D(a, b, c, d)) {
        return true;
      }
    }
  }
  return false;
}

function computePointsBBox(pts: readonly Pt2[]): {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
} {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  return { minX, maxX, minY, maxY };
}

function sampleClosedChainPolygon(segments: readonly IgmSegment[], arcTolMm = 0.05): Pt2[] {
  const pts: Pt2[] = [];
  for (const seg of segments) {
    const sPts = sampleSegmentPoints(seg, arcTolMm);
    for (let k = 0; k < sPts.length - 1; k++) {
      pts.push(sPts[k]!);
    }
  }
  return pts;
}

function signedPolygonArea(pts: readonly Pt2[]): number {
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % pts.length]!;
    area += a.x * b.y - b.x * a.y;
  }
  return area * 0.5;
}

/**
 * Orients closed loops in a segment list (preserving exact lines & arcs) so each closed loop
 * winds CCW (`wantCCW = true`) or CW (`wantCCW = false`). Open chains are preserved as-is.
 */
function orientContourSegments(segments: readonly IgmSegment[], wantCCW: boolean): IgmSegment[] {
  const out: IgmSegment[] = [];
  const used = new Array<boolean>(segments.length).fill(false);
  const tol = 0.05;
  const dist2 = (a: { x: number; y: number }, b: { x: number; y: number }) =>
    Math.hypot(a.x - b.x, a.y - b.y);

  for (let i = 0; i < segments.length; i++) {
    if (used[i]) continue;
    used[i] = true;
    const first = segments[i]!;

    if (isFullCircleArc(first)) {
      out.push({ ...first, clockwise: !wantCCW });
      continue;
    }

    const chain: IgmSegment[] = [first];
    let grew = true;
    while (grew) {
      grew = false;
      const head = chain[0]!.start;
      const tail = chain[chain.length - 1]!.end;
      if (chain.length >= 2 && dist2(head, tail) <= tol) break;

      for (let j = 0; j < segments.length; j++) {
        if (used[j]) continue;
        const cand = segments[j]!;
        if (isFullCircleArc(cand)) continue;
        if (dist2(tail, cand.start) <= tol) {
          used[j] = true;
          chain.push(cand);
          grew = true;
          break;
        }
        if (dist2(tail, cand.end) <= tol) {
          used[j] = true;
          chain.push(reverseSegment(cand));
          grew = true;
          break;
        }
      }
    }

    const closed =
      chain.length >= 2 && dist2(chain[0]!.start, chain[chain.length - 1]!.end) <= tol;
    if (closed) {
      const sampled: Pt2[] = [];
      for (const s of chain) {
        const pts = sampleSegmentPoints(s, 0.25);
        for (let k = 0; k < pts.length - 1; k++) sampled.push(pts[k]!);
      }
      const isCCW = signedPolygonArea(sampled) > 0;
      if (isCCW !== wantCCW) {
        for (let k = chain.length - 1; k >= 0; k--) {
          out.push(reverseSegment(chain[k]!));
        }
      } else {
        out.push(...chain);
      }
    } else {
      out.push(...chain);
    }
  }
  return out;
}

/**
 * Compiles a Contour CAM operation against a single target layer (orientation, CAM/controller
 * radius compensation, roughing + finish allowance, and optional 3D multi-pass / lead-in / tabs).
 */
export function applyContourLayerOp(
  layer: IgmLayer,
  contour: CamOperationContourParams,
  jobDefaults?: CamJobDefaults,
  initialPos?: { x: number; y: number; z: number },
): ApplyContourLayerOpResult {
  const warnings: string[] = [];
  const feedOverride = contour.feed && contour.feed > 0 ? contour.feed : undefined;
  const toolOverride = contour.toolNumber;
  const cutSide: ContourCutSide = contour.cutSide ?? 'on';
  const compMode: ContourCompMode = contour.compMode ?? 'cam';
  const clockwise = Boolean(contour.clockwise);
  const reverse = Boolean(contour.reverse);

  const stampSegment = (s: IgmSegment, comp?: RadiusCompMode): IgmSegment => ({
    ...s,
    ...(feedOverride !== undefined ? { feedRate: feedOverride } : {}),
    ...(toolOverride !== undefined ? { toolNumber: toolOverride } : {}),
    ...(comp !== undefined ? { comp } : {}),
  });

  const layerDepthMeta: Partial<Pick<CompiledCamLayer, 'cutZ' | 'passCount' | 'arcFormat'>> = {
    ...(contour.cutZ !== undefined ? { cutZ: contour.cutZ } : {}),
    ...(contour.passCount !== undefined && contour.passCount >= 1
      ? { passCount: Math.floor(contour.passCount) }
      : {}),
    ...(contour.arcFormat && contour.arcFormat !== 'auto' ? { arcFormat: contour.arcFormat } : {}),
  };

  const finalize = (
    preparedSegs: IgmSegment[],
    activeComp: RadiusCompMode,
    sideSign: 1 | -1,
  ): ApplyContourLayerOpResult => {
    if (shouldCompileContour3D(contour)) {
      const res3d = buildContour3DToolpath(preparedSegs, {
        contour,
        layerId: layer.id,
        activeComp,
        sideSign,
        ...(initialPos ? { initialPos } : {}),
        jobDefaults,
      });
      for (const w of res3d.warnings) warnings.push(w);
      return {
        layer: {
          ...layer,
          ...(contour.arcFormat && contour.arcFormat !== 'auto'
            ? { arcFormat: contour.arcFormat }
            : {}),
          segments: res3d.segments,
        },
        warnings,
        executable: true,
        previews: res3d.previews,
      };
    }

    return {
      layer: {
        ...layer,
        ...layerDepthMeta,
        segments: preparedSegs.map((s) => stampSegment(s, activeComp)),
      },
      warnings,
      executable: false,
      previews: [],
    };
  };

  if (cutSide === 'on') {
    const ordered = reverse ? reverseContourSegments(layer.segments) : layer.segments;
    return finalize(ordered, 'none', 1);
  }

  // Open or closed path with explicit Left (G41/RL) or Right (G42/RR) compensation
  if (cutSide === 'left' || cutSide === 'right') {
    const ordered = reverse ? reverseContourSegments(layer.segments) : layer.segments;
    const sideSign: 1 | -1 = cutSide === 'left' ? 1 : -1;
    if (compMode === 'controller') {
      return finalize(ordered, cutSide, sideSign);
    }

    const toolD = contour.toolDiameter ?? 0;
    if (!Number.isFinite(toolD) || toolD <= 0) {
      warnings.push(
        `[${layer.name || layer.id}] Tool diameter > 0 mm is required for CAM contour offset.`,
      );
      return finalize(ordered, 'none', sideSign);
    }

    const chains = chainContourSegments(ordered);
    const compensatedSegs: IgmSegment[] = [];
    for (const ch of chains) {
      const stampedForComp = ch.segments.map((s) => stampSegment(s, cutSide));
      const tempLayers: IgmLayer[] = [{ ...layer, segments: stampedForComp }];
      const tempDoc: IgmDocument = {
        version: 1,
        units: 'mm',
        executable: false,
        layers: tempLayers,
        bounds: computeBounds(tempLayers),
      };
      const compRes = applyRadiusCompensation(tempDoc, {
        defaultToolDiameterMm: toolD,
        includeProgrammedContourLayer: false,
        includeLeadInOut: false,
      });
      for (const w of compRes.warnings) warnings.push(w);
      const outChain = (compRes.document.layers[0]?.segments ?? stampedForComp).map((s) =>
        stampSegment({ ...s, kind: 'geometry' }, 'none'),
      );
      compensatedSegs.push(...outChain);
    }
    return finalize(compensatedSegs, 'none', sideSign);
  }

  // Climb (clockwise=false): inside->CCW, outside->CW; both place tool to LEFT of motion (G41/RL/TC1).
  // Conventional (clockwise=true): inside->CW, outside->CCW; both place tool to RIGHT of motion (G42/RR/TC2).
  const wantCCW = (cutSide === 'inside') !== clockwise;
  const sideSign: 1 | -1 = clockwise ? -1 : 1;

  if (compMode === 'controller') {
    const comp: RadiusCompMode = clockwise ? 'right' : 'left';
    const oriented = orientContourSegments(layer.segments, wantCCW);
    return finalize(oriented, comp, sideSign);
  }

  // compMode === 'cam': offset closed contours by +/- toolDiameter / 2
  const toolD = contour.toolDiameter ?? 0;
  if (!Number.isFinite(toolD) || toolD <= 0) {
    warnings.push(`[${layer.name || layer.id}] Tool diameter > 0 mm is required for CAM contour offset.`);
    return finalize(layer.segments, 'none', sideSign);
  }

  // Optional roughing + full-depth finish pass when finishAllowance > 0
  const finishAllowance = contour.finishAllowance ?? 0;
  if (Number.isFinite(finishAllowance) && finishAllowance > 1e-4) {
    const { finishAllowance: _drop, ...baseContour } = contour;
    const roughRes = applyContourLayerOp(
      layer,
      { ...baseContour, toolDiameter: toolD + 2 * finishAllowance },
      jobDefaults,
      initialPos,
    );
    const roughLast = roughRes.layer.segments[roughRes.layer.segments.length - 1];
    const finishInitialPos = roughLast
      ? {
          x: roughLast.end.x,
          y: roughLast.end.y,
          z: roughRes.executable ? roughLast.end.z : (jobDefaults?.clearanceZ ?? 5),
        }
      : initialPos;
    const finishRes = applyContourLayerOp(
      layer,
      { ...baseContour, toolDiameter: toolD, passCount: 1 },
      jobDefaults,
      finishInitialPos,
    );
    return {
      layer: {
        ...roughRes.layer,
        segments: [...roughRes.layer.segments, ...finishRes.layer.segments],
      },
      warnings: [...roughRes.warnings, ...finishRes.warnings],
      executable: roughRes.executable || finishRes.executable,
      previews: [...roughRes.previews, ...finishRes.previews],
    };
  }

  const delta = cutSide === 'outside' ? toolD / 2 : -toolD / 2;
  const outSegs: IgmSegment[] = [];
  const nonCircleSegs: IgmSegment[] = [];

  for (const seg of layer.segments) {
    if (isFullCircleArc(seg)) {
      const r = Math.hypot(seg.start.x - seg.center.x, seg.start.y - seg.center.y);
      const newR = r + delta;
      if (newR <= 0.01) {
        warnings.push(
          `[${layer.name || layer.id}] Tool Ø${toolD.toFixed(2)} mm does not fit inside Ø${(r * 2).toFixed(2)} mm circle.`,
        );
        continue;
      }
      const startX = seg.center.x + newR;
      const startY = seg.center.y;
      outSegs.push(
        stampSegment(
          {
            ...seg,
            start: { x: startX, y: startY, z: seg.start.z },
            end: { x: startX, y: startY, z: seg.end.z },
            clockwise: !wantCCW,
          },
          'none',
        ),
      );
    } else {
      nonCircleSegs.push(seg);
    }
  }

  if (nonCircleSegs.length > 0) {
    const oriented = orientContourSegments(nonCircleSegs, wantCCW);
    const chains = chainContourSegments(oriented);
    const openCount = chains.filter((ch) => !ch.closed).length;
    if (openCount > 0) {
      warnings.push(
        `[${layer.name || layer.id}] ${openCount} open contour(s) cannot be offset in CAM; kept on center.`,
      );
    }

    const compForExact: RadiusCompMode = clockwise ? 'right' : 'left';

    for (const ch of chains) {
      if (!ch.closed) continue;

      const sampledInput = sampleClosedChainPolygon(ch.segments, 0.025);
      if (sampledInput.length < 3) continue;

      const cPath = toClipperPath(sampledInput);
      const normPath = Clipper.areaD(cPath) < 0 ? [...cPath].reverse() : cPath;
      const inflated = inflateRegion([normPath], delta);
      if (inflated.length === 0) {
        warnings.push(
          `[${layer.name || layer.id}] Tool Ø${toolD.toFixed(2)} mm is too large for inside contour offset.`,
        );
        continue;
      }

      let usedExactArcs = false;
      if (inflated.length === 1) {
        const stampedForComp = ch.segments.map((s) => stampSegment(s, compForExact));
        const tempLayers: IgmLayer[] = [{ ...layer, segments: stampedForComp }];
        const tempDoc: IgmDocument = {
          version: 1,
          units: 'mm',
          executable: false,
          layers: tempLayers,
          bounds: computeBounds(tempLayers),
        };
        const compRes = applyRadiusCompensation(tempDoc, {
          defaultToolDiameterMm: toolD,
          includeProgrammedContourLayer: false,
          includeLeadInOut: false,
        });
        const exactSegs = compRes.document.layers[0]?.segments ?? [];
        const isClosedExact =
          exactSegs.length >= 2 &&
          Math.hypot(
            exactSegs[0]!.start.x - exactSegs[exactSegs.length - 1]!.end.x,
            exactSegs[0]!.start.y - exactSegs[exactSegs.length - 1]!.end.y,
          ) <= 0.05;

        if (compRes.warnings.length === 0 && isClosedExact) {
          const exactPts = sampleClosedChainPolygon(exactSegs, 0.05);
          const exactArea = signedPolygonArea(exactPts);
          const clipperPts = fromClipperPath(inflated[0]!);
          const clipperArea = Math.abs(Clipper.areaD(inflated[0]!));
          const areaTol = Math.max(0.5, clipperArea * 0.02);

          if (
            exactPts.length >= 3 &&
            Math.abs(exactArea) > 1e-3 &&
            (exactArea > 0) === wantCCW &&
            Math.abs(Math.abs(exactArea) - clipperArea) <= areaTol &&
            !hasPolygonSelfIntersection(exactPts)
          ) {
            const eb = computePointsBBox(exactPts);
            const cb = computePointsBBox(clipperPts);
            const bboxMatch =
              Math.abs(eb.minX - cb.minX) <= 0.25 &&
              Math.abs(eb.maxX - cb.maxX) <= 0.25 &&
              Math.abs(eb.minY - cb.minY) <= 0.25 &&
              Math.abs(eb.maxY - cb.maxY) <= 0.25;
            if (bboxMatch) {
              for (const s of exactSegs) {
                outSegs.push(stampSegment({ ...s, kind: 'geometry' }, 'none'));
              }
              usedExactArcs = true;
            }
          }
        }
      }

      if (!usedExactArcs) {
        for (const p of inflated) {
          const isCCW = Clipper.areaD(p) > 0;
          const pts = fromClipperPath(isCCW === wantCCW ? p : [...p].reverse());
          if (pts.length < 3) continue;
          for (let i = 0; i < pts.length; i++) {
            const a = pts[i]!;
            const b = pts[(i + 1) % pts.length]!;
            outSegs.push(
              stampSegment(
                {
                  type: 'line',
                  kind: 'geometry',
                  start: { x: a.x, y: a.y, z: 0 },
                  end: { x: b.x, y: b.y, z: 0 },
                  layer: layer.id,
                },
                'none',
              ),
            );
          }
        }
      }
    }
  }

  return finalize(outSegs, 'none', sideSign);
}

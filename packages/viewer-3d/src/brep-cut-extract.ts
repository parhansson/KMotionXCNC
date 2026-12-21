import { samplePreviewArc } from '@kmxcnc/machining-geometry/motion';
import {
  coneRise,
  flattenSegment,
  getArcGeometry,
  type IgmDocument,
  type IgmStock,
  type IgmTool,
  type Vec3,
} from '@kmxcnc/igm';

/** Structural stock descriptor compatible with `@kmxcnc/plugin-sdk`'s `BRepStockSpec`. */
export interface ExtractedBRepStockSpec {
  type: 'box' | 'cylinder';
  min?: Vec3;
  max?: Vec3;
  center?: Vec3;
  radius?: number;
  height?: number;
  axis?: 'X' | 'Y' | 'Z';
}

/** Structural swept tool volume descriptor compatible with `@kmxcnc/plugin-sdk`'s `BRepToolVolumeSpec`. */
export interface ExtractedBRepToolVolume {
  p0: Vec3;
  p1: Vec3;
  radiusMm: number;
  lengthMm: number;
  toolType: 'flat' | 'ball' | 'drill' | 'vbit' | 'bullnose' | 'custom';
  tipAngleDeg?: number;
  tipHeightMm?: number;
  cornerRadiusMm?: number;
  arc?: {
    center: Vec3;
    clockwise: boolean;
  };
  region2d?: {
    zBottom: number;
    height: number;
    outer: ReadonlyArray<{ x: number; y: number; bulge?: number }>;
    holes?: ReadonlyArray<ReadonlyArray<{ x: number; y: number; bulge?: number }>>;
    cornerRadiusMm?: number;
  };
}

export interface ExtractBRepCutsOptions {
  /** Preserve individual moves and reject paths requiring linearization. */
  strict?: boolean;
  onWarning?: (message: string) => void;
  stock?: IgmStock | null;
  tools?: readonly IgmTool[];
  defaultTool?: IgmTool | null;
  /** Simulation progress fraction in `[0, 1]` (default `1`). */
  progress?: number;
  /** Chordal flattening tolerance in mm for non-XY arcs / splines (default `0.15`). */
  curveToleranceMm?: number;
}

export interface ExtractedBRepCutJob {
  stock: ExtractedBRepStockSpec;
  cuts: ExtractedBRepToolVolume[];
  /** Number of raw cut segments before air-cut culling and collinear merging. */
  rawCutCount: number;
}

function resolveStockSpec(
  doc: IgmDocument,
  stockOverride?: IgmStock | null,
): { spec: ExtractedBRepStockSpec; bboxMin: Vec3; bboxMax: Vec3 } {
  const st = stockOverride ?? doc.stock;
  if (st?.type === 'box') {
    const min = {
      x: Math.min(st.min.x, st.max.x),
      y: Math.min(st.min.y, st.max.y),
      z: Math.min(st.min.z, st.max.z),
    };
    const max = {
      x: Math.max(st.min.x, st.max.x),
      y: Math.max(st.min.y, st.max.y),
      z: Math.max(st.min.z, st.max.z),
    };
    return { spec: { type: 'box', min, max }, bboxMin: min, bboxMax: max };
  }
  if (st?.type === 'cylinder') {
    const r = Math.max(0.5, st.radius);
    const h = Math.max(0.5, st.height);
    const axis = st.axis ?? 'Z';
    const c = st.center;
    const bboxMin: Vec3 =
      axis === 'X'
        ? { x: c.x - h / 2, y: c.y - r, z: c.z - r }
        : axis === 'Y'
          ? { x: c.x - r, y: c.y - h / 2, z: c.z - r }
          : { x: c.x - r, y: c.y - r, z: c.z - h / 2 };
    const bboxMax: Vec3 =
      axis === 'X'
        ? { x: c.x + h / 2, y: c.y + r, z: c.z + r }
        : axis === 'Y'
          ? { x: c.x + r, y: c.y + h / 2, z: c.z + r }
          : { x: c.x + r, y: c.y + r, z: c.z + h / 2 };
    return {
      spec: { type: 'cylinder', center: c, radius: r, height: h, axis },
      bboxMin,
      bboxMax,
    };
  }

  // Fallback: auto-box around document bounds (+5 mm XY margin, Z down to minZ - 2 mm)
  const b = doc.bounds;
  const min: Vec3 = b.empty
    ? { x: 0, y: 0, z: -10 }
    : { x: b.min.x - 5, y: b.min.y - 5, z: Math.min(b.min.z - 2, -1) };
  const max: Vec3 = b.empty
    ? { x: 50, y: 50, z: 0 }
    : { x: b.max.x + 5, y: b.max.y + 5, z: Math.max(b.max.z, 0) };
  return { spec: { type: 'box', min, max }, bboxMin: min, bboxMax: max };
}

function intersectsStock(
  p0: Vec3,
  p1: Vec3,
  radius: number,
  bboxMin: Vec3,
  bboxMax: Vec3,
  arcCenter?: Vec3,
): boolean {
  let minX = Math.min(p0.x, p1.x) - radius;
  let maxX = Math.max(p0.x, p1.x) + radius;
  let minY = Math.min(p0.y, p1.y) - radius;
  let maxY = Math.max(p0.y, p1.y) + radius;
  if (arcCenter) {
    const arcR = Math.hypot(p0.x - arcCenter.x, p0.y - arcCenter.y) + radius;
    minX = Math.min(minX, arcCenter.x - arcR);
    maxX = Math.max(maxX, arcCenter.x + arcR);
    minY = Math.min(minY, arcCenter.y - arcR);
    maxY = Math.max(maxY, arcCenter.y + arcR);
  }
  const minZ = Math.min(p0.z, p1.z);
  // Tool extends upward from minZ, so any cut below stock top can remove material
  if (minZ >= bboxMax.z - 1e-5) return false;
  if (maxX <= bboxMin.x + 1e-5 || minX >= bboxMax.x - 1e-5) return false;
  if (maxY <= bboxMin.y + 1e-5 || minY >= bboxMax.y - 1e-5) return false;
  return true;
}

/**
 * Extracts exact swept B-Rep tool volumes from an `IgmDocument` up to `progress`,
 * culling air cuts outside the stock and merging consecutive collinear horizontal moves.
 * Pure, headless function usable by any GUI, CLI, or worker.
 */
export function extractBRepToolVolumesFromIgm(
  doc: IgmDocument,
  options: ExtractBRepCutsOptions = {},
): ExtractedBRepCutJob {
  const { spec: stock, bboxMin, bboxMax } = resolveStockSpec(doc, options.stock);
  const stockHeight = Math.max(1, bboxMax.z - bboxMin.z);

  const toolMap = new Map<number, IgmTool>();
  for (const t of doc.tools ?? []) toolMap.set(t.number, t);
  for (const t of options.tools ?? []) toolMap.set(t.number, t);
  const fallbackTool: IgmTool =
    options.defaultTool ??
    (options.tools && options.tools[0]) ??
    (doc.tools && doc.tools[0]) ?? {
      number: 1,
      type: 'flat',
      diameter: 6,
      length: Math.max(30, stockHeight + 20),
    };

  // Collect visible cut segments
  const allCuts: Array<{ seg: IgmDocument['layers'][number]['segments'][number] }> = [];
  for (const layer of doc.layers) {
    if (!layer.visible) continue;
    for (const seg of layer.segments) {
      if (seg.kind === 'cut') {
        allCuts.push({ seg });
      }
    }
  }

  const progress = Math.max(0, Math.min(1, options.progress ?? 1));
  const exactCount = allCuts.length * progress;
  const fullCount = Math.floor(exactCount);
  const partial = exactCount - fullCount;
  const limit = partial > 1e-6 && fullCount < allCuts.length ? fullCount + 1 : fullCount;

  const curveTol = Math.max(0.02, options.curveToleranceMm ?? 0.15);
  const cuts: ExtractedBRepToolVolume[] = [];

  const pushLinear = (
    p0: Vec3,
    p1: Vec3,
    radiusMm: number,
    lengthMm: number,
    toolType: ExtractedBRepToolVolume['toolType'],
    cornerRadiusMm?: number,
    tipAngleDeg?: number,
  ) => {
    if (!intersectsStock(p0, p1, radiusMm, bboxMin, bboxMax)) return;

    // Merge consecutive collinear horizontal cuts with the same tool for faster & cleaner B-Rep
    const prev = cuts[cuts.length - 1];
    if (
      !options.strict && prev &&
      !prev.arc &&
      prev.toolType === toolType &&
      toolType !== 'drill' && toolType !== 'vbit' &&
      Math.abs((prev.cornerRadiusMm ?? 0) - (cornerRadiusMm ?? 0)) < 1e-4 &&
      Math.abs(prev.radiusMm - radiusMm) < 1e-5 &&
      Math.abs(prev.p0.z - prev.p1.z) < 1e-4 &&
      Math.abs(p0.z - p1.z) < 1e-4 &&
      Math.abs(prev.p1.z - p0.z) < 1e-4 &&
      Math.hypot(prev.p1.x - p0.x, prev.p1.y - p0.y) < 1e-4
    ) {
      const dx1 = prev.p1.x - prev.p0.x;
      const dy1 = prev.p1.y - prev.p0.y;
      const len1 = Math.hypot(dx1, dy1);
      const dx2 = p1.x - p0.x;
      const dy2 = p1.y - p0.y;
      const len2 = Math.hypot(dx2, dy2);
      if (len1 > 1e-5 && len2 > 1e-5) {
        const dot = (dx1 * dx2 + dy1 * dy2) / (len1 * len2);
        if (dot > 0.99995) {
          prev.p1 = { x: p1.x, y: p1.y, z: p1.z };
          return;
        }
      }
    }

    cuts.push({
      p0,
      p1,
      radiusMm,
      lengthMm,
      toolType,
      ...(toolType === 'vbit' || toolType === 'drill'
        ? { tipAngleDeg, tipHeightMm: radiusMm * coneRise(toolType, tipAngleDeg) } : {}),
      ...(cornerRadiusMm !== undefined && cornerRadiusMm > 0 ? { cornerRadiusMm } : {}),
    });
  };

  for (let i = 0; i < limit; i++) {
    const seg = allCuts[i]!.seg;
    const isLastPartial = i === fullCount && partial > 1e-6;
    const tool =
      (seg.toolNumber !== undefined ? toolMap.get(seg.toolNumber) : undefined) ?? fallbackTool;
    if (options.strict && (!(tool.diameter > 0) ||
      (seg.toolNumber !== undefined && tool.number !== seg.toolNumber) ||
      (!options.defaultTool && !toolMap.size))) {
      throw new Error('Exact STEP needs a defined cutter and diameter for each move.');
    }
    const radiusMm = (tool.diameter > 0 ? tool.diameter : 6) / 2;
    // Ensure cutter cylinder reaches cleanly above the top of the stock
    const minCutZ = Math.min(seg.start.z, seg.end.z);
    const neededH = Math.max(stockHeight + 10, bboxMax.z - minCutZ + 10);
    const lengthMm = Math.max(neededH, tool.length && tool.length > 0 ? tool.length : neededH);
    const rawType = tool.type ?? 'flat';
    const toolType: ExtractedBRepToolVolume['toolType'] =
      rawType === 'laser' ? 'flat' : rawType;
    const tipAngleDeg = toolType === 'vbit' || toolType === 'drill' ? tool.tipAngleDeg : undefined;
    const cornerRadiusMm =
      toolType === 'bullnose'
        ? tool.cornerRadius ?? (options.strict ? 0 : radiusMm * 0.25)
        : undefined;
    if (toolType === 'bullnose' && tool.cornerRadius == null && !options.strict) {
      options.onWarning?.('Missing bullnose radius; assumed 25% of tool radius.');
    }

    if (seg.type === 'line') {
      const p0: Vec3 = { x: seg.start.x, y: seg.start.y, z: seg.start.z };
      const p1: Vec3 = isLastPartial
        ? {
            x: seg.start.x + (seg.end.x - seg.start.x) * partial,
            y: seg.start.y + (seg.end.y - seg.start.y) * partial,
            z: seg.start.z + (seg.end.z - seg.start.z) * partial,
          }
        : { x: seg.end.x, y: seg.end.y, z: seg.end.z };
      pushLinear(p0, p1, radiusMm, lengthMm, toolType, cornerRadiusMm, tipAngleDeg);
    } else if (
      seg.type === 'arc' &&
      (!seg.plane || seg.plane === 'XY') &&
      Math.abs(seg.end.z - seg.start.z) < (options.strict ? 1e-8 : 1e-4)
    ) {
      const p0: Vec3 = { x: seg.start.x, y: seg.start.y, z: seg.start.z };
      const p1: Vec3 = { x: seg.end.x, y: seg.end.y, z: seg.end.z };
      const center: Vec3 = { x: seg.center.x, y: seg.center.y, z: seg.start.z };
      if (isLastPartial) {
        const { radius, startAngle, sweep } = getArcGeometry({ ...seg, plane: 'XY' });
        const angle = startAngle + sweep * partial;
        p1.x = center.x + radius * Math.cos(angle);
        p1.y = center.y + radius * Math.sin(angle);
        p1.z = p0.z + (seg.end.z - p0.z) * partial;
        // A coincident endpoint means a full circle to the kernel.
        if (Math.hypot(p1.x - p0.x, p1.y - p0.y) < 1e-3) {
          throw new Error('Partial arc is too close to a full circle. Move the simulation slider slightly.');
        }
      }
      if (intersectsStock(p0, p1, radiusMm, bboxMin, bboxMax, center)) {
        cuts.push({
          p0,
          p1,
          radiusMm,
          lengthMm,
          toolType,
          ...(tipAngleDeg !== undefined ? { tipAngleDeg } : {}),
          ...(cornerRadiusMm !== undefined ? { cornerRadiusMm } : {}),
          arc: { center, clockwise: seg.clockwise },
        });
      }
    } else {
      if (toolType === 'vbit' || toolType === 'drill') {
        throw new Error(`Unsupported ${toolType} curve: use vertical plunges or horizontal lines.`);
      }
      if (isLastPartial && (seg.type !== 'arc' || options.strict)) {
        throw new Error('Current Stock cannot stop inside this curve. Move to a segment boundary or export Final Stock.');
      }
      if (options.strict) {
        throw new Error('Exact STEP requires lines or constant-Z XY arcs. Use Standard for other curves.');
      }
      options.onWarning?.('Non-planar curves were linearized.');
      // IGM flattenSegment preserves arcs. Passing its endpoints directly to
      // pushLinear would turn a complete helical revolution into a plunge.
      if (seg.type === 'arc') {
        const points = samplePreviewArc(seg, curveTol, undefined, isLastPartial ? partial : 1);
        for (let j = 1; j < points.length; j++) {
          pushLinear(points[j - 1]!, points[j]!, radiusMm, lengthMm, toolType, cornerRadiusMm, tipAngleDeg);
        }
        continue;
      }
      const flattened = flattenSegment(seg, { toleranceMm: curveTol });
      for (const ls of flattened) {
        pushLinear(
          { x: ls.start.x, y: ls.start.y, z: ls.start.z },
          { x: ls.end.x, y: ls.end.y, z: ls.end.z },
          radiusMm,
          lengthMm,
          toolType,
          cornerRadiusMm,
          tipAngleDeg,
        );
      }
    }
  }

  return {
    stock,
    cuts,
    rawCutCount: limit,
  };
}

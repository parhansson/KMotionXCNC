import type {
  ArcSegment,
  IgmDocument,
  IgmSegment,
  IgmStock,
  IgmTool,
  KmxExternalPluginSdk,
  Vec8,
} from '@kmxcnc/plugin-sdk';
import type {
  MeshGeometryData,
  RadialToolProfile,
  StockSimOptions,
} from '@kmxcnc/viewer-3d';

export interface CylindricalSimDeps {
  sampleBezier?: KmxExternalPluginSdk['igm']['sampleBezier'];
  sampleSpline?: KmxExternalPluginSdk['igm']['sampleSpline'];
}

function evaluateRadialProfileZ(
  profile: RadialToolProfile,
  dist: number,
  radius: number,
): number {
  const samples = profile.samples;
  if (samples.length === 0 || radius <= 1e-6) return 0;
  const u = Math.min(Math.max(dist / radius, 0), 1);
  const pos = u * (samples.length - 1);
  const i0 = Math.floor(pos);
  const i1 = Math.min(samples.length - 1, i0 + 1);
  const t = pos - i0;
  return samples[i0]! * (1 - t) + samples[i1]! * t;
}

function evaluateToolProfileZ(
  tool: IgmTool,
  dist: number,
  radialProfile?: RadialToolProfile | null,
): number {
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
      const cr = Math.min(Math.max(tool.cornerRadius ?? radius * 0.25, 0), radius);
      const flatR = Math.max(0, radius - cr);
      if (clamped <= flatR) return 0;
      const d = clamped - flatR;
      return cr - Math.sqrt(Math.max(0, cr * cr - d * d));
    }
    case 'vbit':
    case 'drill': {
      const defaultAngle = tool.type === 'drill' ? 118 : 90;
      const angleDeg = Math.max(5, Math.min(175, tool.tipAngleDeg ?? defaultAngle));
      const halfRad = (angleDeg * Math.PI) / 360;
      return clamped / Math.tan(halfRad);
    }
    case 'flat':
    case 'laser':
    case 'custom':
    default:
      return 0;
  }
}

const DEFAULT_TOOL: IgmTool = {
  number: 1,
  type: 'flat',
  diameter: 6,
  length: 40,
};

const DEFAULT_RESOLUTION = 192;
const MAX_RESOLUTION = 512;
const DEFAULT_ARC_TOLERANCE_MM = 0.05;
const MAX_SUBSTEPS = 4096;
const STOCK_PADDING_MM = 5;
const DEG_TO_RAD = Math.PI / 180;
const TWO_PI = Math.PI * 2;

interface CylinderDomain {
  minX: number;
  maxX: number;
  baseRadius: number;
  stockRadius: number;
}

function resolveCylinderDomain(doc: IgmDocument, options?: StockSimOptions): CylinderDomain {
  const stock: IgmStock | undefined = options?.stock ?? doc.stock;
  const rotaryRadius =
    options?.rotaryAxisA && options.rotaryAxisA.radiusMm > 0
      ? options.rotaryAxisA.radiusMm
      : undefined;

  if (stock?.type === 'cylinder' && stock.axis === 'X') {
    const halfH = Math.max(stock.height / 2, 0.5);
    const stockRadius = Math.max(stock.radius, 0.5);
    return {
      minX: stock.center.x - halfH,
      maxX: stock.center.x + halfH,
      baseRadius: rotaryRadius ?? stockRadius,
      stockRadius,
    };
  }

  if (stock?.type === 'cylinder') {
    const stockRadius = Math.max(stock.radius, 0.5);
    const halfH = Math.max(stock.height / 2, 0.5);
    return {
      minX: stock.center.x - halfH,
      maxX: stock.center.x + halfH,
      baseRadius: rotaryRadius ?? stockRadius,
      stockRadius,
    };
  }

  if (stock?.type === 'box') {
    const minX = Math.min(stock.min.x, stock.max.x);
    const maxX = Math.max(stock.min.x, stock.max.x);
    const boxR = Math.max(
      Math.abs(stock.max.y - stock.min.y) / 2,
      Math.abs(stock.max.z - stock.min.z) / 2,
      5,
    );
    const r = rotaryRadius ?? boxR;
    return {
      minX,
      maxX: Math.max(maxX, minX + 1),
      baseRadius: r,
      stockRadius: r,
    };
  }

  const r = rotaryRadius ?? 25;
  if (!doc.bounds.empty) {
    const minX = doc.bounds.min.x - STOCK_PADDING_MM;
    const maxX = Math.max(doc.bounds.max.x + STOCK_PADDING_MM, minX + 1);
    return {
      minX,
      maxX,
      baseRadius: r,
      stockRadius: r,
    };
  }

  return {
    minX: -50,
    maxX: 50,
    baseRadius: r,
    stockRadius: r,
  };
}

function wrapAngleRad(angle: number): number {
  let a = angle % TWO_PI;
  if (a > Math.PI) a -= TWO_PI;
  if (a < -Math.PI) a += TWO_PI;
  return a;
}

function sampleArcVec8(arc: ArcSegment, fraction: number, toleranceMm: number): Vec8[] {
  const { start, end, center, clockwise, plane } = arc;
  const getPrimary = (p: { x: number; y: number; z?: number }) =>
    plane === 'YZ' ? p.y : plane === 'ZX' ? p.z ?? 0 : p.x;
  const getSecondary = (p: { x: number; y: number; z?: number }) =>
    plane === 'YZ' ? p.z ?? 0 : plane === 'ZX' ? p.x : p.y;

  const cu = getPrimary(center);
  const cv = getSecondary(center);
  const su = getPrimary(start) - cu;
  const sv = getSecondary(start) - cv;
  const eu = getPrimary(end) - cu;
  const ev = getSecondary(end) - cv;

  const rStart = Math.hypot(su, sv);
  const rEnd = Math.hypot(eu, ev);
  const rMax = Math.max(rStart, rEnd);
  if (rMax < 1e-6) {
    return [start, end];
  }

  const aStart = Math.atan2(sv, su);
  const aEnd = Math.atan2(ev, eu);
  let sweep = aEnd - aStart;
  if (clockwise) {
    if (sweep >= 0) sweep -= TWO_PI;
  } else if (sweep <= 0) {
    sweep += TWO_PI;
  }
  if (Math.abs(sweep) < 1e-6) {
    sweep = clockwise ? -TWO_PI : TWO_PI;
  }
  sweep *= fraction;

  const tol = Math.max(toleranceMm, 1e-3);
  let maxStepAngle = Math.PI / 8;
  if (rMax > tol) {
    const ratio = Math.max(-1, Math.min(1, 1 - tol / rMax));
    const computed = 2 * Math.acos(ratio);
    if (Number.isFinite(computed) && computed > 1e-6) {
      maxStepAngle = Math.min(maxStepAngle, computed);
    }
  }
  const steps = Math.max(2, Math.min(MAX_SUBSTEPS, Math.ceil(Math.abs(sweep) / maxStepAngle)));
  const a0 = start.a ?? 0;
  const a1 = end.a ?? a0;

  const pts: Vec8[] = [start];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const tFull = t * fraction;
    const angle = aStart + sweep * t;
    const r = rStart + (rEnd - rStart) * t;
    const u = cu + r * Math.cos(angle);
    const v = cv + r * Math.sin(angle);
    let x: number;
    let y: number;
    let z: number;
    if (plane === 'XY') {
      x = u;
      y = v;
      z = start.z + (end.z - start.z) * tFull;
    } else if (plane === 'ZX') {
      z = u;
      x = v;
      y = start.y + (end.y - start.y) * tFull;
    } else {
      y = u;
      z = v;
      x = start.x + (end.x - start.x) * tFull;
    }
    pts.push({
      x,
      y,
      z,
      a: a0 + (a1 - a0) * tFull,
    });
  }
  return pts;
}

function writeTriangle(
  positions: Float32Array,
  normals: Float32Array,
  offset: number,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  cx: number,
  cy: number,
  cz: number,
  nx?: number,
  ny?: number,
  nz?: number,
): number {
  let fnx: number;
  let fny: number;
  let fnz: number;

  if (nx !== undefined && ny !== undefined && nz !== undefined) {
    fnx = nx;
    fny = ny;
    fnz = nz;
  } else {
    const abx = bx - ax;
    const aby = by - ay;
    const abz = bz - az;
    const acx = cx - ax;
    const acy = cy - ay;
    const acz = cz - az;
    fnx = aby * acz - abz * acy;
    fny = abz * acx - abx * acz;
    fnz = abx * acy - aby * acx;
    const len = Math.hypot(fnx, fny, fnz);
    if (len > 1e-12) {
      fnx /= len;
      fny /= len;
      fnz /= len;
    } else {
      fnx = 0;
      fny = 0;
      fnz = 1;
    }
  }

  positions[offset] = ax;
  positions[offset + 1] = ay;
  positions[offset + 2] = az;
  positions[offset + 3] = bx;
  positions[offset + 4] = by;
  positions[offset + 5] = bz;
  positions[offset + 6] = cx;
  positions[offset + 7] = cy;
  positions[offset + 8] = cz;

  normals[offset] = fnx;
  normals[offset + 1] = fny;
  normals[offset + 2] = fnz;
  normals[offset + 3] = fnx;
  normals[offset + 4] = fny;
  normals[offset + 5] = fnz;
  normals[offset + 6] = fnx;
  normals[offset + 7] = fny;
  normals[offset + 8] = fnz;

  return offset + 9;
}

/**
 * Fast 4-axis cylindrical heightmap (`radius[x, theta]`) material-removal engine.
 *
 * Wraps a 2D radial heightmap around the X rotary axis (A axis in degrees),
 * matching `tessellate.ts`'s `projectPoint` convention:
 *   `y = y_local * cos(A) - (baseRadius + z) * sin(A)`
 *   `z = y_local * sin(A) + (baseRadius + z) * cos(A)`
 *
 * Costs nearly the same CPU/memory as the 2.5D heightmap engine while supporting
 * continuous 4th-axis rotary carving and engraving.
 */
export function simulateCylindricalStockRemoval(
  doc: IgmDocument,
  options?: StockSimOptions,
  deps?: CylindricalSimDeps,
): MeshGeometryData {
  const domain = resolveCylinderDomain(doc, options);
  const lengthX = Math.max(domain.maxX - domain.minX, 1);
  const circumference = TWO_PI * domain.stockRadius;

  const resolution = Math.max(
    16,
    Math.min(MAX_RESOLUTION, Math.round(options?.resolution ?? DEFAULT_RESOLUTION)),
  );

  // Distribute cells proportionally between axial length and circumference
  const longest = Math.max(lengthX, circumference);
  const cellsX = Math.max(8, Math.round((resolution * lengthX) / longest));
  const nTheta = Math.max(24, Math.round((resolution * circumference) / longest));
  const nx = cellsX + 1;
  const dx = lengthX / cellsX;
  const invDx = 1 / dx;
  const dTheta = TWO_PI / nTheta;
  const invDTheta = 1 / dTheta;

  const radii = new Float32Array(nx * nTheta);
  radii.fill(domain.stockRadius);

  // Precompute cos/sin for every angular column
  const cosTable = new Float32Array(nTheta);
  const sinTable = new Float32Array(nTheta);
  for (let it = 0; it < nTheta; it++) {
    const phi = it * dTheta;
    cosTable[it] = Math.cos(phi);
    sinTable[it] = Math.sin(phi);
  }

  // Build tool lookup table
  const toolMap = new Map<number, IgmTool>();
  if (doc.tools) {
    for (const t of doc.tools) toolMap.set(t.number, t);
  }
  if (options?.tools) {
    for (const t of options.tools) toolMap.set(t.number, t);
  }
  const fallbackTool: IgmTool =
    options?.defaultTool ?? options?.tools?.[0] ?? doc.tools?.[0] ?? DEFAULT_TOOL;

  // Collect cut segments from visible layers
  const cutSegments: IgmSegment[] = [];
  for (const layer of doc.layers) {
    if (!layer.visible) continue;
    for (const seg of layer.segments) {
      if (seg.kind === 'cut') {
        cutSegments.push(seg);
      }
    }
  }

  const progress = Math.max(0, Math.min(1, options?.progress ?? 1));
  const arcToleranceMm = options?.arcToleranceMm ?? DEFAULT_ARC_TOLERANCE_MM;

  const stampToolPose = (
    tx: number,
    ty: number,
    tz: number,
    taDeg: number,
    tool: IgmTool,
    toolRadius: number,
    radialProfile: RadialToolProfile | null,
  ) => {
    const rTip = domain.baseRadius + tz;
    if (rTip >= domain.stockRadius + 1e-4) return;

    const theta = taDeg * DEG_TO_RAD;
    const minIx = Math.max(0, Math.floor((tx - toolRadius - domain.minX) * invDx));
    const maxIx = Math.min(nx - 1, Math.ceil((tx + toolRadius - domain.minX) * invDx));
    if (minIx > maxIx) return;

    // Angular footprint around theta (accounting for tangential Y offset and tool radius)
    const refR = Math.max(domain.stockRadius, 1);
    const angularSpan = Math.min(
      Math.PI * 0.49,
      Math.asin(Math.min(0.99, (Math.abs(ty) + toolRadius) / refR)) + dTheta * 1.5,
    );
    const halfSteps = Math.min(Math.ceil(nTheta / 2), Math.ceil(angularSpan * invDTheta) + 1);
    const centerIt = Math.round((((theta % TWO_PI) + TWO_PI) % TWO_PI) * invDTheta) % nTheta;

    for (let ix = minIx; ix <= maxIx; ix++) {
      const colX = domain.minX + ix * dx;
      const ddx = colX - tx;
      if (Math.abs(ddx) > toolRadius) continue;
      const rowOffset = ix * nTheta;

      for (let step = -halfSteps; step <= halfSteps; step++) {
        const it = (((centerIt + step) % nTheta) + nTheta) % nTheta;
        const curR = radii[rowOffset + it]!;
        if (curR <= rTip) continue;

        const phi = it * dTheta;
        const dPhi = wrapAngleRad(phi - theta);
        const cosD = Math.cos(dPhi);
        if (cosD <= 0.05) continue;

        const yLocal = -curR * Math.sin(dPhi);
        const ddy = yLocal - ty;
        const dist = Math.hypot(ddx, ddy);
        if (dist > toolRadius) continue;

        const profileZ = evaluateToolProfileZ(tool, dist, radialProfile);
        const cutR = Math.max(0, (rTip + profileZ) / cosD);
        if (cutR < curR) {
          radii[rowOffset + it] = cutR;
        }
      }
    }
  };

  const carveSubSegment = (
    p0: Vec8,
    p1: Vec8,
    tool: IgmTool,
    toolRadius: number,
    radialProfile: RadialToolProfile | null,
  ) => {
    const a0 = p0.a ?? 0;
    const a1 = p1.a ?? a0;
    const distX = Math.abs(p1.x - p0.x);
    const distY = Math.abs(p1.y - p0.y);
    const distZ = Math.abs(p1.z - p0.z);
    const arcLenA = Math.abs((a1 - a0) * DEG_TO_RAD) * domain.stockRadius;
    const totalLen = Math.hypot(distX, distY, distZ, arcLenA);
    const stepSize = Math.max(Math.min(dx, dTheta * domain.stockRadius) * 0.5, toolRadius * 0.25, 0.1);
    const steps = Math.max(1, Math.min(MAX_SUBSTEPS, Math.ceil(totalLen / stepSize)));

    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      stampToolPose(
        p0.x + (p1.x - p0.x) * t,
        p0.y + (p1.y - p0.y) * t,
        p0.z + (p1.z - p0.z) * t,
        a0 + (a1 - a0) * t,
        tool,
        toolRadius,
        radialProfile,
      );
    }
  };

  if (progress > 0 && cutSegments.length > 0) {
    const exactCount = cutSegments.length * progress;
    const fullCount = Math.floor(exactCount);
    const partial = exactCount - fullCount;
    const segLimit = partial > 1e-6 ? Math.min(fullCount + 1, cutSegments.length) : fullCount;

    for (let sIdx = 0; sIdx < segLimit; sIdx++) {
      const seg = cutSegments[sIdx]!;
      const usedFallbackTool = seg.toolNumber === undefined || !toolMap.has(seg.toolNumber);
      const tool = usedFallbackTool ? fallbackTool : toolMap.get(seg.toolNumber!)!;
      const radialProfile =
        (seg.toolNumber !== undefined ? options?.toolProfiles?.[seg.toolNumber] : undefined) ??
        options?.toolProfiles?.[tool.number] ??
        (usedFallbackTool ? options?.defaultToolProfile : undefined) ??
        null;
      const toolRadius =
        tool.diameter > 0
          ? Math.max(tool.diameter / 2, 0.1)
          : Math.max(radialProfile?.radius ?? 3, 0.1);
      const segFraction = sIdx === fullCount && partial > 1e-6 && partial < 1 ? partial : 1;

      if (seg.type === 'line') {
        const a0 = seg.start.a ?? 0;
        const a1 = seg.end.a ?? a0;
        const p1: Vec8 =
          segFraction < 1
            ? {
                x: seg.start.x + (seg.end.x - seg.start.x) * segFraction,
                y: seg.start.y + (seg.end.y - seg.start.y) * segFraction,
                z: seg.start.z + (seg.end.z - seg.start.z) * segFraction,
                a: a0 + (a1 - a0) * segFraction,
              }
            : seg.end;
        carveSubSegment(seg.start, p1, tool, toolRadius, radialProfile);
      } else if (seg.type === 'arc') {
        const pts = sampleArcVec8(seg, segFraction, arcToleranceMm);
        for (let i = 1; i < pts.length; i++) {
          carveSubSegment(pts[i - 1]!, pts[i]!, tool, toolRadius, radialProfile);
        }
      } else if (seg.type === 'point') {
        continue;
      } else {
        const rawPts =
          seg.type === 'bezier'
            ? deps?.sampleBezier
              ? deps.sampleBezier(seg, arcToleranceMm)
              : [seg.start, seg.end]
            : deps?.sampleSpline
              ? deps.sampleSpline(seg, arcToleranceMm)
              : [seg.start, seg.end];
        const count =
          segFraction < 1
            ? Math.max(2, Math.ceil(rawPts.length * segFraction))
            : rawPts.length;
        for (let i = 1; i < Math.min(count, rawPts.length); i++) {
          carveSubSegment(rawPts[i - 1]!, rawPts[i]!, tool, toolRadius, radialProfile);
        }
      }
    }
  }

  // Triangulate closed cylinder: outer surface + left/right end caps
  const surfaceTris = cellsX * nTheta * 2;
  const capTris = nTheta * 2;
  const totalFloats = (surfaceTris + capTris) * 9;
  const positions = new Float32Array(totalFloats);
  const normals = new Float32Array(totalFloats);
  let offset = 0;

  // Outer carved cylindrical surface
  for (let ix = 0; ix < cellsX; ix++) {
    const x0 = domain.minX + ix * dx;
    const x1 = x0 + dx;
    const row0 = ix * nTheta;
    const row1 = (ix + 1) * nTheta;

    for (let it = 0; it < nTheta; it++) {
      const itNext = (it + 1) % nTheta;
      const c0 = cosTable[it]!;
      const s0 = sinTable[it]!;
      const c1 = cosTable[itNext]!;
      const s1 = sinTable[itNext]!;

      const r00 = radii[row0 + it]!;
      const r01 = radii[row0 + itNext]!;
      const r10 = radii[row1 + it]!;
      const r11 = radii[row1 + itNext]!;

      const y00 = -r00 * s0;
      const z00 = r00 * c0;
      const y01 = -r01 * s1;
      const z01 = r01 * c1;
      const y10 = -r10 * s0;
      const z10 = r10 * c0;
      const y11 = -r11 * s1;
      const z11 = r11 * c1;

      offset = writeTriangle(positions, normals, offset, x0, y00, z00, x0, y01, z01, x1, y11, z11);
      offset = writeTriangle(positions, normals, offset, x0, y00, z00, x1, y11, z11, x1, y10, z10);
    }
  }

  // Left cap (x = minX, normal -X)
  const leftRow = 0;
  for (let it = 0; it < nTheta; it++) {
    const itNext = (it + 1) % nTheta;
    const r0 = radii[leftRow + it]!;
    const r1 = radii[leftRow + itNext]!;
    offset = writeTriangle(
      positions,
      normals,
      offset,
      domain.minX,
      0,
      0,
      domain.minX,
      -r1 * sinTable[itNext]!,
      r1 * cosTable[itNext]!,
      domain.minX,
      -r0 * sinTable[it]!,
      r0 * cosTable[it]!,
      -1,
      0,
      0,
    );
  }

  // Right cap (x = maxX, normal +X)
  const rightRow = cellsX * nTheta;
  for (let it = 0; it < nTheta; it++) {
    const itNext = (it + 1) % nTheta;
    const r0 = radii[rightRow + it]!;
    const r1 = radii[rightRow + itNext]!;
    offset = writeTriangle(
      positions,
      normals,
      offset,
      domain.maxX,
      0,
      0,
      domain.maxX,
      -r0 * sinTable[it]!,
      r0 * cosTable[it]!,
      domain.maxX,
      -r1 * sinTable[itNext]!,
      r1 * cosTable[itNext]!,
      1,
      0,
      0,
    );
  }

  return { positions, normals };
}

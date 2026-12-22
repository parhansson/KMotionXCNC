import type {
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
  machiningGeometry?: KmxExternalPluginSdk['machiningGeometry'];
}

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
  const geometry = deps?.machiningGeometry;
  if (!geometry?.cutProgress) throw new Error('Cylindrical simulation requires the current sdk.machiningGeometry');
  const { toolMap, fallbackTool } = geometry.simulationTools(doc.tools, options?.tools, options?.defaultTool);

  const cutSegments: IgmSegment[] = [];
  for (const layer of doc.layers) {
    if (!layer.visible) continue;
    for (const seg of layer.segments) {
      if (seg.kind === 'cut') {
        cutSegments.push(seg);
      }
    }
  }

  const { cutLimit, index, fraction } = geometry.cutProgress(cutSegments.length, options?.progress ?? 1);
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

        const profileZ = geometry.evaluateToolProfileZ(tool, dist, radialProfile);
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
      const pt = geometry.interpolateAxes(p0, p1, s / steps);
      stampToolPose(
        pt.x, pt.y, pt.z, pt.a ?? 0,
        tool,
        toolRadius,
        radialProfile,
      );
    }
  };

  if (cutLimit > 0) {
    for (let sIdx = 0; sIdx < cutLimit; sIdx++) {
      const seg = cutSegments[sIdx]!;
      const usedFallbackTool = seg.toolNumber === undefined || !toolMap.has(seg.toolNumber);
      const tool = usedFallbackTool ? fallbackTool : toolMap.get(seg.toolNumber!)!;
      if (tool.type === 'tslot' || tool.type === 'dovetail') throw new Error('Cylindrical projection cannot represent undercuts');
      if (seg.start.b || seg.end.b || seg.start.c || seg.end.c) {
        throw new Error('Cylindrical projection supports A only');
      }
      const radialProfile =
        (seg.toolNumber !== undefined ? options?.toolProfiles?.[seg.toolNumber] : undefined) ??
        options?.toolProfiles?.[tool.number] ??
        (usedFallbackTool ? options?.defaultToolProfile : undefined) ??
        null;
      const toolRadius =
        tool.diameter > 0
          ? Math.max(tool.diameter / 2, 0.1)
          : Math.max(radialProfile?.radius ?? 3, 0.1);
      const segFraction = sIdx === index ? fraction : 1;

      if (seg.type === 'point') continue;
      if (seg.type === 'line') {
        const end = geometry.interpolateAxes(seg.start, seg.end, segFraction);
        carveSubSegment(seg.start, end, tool, toolRadius, radialProfile);
        continue;
      }
      const points = seg.type === 'arc'
        ? geometry.samplePreviewArc(seg, arcToleranceMm, Math.PI / 8, segFraction, MAX_SUBSTEPS)
        : geometry.samplePreviewCurve(seg, arcToleranceMm, segFraction);
      for (let i = 1; i < points.length; i++) {
        carveSubSegment(points[i - 1]!, points[i]!, tool, toolRadius, radialProfile);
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

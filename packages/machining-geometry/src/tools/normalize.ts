import type { IgmTool, IgmToolShapeTransform } from '@kmxcnc/igm';
import type { ToolMesh } from './mesh';

const MM_PER_INCH = 25.4;

export interface NormalizedToolMeshResult {
  /** Normalized mesh with tip at z = 0, spindle axis along +Z centered at (0, 0), scaled to canonical mm. */
  mesh: ToolMesh;
  /** The resolved model axis that was mapped to +Z. */
  resolvedAxis: 'X' | 'Y' | 'Z';
  /** Measured cutting diameter (in mm) before applying `'match-diameter'` scaling (respects `raw-mm` / `raw-inch`). */
  measuredDiameterMm: number;
  /** Measured total length (in mm) before applying `'match-diameter'` scaling (respects `raw-mm` / `raw-inch`). */
  measuredLengthMm: number;
  /** Uniform scale factor applied to raw coordinates to produce `mesh`. */
  scaleFactor: number;
}

/**
 * Right-handed orthogonal rotation mapping the chosen model axis to `+Z`,
 * optionally followed by a 180° flip around X (`(x, -y, -z)`).
 * Preserves determinant = +1 so triangle winding and outward normals stay valid.
 */
function rotateVec(
  x: number,
  y: number,
  z: number,
  axis: 'X' | 'Y' | 'Z',
  flip: boolean,
): [number, number, number] {
  let rx: number;
  let ry: number;
  let rz: number;
  if (axis === 'Y') {
    // +90° around X: +Y -> +Z, +Z -> -Y
    rx = x;
    ry = -z;
    rz = y;
  } else if (axis === 'X') {
    // -90° around Y: +X -> +Z, +Z -> -X
    rx = -z;
    ry = y;
    rz = x;
  } else {
    rx = x;
    ry = y;
    rz = z;
  }
  if (flip) {
    return [rx, -ry, -rz];
  }
  return [rx, ry, rz];
}

function detectSpindleAxis(pos: Float32Array): 'X' | 'Y' | 'Z' {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < pos.length; i += 3) {
    const x = pos[i]!;
    const y = pos[i + 1]!;
    const z = pos[i + 2]!;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const sx = Math.max(0, maxX - minX);
  const sy = Math.max(0, maxY - minY);
  const sz = Math.max(0, maxZ - minZ);

  // Only auto-rotate away from Z when another axis is clearly the dominant spindle length
  if (sy > sz * 1.35 && sy >= sx * 1.15) return 'Y';
  if (sx > sz * 1.35 && sx > sy * 1.15) return 'X';
  return 'Z';
}

/**
 * Normalizes an imported 3D tool mesh (`.stl`, `.obj`, `.3mf`, `.wrl`) into the
 * canonical KMXCNC tool frame:
 *  - Spindle axis aligned to `+Z` (auto-detected or explicit `X`/`Y`/`Z`, with optional 180° flip)
 *  - Tool tip resting at `z = 0`
 *  - XY spindle centerline centered by:
 *      - `'shank'` (default): top 20% shank cross-section midpoint (accurate for 1-flute, 3-flute & fly-cutters!)
 *      - `'origin'`: preserves model's authored `(0, 0)` axis
 *      - `'bbox'`: overall bounding-box midpoint
 *  - Uniformly scaled by `'match-diameter'` (default), `'raw-mm'`, or `'raw-inch'`,
 *    optionally limiting diameter calibration to `fluteLengthMm` so wider holders don't skew tool diameter.
 */
export function normalizeToolMesh(
  rawMesh: ToolMesh,
  tool?: Pick<IgmTool, 'diameter' | 'length' | 'shapeTransform'> | null,
  overrideTransform?: IgmToolShapeTransform,
): NormalizedToolMeshResult {
  const srcPos = rawMesh.positions;
  const srcNorm = rawMesh.normals;
  const transform = overrideTransform ?? tool?.shapeTransform;

  const requestedAxis = transform?.axis ?? 'auto';
  const resolvedAxis: 'X' | 'Y' | 'Z' =
    requestedAxis === 'auto' ? detectSpindleAxis(srcPos) : requestedAxis;
  const flip = Boolean(transform?.flip);
  const centerMode = transform?.centerMode ?? 'shank';
  const scaleMode = transform?.scaleMode ?? 'match-diameter';
  const fluteLengthMm =
    transform?.fluteLengthMm && transform.fluteLengthMm > 0 ? transform.fluteLengthMm : undefined;

  const rotatedPos = new Float32Array(srcPos.length);
  const rotatedNorm = new Float32Array(srcNorm.length);

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;

  for (let i = 0; i < srcPos.length; i += 3) {
    const [rx, ry, rz] = rotateVec(srcPos[i]!, srcPos[i + 1]!, srcPos[i + 2]!, resolvedAxis, flip);
    rotatedPos[i] = rx;
    rotatedPos[i + 1] = ry;
    rotatedPos[i + 2] = rz;
    if (rx < minX) minX = rx;
    if (rx > maxX) maxX = rx;
    if (ry < minY) minY = ry;
    if (ry > maxY) maxY = ry;
    if (rz < minZ) minZ = rz;
    if (rz > maxZ) maxZ = rz;
  }

  for (let i = 0; i < srcNorm.length; i += 3) {
    const [nx, ny, nz] = rotateVec(srcNorm[i]!, srcNorm[i + 1]!, srcNorm[i + 2]!, resolvedAxis, flip);
    rotatedNorm[i] = nx;
    rotatedNorm[i + 1] = ny;
    rotatedNorm[i + 2] = nz;
  }

  if (!Number.isFinite(minZ) || !Number.isFinite(maxZ)) {
    return {
      mesh: rawMesh,
      resolvedAxis,
      measuredDiameterMm: 0,
      measuredLengthMm: 0,
      scaleFactor: 1,
    };
  }

  const rawHeight = Math.max(1e-6, maxZ - minZ);

  // Determine XY spindle centerline
  let centerX = 0;
  let centerY = 0;
  if (centerMode === 'bbox') {
    centerX = (minX + maxX) * 0.5;
    centerY = (minY + maxY) * 0.5;
  } else if (centerMode === 'shank') {
    const shankZMin = minZ + rawHeight * 0.8;
    let sMinX = Infinity;
    let sMaxX = -Infinity;
    let sMinY = Infinity;
    let sMaxY = -Infinity;
    let sCount = 0;
    for (let i = 0; i < rotatedPos.length; i += 3) {
      const z = rotatedPos[i + 2]!;
      if (z >= shankZMin) {
        const x = rotatedPos[i]!;
        const y = rotatedPos[i + 1]!;
        if (x < sMinX) sMinX = x;
        if (x > sMaxX) sMaxX = x;
        if (y < sMinY) sMinY = y;
        if (y > sMaxY) sMaxY = y;
        sCount++;
      }
    }
    if (sCount >= 3 && (sMaxX - sMinX > 1e-6 || sMaxY - sMinY > 1e-6)) {
      centerX = (sMinX + sMaxX) * 0.5;
      centerY = (sMinY + sMaxY) * 0.5;
    } else {
      centerX = (minX + maxX) * 0.5;
      centerY = (minY + maxY) * 0.5;
    }
  }
  // else centerMode === 'origin': keep centerX = 0, centerY = 0

  const rawUnitScale = scaleMode === 'raw-inch' ? MM_PER_INCH : 1;

  // Measure cutting radius (optionally restricted to fluteLengthMm so tool holders don't skew Ø)
  let zCutoffRaw = Infinity;
  if (fluteLengthMm !== undefined) {
    if (scaleMode === 'match-diameter' && tool?.length && tool.length > 0) {
      zCutoffRaw = (fluteLengthMm / tool.length) * rawHeight;
    } else {
      zCutoffRaw = fluteLengthMm / rawUnitScale;
    }
  }

  let fluteMaxR = 0;
  let fluteVerts = 0;
  let fullMaxR = 0;
  for (let i = 0; i < rotatedPos.length; i += 3) {
    const dx = rotatedPos[i]! - centerX;
    const dy = rotatedPos[i + 1]! - centerY;
    const dz = rotatedPos[i + 2]! - minZ;
    const r = Math.hypot(dx, dy);
    if (r > fullMaxR) fullMaxR = r;
    if (dz <= zCutoffRaw) {
      if (r > fluteMaxR) fluteMaxR = r;
      fluteVerts++;
    }
  }

  const effectiveRawR = fluteVerts >= 3 && fluteMaxR > 1e-6 ? fluteMaxR : fullMaxR;
  const measuredDiameterMm = 2 * effectiveRawR * rawUnitScale;
  const measuredLengthMm = rawHeight * rawUnitScale;

  let scaleFactor = rawUnitScale;
  if (scaleMode === 'match-diameter' && tool?.diameter && tool.diameter > 0 && effectiveRawR > 1e-6) {
    scaleFactor = tool.diameter / (2 * effectiveRawR);
  }

  const positions = new Float32Array(rotatedPos.length);
  for (let i = 0; i < rotatedPos.length; i += 3) {
    positions[i] = (rotatedPos[i]! - centerX) * scaleFactor;
    positions[i + 1] = (rotatedPos[i + 1]! - centerY) * scaleFactor;
    positions[i + 2] = (rotatedPos[i + 2]! - minZ) * scaleFactor;
  }

  return {
    mesh: {
      positions,
      normals: rotatedNorm,
      indices: rawMesh.indices ? new Uint32Array(rawMesh.indices) : undefined,
      ...(rawMesh.faceIds ? { faceIds: rawMesh.faceIds.slice() } : {}),
    },
    resolvedAxis,
    measuredDiameterMm,
    measuredLengthMm,
    scaleFactor,
  };
}

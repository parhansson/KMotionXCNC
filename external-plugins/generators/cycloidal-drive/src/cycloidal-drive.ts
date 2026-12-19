import type {
  ArcSegment,
  BezierSegment,
  GeneratorResult,
  IgmDocument,
  IgmLayer,
  IgmSegment,
  KmxExternalPluginSdk,
  ParamField,
  PluginGenerator,
} from '@kmxcnc/plugin-sdk';

type ComputeBoundsFn = (layers: readonly IgmLayer[]) => IgmDocument['bounds'];

function fallbackComputeBounds(layers: readonly IgmLayer[]): IgmDocument['bounds'] {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (const layer of layers) {
    for (const seg of layer.segments) {
      for (const p of [seg.start, seg.end]) {
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.z < minZ) minZ = p.z;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
        if (p.z > maxZ) maxZ = p.z;
      }
    }
  }
  return Number.isFinite(minX)
    ? { min: { x: minX, y: minY, z: minZ }, max: { x: maxX, y: maxY, z: maxZ }, empty: false }
    : { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 }, empty: true };
}

export type CycloidalLayoutMode = 'assembly' | 'cut-sheet';

export interface CycloidalDriveParams extends Record<string, unknown> {
  layoutMode: CycloidalLayoutMode;
  reductionRatio: number;
  ringPitchRadius: number;
  pinDiameter: number;
  eccentricity: number;
  clearance: number;
  centerBoreDiameter: number;
  shaftDiameter: number;
  outputPinCount: number;
  outputPitchRadius: number;
  outputPinDiameter: number;
  segmentsPerLobe: number;
  dualDisk: boolean;
  includeRingHousing: boolean;
  includeOutputDisk: boolean;
  includeEccentric: boolean;
}

export const CYCLOIDAL_DRIVE_PARAMS: ParamField[] = [
  {
    name: 'layoutMode',
    label: 'Layout Mode',
    type: 'select',
    defaultValue: 'assembly',
    options: [
      { value: 'assembly', label: 'Assembly Preview (Overlaid)' },
      { value: 'cut-sheet', label: 'Cut Sheet (Parts Side-by-Side)' },
    ],
    required: true,
    order: 1,
  },
  {
    name: 'reductionRatio',
    label: 'Reduction Ratio (Lobes N)',
    type: 'number',
    defaultValue: 10,
    min: 3,
    max: 60,
    step: 1,
    required: true,
    order: 2,
  },
  {
    name: 'ringPitchRadius',
    label: 'Ring Pitch Radius',
    type: 'number',
    defaultValue: 40,
    unit: 'mm',
    min: 12,
    max: 300,
    step: 1,
    required: true,
    order: 3,
  },
  {
    name: 'pinDiameter',
    label: 'Ring Pin Diameter',
    type: 'number',
    defaultValue: 6,
    unit: 'mm',
    min: 1,
    max: 50,
    step: 0.5,
    required: true,
    order: 4,
  },
  {
    name: 'eccentricity',
    label: 'Eccentricity (E)',
    type: 'number',
    defaultValue: 1.5,
    unit: 'mm',
    min: 0.2,
    max: 25,
    step: 0.1,
    required: true,
    order: 5,
  },
  {
    name: 'clearance',
    label: 'Clearance / Tolerance',
    type: 'number',
    defaultValue: 0.1,
    unit: 'mm',
    min: 0,
    max: 2,
    step: 0.05,
    order: 6,
  },
  {
    name: 'centerBoreDiameter',
    label: 'Center Bearing Bore',
    type: 'number',
    defaultValue: 22,
    unit: 'mm',
    min: 4,
    max: 200,
    step: 0.5,
    required: true,
    order: 7,
  },
  {
    name: 'shaftDiameter',
    label: 'Input Shaft Diameter',
    type: 'number',
    defaultValue: 8,
    unit: 'mm',
    min: 2,
    max: 100,
    step: 0.5,
    required: true,
    order: 8,
  },
  {
    name: 'outputPinCount',
    label: 'Output Pin Count',
    type: 'number',
    defaultValue: 6,
    min: 3,
    max: 24,
    step: 1,
    required: true,
    order: 9,
  },
  {
    name: 'outputPitchRadius',
    label: 'Output Pin Pitch Radius',
    type: 'number',
    defaultValue: 22,
    unit: 'mm',
    min: 6,
    max: 250,
    step: 0.5,
    required: true,
    order: 10,
  },
  {
    name: 'outputPinDiameter',
    label: 'Output Pin Diameter',
    type: 'number',
    defaultValue: 6,
    unit: 'mm',
    min: 1,
    max: 40,
    step: 0.5,
    required: true,
    order: 11,
  },
  {
    name: 'segmentsPerLobe',
    label: 'Bezier Segments per Lobe',
    type: 'number',
    defaultValue: 16,
    min: 4,
    max: 64,
    step: 2,
    order: 12,
  },
  {
    name: 'dualDisk',
    label: 'Dual Balanced Disks (180° Phase)',
    type: 'boolean',
    defaultValue: false,
    order: 13,
  },
  {
    name: 'includeRingHousing',
    label: 'Include Ring Pin Housing',
    type: 'boolean',
    defaultValue: true,
    order: 14,
  },
  {
    name: 'includeOutputDisk',
    label: 'Include Output Carrier Disk',
    type: 'boolean',
    defaultValue: true,
    order: 15,
  },
  {
    name: 'includeEccentric',
    label: 'Include Eccentric Cam',
    type: 'boolean',
    defaultValue: true,
    order: 16,
  },
];

interface NormalizedCycloidalParams {
  layoutMode: CycloidalLayoutMode;
  N: number;
  Np: number;
  R: number;
  Rr: number;
  pinDiameter: number;
  E: number;
  clearance: number;
  centerBoreRadius: number;
  shaftRadius: number;
  outputPinCount: number;
  outputPitchRadius: number;
  outputPinRadius: number;
  rotorOutputHoleRadius: number;
  segmentsPerLobe: number;
  dualDisk: boolean;
  includeRingHousing: boolean;
  includeOutputDisk: boolean;
  includeEccentric: boolean;
}

function fmt(n: number): string {
  return Number(n.toFixed(3)).toString();
}

function normalizeParams(raw: Partial<CycloidalDriveParams>): {
  p: NormalizedCycloidalParams;
  warnings: string[];
} {
  const warnings: string[] = [];

  const layoutMode: CycloidalLayoutMode =
    raw.layoutMode === 'cut-sheet' ? 'cut-sheet' : 'assembly';
  const N = Math.max(3, Math.min(60, Math.round(Number(raw.reductionRatio ?? 10))));
  const Np = N + 1;
  const R = Math.max(12, Number(raw.ringPitchRadius ?? 40));
  const pinDiameter = Math.max(1, Number(raw.pinDiameter ?? 6));
  const Rr = pinDiameter / 2;
  const clearance = Math.max(0, Number(raw.clearance ?? 0.1));
  const requestedE = Math.max(0.2, Number(raw.eccentricity ?? 1.5));

  const maxE = R / Np;
  let E = requestedE;
  if (requestedE >= maxE * 0.98) {
    E = Number((maxE * 0.95).toFixed(3));
    warnings.push(
      `Eccentricity (${fmt(requestedE)} mm) meets or exceeds the cusp limit R/(N+1) = ${fmt(maxE)} mm; clamped to ${fmt(E)} mm.`,
    );
  } else if (requestedE > maxE * 0.75) {
    warnings.push(
      `Eccentricity (${fmt(requestedE)} mm) is close to the cusp limit (${fmt(maxE)} mm); lobes may undercut or bind.`,
    );
  }

  const centerBoreDiameter = Math.max(4, Number(raw.centerBoreDiameter ?? 22));
  const centerBoreRadius = centerBoreDiameter / 2;
  const shaftDiameter = Math.max(2, Number(raw.shaftDiameter ?? 8));
  const shaftRadius = shaftDiameter / 2;

  const outputPinCount = Math.max(3, Math.min(24, Math.round(Number(raw.outputPinCount ?? 6))));
  const outputPitchRadius = Math.max(6, Number(raw.outputPitchRadius ?? 22));
  const outputPinDiameter = Math.max(1, Number(raw.outputPinDiameter ?? 6));
  const outputPinRadius = outputPinDiameter / 2;
  const rotorOutputHoleRadius = outputPinRadius + E + clearance / 2;

  const segmentsPerLobe = Math.max(4, Math.min(64, Math.round(Number(raw.segmentsPerLobe ?? 16))));
  const dualDisk = Boolean(raw.dualDisk ?? false);
  const includeRingHousing = raw.includeRingHousing !== false;
  const includeOutputDisk = raw.includeOutputDisk !== false;
  const includeEccentric = raw.includeEccentric !== false;

  // Check exact roller-offset undercut against minimum positive base curvature radius
  const effectiveRr = Rr + clearance;
  const minRho = computeMinPositiveBaseCurvatureRadius(N, R, E);
  if (minRho !== null && effectiveRr >= minRho - 1e-9) {
    warnings.push(
      `Effective roller offset (${fmt(effectiveRr)} mm) meets or exceeds the minimum base curvature radius (${fmt(minRho)} mm); profile will undercut.`,
    );
  }

  // Check ring pin overlap
  const ringPinChord = 2 * R * Math.sin(Math.PI / Np);
  const ringPinGap = ringPinChord - pinDiameter;
  if (ringPinGap <= 0) {
    warnings.push(
      `Ring pins overlap (pin diameter ${fmt(pinDiameter)} mm >= spacing ${fmt(ringPinChord)} mm). Reduce Pin Diameter or increase Ring Pitch Radius.`,
    );
  } else if (ringPinGap < 1) {
    warnings.push(
      `Very tight gap between ring pins (${fmt(ringPinGap)} mm). Consider smaller pins or a larger Ring Pitch Radius.`,
    );
  }

  // Check rotor wall thickness: center bore to output holes
  const boreToOutWall = outputPitchRadius - rotorOutputHoleRadius - centerBoreRadius;
  if (boreToOutWall <= 0) {
    warnings.push(
      `Output holes intersect the center bearing bore (overlap ${fmt(-boreToOutWall)} mm). Increase Output Pin Pitch Radius or reduce Center Bearing Bore.`,
    );
  } else if (boreToOutWall < 2) {
    warnings.push(
      `Thin wall (${fmt(boreToOutWall)} mm) between center bearing bore and rotor output holes.`,
    );
  }

  // Check rotor wall thickness: output holes to lobe valleys
  const rotorMinRadius = R - (Rr + clearance) - E;
  const outToValleyWall = rotorMinRadius - (outputPitchRadius + rotorOutputHoleRadius);
  if (outToValleyWall <= 0) {
    warnings.push(
      `Rotor output holes break through the cycloid lobe valleys (overlap ${fmt(-outToValleyWall)} mm). Reduce Output Pin Pitch Radius or Output Pin Diameter.`,
    );
  } else if (outToValleyWall < 2) {
    warnings.push(
      `Thin wall (${fmt(outToValleyWall)} mm) between rotor output holes and cycloid lobe valleys.`,
    );
  }

  // Check adjacent output holes in rotor
  const outputChord = 2 * outputPitchRadius * Math.sin(Math.PI / outputPinCount);
  const outputHoleGap = outputChord - 2 * rotorOutputHoleRadius;
  if (outputHoleGap <= 0) {
    warnings.push(
      `Adjacent rotor output holes overlap (gap ${fmt(outputHoleGap)} mm). Reduce Output Pin Count or Output Pin Diameter.`,
    );
  } else if (outputHoleGap < 2) {
    warnings.push(
      `Thin web (${fmt(outputHoleGap)} mm) between adjacent rotor output holes.`,
    );
  }

  // Check eccentric cam wall thickness
  if (includeEccentric) {
    const eccentricThinWall = centerBoreRadius - E - shaftRadius;
    if (eccentricThinWall <= 0) {
      warnings.push(
        `Input shaft breaks out of the eccentric cam (overlap ${fmt(-eccentricThinWall)} mm). Increase Center Bearing Bore or reduce Input Shaft Diameter.`,
      );
    } else if (eccentricThinWall < 1.5) {
      warnings.push(
        `Thin eccentric cam wall (${fmt(eccentricThinWall)} mm) on the offset side.`,
      );
    }
  }

  return {
    p: {
      layoutMode,
      N,
      Np,
      R,
      Rr,
      pinDiameter,
      E,
      clearance,
      centerBoreRadius,
      shaftRadius,
      outputPinCount,
      outputPitchRadius,
      outputPinRadius,
      rotorOutputHoleRadius,
      segmentsPerLobe,
      dualDisk,
      includeRingHousing,
      includeOutputDisk,
      includeEccentric,
    },
    warnings,
  };
}

function makeCircleArc(
  id: string,
  layer: string,
  cx: number,
  cy: number,
  radius: number,
): ArcSegment {
  const start = { x: cx + radius, y: cy, z: 0 };
  return {
    id,
    type: 'arc',
    kind: 'geometry',
    start,
    end: { ...start },
    center: { x: cx, y: cy, z: 0 },
    clockwise: false,
    plane: 'XY',
    layer,
  };
}

/**
 * Computes the minimum positive radius of curvature of the unoffset base epitrochoid
 * q(t) = (R cos(t) - E cos((N+1)t), R sin(t) - E sin((N+1)t)) over u = cos(N*t) in [-1, 1].
 */
function computeMinPositiveBaseCurvatureRadius(N: number, R: number, E: number): number | null {
  const Np = N + 1;
  const A = R * R + E * E * Np * Np;
  const B = 2 * R * E * Np;
  const C = R * R + E * E * Np * Np * Np;
  const D = R * E * Np * (N + 2);

  const candidates = [-1, 1];
  if (Math.abs(B * D) > 1e-12) {
    const uStar = (3 * B * C - 2 * A * D) / (B * D);
    if (uStar > -1 && uStar < 1) {
      candidates.push(uStar);
    }
  }

  let minRho = Number.POSITIVE_INFINITY;
  for (const u of candidates) {
    const speedSq = A - B * u;
    const cross = C - D * u;
    if (speedSq > 1e-12 && cross > 1e-12) {
      const rho = Math.pow(speedSq, 1.5) / cross;
      if (rho < minRho) minRho = rho;
    }
  }

  return Number.isFinite(minRho) ? minRho : null;
}

interface CycloidSample {
  x: number;
  y: number;
  dx: number;
  dy: number;
}

function evaluateCycloidOffsetSample(
  t: number,
  N: number,
  R: number,
  effectiveRollerRadius: number,
  E: number,
): CycloidSample {
  const Np = N + 1;
  const cosT = Math.cos(t);
  const sinT = Math.sin(t);
  const cosNpT = Math.cos(Np * t);
  const sinNpT = Math.sin(Np * t);

  // Base epitrochoid q(t), q'(t), q''(t)
  const qx = R * cosT - E * cosNpT;
  const qy = R * sinT - E * sinNpT;
  const tx = -R * sinT + E * Np * sinNpT;
  const ty = R * cosT - E * Np * cosNpT;
  const ddx = -R * cosT + E * Np * Np * cosNpT;
  const ddy = -R * sinT + E * Np * Np * sinNpT;

  const speedSq = tx * tx + ty * ty;
  const speed = Math.sqrt(speedSq);
  const nx = speed > 1e-12 ? ty / speed : cosT;
  const ny = speed > 1e-12 ? -tx / speed : sinT;

  const x = qx - effectiveRollerRadius * nx;
  const y = qy - effectiveRollerRadius * ny;

  // Exact derivative of offset curve: p'(t) = (1 - r * kappa(t)) * q'(t)
  const cross = tx * ddy - ty * ddx;
  const kappa = speed > 1e-12 ? cross / (speedSq * speed) : 0;
  const tangentScale = 1 - effectiveRollerRadius * kappa;

  return {
    x,
    y,
    dx: tangentScale * tx,
    dy: tangentScale * ty,
  };
}

/**
 * Builds C1-continuous cubic Hermite BezierSegment primitives for the
 * roller-compensated epitrochoid rotor in canonical CNC coordinates (Y-up).
 */
export function buildCycloidProfileBeziers(
  id: string,
  layer: string,
  cx: number,
  cy: number,
  N: number,
  R: number,
  effectiveRollerRadius: number,
  E: number,
  segmentsPerLobe: number,
  rotationRad = 0,
): BezierSegment[] {
  const totalSteps = N * segmentsPerLobe;
  const dt = (2 * Math.PI) / totalSteps;
  const hermiteScale = dt / 3;
  const cosRot = Math.cos(rotationRad);
  const sinRot = Math.sin(rotationRad);

  const samples: CycloidSample[] = [];
  for (let i = 0; i < totalSteps; i++) {
    const s = evaluateCycloidOffsetSample(i * dt, N, R, effectiveRollerRadius, E);
    samples.push({
      x: cx + s.x * cosRot - s.y * sinRot,
      y: cy + s.x * sinRot + s.y * cosRot,
      dx: s.dx * cosRot - s.dy * sinRot,
      dy: s.dx * sinRot + s.dy * cosRot,
    });
  }

  const beziers: BezierSegment[] = [];
  for (let i = 0; i < totalSteps; i++) {
    const a = samples[i]!;
    const b = samples[(i + 1) % totalSteps]!;
    beziers.push({
      id: `${id}-profile-${i}`,
      shapeId: `${id}-profile`,
      type: 'bezier',
      kind: 'geometry',
      start: { x: a.x, y: a.y, z: 0 },
      cp1: { x: a.x + a.dx * hermiteScale, y: a.y + a.dy * hermiteScale, z: 0 },
      cp2: { x: b.x - b.dx * hermiteScale, y: b.y - b.dy * hermiteScale, z: 0 },
      end: { x: b.x, y: b.y, z: 0 },
      layer,
    });
  }

  return beziers;
}

/**
 * Computes closed epitrochoid rotor points in canonical CNC coordinates (Y-up)
 * using the exact inward unit normal of the base epitrochoid.
 */
export function buildCycloidProfilePoints(
  cx: number,
  cy: number,
  N: number,
  R: number,
  effectiveRollerRadius: number,
  E: number,
  segmentsPerLobe: number,
  rotationRad = 0,
): Array<{ x: number; y: number }> {
  const totalSteps = N * segmentsPerLobe;
  const cosRot = Math.cos(rotationRad);
  const sinRot = Math.sin(rotationRad);
  const pts: Array<{ x: number; y: number }> = [];

  for (let i = 0; i < totalSteps; i++) {
    const t = (2 * Math.PI * i) / totalSteps;
    const s = evaluateCycloidOffsetSample(t, N, R, effectiveRollerRadius, E);
    pts.push({
      x: cx + s.x * cosRot - s.y * sinRot,
      y: cy + s.x * sinRot + s.y * cosRot,
    });
  }

  return pts;
}

/**
 * Generates the closed SVG path `d` attribute for a roller-compensated epitrochoid
 * cycloidal rotor centered at SVG coordinates (cx, cy) (Y-down).
 */
export function buildCycloidProfilePath(
  cx: number,
  cy: number,
  N: number,
  R: number,
  effectiveRollerRadius: number,
  E: number,
  segmentsPerLobe: number,
  rotationRad = 0,
): string {
  // SVG Y is flipped relative to math Y, so SVG rotationRad corresponds to -rotationRad in math coords
  const pts = buildCycloidProfilePoints(
    0,
    0,
    N,
    R,
    effectiveRollerRadius,
    E,
    segmentsPerLobe,
    -rotationRad,
  );
  const parts = pts.map((pt, i) => `${i === 0 ? 'M' : 'L'}${fmt(cx + pt.x)} ${fmt(cy - pt.y)}`);
  parts.push('Z');
  return parts.join(' ');
}

function buildRotorLayer(
  id: string,
  name: string,
  color: string,
  cx: number,
  cy: number,
  p: NormalizedCycloidalParams,
  profileRotationRad: number,
): IgmLayer {
  const effectiveRr = p.Rr + p.clearance;
  const segments: IgmSegment[] = [
    ...buildCycloidProfileBeziers(
      id,
      id,
      cx,
      cy,
      p.N,
      p.R,
      effectiveRr,
      p.E,
      p.segmentsPerLobe,
      profileRotationRad,
    ),
  ];

  segments.push(makeCircleArc(`${id}-center-bore`, id, cx, cy, p.centerBoreRadius));

  for (let j = 0; j < p.outputPinCount; j++) {
    const angle = (2 * Math.PI * j) / p.outputPinCount;
    const hx = cx + p.outputPitchRadius * Math.cos(angle);
    const hy = cy + p.outputPitchRadius * Math.sin(angle);
    segments.push(makeCircleArc(`${id}-output-hole-${j}`, id, hx, hy, p.rotorOutputHoleRadius));
  }

  return { id, name, visible: true, color, segments };
}

function buildRingHousingLayer(
  cx: number,
  cy: number,
  p: NormalizedCycloidalParams,
  outerRadius: number,
): IgmLayer {
  const id = 'cycloid-ring-housing';
  const segments: IgmSegment[] = [
    makeCircleArc('ring-housing-outer', id, cx, cy, outerRadius),
    makeCircleArc('ring-housing-shaft-bore', id, cx, cy, p.shaftRadius),
  ];

  for (let k = 0; k < p.Np; k++) {
    const angle = (2 * Math.PI * k) / p.Np;
    const px = cx + p.R * Math.cos(angle);
    const py = cy + p.R * Math.sin(angle);
    segments.push(makeCircleArc(`ring-pin-${k}`, id, px, py, p.Rr));
  }

  return {
    id,
    name: 'Ring Pin Housing',
    visible: true,
    color: '#334155',
    segments,
  };
}

function buildOutputDiskLayer(
  cx: number,
  cy: number,
  p: NormalizedCycloidalParams,
  outerRadius: number,
): IgmLayer {
  const id = 'cycloid-output-disk';
  const segments: IgmSegment[] = [
    makeCircleArc('output-disk-outer', id, cx, cy, outerRadius),
    makeCircleArc('output-disk-center', id, cx, cy, p.shaftRadius),
  ];

  for (let j = 0; j < p.outputPinCount; j++) {
    const angle = (2 * Math.PI * j) / p.outputPinCount;
    const px = cx + p.outputPitchRadius * Math.cos(angle);
    const py = cy + p.outputPitchRadius * Math.sin(angle);
    segments.push(makeCircleArc(`output-pin-${j}`, id, px, py, p.outputPinRadius));
  }

  return {
    id,
    name: 'Output Carrier Disk',
    visible: true,
    color: '#059669',
    segments,
  };
}

function buildEccentricLayer(
  camCx: number,
  camCy: number,
  shaftCx: number,
  shaftCy: number,
  p: NormalizedCycloidalParams,
): IgmLayer {
  const id = 'cycloid-eccentric-cam';
  return {
    id,
    name: 'Eccentric Cam',
    visible: true,
    color: '#7c3aed',
    segments: [
      makeCircleArc('eccentric-outer', id, camCx, camCy, p.centerBoreRadius),
      makeCircleArc('eccentric-shaft-bore', id, shaftCx, shaftCy, p.shaftRadius),
    ],
  };
}

export function generateCycloidalDrive(
  rawParams: Partial<CycloidalDriveParams> = {},
  computeBoundsFn: ComputeBoundsFn = fallbackComputeBounds,
): GeneratorResult {
  const { p, warnings } = normalizeParams(rawParams);

  const housingWall = Math.max(6, p.pinDiameter);
  const housingOuterRadius = p.R + p.Rr + housingWall;
  const rotorOuterRadius = p.R - (p.Rr + p.clearance) + p.E;
  const outputDiskOuterRadius = p.outputPitchRadius + p.outputPinRadius + Math.max(4, p.outputPinRadius);

  const layers: IgmLayer[] = [];

  if (p.layoutMode === 'assembly') {
    if (p.includeRingHousing) {
      layers.push(buildRingHousingLayer(0, 0, p, housingOuterRadius));
    }
    if (p.dualDisk) {
      // Secondary disk: 180° opposed eccentric (-E) and lobes rotated -π/N (Y-up) to mesh with same pins
      layers.push(
        buildRotorLayer('cycloid-rotor-2', 'Rotor 2 (180° Phase)', '#0284c7', -p.E, 0, p, -Math.PI / p.N),
      );
    }
    layers.push(buildRotorLayer('cycloid-rotor-1', 'Rotor 1', '#d97706', p.E, 0, p, 0));
    if (p.includeOutputDisk) {
      layers.push(buildOutputDiskLayer(0, 0, p, outputDiskOuterRadius));
    }
    if (p.includeEccentric) {
      layers.push(buildEccentricLayer(p.E, 0, 0, 0, p));
    }
  } else {
    interface PartSpec {
      radius: number;
      build: (cx: number, cy: number) => IgmLayer;
    }
    const parts: PartSpec[] = [
      {
        radius: rotorOuterRadius,
        build: (cx, cy) => buildRotorLayer('cycloid-rotor-1', 'Rotor 1', '#d97706', cx, cy, p, 0),
      },
    ];
    if (p.dualDisk) {
      parts.push({
        radius: rotorOuterRadius,
        build: (cx, cy) =>
          buildRotorLayer('cycloid-rotor-2', 'Rotor 2 (180° Phase)', '#0284c7', cx, cy, p, -Math.PI / p.N),
      });
    }
    if (p.includeRingHousing) {
      parts.push({
        radius: housingOuterRadius,
        build: (cx, cy) => buildRingHousingLayer(cx, cy, p, housingOuterRadius),
      });
    }
    if (p.includeOutputDisk) {
      parts.push({
        radius: outputDiskOuterRadius,
        build: (cx, cy) => buildOutputDiskLayer(cx, cy, p, outputDiskOuterRadius),
      });
    }
    if (p.includeEccentric) {
      parts.push({
        radius: p.centerBoreRadius,
        build: (cx, cy) => buildEccentricLayer(cx, cy, cx - p.E, cy, p),
      });
    }

    const gap = 8;
    const maxR = Math.max(...parts.map((part) => part.radius));
    let cursorX = 0;
    for (const part of parts) {
      const cx = cursorX + part.radius;
      layers.push(part.build(cx, maxR));
      cursorX += part.radius * 2 + gap;
    }
  }

  const igm: IgmDocument = {
    version: 1,
    units: 'mm',
    executable: false,
    layers,
    bounds: computeBoundsFn(layers),
    metadata: {
      generator: 'cycloidal-drive',
      reductionRatio: p.N,
      layoutMode: p.layoutMode,
    },
  };

  if (p.layoutMode === 'assembly') {
    const assemblyColors: Record<string, string> = {
      'cycloid-ring-housing': '#334155',
      'cycloid-rotor-1': '#d97706',
      'cycloid-rotor-2': '#0284c7',
      'cycloid-output-disk': '#059669',
      'cycloid-eccentric-cam': '#7c3aed',
    };
    for (const layer of layers) {
      if (assemblyColors[layer.id]) {
        layer.color = assemblyColors[layer.id];
      }
    }
  }

  return {
    igm,
    suggestedFilename: `cycloidal-drive-${p.N}to1-${p.layoutMode}.svg`,
    warnings: warnings.length > 0 ? warnings : undefined,
  };
}

export function createCycloidalDriveGenerator(
  computeBoundsFn: ComputeBoundsFn = fallbackComputeBounds,
): PluginGenerator<CycloidalDriveParams> {
  return {
    id: 'cycloidal-drive',
    name: 'Cycloidal Drive',
    description:
      'Parametric cycloidal speed reducer with epitrochoid rotor, ring pin housing, output carrier disk, and eccentric cam.',
    category: 'Mechanical',
    params: CYCLOIDAL_DRIVE_PARAMS,
    generate: (params): GeneratorResult => generateCycloidalDrive(params, computeBoundsFn),
  };
}

export const cycloidalDriveGenerator: PluginGenerator<CycloidalDriveParams> =
  createCycloidalDriveGenerator();

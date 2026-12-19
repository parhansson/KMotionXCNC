import type {
  ArcSegment,
  GeneratorResult,
  IgmDocument,
  IgmLayer,
  IgmSegment,
  KmxExternalPluginSdk,
  LineSegment,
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

export type PatternType = 'grid' | 'hex' | 'concentric' | 'spirograph';

export interface PatternParams extends Record<string, unknown> {
  patternType: PatternType;
  width: number;
  height: number;
  cellSize: number;
  rings: number;
  spiroR: number;
  spiroSmallR: number;
  spiroD: number;
}

export const PATTERN_PARAMS: ParamField[] = [
  {
    name: 'patternType',
    label: 'Pattern Type',
    type: 'select',
    defaultValue: 'hex',
    options: [
      { value: 'grid', label: 'Grid Lattice' },
      { value: 'hex', label: 'Hexagonal Honeycomb' },
      { value: 'concentric', label: 'Concentric Circles' },
      { value: 'spirograph', label: 'Spirograph (Hypotrochoid)' },
    ],
    required: true,
    order: 1,
  },
  {
    name: 'width',
    label: 'Width',
    type: 'number',
    defaultValue: 120,
    unit: 'mm',
    min: 10,
    max: 2000,
    step: 5,
    required: true,
    order: 2,
  },
  {
    name: 'height',
    label: 'Height',
    type: 'number',
    defaultValue: 120,
    unit: 'mm',
    min: 10,
    max: 2000,
    step: 5,
    required: true,
    order: 3,
  },
  {
    name: 'cellSize',
    label: 'Cell / Hex Size',
    type: 'number',
    defaultValue: 15,
    unit: 'mm',
    min: 2,
    max: 200,
    step: 1,
    order: 4,
    visibleWhen: { field: 'patternType', values: ['grid', 'hex'] },
  },
  {
    name: 'rings',
    label: 'Concentric Rings',
    type: 'number',
    defaultValue: 8,
    min: 1,
    max: 100,
    step: 1,
    order: 5,
    visibleWhen: { field: 'patternType', values: ['concentric'] },
  },
  {
    name: 'spiroR',
    label: 'Spirograph Outer R',
    type: 'number',
    defaultValue: 50,
    unit: 'mm',
    min: 5,
    max: 500,
    step: 1,
    order: 6,
    visibleWhen: { field: 'patternType', values: ['spirograph'] },
  },
  {
    name: 'spiroSmallR',
    label: 'Spirograph Inner r',
    type: 'number',
    defaultValue: 18,
    unit: 'mm',
    min: 2,
    max: 200,
    step: 1,
    order: 7,
    visibleWhen: { field: 'patternType', values: ['spirograph'] },
  },
  {
    name: 'spiroD',
    label: 'Spirograph Pen Offset d',
    type: 'number',
    defaultValue: 30,
    unit: 'mm',
    min: 1,
    max: 300,
    step: 1,
    order: 8,
    visibleWhen: { field: 'patternType', values: ['spirograph'] },
  },
];

function gcd(a: number, b: number): number {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y !== 0) {
    const t = y;
    y = x % y;
    x = t;
  }
  return Math.max(1, x);
}

function buildGridSegments(width: number, height: number, cellSize: number, layer: string): LineSegment[] {
  const segs: LineSegment[] = [];
  const cols = Math.max(1, Math.floor(width / cellSize));
  const rows = Math.max(1, Math.floor(height / cellSize));
  const actualW = cols * cellSize;
  const actualH = rows * cellSize;

  for (let c = 0; c <= cols; c++) {
    const x = c * cellSize;
    segs.push({
      id: `grid-v-${c}`,
      type: 'line',
      kind: 'geometry',
      start: { x, y: 0, z: 0 },
      end: { x, y: actualH, z: 0 },
      layer,
    });
  }
  for (let r = 0; r <= rows; r++) {
    const y = r * cellSize;
    segs.push({
      id: `grid-h-${r}`,
      type: 'line',
      kind: 'geometry',
      start: { x: 0, y, z: 0 },
      end: { x: actualW, y, z: 0 },
      layer,
    });
  }
  return segs;
}

function buildHexSegments(width: number, height: number, cellSize: number, layer: string): LineSegment[] {
  const r = Math.max(2, cellSize / 2);
  const dx = r * 1.5;
  const dy = r * Math.sqrt(3);
  const cols = Math.max(1, Math.floor((width - r * 2) / dx) + 1);
  const rows = Math.max(1, Math.floor((height - dy) / dy) + 1);

  const segs: LineSegment[] = [];
  for (let c = 0; c < cols; c++) {
    for (let row = 0; row < rows; row++) {
      const cx = r + c * dx;
      const cy = dy / 2 + row * dy + (c % 2 === 1 ? dy / 2 : 0);
      if (cx + r > width + 0.01 || cy + dy / 2 > height + 0.01) {
        continue;
      }
      const verts: Array<{ x: number; y: number }> = [];
      for (let k = 0; k < 6; k++) {
        const angle = (Math.PI / 3) * k;
        verts.push({ x: cx + r * Math.cos(angle), y: cy + r * Math.sin(angle) });
      }
      for (let k = 0; k < 6; k++) {
        const a = verts[k]!;
        const b = verts[(k + 1) % 6]!;
        segs.push({
          id: `hex-${c}-${row}-${k}`,
          type: 'line',
          kind: 'geometry',
          start: { x: a.x, y: a.y, z: 0 },
          end: { x: b.x, y: b.y, z: 0 },
          layer,
        });
      }
    }
  }
  return segs;
}

function buildConcentricSegments(
  width: number,
  height: number,
  rings: number,
  layer: string,
): ArcSegment[] {
  const cx = width / 2;
  const cy = height / 2;
  const maxR = Math.min(width, height) / 2;
  const segs: ArcSegment[] = [];

  for (let i = 1; i <= rings; i++) {
    const r = (maxR * i) / rings;
    const start = { x: cx + r, y: cy, z: 0 };
    segs.push({
      id: `ring-${i}`,
      type: 'arc',
      kind: 'geometry',
      start,
      end: { ...start },
      center: { x: cx, y: cy, z: 0 },
      clockwise: false,
      plane: 'XY',
      layer,
    });
  }
  return segs;
}

function buildSpirographSegments(
  width: number,
  height: number,
  R: number,
  r: number,
  d: number,
  layer: string,
): LineSegment[] {
  const cx = width / 2;
  const cy = height / 2;
  const maxExtent = Math.abs(R - r) + Math.abs(d);
  const maxAllowed = Math.min(width, height) / 2;
  const scale = maxExtent > maxAllowed && maxExtent > 0 ? maxAllowed / maxExtent : 1;

  const revolutions = Math.min(24, Math.round(r / gcd(R, r)));
  const totalAngle = revolutions * Math.PI * 2;
  const steps = Math.max(180, revolutions * 90);
  const diff = R - r;

  const pts: Array<{ x: number; y: number }> = [];
  for (let i = 0; i <= steps; i++) {
    const t = (totalAngle * i) / steps;
    pts.push({
      x: cx + scale * (diff * Math.cos(t) + d * Math.cos((diff / r) * t)),
      y: cy + scale * (diff * Math.sin(t) - d * Math.sin((diff / r) * t)),
    });
  }

  const segs: LineSegment[] = [];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    segs.push({
      id: `spiro-${i - 1}`,
      type: 'line',
      kind: 'geometry',
      start: { x: a.x, y: a.y, z: 0 },
      end: { x: b.x, y: b.y, z: 0 },
      layer,
    });
  }
  return segs;
}

export function generatePattern(
  rawParams: Partial<PatternParams> = {},
  computeBoundsFn: ComputeBoundsFn = fallbackComputeBounds,
): GeneratorResult {
  const patternType = (rawParams.patternType ?? 'hex') as PatternType;
  const width = Math.max(10, Number(rawParams.width ?? 120));
  const height = Math.max(10, Number(rawParams.height ?? 120));
  const cellSize = Math.max(2, Number(rawParams.cellSize ?? 15));
  const rings = Math.max(1, Math.floor(Number(rawParams.rings ?? 8)));
  const spiroR = Math.max(5, Number(rawParams.spiroR ?? 50));
  const spiroSmallR = Math.max(2, Number(rawParams.spiroSmallR ?? 18));
  const spiroD = Math.max(1, Number(rawParams.spiroD ?? 30));

  const layerId = `pattern-${patternType}`;
  let segments: IgmSegment[];
  let layerName: string;

  switch (patternType) {
    case 'grid':
      layerName = 'Grid Lattice';
      segments = buildGridSegments(width, height, cellSize, layerId);
      break;
    case 'concentric':
      layerName = 'Concentric Circles';
      segments = buildConcentricSegments(width, height, rings, layerId);
      break;
    case 'spirograph':
      layerName = 'Spirograph';
      segments = buildSpirographSegments(width, height, spiroR, spiroSmallR, spiroD, layerId);
      break;
    case 'hex':
    default:
      layerName = 'Hexagonal Honeycomb';
      segments = buildHexSegments(width, height, cellSize, layerId);
      break;
  }

  const layers: IgmLayer[] = [
    {
      id: layerId,
      name: layerName,
      visible: true,
      color: '#000000',
      segments,
    },
  ];

  const igm: IgmDocument = {
    version: 1,
    units: 'mm',
    executable: false,
    layers,
    bounds: computeBoundsFn(layers),
    metadata: {
      generator: 'pattern',
      patternType,
    },
  };

  return {
    igm,
    suggestedFilename: `pattern-${patternType}.svg`,
  };
}

export function createPatternGenerator(
  computeBoundsFn: ComputeBoundsFn = fallbackComputeBounds,
): PluginGenerator<PatternParams> {
  return {
    id: 'pattern',
    name: 'Geometric Pattern',
    description: 'Parametric geometric & lattice pattern generator (grid, hex, concentric circles, spirograph).',
    category: 'Patterns',
    params: PATTERN_PARAMS,
    generate: (params): GeneratorResult => generatePattern(params, computeBoundsFn),
  };
}

export const patternGenerator: PluginGenerator<PatternParams> = createPatternGenerator();

import type {
  BezierSegment,
  GeneratorResult,
  IgmDocument,
  IgmLayer,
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

export interface JigsawParams extends Record<string, unknown> {
  width: number;
  height: number;
  rows: number;
  cols: number;
  tabSize: number;
  seed: number;
}

export const JIGSAW_PARAMS: ParamField[] = [
  {
    name: 'width',
    label: 'Width',
    type: 'number',
    defaultValue: 200,
    unit: 'mm',
    min: 20,
    max: 2000,
    step: 5,
    required: true,
    order: 1,
  },
  {
    name: 'height',
    label: 'Height',
    type: 'number',
    defaultValue: 150,
    unit: 'mm',
    min: 20,
    max: 2000,
    step: 5,
    required: true,
    order: 2,
  },
  {
    name: 'rows',
    label: 'Rows',
    type: 'number',
    defaultValue: 4,
    min: 1,
    max: 40,
    step: 1,
    required: true,
    order: 3,
  },
  {
    name: 'cols',
    label: 'Columns',
    type: 'number',
    defaultValue: 5,
    min: 1,
    max: 40,
    step: 1,
    required: true,
    order: 4,
  },
  {
    name: 'tabSize',
    label: 'Tab Size',
    type: 'number',
    defaultValue: 20,
    unit: '%',
    min: 10,
    max: 35,
    step: 1,
    order: 5,
  },
  {
    name: 'seed',
    label: 'Random Seed',
    type: 'number',
    defaultValue: 42,
    min: 0,
    max: 999999,
    step: 1,
    order: 6,
  },
];

/** Deterministic Mulberry32 PRNG. */
function createRng(seed: number): () => number {
  let state = (seed | 0) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Emits a smooth classic jigsaw tab as 3 first-class cubic BezierSegment primitives.
 */
function buildJigsawEdgeBeziers(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  tabRatio: number,
  rng: () => number,
  layer: string,
  idPrefix: string,
): BezierSegment[] {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len = Math.hypot(dx, dy);
  const ux = dx / len;
  const uy = dy / len;
  const flip = rng() < 0.5 ? -1 : 1;
  const nx = -uy * flip;
  const ny = ux * flip;

  const jitter = (range: number) => (rng() - 0.5) * 2 * range;

  const t = tabRatio;
  const neck = 0.38 + jitter(0.03);
  const neck2 = 1 - neck;
  const shoulderY = (0.04 + jitter(0.015)) * len;
  const tabHeight = (t + jitter(0.02)) * len;
  const headBulge = (0.08 + jitter(0.015)) * len;

  const pt = (along: number, perp: number) => ({
    x: x0 + ux * along + nx * perp,
    y: y0 + uy * along + ny * perp,
    z: 0,
  });

  const p0 = pt(0, 0);
  const c1 = pt(len * 0.2, shoulderY);
  const c2 = pt(len * (neck - 0.04), -shoulderY * 0.5);
  const p1 = pt(len * neck, tabHeight * 0.22);

  const c3 = pt(len * (neck - 0.07) - headBulge * 0.25, tabHeight * 0.85);
  const c4 = pt(len * (neck2 + 0.07) + headBulge * 0.25, tabHeight * 0.85);
  const p2 = pt(len * neck2, tabHeight * 0.22);

  const c5 = pt(len * (neck2 + 0.04), -shoulderY * 0.5);
  const c6 = pt(len * 0.8, shoulderY);
  const p3 = pt(len, 0);

  return [
    { id: `${idPrefix}-0`, type: 'bezier', kind: 'geometry', start: p0, cp1: c1, cp2: c2, end: p1, layer },
    { id: `${idPrefix}-1`, type: 'bezier', kind: 'geometry', start: p1, cp1: c3, cp2: c4, end: p2, layer },
    { id: `${idPrefix}-2`, type: 'bezier', kind: 'geometry', start: p2, cp1: c5, cp2: c6, end: p3, layer },
  ];
}

export function generateJigsaw(
  rawParams: Partial<JigsawParams> = {},
  computeBoundsFn: ComputeBoundsFn = fallbackComputeBounds,
): GeneratorResult {
  const width = Math.max(20, Number(rawParams.width ?? 200));
  const height = Math.max(20, Number(rawParams.height ?? 150));
  const rows = Math.max(1, Math.floor(Number(rawParams.rows ?? 4)));
  const cols = Math.max(1, Math.floor(Number(rawParams.cols ?? 5)));
  const tabSize = Math.max(10, Math.min(35, Number(rawParams.tabSize ?? 20)));
  const seed = Math.floor(Number(rawParams.seed ?? 42));

  const rng = createRng(seed);
  const tabRatio = tabSize / 100;
  const cellW = width / cols;
  const cellH = height / rows;

  const horizontalBeziers: BezierSegment[] = [];
  for (let r = 1; r < rows; r++) {
    const y = r * cellH;
    for (let c = 0; c < cols; c++) {
      const x0 = c * cellW;
      const x1 = x0 + cellW;
      horizontalBeziers.push(
        ...buildJigsawEdgeBeziers(x0, y, x1, y, tabRatio, rng, 'horizontal-cuts', `h-${r}-${c}`),
      );
    }
  }

  const verticalBeziers: BezierSegment[] = [];
  for (let c = 1; c < cols; c++) {
    const x = c * cellW;
    for (let r = 0; r < rows; r++) {
      const y0 = r * cellH;
      const y1 = y0 + cellH;
      verticalBeziers.push(
        ...buildJigsawEdgeBeziers(x, y0, x, y1, tabRatio, rng, 'vertical-cuts', `v-${c}-${r}`),
      );
    }
  }

  const frameLines: LineSegment[] = [
    { id: 'outer-frame-bottom', type: 'line', kind: 'geometry', start: { x: 0, y: 0, z: 0 }, end: { x: width, y: 0, z: 0 }, layer: 'outer-frame' },
    { id: 'outer-frame-right', type: 'line', kind: 'geometry', start: { x: width, y: 0, z: 0 }, end: { x: width, y: height, z: 0 }, layer: 'outer-frame' },
    { id: 'outer-frame-top', type: 'line', kind: 'geometry', start: { x: width, y: height, z: 0 }, end: { x: 0, y: height, z: 0 }, layer: 'outer-frame' },
    { id: 'outer-frame-left', type: 'line', kind: 'geometry', start: { x: 0, y: height, z: 0 }, end: { x: 0, y: 0, z: 0 }, layer: 'outer-frame' },
  ];

  const layers: IgmLayer[] = [
    { id: 'outer-frame', name: 'Outer Frame', visible: true, color: '#000000', segments: frameLines },
  ];
  if (horizontalBeziers.length > 0) {
    layers.push({
      id: 'horizontal-cuts',
      name: 'Horizontal Cuts',
      visible: true,
      color: '#1e3a5f',
      segments: horizontalBeziers,
    });
  }
  if (verticalBeziers.length > 0) {
    layers.push({
      id: 'vertical-cuts',
      name: 'Vertical Cuts',
      visible: true,
      color: '#1e3a5f',
      segments: verticalBeziers,
    });
  }

  const igm: IgmDocument = {
    version: 1,
    units: 'mm',
    executable: false,
    layers,
    bounds: computeBoundsFn(layers),
    metadata: {
      generator: 'jigsaw',
      rows,
      cols,
      seed,
    },
  };

  return {
    igm,
    suggestedFilename: `jigsaw-${rows}x${cols}-seed${seed}.svg`,
  };
}

export function createJigsawGenerator(
  computeBoundsFn: ComputeBoundsFn = fallbackComputeBounds,
): PluginGenerator<JigsawParams> {
  return {
    id: 'jigsaw',
    name: 'Jigsaw Puzzle',
    description:
      'Parametric interlocking jigsaw puzzle generator with first-class cubic Bezier tabs and deterministic seed.',
    category: 'Puzzles',
    params: JIGSAW_PARAMS,
    generate: (params): GeneratorResult => generateJigsaw(params, computeBoundsFn),
  };
}

export const jigsawGenerator: PluginGenerator<JigsawParams> = createJigsawGenerator();

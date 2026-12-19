import type {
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

export interface MitreBoxParams extends Record<string, unknown> {
  width: number;
  depth: number;
  height: number;
  materialThickness: number;
  tabWidth: number;
  kerf: number;
  lid: boolean;
}

export const MITRE_BOX_PARAMS: ParamField[] = [
  {
    name: 'width',
    label: 'Width (X)',
    type: 'number',
    defaultValue: 70,
    unit: 'mm',
    min: 10,
    max: 2000,
    step: 1,
    required: true,
    order: 1,
  },
  {
    name: 'depth',
    label: 'Depth (Y)',
    type: 'number',
    defaultValue: 50,
    unit: 'mm',
    min: 10,
    max: 2000,
    step: 1,
    required: true,
    order: 2,
  },
  {
    name: 'height',
    label: 'Height (Z)',
    type: 'number',
    defaultValue: 60,
    unit: 'mm',
    min: 10,
    max: 2000,
    step: 1,
    required: true,
    order: 3,
  },
  {
    name: 'materialThickness',
    label: 'Material Thickness',
    type: 'number',
    defaultValue: 4,
    unit: 'mm',
    min: 0.5,
    max: 50,
    step: 0.5,
    required: true,
    order: 4,
  },
  {
    name: 'tabWidth',
    label: 'Finger Tab Width',
    type: 'number',
    defaultValue: 10,
    unit: 'mm',
    min: 2,
    max: 200,
    step: 0.5,
    required: true,
    order: 5,
  },
  {
    name: 'kerf',
    label: 'Kerf Compensation',
    type: 'number',
    defaultValue: 0.1,
    unit: 'mm',
    min: 0,
    max: 2,
    step: 0.05,
    order: 6,
  },
  {
    name: 'lid',
    label: 'Include Lid',
    type: 'boolean',
    defaultValue: true,
    order: 7,
  },
];

type Point = [number, number];

/**
 * Generates points along a single finger-jointed edge from (x0, y0) to (x1, y1).
 * `outwardNormal` points away from the panel interior; `mode`:
 * - 'flat': straight edge
 * - 'tabs': fingers protrude outward by `thickness`
 * - 'slots': notches recede inward by `thickness`
 */
function buildFingerEdge(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  nx: number,
  ny: number,
  thickness: number,
  tabWidth: number,
  kerf: number,
  mode: 'flat' | 'tabs' | 'slots',
): Point[] {
  if (mode === 'flat') {
    return [[x1, y1]];
  }

  const dx = x1 - x0;
  const dy = y1 - y0;
  const length = Math.hypot(dx, dy);
  if (length <= thickness * 2.5) {
    return [[x1, y1]];
  }

  const ux = dx / length;
  const uy = dy / length;

  // Choose an odd number of segments >= 3 so corners are symmetric
  let segments = Math.max(3, Math.round(length / Math.max(2, tabWidth)));
  if (segments % 2 === 0) {
    segments += 1;
  }
  const segLen = length / segments;
  const halfKerf = kerf / 2;
  const depth = mode === 'tabs' ? thickness : -thickness;

  const pts: Point[] = [];
  for (let i = 0; i < segments; i++) {
    const isFeature = i % 2 === 1;
    const tStart = i * segLen;
    const tEnd = (i + 1) * segLen;

    if (isFeature) {
      // Kerf makes tabs slightly wider (+halfKerf each side) and slots slightly narrower (-halfKerf)
      const k = mode === 'tabs' ? -halfKerf : halfKerf;
      const a = Math.max(0, tStart + k);
      const b = Math.min(length, tEnd - k);

      pts.push([x0 + ux * a, y0 + uy * a]);
      pts.push([x0 + ux * a + nx * depth, y0 + uy * a + ny * depth]);
      pts.push([x0 + ux * b + nx * depth, y0 + uy * b + ny * depth]);
      pts.push([x0 + ux * b, y0 + uy * b]);
    }
  }
  pts.push([x1, y1]);
  return pts;
}

interface PanelSpec {
  id: string;
  label: string;
  ox: number;
  oy: number;
  w: number;
  h: number;
  top: 'flat' | 'tabs' | 'slots';
  right: 'flat' | 'tabs' | 'slots';
  bottom: 'flat' | 'tabs' | 'slots';
  left: 'flat' | 'tabs' | 'slots';
}

function buildPanelLayer(
  spec: PanelSpec,
  thickness: number,
  tabWidth: number,
  kerf: number,
): IgmLayer {
  const { ox, oy, w, h } = spec;
  const layerId = `panel-${spec.id}`;
  // Canonical CNC Y-up: bottom is oy, top is oy + h
  const pts: Point[] = [[ox, oy + h]];

  // Top edge: (ox, oy + h) -> (ox + w, oy + h), outward normal (0, +1)
  pts.push(...buildFingerEdge(ox, oy + h, ox + w, oy + h, 0, 1, thickness, tabWidth, kerf, spec.top));
  // Right edge: (ox + w, oy + h) -> (ox + w, oy), outward normal (+1, 0)
  pts.push(...buildFingerEdge(ox + w, oy + h, ox + w, oy, 1, 0, thickness, tabWidth, kerf, spec.right));
  // Bottom edge: (ox + w, oy) -> (ox, oy), outward normal (0, -1)
  pts.push(...buildFingerEdge(ox + w, oy, ox, oy, 0, -1, thickness, tabWidth, kerf, spec.bottom));
  // Left edge: (ox, oy) -> (ox, oy + h), outward normal (-1, 0)
  pts.push(...buildFingerEdge(ox, oy, ox, oy + h, -1, 0, thickness, tabWidth, kerf, spec.left));

  const segments: LineSegment[] = [];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 1e-6) continue;
    segments.push({
      id: `${layerId}-${segments.length}`,
      shapeId: layerId,
      type: 'line',
      kind: 'geometry',
      start: { x: a[0], y: a[1], z: 0 },
      end: { x: b[0], y: b[1], z: 0 },
      layer: layerId,
    });
  }

  return {
    id: layerId,
    name: spec.label,
    visible: true,
    color: '#000000',
    segments,
  };
}

export function generateMitreBox(
  rawParams: Partial<MitreBoxParams> = {},
  computeBoundsFn: ComputeBoundsFn = fallbackComputeBounds,
): GeneratorResult {
  const width = Math.max(10, Number(rawParams.width ?? 70));
  const depth = Math.max(10, Number(rawParams.depth ?? 50));
  const height = Math.max(10, Number(rawParams.height ?? 60));
  const thick = Math.max(0.5, Number(rawParams.materialThickness ?? 4));
  const tabWidth = Math.max(2, Number(rawParams.tabWidth ?? 10));
  const kerf = Math.max(0, Number(rawParams.kerf ?? 0.1));
  const lid = rawParams.lid !== undefined ? Boolean(rawParams.lid) : true;

  const gap = thick * 2 + 6;
  const topEdgeMode: 'flat' | 'slots' = lid ? 'slots' : 'flat';

  // Inner dimensions so outer assembled dimensions match width x depth x height
  const innerW = Math.max(thick * 2, width - thick * 2);
  const innerD = Math.max(thick * 2, depth - thick * 2);
  const innerH = Math.max(thick * 2, height - (lid ? thick * 2 : thick));

  const rowBottomY = 0;
  const rowMidY = innerD + gap;
  const rowTopY = innerD + gap + innerH + gap;

  const panels: PanelSpec[] = [
    // Top row: Front, Back
    {
      id: 'front',
      label: 'Front Panel',
      ox: 0,
      oy: rowTopY,
      w: innerW,
      h: innerH,
      top: topEdgeMode,
      right: 'tabs',
      bottom: 'slots',
      left: 'tabs',
    },
    {
      id: 'back',
      label: 'Back Panel',
      ox: innerW + gap,
      oy: rowTopY,
      w: innerW,
      h: innerH,
      top: topEdgeMode,
      right: 'tabs',
      bottom: 'slots',
      left: 'tabs',
    },
    // Middle row: Left, Right
    {
      id: 'left',
      label: 'Left Panel',
      ox: 0,
      oy: rowMidY,
      w: innerD,
      h: innerH,
      top: topEdgeMode,
      right: 'slots',
      bottom: 'slots',
      left: 'slots',
    },
    {
      id: 'right',
      label: 'Right Panel',
      ox: innerD + gap,
      oy: rowMidY,
      w: innerD,
      h: innerH,
      top: topEdgeMode,
      right: 'slots',
      bottom: 'slots',
      left: 'slots',
    },
    // Bottom row: Bottom (+ optional Lid)
    {
      id: 'bottom',
      label: 'Bottom Panel',
      ox: 0,
      oy: rowBottomY,
      w: innerW,
      h: innerD,
      top: 'tabs',
      right: 'tabs',
      bottom: 'tabs',
      left: 'tabs',
    },
  ];

  if (lid) {
    panels.push({
      id: 'lid',
      label: 'Lid Panel',
      ox: innerW + gap,
      oy: rowBottomY,
      w: innerW,
      h: innerD,
      top: 'tabs',
      right: 'tabs',
      bottom: 'tabs',
      left: 'tabs',
    });
  }

  const layers = panels.map((panel) => buildPanelLayer(panel, thick, tabWidth, kerf));
  const igm: IgmDocument = {
    version: 1,
    units: 'mm',
    executable: false,
    layers,
    bounds: computeBoundsFn(layers),
    metadata: {
      generator: 'mitre-box',
      width,
      depth,
      height,
      materialThickness: thick,
      lid,
    },
  };

  return {
    igm,
    suggestedFilename: `mitre-box-${width}x${depth}x${height}.svg`,
  };
}

export function createMitreBoxGenerator(
  computeBoundsFn: ComputeBoundsFn = fallbackComputeBounds,
): PluginGenerator<MitreBoxParams> {
  return {
    id: 'mitre-box',
    name: 'Mitre / Finger-Joint Box',
    description: 'Parametric finger-joint box panels with kerf compensation and optional lid.',
    category: 'Enclosures',
    params: MITRE_BOX_PARAMS,
    generate: (params): GeneratorResult => generateMitreBox(params, computeBoundsFn),
  };
}

export const mitreBoxGenerator: PluginGenerator<MitreBoxParams> = createMitreBoxGenerator();

import {
  computeBounds,
  igmToSvg,
  type ArcSegment,
  type IgmDocument,
  type IgmLayer,
  type IgmSegment,
  type LineSegment,
} from '@kmxcnc/igm';
import type { GeneratorResult, ParamField, PluginGenerator } from '@kmxcnc/plugin-sdk';
import { buildCenteredStrokeTextSegments } from './text-path.js';

export interface CipherWheelParams extends Record<string, unknown> {
  outerRadius: number;
  innerRadius: number;
  alphabet: string;
  rings: number;
  includeKeyCutout: boolean;
}

export const CIPHER_WHEEL_PARAMS: ParamField[] = [
  {
    name: 'outerRadius',
    label: 'Outer Radius',
    type: 'number',
    defaultValue: 80,
    unit: 'mm',
    min: 15,
    max: 500,
    step: 1,
    required: true,
    order: 1,
  },
  {
    name: 'innerRadius',
    label: 'Inner Radius',
    type: 'number',
    defaultValue: 45,
    unit: 'mm',
    min: 5,
    max: 450,
    step: 1,
    required: true,
    order: 2,
  },
  {
    name: 'alphabet',
    label: 'Alphabet / Symbols',
    type: 'string',
    defaultValue: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
    required: true,
    order: 3,
  },
  {
    name: 'rings',
    label: 'Number of Rings',
    type: 'number',
    defaultValue: 2,
    min: 1,
    max: 5,
    step: 1,
    order: 4,
  },
  {
    name: 'includeKeyCutout',
    label: 'Key Sector Cutout Mode',
    type: 'boolean',
    defaultValue: false,
    order: 5,
  },
];

/**
 * Converts clockwise dial angle (0° = 12 o'clock) into canonical CNC Y-up coordinates.
 */
function dialPolar(radius: number, angleDeg: number): { x: number; y: number } {
  const rad = ((90 - angleDeg) * Math.PI) / 180;
  return {
    x: radius * Math.cos(rad),
    y: radius * Math.sin(rad),
  };
}

function makeCircleArc(id: string, layer: string, radius: number): ArcSegment {
  return {
    id,
    type: 'arc',
    kind: 'geometry',
    start: { x: radius, y: 0, z: 0 },
    end: { x: radius, y: 0, z: 0 },
    center: { x: 0, y: 0, z: 0 },
    clockwise: false,
    plane: 'G17',
    layer,
  };
}

export function generateCipherWheel(
  rawParams: Partial<CipherWheelParams> = {},
): GeneratorResult {
  const outerRadius = Math.max(15, Number(rawParams.outerRadius ?? 80));
  const rawInner = Math.max(5, Number(rawParams.innerRadius ?? 45));
  const innerRadius = Math.min(rawInner, outerRadius - 8);
  const alphabetStr = String(rawParams.alphabet ?? 'ABCDEFGHIJKLMNOPQRSTUVWXYZ').trim();
  const letters = Array.from(alphabetStr.length >= 2 ? alphabetStr : 'ABCDEFGHIJKLMNOPQRSTUVWXYZ');
  const rings = Math.max(1, Math.min(5, Math.floor(Number(rawParams.rings ?? 2))));
  const includeKeyCutout = Boolean(rawParams.includeKeyCutout ?? false);

  const slices = letters.length;
  const sliceAngle = 360 / slices;
  const ringStep = (outerRadius - innerRadius) / rings;
  const pivotRadius = Math.max(2, Math.min(4, innerRadius * 0.15));

  const layers: IgmLayer[] = [];

  if (includeKeyCutout) {
    // Sector cutout: outer arc from sliceAngle -> 360° (CW), radial line in, inner arc 360° -> sliceAngle (CCW), radial line out
    const pOutStart = dialPolar(outerRadius, sliceAngle);
    const pOutEnd = dialPolar(outerRadius, 360);
    const pInEnd = dialPolar(innerRadius, 360);
    const pInStart = dialPolar(innerRadius, sliceAngle);

    const cutoutSegs: IgmSegment[] = [
      {
        id: 'cipher-key-cutout-outer-arc',
        shapeId: 'cipher-key-cutout',
        type: 'arc',
        kind: 'geometry',
        start: { x: pOutStart.x, y: pOutStart.y, z: 0 },
        end: { x: pOutEnd.x, y: pOutEnd.y, z: 0 },
        center: { x: 0, y: 0, z: 0 },
        clockwise: true,
        plane: 'G17',
        layer: 'cipher-key-cutout',
      },
      {
        id: 'cipher-key-cutout-radial-1',
        shapeId: 'cipher-key-cutout',
        type: 'line',
        kind: 'geometry',
        start: { x: pOutEnd.x, y: pOutEnd.y, z: 0 },
        end: { x: pInEnd.x, y: pInEnd.y, z: 0 },
        layer: 'cipher-key-cutout',
      },
      {
        id: 'cipher-key-cutout-inner-arc',
        shapeId: 'cipher-key-cutout',
        type: 'arc',
        kind: 'geometry',
        start: { x: pInEnd.x, y: pInEnd.y, z: 0 },
        end: { x: pInStart.x, y: pInStart.y, z: 0 },
        center: { x: 0, y: 0, z: 0 },
        clockwise: false,
        plane: 'G17',
        layer: 'cipher-key-cutout',
      },
      {
        id: 'cipher-key-cutout-radial-2',
        shapeId: 'cipher-key-cutout',
        type: 'line',
        kind: 'geometry',
        start: { x: pInStart.x, y: pInStart.y, z: 0 },
        end: { x: pOutStart.x, y: pOutStart.y, z: 0 },
        layer: 'cipher-key-cutout',
      },
    ];

    layers.push({
      id: 'cipher-key-cutout',
      name: 'Key Sector Cutout',
      visible: true,
      color: '#000000',
      segments: cutoutSegs,
    });
  } else {
    // Concentric ring dividers (inner rings; outer perimeter goes on cipher-cut)
    const ringSegs: ArcSegment[] = [];
    for (let rIdx = 0; rIdx < rings; rIdx++) {
      const r = innerRadius + rIdx * ringStep;
      ringSegs.push(makeCircleArc(`cipher-ring-${rIdx}`, 'cipher-rings', r));
    }
    layers.push({
      id: 'cipher-rings',
      name: 'Dial Rings',
      visible: true,
      color: '#334155',
      segments: ringSegs,
    });

    // Radial spokes
    const spokeSegs: LineSegment[] = [];
    for (let i = 0; i < slices; i++) {
      const angle = i * sliceAngle;
      const pIn = dialPolar(innerRadius, angle);
      const pOut = dialPolar(outerRadius, angle);
      spokeSegs.push({
        id: `cipher-spoke-${i}`,
        type: 'line',
        kind: 'geometry',
        start: { x: pIn.x, y: pIn.y, z: 0 },
        end: { x: pOut.x, y: pOut.y, z: 0 },
        layer: 'cipher-spokes',
      });
    }
    layers.push({
      id: 'cipher-spokes',
      name: 'Radial Spokes',
      visible: true,
      color: '#446688',
      segments: spokeSegs,
    });

    // Vector-stroked ring labels (machinable / laser-engravable single-line strokes)
    const labelSegs: LineSegment[] = [];
    for (let rIdx = 0; rIdx < rings; rIdx++) {
      const labelRadius = outerRadius - (rIdx + 0.5) * ringStep;
      const fontSize = Math.max(
        3,
        Math.min(ringStep * 0.52, (2 * Math.PI * labelRadius) / (slices * 1.5)),
      );
      for (let i = 0; i < slices; i++) {
        const textAngle = i * sliceAngle + sliceAngle / 2;
        const pos = dialPolar(labelRadius, textAngle);
        const label =
          rIdx === 0 ? letters[i]! : String(((i + rIdx * 7) % slices) + 1);
        const rotRad = (-textAngle * Math.PI) / 180;
        labelSegs.push(
          ...buildCenteredStrokeTextSegments(
            label,
            pos.x,
            pos.y,
            fontSize,
            rotRad,
            'cipher-labels',
            `cipher-label-${rIdx}-${i}`,
          ),
        );
      }
    }
    layers.push({
      id: 'cipher-labels',
      name: 'Engraved Labels',
      visible: true,
      color: '#0f172a',
      segments: labelSegs,
    });
  }

  // Center pivot hole & outer perimeter cut
  layers.push({
    id: 'cipher-cut',
    name: 'Outer & Pivot Cut',
    visible: true,
    color: '#000000',
    segments: [
      makeCircleArc('cipher-pivot', 'cipher-cut', pivotRadius),
      makeCircleArc('cipher-outer-cut', 'cipher-cut', outerRadius),
    ],
  });

  const igm: IgmDocument = {
    version: 1,
    units: 'mm',
    executable: false,
    layers,
    bounds: computeBounds(layers),
    metadata: {
      generator: 'cipher-wheel',
      outerRadius,
      innerRadius,
      rings,
      includeKeyCutout,
    },
  };

  const svg = igmToSvg(igm, {
    padding: 4,
    layerStyles: {
      'cipher-rings': { stroke: '#000000', strokeWidth: 0.2 },
      'cipher-spokes': { stroke: '#446688', strokeWidth: 0.15 },
      'cipher-labels': { stroke: '#0f172a', strokeWidth: 0.22 },
      'cipher-key-cutout': { stroke: '#000000', strokeWidth: 0.25 },
      'cipher-cut': { stroke: '#000000', strokeWidth: 0.3 },
    },
  });

  return {
    svg,
    igm,
    suggestedFilename: `cipher-wheel-r${outerRadius}.svg`,
  };
}

export function generateCipherWheelSvg(rawParams: Partial<CipherWheelParams> = {}): string {
  return generateCipherWheel(rawParams).svg;
}

export const cipherWheelGenerator: PluginGenerator<CipherWheelParams> = {
  id: 'cipher-wheel',
  name: 'Cipher Wheel',
  description:
    'Parametric circular cipher wheel with customizable alphabet, rings, vector-engraved labels, and optional key cutout.',
  category: 'Puzzles & Games',
  params: CIPHER_WHEEL_PARAMS,
  generate: (params): GeneratorResult => generateCipherWheel(params),
};

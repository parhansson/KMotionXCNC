import type { ArcSegment, IgmDocument, IgmLayer, LineSegment } from '@kmxcnc/igm';
import type {
  GeneratorResult,
  KmxExternalPluginSdk,
  KmxPlugin,
  ParamField,
} from '@kmxcnc/plugin-sdk';

export interface CipherWheelParams extends Record<string, unknown> {
  outerRadius: number;
  innerRadius: number;
  alphabet: string;
  rings: number;
  includeKeyCutout: boolean;
}

const CIPHER_WHEEL_PARAMS: ParamField[] = [
  {
    name: 'outerRadius',
    label: 'Outer Radius',
    type: 'number',
    defaultValue: 80,
    unit: 'mm',
    min: 15,
    max: 500,
    step: 1,
  },
  {
    name: 'innerRadius',
    label: 'Inner Radius',
    type: 'number',
    defaultValue: 28,
    unit: 'mm',
    min: 5,
    max: 400,
    step: 1,
  },
  {
    name: 'alphabet',
    label: 'Alphabet / Symbols',
    type: 'string',
    defaultValue: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  },
  {
    name: 'rings',
    label: 'Concentric Rings',
    type: 'number',
    defaultValue: 2,
    min: 1,
    max: 6,
    step: 1,
  },
  {
    name: 'includeKeyCutout',
    label: 'Key Sector Cutout Mode',
    type: 'boolean',
    defaultValue: false,
  },
];

function dialPolar(r: number, angleDeg: number): { x: number; y: number } {
  const rad = ((90 - angleDeg) * Math.PI) / 180;
  return { x: r * Math.cos(rad), y: r * Math.sin(rad) };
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
    plane: 'XY',
    layer,
  };
}

export default function createPlugin(sdk: KmxExternalPluginSdk): KmxPlugin {
  const { computeBounds, igmToSvg, buildCenteredStrokeTextSegments } = sdk.igm;

  return {
    id: 'cipher-wheel',
    name: 'Cipher Wheel',
    version: '1.0.0',
    description: 'Standalone external ESM generator plugin for KMotionXCNC (built from TypeScript).',
    generators: [
      {
        id: 'cipher-wheel',
        name: 'Cipher Wheel',
        description: 'Parametric circular cipher wheel loaded lazily from an external ESM plugin.',
        category: 'External Plugins',
        params: CIPHER_WHEEL_PARAMS,
        generate(params: Record<string, unknown>): GeneratorResult {
          const outerRadius = Math.max(15, Number(params.outerRadius) || 80);
          const innerRadius = Math.max(
            5,
            Math.min(outerRadius - 8, Number(params.innerRadius) || 28),
          );
          const rawAlphabet = String(params.alphabet ?? 'ABCDEFGHIJKLMNOPQRSTUVWXYZ').trim();
          const letters = Array.from(rawAlphabet.length >= 4 ? rawAlphabet : 'ABCDEFGHIJKLMNOPQRSTUVWXYZ');
          const slices = letters.length;
          const rings = Math.max(1, Math.min(6, Math.round(Number(params.rings) || 2)));
          const includeKeyCutout = Boolean(params.includeKeyCutout);

          const pivotRadius = Math.max(2, Math.min(innerRadius * 0.35, 6));
          const ringStep = (outerRadius - innerRadius) / rings;
          const sliceAngle = 360 / slices;
          const layers: IgmLayer[] = [];

          if (includeKeyCutout) {
            const pOutStart = dialPolar(outerRadius - 2, 0);
            const pOutEnd = dialPolar(outerRadius - 2, sliceAngle);
            const pInEnd = dialPolar(innerRadius + 2, sliceAngle);
            const pInStart = dialPolar(innerRadius + 2, 0);
            layers.push({
              id: 'cipher-key-cutout',
              name: 'Key Sector Cutout',
              visible: true,
              color: '#000000',
              segments: [
                {
                  id: 'cipher-cut-outer',
                  type: 'arc',
                  kind: 'geometry',
                  start: { x: pOutStart.x, y: pOutStart.y, z: 0 },
                  end: { x: pOutEnd.x, y: pOutEnd.y, z: 0 },
                  center: { x: 0, y: 0, z: 0 },
                  clockwise: true,
                  plane: 'XY',
                  layer: 'cipher-key-cutout',
                },
                {
                  id: 'cipher-cut-side1',
                  type: 'line',
                  kind: 'geometry',
                  start: { x: pOutEnd.x, y: pOutEnd.y, z: 0 },
                  end: { x: pInEnd.x, y: pInEnd.y, z: 0 },
                  layer: 'cipher-key-cutout',
                },
                {
                  id: 'cipher-cut-inner',
                  type: 'arc',
                  kind: 'geometry',
                  start: { x: pInEnd.x, y: pInEnd.y, z: 0 },
                  end: { x: pInStart.x, y: pInStart.y, z: 0 },
                  center: { x: 0, y: 0, z: 0 },
                  clockwise: false,
                  plane: 'XY',
                  layer: 'cipher-key-cutout',
                },
                {
                  id: 'cipher-cut-side2',
                  type: 'line',
                  kind: 'geometry',
                  start: { x: pInStart.x, y: pInStart.y, z: 0 },
                  end: { x: pOutStart.x, y: pOutStart.y, z: 0 },
                  layer: 'cipher-key-cutout',
                },
              ],
            });
          } else {
            const ringSegs: ArcSegment[] = [];
            for (let rIdx = 0; rIdx < rings; rIdx++) {
              ringSegs.push(
                makeCircleArc(`cipher-ring-${rIdx}`, 'cipher-rings', innerRadius + rIdx * ringStep),
              );
            }
            layers.push({
              id: 'cipher-rings',
              name: 'Dial Rings',
              visible: true,
              color: '#334155',
              segments: ringSegs,
            });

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

            // Vector-stroked ring labels (single-line CNC/laser engravable strokes via sdk.igm)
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

          layers.push({
            id: 'cipher-cut',
            name: 'Outer & Pivot Cut',
            visible: true,
            color: '#000000',
            segments: [
              makeCircleArc('cipher-pivot', 'cipher-cut', pivotRadius),
              makeCircleArc('cipher-outer', 'cipher-cut', outerRadius),
            ],
          });

          const igm: IgmDocument = {
            version: 1,
            units: 'mm',
            executable: false,
            layers,
            bounds: computeBounds(layers),
          };

          return {
            svg: igmToSvg(igm),
            igm,
            suggestedFilename: `cipher-wheel-r${outerRadius}.svg`,
          };
        },
      },
    ],
  };
}

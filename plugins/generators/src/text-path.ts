import * as opentype from 'opentype.js';
import {
  STROKE_GLYPHS,
  buildCenteredStrokeTextSegments,
  computeBounds,
  igmToSvg,
  type BezierSegment,
  type GlyphStrokes,
  type IgmDocument,
  type IgmLayer,
  type IgmSegment,
  type LineSegment,
} from '@kmxcnc/igm';

export { STROKE_GLYPHS, buildCenteredStrokeTextSegments, type GlyphStrokes };
import type {
  GeneratorOptions,
  GeneratorResult,
  ParamField,
  PluginGenerator,
} from '@kmxcnc/plugin-sdk';

export interface TextPathParams extends Record<string, unknown> {
  text: string;
  fontSize: number;
  letterSpacing: number;
  lineHeight: number;
  fontStyle: string;
}

export const TEXT_PATH_PARAMS: ParamField[] = [
  {
    name: 'text',
    label: 'Text',
    type: 'textarea',
    defaultValue: 'KMXCNC',
    placeholder: 'Enter text to vectorize',
    required: true,
    order: 1,
  },
  {
    name: 'fontSize',
    label: 'Font Size',
    type: 'number',
    defaultValue: 20,
    unit: 'mm',
    min: 2,
    max: 500,
    step: 1,
    required: true,
    order: 2,
  },
  {
    name: 'letterSpacing',
    label: 'Letter Spacing',
    type: 'number',
    defaultValue: 2,
    unit: 'mm',
    min: 0,
    max: 100,
    step: 0.5,
    order: 3,
  },
  {
    name: 'lineHeight',
    label: 'Line Height Multiplier',
    type: 'number',
    defaultValue: 1.35,
    min: 0.8,
    max: 3,
    step: 0.05,
    order: 4,
  },
  {
    name: 'fontStyle',
    label: 'Font Mode',
    type: 'select',
    defaultValue: 'stroke',
    options: [
      { value: 'stroke', label: 'Built-in Single-Line Vector Stroke' },
      { value: 'opentype', label: 'Loaded OpenType Font (with fallback)' },
    ],
    order: 5,
  },
];



function buildStrokeIgm(
  text: string,
  fontSize: number,
  letterSpacing: number,
  lineHeight: number,
): IgmDocument {
  const lines = text.split(/\r?\n/);
  const scale = fontSize / 10;
  const charW = 6 * scale;
  const stepX = charW + letterSpacing;
  const stepY = fontSize * lineHeight;

  const segments: LineSegment[] = [];
  const layerId = 'text-path';

  lines.forEach((line, lineIdx) => {
    const baseY = (lines.length - 1 - lineIdx) * stepY;
    Array.from(line).forEach((rawChar, charIdx) => {
      const upper = rawChar.toUpperCase();
      const strokes = STROKE_GLYPHS[upper] ?? STROKE_GLYPHS['?'] ?? [];
      const baseX = charIdx * stepX;
      for (const poly of strokes) {
        if (poly.length < 2) continue;
        for (let ptIdx = 1; ptIdx < poly.length; ptIdx++) {
          const [gx0, gy0] = poly[ptIdx - 1]!;
          const [gx1, gy1] = poly[ptIdx]!;
          segments.push({
            id: `text-${lineIdx}-${charIdx}-${segments.length}`,
            type: 'line',
            kind: 'geometry',
            start: { x: baseX + gx0 * scale, y: baseY + (10 - gy0) * scale, z: 0 },
            end: { x: baseX + gx1 * scale, y: baseY + (10 - gy1) * scale, z: 0 },
            layer: layerId,
          });
        }
      }
    });
  });

  const layers: IgmLayer[] = [
    {
      id: layerId,
      name: 'Text Path',
      visible: true,
      color: '#000000',
      segments,
    },
  ];

  return {
    version: 1,
    units: 'mm',
    executable: false,
    layers,
    bounds: computeBounds(layers),
    metadata: { generator: 'text-path', mode: 'stroke' },
  };
}

function buildOpenTypeIgm(
  text: string,
  fontSize: number,
  letterSpacing: number,
  lineHeight: number,
  fontBuffer: ArrayBuffer,
): IgmDocument {
  const font = opentype.parse(fontBuffer);
  const lines = text.split(/\r?\n/);
  const stepY = fontSize * lineHeight;
  const layers: IgmLayer[] = [];

  lines.forEach((line, idx) => {
    const layerId = `text-line-${idx + 1}`;
    const baselineY = idx * stepY;
    const path = font.getPath(line, 0, baselineY, fontSize, {
      letterSpacing: letterSpacing / Math.max(1, fontSize),
    });

    const segments: IgmSegment[] = [];
    let curX = 0;
    let curY = 0;
    let startX = 0;
    let startY = 0;

    for (const cmd of path.commands) {
      if (cmd.type === 'M') {
        curX = cmd.x;
        curY = -cmd.y;
        startX = curX;
        startY = curY;
      } else if (cmd.type === 'L') {
        const nx = cmd.x;
        const ny = -cmd.y;
        segments.push({
          id: `${layerId}-${segments.length}`,
          type: 'line',
          kind: 'geometry',
          start: { x: curX, y: curY, z: 0 },
          end: { x: nx, y: ny, z: 0 },
          layer: layerId,
        });
        curX = nx;
        curY = ny;
      } else if (cmd.type === 'C') {
        const nx = cmd.x;
        const ny = -cmd.y;
        const seg: BezierSegment = {
          id: `${layerId}-${segments.length}`,
          type: 'bezier',
          kind: 'geometry',
          start: { x: curX, y: curY, z: 0 },
          cp1: { x: cmd.x1, y: -cmd.y1, z: 0 },
          cp2: { x: cmd.x2, y: -cmd.y2, z: 0 },
          end: { x: nx, y: ny, z: 0 },
          layer: layerId,
        };
        segments.push(seg);
        curX = nx;
        curY = ny;
      } else if (cmd.type === 'Q') {
        // Exact degree elevation from quadratic (cur, q, end) to cubic Bezier
        const qx = cmd.x1;
        const qy = -cmd.y1;
        const nx = cmd.x;
        const ny = -cmd.y;
        const seg: BezierSegment = {
          id: `${layerId}-${segments.length}`,
          type: 'bezier',
          kind: 'geometry',
          start: { x: curX, y: curY, z: 0 },
          cp1: { x: curX + (2 / 3) * (qx - curX), y: curY + (2 / 3) * (qy - curY), z: 0 },
          cp2: { x: nx + (2 / 3) * (qx - nx), y: ny + (2 / 3) * (qy - ny), z: 0 },
          end: { x: nx, y: ny, z: 0 },
          layer: layerId,
        };
        segments.push(seg);
        curX = nx;
        curY = ny;
      } else if (cmd.type === 'Z') {
        if (Math.hypot(startX - curX, startY - curY) > 1e-6) {
          segments.push({
            id: `${layerId}-${segments.length}`,
            type: 'line',
            kind: 'geometry',
            start: { x: curX, y: curY, z: 0 },
            end: { x: startX, y: startY, z: 0 },
            layer: layerId,
          });
        }
        curX = startX;
        curY = startY;
      }
    }

    if (segments.length > 0) {
      layers.push({
        id: layerId,
        name: `Text Line ${idx + 1}`,
        visible: true,
        color: '#000000',
        segments,
      });
    }
  });

  return {
    version: 1,
    units: 'mm',
    executable: false,
    layers,
    bounds: computeBounds(layers),
    metadata: { generator: 'text-path', mode: 'opentype' },
  };
}

export function generateTextPath(
  rawParams: Partial<TextPathParams> = {},
  options?: GeneratorOptions,
): GeneratorResult {
  const text = String(rawParams.text ?? 'KMXCNC');
  const fontSize = Math.max(2, Number(rawParams.fontSize ?? 20));
  const letterSpacing = Math.max(0, Number(rawParams.letterSpacing ?? 2));
  const lineHeight = Math.max(0.8, Number(rawParams.lineHeight ?? 1.35));

  const igm =
    options?.fontBuffer && options.fontBuffer.byteLength > 0
      ? buildOpenTypeIgm(text, fontSize, letterSpacing, lineHeight, options.fontBuffer)
      : buildStrokeIgm(text, fontSize, letterSpacing, lineHeight);

  const svg = igmToSvg(igm, {
    padding: Math.max(2, fontSize * 0.25),
    strokeWidth: 0.25,
  });

  return {
    svg,
    igm,
    suggestedFilename: 'text-path.svg',
  };
}

export function generateTextPathSvg(
  rawParams: Partial<TextPathParams> = {},
  options?: GeneratorOptions,
): string {
  return generateTextPath(rawParams, options).svg;
}

export const textPathGenerator: PluginGenerator<TextPathParams> = {
  id: 'text-path',
  name: 'Text Path',
  description:
    'Vector text generator with built-in single-line stroke font and OpenType (.ttf/.otf) cubic Bezier path extraction.',
  category: 'Typography',
  params: TEXT_PATH_PARAMS,
  generate: (params, options): GeneratorResult => generateTextPath(params, options),
};

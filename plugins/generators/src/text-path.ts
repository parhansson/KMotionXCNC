import * as opentype from 'opentype.js';
import {
  computeBounds,
  igmToSvg,
  type BezierSegment,
  type IgmDocument,
  type IgmLayer,
  type IgmSegment,
  type LineSegment,
} from '@kmxcnc/igm';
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

/**
 * Minimal Hershey-inspired single-line vector glyphs on a normalized 0..6 (X) x 0..10 (Y, top=0, bottom=10) grid.
 * Each glyph is a list of polylines (arrays of [x, y] coordinates).
 */
export type GlyphStrokes = ReadonlyArray<ReadonlyArray<readonly [number, number]>>;

export const STROKE_GLYPHS: Record<string, GlyphStrokes> = {
  A: [[[0, 10], [3, 0], [6, 10]], [[1, 6.5], [5, 6.5]]],
  B: [[[0, 10], [0, 0], [4, 0], [5.5, 1.5], [5.5, 3.5], [4, 5], [0, 5]], [[4, 5], [6, 6.5], [6, 8.5], [4, 10], [0, 10]]],
  C: [[[6, 2], [4.5, 0], [1.5, 0], [0, 2], [0, 8], [1.5, 10], [4.5, 10], [6, 8]]],
  D: [[[0, 10], [0, 0], [3.5, 0], [6, 2.5], [6, 7.5], [3.5, 10], [0, 10]]],
  E: [[[6, 0], [0, 0], [0, 10], [6, 10]], [[0, 5], [4.5, 5]]],
  F: [[[6, 0], [0, 0], [0, 10]], [[0, 5], [4.5, 5]]],
  G: [[[6, 2], [4.5, 0], [1.5, 0], [0, 2], [0, 8], [1.5, 10], [4.5, 10], [6, 8], [6, 5.5], [3.5, 5.5]]],
  H: [[[0, 0], [0, 10]], [[6, 0], [6, 10]], [[0, 5], [6, 5]]],
  I: [[[1.5, 0], [4.5, 0]], [[3, 0], [3, 10]], [[1.5, 10], [4.5, 10]]],
  J: [[[1, 0], [5.5, 0]], [[4.5, 0], [4.5, 8], [3, 10], [1, 10], [0, 8.5]]],
  K: [[[0, 0], [0, 10]], [[6, 0], [0, 5.5]], [[1.8, 4], [6, 10]]],
  L: [[[0, 0], [0, 10], [6, 10]]],
  M: [[[0, 10], [0, 0], [3, 5.5], [6, 0], [6, 10]]],
  N: [[[0, 10], [0, 0], [6, 10], [6, 0]]],
  O: [[[1.5, 0], [4.5, 0], [6, 2], [6, 8], [4.5, 10], [1.5, 10], [0, 8], [0, 2], [1.5, 0]]],
  P: [[[0, 10], [0, 0], [4.5, 0], [6, 1.5], [6, 4], [4.5, 5.5], [0, 5.5]]],
  Q: [[[1.5, 0], [4.5, 0], [6, 2], [6, 8], [4.5, 10], [1.5, 10], [0, 8], [0, 2], [1.5, 0]], [[3.5, 7], [6, 10.5]]],
  R: [[[0, 10], [0, 0], [4.5, 0], [6, 1.5], [6, 4], [4.5, 5.5], [0, 5.5]], [[3, 5.5], [6, 10]]],
  S: [[[6, 1.8], [4.5, 0], [1.5, 0], [0, 1.8], [0, 3.5], [1.5, 4.8], [4.5, 5.4], [6, 6.8], [6, 8.5], [4.5, 10], [1.5, 10], [0, 8.2]]],
  T: [[[0, 0], [6, 0]], [[3, 0], [3, 10]]],
  U: [[[0, 0], [0, 8], [1.5, 10], [4.5, 10], [6, 8], [6, 0]]],
  V: [[[0, 0], [3, 10], [6, 0]]],
  W: [[[0, 0], [1.2, 10], [3, 4.5], [4.8, 10], [6, 0]]],
  X: [[[0, 0], [6, 10]], [[6, 0], [0, 10]]],
  Y: [[[0, 0], [3, 5], [6, 0]], [[3, 5], [3, 10]]],
  Z: [[[0, 0], [6, 0], [0, 10], [6, 10]]],
  Å: [[[0, 10], [3, 1], [6, 10]], [[1, 6.8], [5, 6.8]], [[2.3, -1.2], [3.7, -1.2], [3.7, 0.2], [2.3, 0.2], [2.3, -1.2]]],
  Ä: [[[0, 10], [3, 1], [6, 10]], [[1, 6.8], [5, 6.8]], [[1.5, -1], [1.5, 0]], [[4.5, -1], [4.5, 0]]],
  Ö: [[[1.5, 1], [4.5, 1], [6, 2.5], [6, 8.5], [4.5, 10], [1.5, 10], [0, 8.5], [0, 2.5], [1.5, 1]], [[1.5, -1], [1.5, 0]], [[4.5, -1], [4.5, 0]]],
  '0': [[[1.5, 0], [4.5, 0], [6, 2], [6, 8], [4.5, 10], [1.5, 10], [0, 8], [0, 2], [1.5, 0]], [[1, 8.5], [5, 1.5]]],
  '1': [[[1.5, 2], [3.5, 0], [3.5, 10]], [[1.5, 10], [5.5, 10]]],
  '2': [[[0, 2], [1.5, 0], [4.5, 0], [6, 2], [6, 4], [0, 10], [6, 10]]],
  '3': [[[0, 1.5], [1.5, 0], [4.5, 0], [6, 1.8], [6, 3.5], [4.2, 5], [2, 5]], [[4.2, 5], [6, 6.5], [6, 8.2], [4.5, 10], [1.5, 10], [0, 8.5]]],
  '4': [[[4.5, 10], [4.5, 0], [0, 6.5], [6, 6.5]]],
  '5': [[[6, 0], [0.5, 0], [0.2, 4.5], [4.5, 4.5], [6, 6], [6, 8.2], [4.5, 10], [1.5, 10], [0, 8.5]]],
  '6': [[[5.5, 1.5], [4, 0], [1.5, 0], [0, 2], [0, 8], [1.5, 10], [4.5, 10], [6, 8.2], [6, 6], [4.5, 4.5], [1.5, 4.5], [0, 6]]],
  '7': [[[0, 0], [6, 0], [2, 10]]],
  '8': [[[1.5, 5], [0, 3.5], [0, 1.5], [1.5, 0], [4.5, 0], [6, 1.5], [6, 3.5], [4.5, 5], [1.5, 5], [0, 6.5], [0, 8.5], [1.5, 10], [4.5, 10], [6, 8.5], [6, 6.5], [4.5, 5]]],
  '9': [[[6, 4], [4.5, 5.5], [1.5, 5.5], [0, 4], [0, 1.8], [1.5, 0], [4.5, 0], [6, 1.8], [6, 8], [4.5, 10], [1.5, 10], [0.5, 8.8]]],
  '-': [[[1, 5], [5, 5]]],
  '_': [[[0, 10], [6, 10]]],
  '.': [[[2.5, 9], [3.5, 9], [3.5, 10], [2.5, 10], [2.5, 9]]],
  ',': [[[3.5, 9], [2.5, 11]]],
  ':': [[[3, 3], [3, 4]], [[3, 8], [3, 9]]],
  '!': [[[3, 0], [3, 7]], [[3, 9], [3, 10]]],
  '?': [[[0.5, 2], [2, 0], [4.5, 0], [6, 1.5], [6, 3.5], [3, 5.5], [3, 7]], [[3, 9], [3, 10]]],
  '/': [[[0.5, 10], [5.5, 0]]],
  '+': [[[3, 2], [3, 8]], [[0.5, 5], [5.5, 5]]],
  ' ': [],
};

/**
 * Generates centered, rotated single-line vector stroke segments (CNC Y-up) for
 * a short label string (e.g., dial engravings on a cipher wheel).
 */
export function buildCenteredStrokeTextSegments(
  text: string,
  cx: number,
  cy: number,
  fontSize: number,
  rotationRad: number,
  layer: string,
  idPrefix: string,
): LineSegment[] {
  const chars = Array.from(text);
  if (chars.length === 0) return [];

  const scale = fontSize / 10;
  const charW = 6 * scale;
  const gap = 1.6 * scale;
  const totalW = chars.length * charW + Math.max(0, chars.length - 1) * gap;
  const cosR = Math.cos(rotationRad);
  const sinR = Math.sin(rotationRad);

  const segments: LineSegment[] = [];
  chars.forEach((rawChar, charIdx) => {
    const upper = rawChar.toUpperCase();
    const strokes = STROKE_GLYPHS[upper] ?? STROKE_GLYPHS['?'] ?? [];
    const charOffsetX = -totalW / 2 + charIdx * (charW + gap);

    for (const poly of strokes) {
      if (poly.length < 2) continue;
      for (let ptIdx = 1; ptIdx < poly.length; ptIdx++) {
        const [gx0, gy0] = poly[ptIdx - 1]!;
        const [gx1, gy1] = poly[ptIdx]!;
        const lx0 = charOffsetX + gx0 * scale;
        const ly0 = (5 - gy0) * scale;
        const lx1 = charOffsetX + gx1 * scale;
        const ly1 = (5 - gy1) * scale;

        segments.push({
          id: `${idPrefix}-${segments.length}`,
          type: 'line',
          kind: 'geometry',
          start: {
            x: cx + lx0 * cosR - ly0 * sinR,
            y: cy + lx0 * sinR + ly0 * cosR,
            z: 0,
          },
          end: {
            x: cx + lx1 * cosR - ly1 * sinR,
            y: cy + lx1 * sinR + ly1 * cosR,
            z: 0,
          },
          layer,
        });
      }
    }
  });

  return segments;
}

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

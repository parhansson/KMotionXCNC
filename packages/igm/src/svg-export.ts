import { computeBounds, getArcGeometry } from './bounds';
import { sampleSpline } from './curves';
import type { IgmDocument, IgmLayer, IgmSegment } from './types';

export interface IgmToSvgLayerStyle {
  stroke?: string;
  fill?: string;
  strokeWidth?: number;
}

export interface IgmToSvgOptions {
  /** Padding around the geometry in mm (default: 4). */
  padding?: number;
  /** Default stroke width in mm (default: 0.3). */
  strokeWidth?: number;
  /** Only render visible layers (default: true). */
  visibleOnly?: boolean;
  /** Include rapid moves (default: false). */
  includeRapids?: boolean;
  /** Fallback stroke color when layer.color is not set (default: '#000000'). */
  defaultStroke?: string;
  /** Optional per-layer style overrides keyed by layer.id. */
  layerStyles?: Record<string, IgmToSvgLayerStyle>;
  /** Chord tolerance in mm when rendering splines to SVG paths (default: 0.05). */
  splineToleranceMm?: number;
}

function fmt(n: number): string {
  return Number(n.toFixed(3)).toString();
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function isNear(ax: number, ay: number, bx: number, by: number, eps = 1e-3): boolean {
  return Math.hypot(ax - bx, ay - by) <= eps;
}

function renderLayerToSvg(
  layer: IgmLayer,
  toSvgX: (x: number) => number,
  toSvgY: (y: number) => number,
  options: Required<
    Pick<IgmToSvgOptions, 'strokeWidth' | 'includeRapids' | 'defaultStroke' | 'splineToleranceMm'>
  > & { layerStyles?: Record<string, IgmToSvgLayerStyle> },
): string {
  const style = options.layerStyles?.[layer.id];
  const stroke = style?.stroke ?? layer.color ?? options.defaultStroke;
  const fill = style?.fill ?? 'none';
  const strokeWidth = style?.strokeWidth ?? options.strokeWidth;

  const elements: string[] = [];
  let pathParts: string[] = [];
  let pathId: string | undefined;
  let pathIdMixed = false;
  let curX = Number.NaN;
  let curY = Number.NaN;
  let subpathStartX = Number.NaN;
  let subpathStartY = Number.NaN;

  const trackPathId = (candidate?: string) => {
    if (!candidate) {
      if (pathId !== undefined) pathIdMixed = true;
      return;
    }
    if (pathId === undefined && !pathIdMixed) {
      pathId = candidate;
    } else if (pathId !== candidate) {
      pathIdMixed = true;
      pathId = undefined;
    }
  };

  const flushPath = () => {
    if (pathParts.length === 0) return;
    const idAttr = pathId ? ` id="${escapeXml(pathId)}"` : '';
    elements.push(
      `    <path${idAttr} d="${pathParts.join(' ')}" fill="${escapeXml(fill)}" stroke="${escapeXml(stroke)}" stroke-width="${fmt(strokeWidth)}" />`,
    );
    pathParts = [];
    pathId = undefined;
    pathIdMixed = false;
    curX = Number.NaN;
    curY = Number.NaN;
    subpathStartX = Number.NaN;
    subpathStartY = Number.NaN;
  };

  const ensureMoveTo = (x: number, y: number) => {
    if (!Number.isFinite(curX) || !isNear(curX, curY, x, y)) {
      pathParts.push(`M${fmt(x)} ${fmt(y)}`);
      subpathStartX = x;
      subpathStartY = y;
    }
  };

  for (const seg of layer.segments) {
    if (!options.includeRapids && seg.kind === 'rapid') {
      continue;
    }

    if (seg.type === 'arc') {
      const { radius, sweep } = getArcGeometry(seg);
      // Full 360° circle -> emit a clean <circle> element
      if (Math.abs(Math.abs(sweep) - 2 * Math.PI) < 1e-3 && radius > 1e-6) {
        flushPath();
        const cx = toSvgX(seg.center.x);
        const cy = toSvgY(seg.center.y);
        elements.push(
          `    <circle${seg.id ? ` id="${escapeXml(seg.id)}"` : ''} cx="${fmt(cx)}" cy="${fmt(cy)}" r="${fmt(radius)}" fill="${escapeXml(fill)}" stroke="${escapeXml(stroke)}" stroke-width="${fmt(strokeWidth)}" />`,
        );
        continue;
      }

      const sx = toSvgX(seg.start.x);
      const sy = toSvgY(seg.start.y);
      const ex = toSvgX(seg.end.x);
      const ey = toSvgY(seg.end.y);
      ensureMoveTo(sx, sy);

      const largeArcFlag = Math.abs(sweep) > Math.PI ? '1' : '0';
      // CNC Y-up CW maps to SVG Y-down CCW (sweepFlag = 0), and CNC CCW maps to SVG CW (sweepFlag = 1)
      const sweepFlag = seg.clockwise ? '0' : '1';
      pathParts.push(`A${fmt(radius)} ${fmt(radius)} 0 ${largeArcFlag} ${sweepFlag} ${fmt(ex)} ${fmt(ey)}`);
      curX = ex;
      curY = ey;
    } else if (seg.type === 'line') {
      const sx = toSvgX(seg.start.x);
      const sy = toSvgY(seg.start.y);
      const ex = toSvgX(seg.end.x);
      const ey = toSvgY(seg.end.y);
      ensureMoveTo(sx, sy);
      trackPathId(seg.shapeId);
      if (isNear(ex, ey, subpathStartX, subpathStartY) && pathParts.length >= 2) {
        pathParts.push('Z');
        curX = Number.NaN;
        curY = Number.NaN;
      } else {
        pathParts.push(`L${fmt(ex)} ${fmt(ey)}`);
        curX = ex;
        curY = ey;
      }
    } else if (seg.type === 'bezier') {
      const sx = toSvgX(seg.start.x);
      const sy = toSvgY(seg.start.y);
      const c1x = toSvgX(seg.cp1.x);
      const c1y = toSvgY(seg.cp1.y);
      const c2x = toSvgX(seg.cp2.x);
      const c2y = toSvgY(seg.cp2.y);
      const ex = toSvgX(seg.end.x);
      const ey = toSvgY(seg.end.y);
      ensureMoveTo(sx, sy);
      trackPathId(seg.shapeId);
      pathParts.push(`C${fmt(c1x)} ${fmt(c1y)} ${fmt(c2x)} ${fmt(c2y)} ${fmt(ex)} ${fmt(ey)}`);
      if (isNear(ex, ey, subpathStartX, subpathStartY) && pathParts.length >= 2) {
        pathParts.push('Z');
        curX = Number.NaN;
        curY = Number.NaN;
      } else {
        curX = ex;
        curY = ey;
      }
    } else if (seg.type === 'spline') {
      const pts = sampleSpline(seg, options.splineToleranceMm);
      if (pts.length >= 2) {
        const p0 = pts[0]!;
        const sx = toSvgX(p0.x);
        const sy = toSvgY(p0.y);
        ensureMoveTo(sx, sy);
        for (let i = 1; i < pts.length; i++) {
          const p = pts[i]!;
          const px = toSvgX(p.x);
          const py = toSvgY(p.y);
          pathParts.push(`L${fmt(px)} ${fmt(py)}`);
          curX = px;
          curY = py;
        }
        if (seg.closed) {
          pathParts.push('Z');
          curX = Number.NaN;
          curY = Number.NaN;
        }
      }
    } else if (seg.type === 'point') {
      const px = toSvgX(seg.start.x);
      const py = toSvgY(seg.start.y);
      const r = 1.5;
      pathParts.push(
        `M${fmt(px - r)} ${fmt(py)} L${fmt(px + r)} ${fmt(py)} M${fmt(px)} ${fmt(py - r)} L${fmt(px)} ${fmt(py + r)}`,
      );
      curX = Number.NaN;
      curY = Number.NaN;
    }
  }

  flushPath();

  if (elements.length === 0) return '';
  return [
    `  <g id="${escapeXml(layer.id)}" data-layer-name="${escapeXml(layer.name)}">`,
    ...elements,
    `  </g>`,
  ].join('\n');
}

/**
 * Exports an IgmDocument (lines, arcs, cubic Beziers, and B-splines/NURBS) to a
 * 1:1 millimeter SVG string (converting CNC Y-up coordinates to SVG Y-down).
 */
export function igmToSvg(doc: IgmDocument, options: IgmToSvgOptions = {}): string {
  const padding = Math.max(0, options.padding ?? 4);
  const strokeWidth = options.strokeWidth ?? 0.3;
  const visibleOnly = options.visibleOnly ?? true;
  const includeRapids = options.includeRapids ?? false;
  const defaultStroke = options.defaultStroke ?? '#000000';
  const splineToleranceMm = options.splineToleranceMm ?? 0.05;

  const activeLayers = doc.layers.filter((l) => !visibleOnly || l.visible);
  const filteredSegments: IgmSegment[] = [];
  for (const layer of activeLayers) {
    for (const seg of layer.segments) {
      if (!includeRapids && seg.kind === 'rapid') continue;
      filteredSegments.push(seg);
    }
  }

  const bounds = computeBounds(filteredSegments);
  if (bounds.empty) {
    const emptySize = Math.max(10, padding * 2);
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${fmt(emptySize)}mm" height="${fmt(emptySize)}mm" viewBox="0 0 ${fmt(emptySize)} ${fmt(emptySize)}"></svg>`;
  }

  const minX = bounds.min.x;
  const maxX = bounds.max.x;
  const minY = bounds.min.y;
  const maxY = bounds.max.y;

  const width = Math.max(1, maxX - minX) + padding * 2;
  const height = Math.max(1, maxY - minY) + padding * 2;

  const toSvgX = (x: number) => x - minX + padding;
  const toSvgY = (y: number) => maxY - y + padding;

  const groups: string[] = [];
  for (const layer of activeLayers) {
    const g = renderLayerToSvg(layer, toSvgX, toSvgY, {
      strokeWidth,
      includeRapids,
      defaultStroke,
      splineToleranceMm,
      layerStyles: options.layerStyles,
    });
    if (g) groups.push(g);
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${fmt(width)}mm" height="${fmt(height)}mm" viewBox="0 0 ${fmt(width)} ${fmt(height)}">`,
    ...groups,
    `</svg>`,
  ].join('\n');
}

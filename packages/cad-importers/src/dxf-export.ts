import { flattenSegment, type ArcSegment, type IgmDocument, type IgmSegment } from '@kmxcnc/igm';

export interface ExportDxfOptions {
  /** Include hidden layers (default: false — visible layers only). */
  includeHiddenLayers?: boolean;
  /** Chord tolerance in mm when linearizing Bézier curves (default: 0.05). */
  curveToleranceMm?: number;
}

const RAD_TO_DEG = 180 / Math.PI;

function fmt(n: number): string {
  const rounded = Math.round(n * 1_000_000) / 1_000_000;
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

function sanitizeLayerName(name: string): string {
  const cleaned = name.replace(/[^\w\- ]+/g, '_').trim();
  return cleaned || '0';
}

function normDeg(deg: number): number {
  let d = deg % 360;
  if (d < 0) d += 360;
  return d;
}

function emitArcOrCircle(
  out: string[],
  layerName: string,
  seg: ArcSegment,
  nextHandle: () => string,
): void {
  const r = Math.hypot(seg.start.x - seg.center.x, seg.start.y - seg.center.y);
  if (r <= 1e-6) return;

  const isFullCircle =
    Math.hypot(seg.start.x - seg.end.x, seg.start.y - seg.end.y) <= 1e-4;

  if (isFullCircle) {
    out.push(
      '0',
      'CIRCLE',
      '5',
      nextHandle(),
      '8',
      layerName,
      '10',
      fmt(seg.center.x),
      '20',
      fmt(seg.center.y),
      '30',
      fmt(seg.start.z),
      '40',
      fmt(r),
    );
    return;
  }

  // DXF ARC angles are always counter-clockwise from +X in degrees.
  // For CW IGM arcs, swap start & end angles so the CCW DXF arc traces the same geometry.
  const aStart = normDeg(
    Math.atan2(seg.start.y - seg.center.y, seg.start.x - seg.center.x) * RAD_TO_DEG,
  );
  const aEnd = normDeg(
    Math.atan2(seg.end.y - seg.center.y, seg.end.x - seg.center.x) * RAD_TO_DEG,
  );
  const dxfStart = seg.clockwise ? aEnd : aStart;
  const dxfEnd = seg.clockwise ? aStart : aEnd;

  out.push(
    '0',
    'ARC',
    '5',
    nextHandle(),
    '8',
    layerName,
    '10',
    fmt(seg.center.x),
    '20',
    fmt(seg.center.y),
    '30',
    fmt(seg.start.z),
    '40',
    fmt(r),
    '50',
    fmt(dxfStart),
    '51',
    fmt(dxfEnd),
  );
}

function emitSegment(
  out: string[],
  layerName: string,
  seg: IgmSegment,
  tolMm: number,
  nextHandle: () => string,
): void {
  if (seg.kind === 'rapid') return;

  if (seg.type === 'point') {
    out.push(
      '0',
      'POINT',
      '5',
      nextHandle(),
      '8',
      layerName,
      '10',
      fmt(seg.start.x),
      '20',
      fmt(seg.start.y),
      '30',
      fmt(seg.start.z),
    );
    return;
  }

  if (seg.type === 'line') {
    out.push(
      '0',
      'LINE',
      '5',
      nextHandle(),
      '8',
      layerName,
      '10',
      fmt(seg.start.x),
      '20',
      fmt(seg.start.y),
      '30',
      fmt(seg.start.z),
      '11',
      fmt(seg.end.x),
      '21',
      fmt(seg.end.y),
      '31',
      fmt(seg.end.z),
    );
    return;
  }

  if (seg.type === 'arc') {
    emitArcOrCircle(out, layerName, seg, nextHandle);
    return;
  }

  if (seg.type === 'spline' && seg.controlPoints.length >= 2) {
    const knots = seg.knots ?? [];
    out.push(
      '0',
      'SPLINE',
      '5',
      nextHandle(),
      '8',
      layerName,
      '70',
      '0',
      '71',
      String(seg.degree),
      '72',
      String(knots.length),
      '73',
      String(seg.controlPoints.length),
      '74',
      '0',
    );
    for (const k of knots) {
      out.push('40', fmt(k));
    }
    for (const cp of seg.controlPoints) {
      out.push('10', fmt(cp.x), '20', fmt(cp.y), '30', fmt(cp.z));
    }
    if (seg.weights && seg.weights.length === seg.controlPoints.length) {
      for (const w of seg.weights) {
        out.push('41', fmt(w));
      }
    }
    return;
  }

  // Fallback for cubic Bézier (or degenerate spline): emit linearized LINE segments
  const lines = flattenSegment(seg, { toleranceMm: tolMm });
  for (const line of lines) {
    out.push(
      '0',
      'LINE',
      '5',
      nextHandle(),
      '8',
      layerName,
      '10',
      fmt(line.start.x),
      '20',
      fmt(line.start.y),
      '30',
      fmt(line.start.z),
      '11',
      fmt(line.end.x),
      '21',
      fmt(line.end.y),
      '31',
      fmt(line.end.z),
    );
  }
}

/**
 * Exports an `IgmDocument` to ASCII DXF (in mm, `$INSUNITS = 4`), preserving layers,
 * `LINE`, `ARC`, `CIRCLE`, `POINT`, and `SPLINE` entities.
 */
export function exportIgmToDxf(doc: IgmDocument, options: ExportDxfOptions = {}): string {
  const includeHidden = options.includeHiddenLayers ?? false;
  const tolMm = options.curveToleranceMm ?? 0.05;
  const layers = doc.layers.filter((l) => includeHidden || l.visible);

  let handleCounter = 0x100;
  const nextHandle = () => (handleCounter++).toString(16).toUpperCase();

  const out: string[] = [
    '0',
    'SECTION',
    '2',
    'HEADER',
    '9',
    '$ACADVER',
    '1',
    'AC1015',
    '9',
    '$INSUNITS',
    '70',
    '4', // millimeters
    '0',
    'ENDSEC',
    '0',
    'SECTION',
    '2',
    'TABLES',
    '0',
    'TABLE',
    '2',
    'LAYER',
    '70',
    String(Math.max(1, layers.length)),
  ];

  const seenLayerNames = new Set<string>();
  for (const layer of layers) {
    const lname = sanitizeLayerName(layer.name || layer.id);
    if (seenLayerNames.has(lname)) continue;
    seenLayerNames.add(lname);
    out.push(
      '0',
      'LAYER',
      '2',
      lname,
      '70',
      '0',
      '62',
      '7',
      '6',
      'CONTINUOUS',
    );
  }
  if (seenLayerNames.size === 0) {
    out.push('0', 'LAYER', '2', '0', '70', '0', '62', '7', '6', 'CONTINUOUS');
  }

  out.push(
    '0',
    'ENDTAB',
    '0',
    'ENDSEC',
    '0',
    'SECTION',
    '2',
    'ENTITIES',
  );

  for (const layer of layers) {
    const lname = sanitizeLayerName(layer.name || layer.id);
    for (const seg of layer.segments) {
      emitSegment(out, lname, seg, tolMm, nextHandle);
    }
  }

  out.push('0', 'ENDSEC', '0', 'EOF', '');
  return out.join('\n');
}

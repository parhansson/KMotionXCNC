import type { IgmSegment } from '@kmxcnc/igm';

export interface Point2D {
  x: number;
  y: number;
}

export type CadToolId =
  | 'select'
  | 'point'
  | 'line'
  | 'polyline'
  | 'arc'
  | 'bezier'
  | 'spline'
  | 'circle'
  | 'rect'
  | 'polygon'
  | 'slot'
  | 'fillet'
  | 'chamfer'
  | 'trim'
  | 'extend'
  | 'measure'
  | 'pan';

export type SnapKind = 'endpoint' | 'intersection' | 'midpoint' | 'center' | 'tangent' | 'grid' | 'none';

export interface SnapResult {
  point: Point2D;
  kind: SnapKind;
  segmentId?: string;
}

export interface SnapOptions {
  enabled: boolean;
  endpoint: boolean;
  intersection?: boolean;
  midpoint: boolean;
  center: boolean;
  /** Snap to exact tangent points on circles/arcs from `anchorPoint` (default true). */
  tangent?: boolean;
  /** Optional anchor point (e.g. start of line being drawn) used for tangent snapping. */
  anchorPoint?: Point2D;
  grid: boolean;
  gridStepMm: number;
  /** Maximum snap capture radius in mm (typically scaled from screen pixels). */
  snapRadiusMm: number;
  /** Optional segment IDs to exclude from object snapping. */
  excludeSegmentIds?: ReadonlySet<string>;
}

export type LineLengthAnchor = 'start' | 'center' | 'end';

export interface HitTestResult {
  layerId: string;
  segmentId: string;
  segment: IgmSegment;
  distanceMm: number;
}

export interface LineMetrics {
  type: 'line';
  length2d: number;
  length3d: number;
  dx: number;
  dy: number;
  angleDeg: number;
  midpoint: Point2D;
}

export interface ArcMetrics {
  type: 'arc';
  center: Point2D;
  radius: number;
  diameter: number;
  startAngleDeg: number;
  endAngleDeg: number;
  sweepDeg: number;
  arcLength: number;
  isFullCircle: boolean;
  clockwise: boolean;
  midpoint: Point2D;
}

export interface CurveMetrics {
  type: 'bezier' | 'spline';
  length: number;
  midpoint: Point2D;
  controlPointCount: number;
  degree?: number;
}

export interface PointMetrics {
  type: 'point';
  position: Point2D;
  z: number;
  diameter?: number;
  label?: string;
}

export type SegmentMetrics = LineMetrics | ArcMetrics | CurveMetrics | PointMetrics;

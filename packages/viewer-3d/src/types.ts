import type {
  IgmStock,
  IgmTool,
  IgmToolType,
  MoveKind,
  SourceRef,
} from '@kmxcnc/igm';

export type { IgmStock, IgmTool, IgmToolType, MoveKind, SourceRef };

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface MachineBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
}

export interface ViewerCoordinateSystem {
  /** +1 = +X right, -1 = +X left */
  xDir: 1 | -1;
  /** +1 = +Y back/away, -1 = +Y front/toward */
  yDir: 1 | -1;
  /** +1 = +Z up, -1 = +Z down */
  zDir: 1 | -1;
  /** Primary working plane: XY for mill/laser, XZ for lathe */
  primaryPlane: 'XY' | 'XZ';
}

export interface ViewerDatumInfo {
  /** Active work coordinate system label (e.g. "G54", "G55") */
  workLabel: string;
  /** Machine Zero (G53) position expressed in active Work coordinates (workPos - machinePos) */
  machineZeroInWork: Vec3;
  /** Whether to show datum markers (default: true) */
  visible?: boolean;
}

export interface MeshGeometryData {
  positions: Float32Array;
  normals: Float32Array;
  /** Optional triangle vertex indices for compact indexed BufferGeometry. */
  indices?: Uint32Array;
}

export interface RenderLayerBuffer {
  layerId: string;
  kind: MoveKind;
  /** Packed line-segment vertex pairs: [x1, y1, z1, x2, y2, z2, ...] */
  positions: Float32Array;
  /** Number of line segments in this buffer (positions.length / 6) */
  segmentCount: number;
  /** Parallel index mapping segment index -> SourceRef (or null) */
  sourceRefs: (SourceRef | null)[];
}

export interface RenderSceneData {
  layers: RenderLayerBuffer[];
  bounds: { min: Vec3; max: Vec3 };
  totalSegments: number;
}

export type CameraPreset = 'top' | 'front' | 'iso' | 'fit';

export type ViewerTheme = 'dark' | 'light';

export interface RotaryAxisAOptions {
  enabled: boolean;
  radiusMm: number;
}

export interface TessellateOptions {
  /** Maximum chord error in mm when tessellating arcs and rotary moves (default: 0.015) */
  arcToleranceMm?: number;
  /** Optional 4th-axis cylindrical projection around the X axis */
  rotaryAxisA?: RotaryAxisAOptions;
}

export interface ToolpathRenderer {
  mount(container: HTMLElement): void;
  unmount(): void;
  resize(width: number, height: number): void;
  setScene(data: RenderSceneData): void;
  setMachineBounds(bounds: MachineBounds): void;
  setCoordinateSystem?(cs: ViewerCoordinateSystem): void;
  setDatumInfo?(datum: ViewerDatumInfo): void;
  setAxesVisible?(visible: boolean): void;
  setToolPosition(pos: Vec3): void;
  setHighlight(source: SourceRef | null): void;
  setCameraPreset(preset: CameraPreset): void;
  setTheme?(theme: ViewerTheme): void;
  setStock?(stock: IgmStock | null, mesh?: MeshGeometryData | null): void;
  setTool?(tool: IgmTool | null, mesh?: MeshGeometryData | null): void;
  setToolAxis?(axis: Vec3 | null): void;
  setKinematicsLinks?(segments: Array<[Vec3, Vec3]> | null): void;
  setExecutedProgress?(completedSegmentCount: number | null): void;
  onSelect(handler: (source: SourceRef | null) => void): () => void;
  onHover(handler: (source: SourceRef | null) => void): () => void;
}

/**
 * Value equality helper for SourceRef objects.
 */
export function sourceRefEquals(
  a: SourceRef | null | undefined,
  b: SourceRef | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case 'gcode':
      return b.kind === 'gcode' && a.line === b.line;
    case 'heidenhain':
      return b.kind === 'heidenhain' && a.line === b.line;
    case 'dialect':
      return b.kind === 'dialect' && a.dialect === b.dialect && a.line === b.line;
    case 'svg':
      return b.kind === 'svg' && a.elementId === b.elementId;
    case 'dxf':
      return b.kind === 'dxf' && a.handle === b.handle;
    case 'pdf':
      return b.kind === 'pdf' && a.page === b.page && a.opIndex === b.opIndex;
    case 'cad':
      return b.kind === 'cad' && a.id === b.id;
  }
}
